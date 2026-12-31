"""服务间 gRPC 服务：kh.agent.v1.AgentInternal（v1.0 8.3 / v2.0 07）。

RPC：Embed / Rerank / Retrieve / Health，全部携带 trace_id + tenant_id
（HealthRequest 按 proto 仅含 trace_id）。超时预算：检索 800ms、embedding 单批 300ms
由调用方 gRPC deadline 控制；本端执行真实模型网关与检索，无离线替身。

启动：
  PYTHONPATH=ai ai/.venv/bin/python -m agent.grpc_server [--port 50051]
  ai/.venv/bin/python -m agent.grpc_server --app-dir ai
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from pathlib import Path
from typing import Any

import grpc

from . import gateway, infra, retrieval
from .config import SETTINGS
from .pb import agent_rpc_pb2 as pb
from .pb import agent_rpc_pb2_grpc as pb_grpc

LOG = logging.getLogger("kh.agent.grpc")
VERSION = "1.1.0"


async def _check_context(context: grpc.aio.ServicerContext, trace_id: str,
                         tenant_id: str = "") -> bool:
    """所有 RPC 必须携带 trace_id 与 tenant_id（Health 除外）。"""
    if not trace_id:
        await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "missing trace_id")
    if not tenant_id:
        await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "missing tenant_id")
    return True


def _filter_hits(candidates: list[retrieval.Candidate], filters: list[Any]) -> list[retrieval.Candidate]:
    ops = {
        "eq": lambda a, b: a == b,
        "in": lambda a, b: a in [x.strip() for x in str(b).split(",")],
        "gt": lambda a, b: _num(a) > _num(b) if _num(a) is not None and _num(b) is not None else False,
        "ge": lambda a, b: _num(a) >= _num(b) if _num(a) is not None and _num(b) is not None else False,
        "lt": lambda a, b: _num(a) < _num(b) if _num(a) is not None and _num(b) is not None else False,
        "le": lambda a, b: _num(a) <= _num(b) if _num(a) is not None and _num(b) is not None else False,
    }
    out = candidates
    for f in filters:
        op = ops.get((f.op or "eq").lower())
        if op is None:
            continue
        field = f.field
        out = [c for c in out if op(c.source.get(field), f.value)]
    return out


def _num(v: Any) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


class AgentInternalServicer(pb_grpc.AgentInternalServicer):
    def __init__(self):
        self.version = VERSION

    async def Embed(self, request: pb.EmbedRequest, context: grpc.aio.ServicerContext) -> pb.EmbedResponse:
        if not await _check_context(context, request.trace_id, request.tenant_id):
            return pb.EmbedResponse()
        started = time.time()
        try:
            vectors, usage = await gateway.embed_with_usage(list(request.texts))
            infra.write_usage_record(
                tenant_id=request.tenant_id, scene="embed",
                prompt_tokens=usage.get("prompt_tokens", 0),
                completion_tokens=usage.get("completion_tokens", 0),
                cost_micro=usage.get("cost_micro", 0),
                latency_ms=int((time.time() - started) * 1000),
            )
            await infra.emit_observability("grpc.embed", {
                "traceId": request.trace_id, "tenantId": request.tenant_id,
                "count": len(vectors), "model": request.model or SETTINGS.embed.model,
            })
            return pb.EmbedResponse(
                vectors=[pb.FloatVector(values=[float(x) for x in v]) for v in vectors],
                dim=len(vectors[0]) if vectors else SETTINGS.dense_dim,
            )
        except gateway.ModelNotConfigured as exc:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(exc))
        except Exception as exc:
            LOG.exception("gRPC Embed 失败 trace=%s", request.trace_id)
            await context.abort(grpc.StatusCode.INTERNAL, f"{type(exc).__name__}: {exc}")
        return pb.EmbedResponse()

    async def Rerank(self, request: pb.RerankRequest, context: grpc.aio.ServicerContext) -> pb.RerankResponse:
        if not await _check_context(context, request.trace_id, request.tenant_id):
            return pb.RerankResponse()
        started = time.time()
        docs = list(request.documents)
        top_n = request.top_n if request.top_n > 0 else len(docs)
        try:
            ranked, usage = await gateway.rerank_with_usage(request.query, docs, top_n)
            infra.write_usage_record(
                tenant_id=request.tenant_id, scene="rerank",
                prompt_tokens=usage.get("prompt_tokens", 0),
                completion_tokens=usage.get("completion_tokens", 0),
                cost_micro=usage.get("cost_micro", 0),
                latency_ms=int((time.time() - started) * 1000),
            )
            return pb.RerankResponse(results=[
                pb.RerankResult(index=idx, relevance_score=float(score))
                for idx, score in ranked
            ])
        except gateway.ModelNotConfigured as exc:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(exc))
        except Exception as exc:
            LOG.exception("gRPC Rerank 失败 trace=%s", request.trace_id)
            await context.abort(grpc.StatusCode.INTERNAL, f"{type(exc).__name__}: {exc}")
        return pb.RerankResponse()

    async def Retrieve(self, request: pb.RetrieveRequest, context: grpc.aio.ServicerContext) -> pb.RetrieveResponse:
        if not await _check_context(context, request.trace_id, request.tenant_id):
            return pb.RetrieveResponse()
        started = time.time()
        pol = request.policy
        policy: dict[str, Any] = {
            "channels": list(pol.channels) if pol.channels else ["entity", "lexical", "vector", "table"],
            "top_k": request.top_k or pol.top_k or 6,
            "rerank": pol.rerank if pol.HasField("rerank") else True,
            "refusal": {"mode": "pass", "min_score": pol.refusal_min_score},
            "acl": list(pol.acl),
        }
        try:
            result = await retrieval.retrieve_with_meta(
                [request.kb_id], request.query, policy,
                tenant_id=request.tenant_id, index_version=request.index_version or None,
            )
            hits = _filter_hits(result.candidates, list(request.filters))
            out = []
            for c in hits[:max(1, int(policy["top_k"]))]:
                src = c.source
                heading_path = src.get("heading_path") or ([src["section"]] if src.get("section") else [])
                if isinstance(heading_path, str):
                    try:
                        heading_path = json.loads(heading_path)
                    except ValueError:
                        heading_path = [heading_path]
                out.append(pb.Hit(
                    chunk_id=c.ref_id,
                    doc_id=str(src.get("doc_id") or ""),
                    doc_name=str(src.get("doc_name") or ""),
                    text=str(src.get("text") or ""),
                    heading_path=[str(x) for x in heading_path],
                    score=float(c.rrf),
                    rerank_score=float(c.score),
                    page=int(src.get("page") or 0),
                    char_start=int(src.get("char_start") or 0),
                    char_end=int(src.get("char_end") or 0),
                    source=json.dumps({
                        "data": src.get("data"), "derivedColumns": src.get("derivedColumns"),
                        "doc_version": src.get("doc_version"), "period_key": src.get("period_key"),
                        "is_current": src.get("is_current"), "row_version": src.get("row_version"),
                    }, ensure_ascii=False),
                    index_version=c.index_version or request.index_version or "",
                ))
            return pb.RetrieveResponse(
                hits=out, latency_ms=int((time.time() - started) * 1000),
                index_version=request.index_version or "",
            )
        except gateway.ModelNotConfigured as exc:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(exc))
        except Exception as exc:
            LOG.exception("gRPC Retrieve 失败 trace=%s", request.trace_id)
            await context.abort(grpc.StatusCode.INTERNAL, f"{type(exc).__name__}: {exc}")
        return pb.RetrieveResponse()

    async def Health(self, request: pb.HealthRequest, context: grpc.aio.ServicerContext):
        if not request.trace_id:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "missing trace_id")
        return pb.HealthResponse(models_ready=SETTINGS.models_ready, version=self.version)


async def serve(host: str | None = None, port: int | None = None) -> None:
    server = grpc.aio.server(options=[
        ("grpc.max_receive_message_length", 16 * 1024 * 1024),
        ("grpc.max_send_message_length", 16 * 1024 * 1024),
    ])
    pb_grpc.add_AgentInternalServicer_to_server(AgentInternalServicer(), server)
    bind = f"{host or SETTINGS.agent_grpc_host}:{port or SETTINGS.agent_grpc_port}"
    server.add_insecure_port(bind)
    await server.start()
    LOG.info("AgentInternal gRPC 已启动 %s (modelsReady=%s)", bind, SETTINGS.models_ready)
    try:
        await server.wait_for_termination()
    except KeyboardInterrupt:
        await server.stop(5)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="KnowledgeHub AgentInternal gRPC server")
    parser.add_argument("--host", default=None, help="监听地址")
    parser.add_argument("--port", type=int, default=None, help="监听端口（默认 KH_AGENT_GRPC_PORT=50051）")
    parser.add_argument("--app-dir", default=None, help="兼容 uvicorn --app-dir 参数，定位 ai 目录")
    args = parser.parse_args(argv)
    if args.app_dir:
        ai_dir = Path(args.app_dir).resolve()
        if str(ai_dir.parent) not in sys.path:
            sys.path.insert(0, str(ai_dir.parent))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    import asyncio
    asyncio.run(serve(args.host, args.port))


if __name__ == "__main__":
    main()
