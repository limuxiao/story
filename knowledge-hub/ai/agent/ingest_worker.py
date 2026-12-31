"""RabbitMQ 入库流水线 Worker（v1.0 6.3 / v2.0 3.3 / deploy/rabbitmq/definitions.json）。

队列拓扑（与 definitions.json 一致）：
  exchange kb.ingest (topic): ingest.parse / ingest.chunk / ingest.embed / ingest.index
  → q.ingest.parse / q.ingest.chunk / q.ingest.embed / q.ingest.index
  → DLX kb.retry: retry.5s.q.ingest.<stage> / retry.30s... / retry.180s...
  → q.retry.5s / q.retry.30s / q.retry.180s（TTL 5s/30s/180s）→ DLX kb.retry (dlq) → q.dlq
  q.dlq 消费端按 attempt 升级到下一档退避；超过 3 档则 doc.failed。
  事件：exchange kb.event，routing_key doc.ready / doc.failed。

可靠性：
  - Redis SETNX (idem:{key}) + MySQL ingest_task 主键唯一键 双层幂等
  - 解析产物、Markdown、标题树上传 RustFS S3 (bucket kh-artifacts)
  - 双写新 index_version（MySQL kb_chunk + Milvus kh_chunk）+ checksum 校验 + 原子切换
    kb.active_index_version
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import logging
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import aio_pika
from aio_pika.abc import AbstractIncomingMessage
from pymilvus import MilvusClient

from . import chunking, gateway, infra, milvus_schema as ms, parsing, retrieval
from .config import SETTINGS

LOG = logging.getLogger("kh.agent.ingest")
EXCHANGE_INGEST = "kb.ingest"
EXCHANGE_EVENT = "kb.event"
EXCHANGE_RETRY = "kb.retry"
STAGES = ("parse", "chunk", "embed", "index")
STAGE_TO_DB = {
    "parse": ("PARSING", "CHUNKING", 20),
    "chunk": ("CHUNKING", "EMBEDDING", 45),
    "embed": ("EMBEDDING", "INDEXING", 75),
    "index": ("INDEXING", "READY", 100),
}
BACKOFFS = ("5s", "30s", "180s")
BATCH_SIZE = 32


class ChecksumMismatch(RuntimeError):
    """双写校验不一致，拒绝切换 active_index_version。"""


def _jdump(v: Any) -> str:
    return json.dumps(v, ensure_ascii=False)


def _json_load(v: Any, default: Any = None) -> Any:
    if v is None:
        return default
    if isinstance(v, (dict, list)):
        return v
    try:
        return json.loads(v)
    except (ValueError, TypeError):
        return default


def _s3_key_from_uri(uri: str) -> str:
    prefix = f"s3://{SETTINGS.s3_bucket}/"
    if uri.startswith(prefix):
        return uri[len(prefix):]
    return uri.lstrip("/")


def _artifact_prefix(payload: dict[str, Any]) -> str:
    return "/".join([
        "kb", str(payload.get("tenant_id") or SETTINGS.tenant_default),
        str(payload["kb_id"]), str(payload.get("doc_id", "unknown")),
        str(payload.get("doc_version", "v1")),
        str(payload.get("index_version", "pending")),
    ])


def text_checksum(texts: list[str]) -> str:
    h = hashlib.sha256()
    for t in texts:
        h.update(t.encode("utf-8"))
        h.update(b"\x00")
    return h.hexdigest()


def _update_task(payload: dict[str, Any], *, stage: str, status: str,
                 progress: int, error_code: str | None = None,
                 error_message: str | None = None, started: bool = False,
                 ended: bool = False) -> None:
    conn = retrieval.mysql_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO ingest_task (task_id, tenant_id, kb_id, doc_id, stage, index_version, "
                "status, progress, attempt, error_code, error_message, idempotency_key, payload_json, "
                "started_at, ended_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,"
                + ("NOW(3)" if started else "NULL") + "," + ("NOW(3)" if ended else "NULL") + ") "
                "ON DUPLICATE KEY UPDATE stage=VALUES(stage), status=VALUES(status), "
                "progress=VALUES(progress), attempt=VALUES(attempt), error_code=VALUES(error_code), "
                "error_message=VALUES(error_message), "
                "started_at=COALESCE(started_at, VALUES(started_at)), ended_at=VALUES(ended_at)",
                (
                    payload["task_id"], payload.get("tenant_id") or SETTINGS.tenant_default,
                    payload["kb_id"], payload.get("doc_id"), stage, payload.get("index_version"),
                    status, progress, int(payload.get("attempt", 0)),
                    error_code, error_message, payload.get("idem"), _jdump(payload),
                ),
            )
            doc_status = "FAILED" if status == "FAILED" else (
                "READY" if status == "SUCCEEDED" else STAGE_TO_DB.get(stage, ("PENDING",))[0]
            )
            if payload.get("doc_id"):
                cur.execute(
                    "UPDATE kb_document SET status=%s WHERE kb_id=%s AND doc_id=%s AND tenant_id=%s",
                    (doc_status, payload["kb_id"], payload["doc_id"],
                     payload.get("tenant_id") or SETTINGS.tenant_default),
                )
        conn.commit()
    finally:
        conn.close()


class IngestWorker:
    def __init__(self):
        self.connection: aio_pika.RobustConnection | None = None
        self.channel: aio_pika.RobustChannel | None = None
        self.ingest_exchange = None
        self.event_exchange = None
        self.retry_exchange = None

    async def connect(self) -> None:
        self.connection = await aio_pika.connect_robust(SETTINGS.rabbitmq_url)
        self.channel = await self.connection.channel(publisher_confirms=True)
        self.ingest_exchange = await self.channel.declare_exchange(
            EXCHANGE_INGEST, aio_pika.ExchangeType.TOPIC, durable=True
        )
        self.event_exchange = await self.channel.declare_exchange(
            EXCHANGE_EVENT, aio_pika.ExchangeType.TOPIC, durable=True
        )
        self.retry_exchange = await self.channel.declare_exchange(
            EXCHANGE_RETRY, aio_pika.ExchangeType.DIRECT, durable=True
        )
        for stage in STAGES:
            qname = f"q.ingest.{stage}"
            await self.channel.declare_queue(
                qname, durable=True,
                arguments={
                    "x-queue-type": "quorum",
                    "x-dead-letter-exchange": EXCHANGE_RETRY,
                    "x-dead-letter-routing-key": f"retry.5s.{qname}",
                },
            )
            await self.channel.declare_queue("q.dlq", durable=True,
                                             arguments={"x-queue-type": "quorum"})

    async def publish(self, exchange, routing_key: str, payload: dict[str, Any]) -> None:
        await exchange.publish(
            aio_pika.Message(
                body=_jdump(payload).encode("utf-8"),
                content_type="application/json",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
            ),
            routing_key=routing_key,
        )

    async def publish_event(self, event: str, payload: dict[str, Any]) -> None:
        await self.publish(self.event_exchange, event, {"event": event, **payload})
        LOG.info("发布事件 %s task=%s doc=%s", event, payload.get("task_id"), payload.get("doc_id"))

    async def _raw_content(self, payload: dict[str, Any]) -> bytes:
        if payload.get("raw_b64"):
            return base64.b64decode(payload["raw_b64"])
        s3_uri = payload.get("source_uri") or payload.get("s3_key")
        if not s3_uri:
            raise ValueError("入库消息缺少 source_uri / s3_key / raw_b64")
        return await infra.s3_get_object(_s3_key_from_uri(s3_uri))

    async def _policy(self, kb_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        if payload.get("policy"):
            return payload["policy"]
        conn = retrieval.mysql_conn()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT chunk_policy_json, retrieval_policy_json FROM kb WHERE kb_id=%s", (kb_id,))
                row = cur.fetchone() or {}
        finally:
            conn.close()
        return _json_load(row.get("chunk_policy_json")) or _json_load(row.get("retrieval_policy_json")) or {}

    async def stage_parse(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw = await self._raw_content(payload)
        doc = parsing.parse_document(raw, payload.get("doc_name") or payload.get("filename", "doc.txt"),
                                     doc_id=payload.get("doc_id", ""))
        prefix = _artifact_prefix(payload)
        parsed_key = f"{prefix}/parsed.md"
        headings_key = f"{prefix}/headings.json"
        uri_md = await infra.s3_put_object(parsed_key, doc.markdown.encode("utf-8"), "text/markdown")
        await infra.s3_put_object(headings_key, _jdump({
            "headings": doc.headings, "metadata": doc.metadata, "pages": doc.pages,
        }).encode("utf-8"), "application/json")
        if not uri_md:
            raise RuntimeError("RustFS S3 未配置，无法上传解析产物")
        payload["s3_parsed_key"] = parsed_key
        payload["s3_headings_key"] = headings_key
        payload["parsed_metadata"] = doc.metadata
        payload["warnings"] = doc.warnings
        return payload

    async def stage_chunk(self, payload: dict[str, Any]) -> dict[str, Any]:
        md = (await infra.s3_get_object(payload["s3_parsed_key"])).decode("utf-8")
        policy = await self._policy(payload["kb_id"], payload)
        chunks = await chunking.chunk_text(
            md, policy, doc_id=payload.get("doc_id", ""),
            chunk_id_prefix=f"{payload.get('index_version', 'v1')}:{payload.get('doc_id', 'doc')}",
        )
        if not chunks:
            raise ValueError("解析结果切分后为空，拒绝写入空索引")
        prefix = _artifact_prefix(payload)
        chunks_key = f"{prefix}/chunks.json"
        await infra.s3_put_object(
            chunks_key, _jdump([c.to_dict() for c in chunks]).encode("utf-8"), "application/json"
        )
        payload["s3_chunks_key"] = chunks_key
        payload["chunk_count"] = len(chunks)
        payload["text_checksum"] = text_checksum([c.text for c in chunks])
        conn = retrieval.mysql_conn()
        try:
            with conn.cursor() as cur:
                for c in chunks:
                    cur.execute(
                        "INSERT INTO kb_chunk (chunk_id, kb_id, tenant_id, index_version, doc_id, doc_name, "
                        "doc_version, section, heading_path, char_start, char_end, token_count, acl, "
                        "meta_json, provenance, version_tag, text, checksum) "
                        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
                        "ON DUPLICATE KEY UPDATE text=VALUES(text), heading_path=VALUES(heading_path), "
                        "char_start=VALUES(char_start), char_end=VALUES(char_end), "
                        "token_count=VALUES(token_count), checksum=VALUES(checksum)",
                        (
                            c.chunk_id, payload["kb_id"],
                            payload.get("tenant_id") or SETTINGS.tenant_default,
                            payload["index_version"], payload.get("doc_id", ""),
                            payload.get("doc_name", ""), payload.get("doc_version", "v1"),
                            c.heading_path[-1] if c.heading_path else None,
                            _jdump(c.heading_path), c.char_start, c.char_end, c.token_count,
                            _jdump(payload.get("acl") or []), _jdump(c.meta),
                            payload.get("provenance", "human"), payload.get("doc_version", "v1"),
                            c.text, hashlib.sha256(c.text.encode("utf-8")).hexdigest(),
                        ),
                    )
            conn.commit()
        finally:
            conn.close()
        return payload

    async def stage_embed(self, payload: dict[str, Any]) -> dict[str, Any]:
        conn = retrieval.mysql_conn()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT chunk_id, doc_id, doc_name, doc_version, section, heading_path, "
                    "period_key, obsolete, char_start, char_end, token_count, acl, meta_json, "
                    "version_tag, provenance, effective_date, deprecated_at, text "
                    "FROM kb_chunk WHERE kb_id=%s AND index_version=%s AND tenant_id=%s",
                    (payload["kb_id"], payload["index_version"],
                     payload.get("tenant_id") or SETTINGS.tenant_default),
                )
                rows = cur.fetchall()
        finally:
            conn.close()
        if not rows:
            raise ValueError("待向量化 chunk 为空，拒绝写入")
        client = MilvusClient(uri=SETTINGS.milvus_uri)
        fields = ms.ensure_collection(client)
        expr = ms.filter_expr(kb_ids=[payload["kb_id"]],
                              tenant_id=payload.get("tenant_id") or SETTINGS.tenant_default,
                              index_versions=[payload["index_version"]])
        client.delete(SETTINGS.milvus_collection, filter=expr)
        total_usage: dict[str, int] = {}
        for offset in range(0, len(rows), BATCH_SIZE):
            batch = rows[offset:offset + BATCH_SIZE]
            vectors, usage = await gateway.embed_with_usage([r["text"] for r in batch])
            for k, v in usage.items():
                total_usage[k] = total_usage.get(k, 0) + v
            entities = []
            for r, vec in zip(batch, vectors):
                ent = {
                    "chunk_id": r["chunk_id"], "kb_id": payload["kb_id"],
                    "tenant_id": payload.get("tenant_id") or SETTINGS.tenant_default,
                    "index_version": payload["index_version"],
                    "doc_id": r["doc_id"], "doc_name": r["doc_name"] or r["doc_id"],
                    "doc_version": r["doc_version"] or "", "section": r["section"] or "",
                    "heading_path": _json_load(r["heading_path"], []) or [],
                    "period_key": r["period_key"] or "", "obsolete": bool(r["obsolete"]),
                    "char_start": r["char_start"] or 0, "char_end": r["char_end"] or 0,
                    "token_count": r["token_count"] or 0,
                    "acl": _json_load(r["acl"], []) or [],
                    "meta": _json_load(r["meta_json"], {}) or {},
                    "version_tag": r["version_tag"] or "", "provenance": r["provenance"] or "human",
                    "effective_date": r["effective_date"] or "", "deprecated_at": r["deprecated_at"] or "",
                    "text": r["text"], ms.DENSE_FIELD: vec,
                }
                if fields:
                    entities.append({k: v for k, v in ent.items()
                                     if k in fields or k == ms.DENSE_FIELD})
                else:
                    entities.append(ent)
            client.insert(SETTINGS.milvus_collection, data=entities)
        client.flush(SETTINGS.milvus_collection)
        infra.write_usage_record(
            tenant_id=payload.get("tenant_id") or SETTINGS.tenant_default,
            kb_id=payload["kb_id"], scene="ingest",
            prompt_tokens=total_usage.get("prompt_tokens", 0),
            completion_tokens=total_usage.get("completion_tokens", 0),
            cost_micro=total_usage.get("cost_micro", 0),
        )
        payload["milvus_inserted"] = len(rows)
        return payload

    async def stage_index(self, payload: dict[str, Any]) -> dict[str, Any]:
        tid = payload.get("tenant_id") or SETTINGS.tenant_default
        conn = retrieval.mysql_conn()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT chunk_id, text FROM kb_chunk WHERE kb_id=%s AND index_version=%s "
                    "AND tenant_id=%s ORDER BY chunk_id",
                    (payload["kb_id"], payload["index_version"], tid),
                )
                rows = cur.fetchall()
        finally:
            conn.close()
        client = MilvusClient(uri=SETTINGS.milvus_uri)
        expr = ms.filter_expr(kb_ids=[payload["kb_id"]], tenant_id=tid,
                              index_versions=[payload["index_version"]])
        milvus_count = client.get_collection_stats(SETTINGS.milvus_collection)["row_count"]
        # 针对新版本做精确计数校验（避免旧版本残留干扰）
        sample = client.query(SETTINGS.milvus_collection, filter=expr,
                              output_fields=["chunk_id"], limit=len(rows) + 1)
        checksum = text_checksum([r["text"] for r in rows])
        if len(sample) != len(rows) or checksum != payload.get("text_checksum", checksum) or milvus_count < len(rows):
            raise ChecksumMismatch(
                f"双写校验失败: mysql={len(rows)} milvus={len(sample)} total={milvus_count} "
                f"checksum={checksum[:12]} expected={str(payload.get('text_checksum'))[:12]}"
            )
        conn = retrieval.mysql_conn()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE kb_index_version SET status='READY', chunk_count=%s, checksum=%s "
                    "WHERE kb_id=%s AND index_version=%s",
                    (len(rows), checksum, payload["kb_id"], payload["index_version"]),
                )
                # 唯一真相：单条 UPDATE 原子切换指针
                cur.execute(
                    "UPDATE kb SET active_index_version=%s, status='PUBLISHED' "
                    "WHERE kb_id=%s AND tenant_id=%s",
                    (payload["index_version"], payload["kb_id"], tid),
                )
                cur.execute(
                    "INSERT INTO audit_log (tenant_id, actor, action, resource, detail_json) "
                    "VALUES (%s,%s,%s,%s,%s)",
                    (tid, "ingest_worker", "ATOMIC_INDEX_SWITCH", payload["kb_id"],
                     _jdump({"index_version": payload["index_version"], "chunks": len(rows),
                             "checksum": checksum})),
                )
            conn.commit()
        finally:
            conn.close()
        payload["checksum"] = checksum
        return payload

    _STAGE_FUNCS = {
        "parse": stage_parse,
        "chunk": stage_chunk,
        "embed": stage_embed,
        "index": stage_index,
    }

    async def _mark_failed(self, payload: dict[str, Any], code: str, message: str) -> None:
        payload["error_code"] = code
        payload["error_message"] = message
        _update_task(payload, stage="FAILED", status="FAILED", progress=0,
                     error_code=code, error_message=message, ended=True)
        await self.publish_event("doc.failed", {
            "taskId": payload.get("task_id"), "tenantId": payload.get("tenant_id") or SETTINGS.tenant_default,
            "kbId": payload.get("kb_id"), "docId": payload.get("doc_id"),
            "indexVersion": payload.get("index_version"), "code": code, "message": message,
        })

    async def _schedule_retry(self, stage: str, payload: dict[str, Any], code: str, message: str) -> None:
        attempt = int(payload.get("attempt", 0)) + 1
        payload["attempt"] = attempt
        payload["error_code"] = code
        payload["error_message"] = message
        _update_task(payload, stage=STAGES[STAGES.index(stage)], status="RETRY",
                     progress=0, error_code=code, error_message=message)
        if attempt <= len(BACKOFFS):
            await infra.release_idem(payload["idem"])
            delay = BACKOFFS[attempt - 1]
            routing_key = f"retry.{delay}.q.ingest.{stage}"
            await self.publish(self.retry_exchange, routing_key, payload)
            LOG.warning("入库重试 %s attempt=%d delay=%s: %s", stage, attempt, delay, message)
        else:
            await self._mark_failed(payload, code, message)

    async def handle_stage(self, stage: str, message: AbstractIncomingMessage) -> None:
        payload = _json_load(message.body.decode("utf-8"), {})
        task_id = payload.get("task_id") or infra.new_id("task")
        payload["task_id"] = task_id
        payload["stage"] = stage
        if not payload.get("index_version"):
            payload["index_version"] = "v" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
        idem = f"ingest:{task_id}:{stage}:{payload.get('checksum') or payload.get('index_version') or ''}"
        payload["idem"] = idem
        tid = payload.get("tenant_id") or SETTINGS.tenant_default
        payload["tenant_id"] = tid
        try:
            if not await infra.acquire_idem(idem):
                LOG.info("幂等跳过重复消息 stage=%s task=%s", stage, task_id)
                await message.ack()
                return
            await asyncio.to_thread(
                _update_task, payload,
                stage=STAGES[STAGES.index(stage)], status="RUNNING",
                progress=STAGE_TO_DB[stage][2], started=True,
            )
            next_payload = await self._STAGE_FUNCS[stage](self, payload)
            if stage == "index":
                await asyncio.to_thread(
                    _update_task, next_payload, stage="DONE", status="SUCCEEDED",
                    progress=100, ended=True,
                )
                await self.publish_event("doc.ready", {
                    "taskId": task_id, "tenantId": tid, "kbId": next_payload["kb_id"],
                    "docId": next_payload.get("doc_id"),
                    "indexVersion": next_payload.get("index_version"),
                    "checksum": next_payload.get("checksum"),
                })
            else:
                next_stage = STAGES[STAGES.index(stage) + 1]
                next_payload["stage"] = next_stage
                await self.publish(self.ingest_exchange, f"ingest.{next_stage}", next_payload)
            await message.ack()
        except gateway.ModelNotConfigured as exc:
            LOG.error("模型端点未配置，入库硬失败 task=%s: %s", task_id, exc)
            await self._mark_failed(payload, "MODEL_NOT_CONFIGURED", str(exc))
            await message.ack()
        except Exception as exc:
            LOG.exception("入库阶段失败 stage=%s task=%s", stage, task_id)
            code = "CHECKSUM_MISMATCH" if isinstance(exc, ChecksumMismatch) else "INGEST_STAGE_ERROR"
            await self._schedule_retry(stage, payload, code, f"{type(exc).__name__}: {exc}")
            await message.ack()

    async def handle_dlq(self, message: AbstractIncomingMessage) -> None:
        """TTL 队列死信升级：5s → 30s → 180s → doc.failed。"""
        payload = _json_load(message.body.decode("utf-8"), {})
        stage = payload.get("stage") or "parse"
        if stage not in STAGES:
            stage = "parse"
        attempt = int(payload.get("attempt", 0))
        if attempt < len(BACKOFFS):
            delay = BACKOFFS[attempt]
            payload["attempt"] = attempt + 1
            await infra.release_idem(payload.get("idem", ""))
            await self.publish(self.retry_exchange, f"retry.{delay}.q.ingest.{stage}", payload)
            LOG.warning("DLX 退避升级 %s → %s attempt=%d", stage, delay, payload["attempt"])
        else:
            await self._mark_failed(
                payload, payload.get("error_code") or "INGEST_RETRY_EXHAUSTED",
                payload.get("error_message") or "三次退避重试后仍失败",
            )
        await message.ack()

    async def run(self) -> None:
        await self.connect()
        for stage in STAGES:
            queue = await self.channel.declare_queue(
                f"q.ingest.{stage}", durable=True,
                arguments={
                    "x-queue-type": "quorum",
                    "x-dead-letter-exchange": EXCHANGE_RETRY,
                    "x-dead-letter-routing-key": f"retry.5s.q.ingest.{stage}",
                },
            )
            await queue.consume(lambda msg, s=stage: self.handle_stage(s, msg), no_ack=False)
        dlq = await self.channel.declare_queue("q.dlq", durable=True,
                                               arguments={"x-queue-type": "quorum"})
        await dlq.consume(self.handle_dlq, no_ack=False)
        LOG.info("入库 Worker 已启动，监听 %s 与 q.dlq", ", ".join(f"q.ingest.{s}" for s in STAGES))
        try:
            await asyncio.Future()
        finally:
            if self.connection:
                await self.connection.close()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="KnowledgeHub ingest worker")
    parser.add_argument("--app-dir", default=None, help="兼容 --app-dir ai")
    args = parser.parse_args(argv)
    if args.app_dir:
        ai_dir = Path(args.app_dir).resolve()
        if str(ai_dir.parent) not in sys.path:
            sys.path.insert(0, str(ai_dir.parent))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    asyncio.run(IngestWorker().run())


if __name__ == "__main__":
    main()
