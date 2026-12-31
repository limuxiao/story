"""共享基础设施工具：Redis（SSE 缓存 / 幂等）、MySQL 写入、RustFS S3、观测上报。"""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from typing import Any

import redis.asyncio as aioredis
from minio import Minio

from .config import SETTINGS

LOG = logging.getLogger("kh.agent.infra")


def sse_key(trace_id: str) -> str:
    return f"sse:{trace_id}"


def idem_key(key: str) -> str:
    return f"idem:{key}"


def redis_async():
    return aioredis.from_url(SETTINGS.redis_url, decode_responses=True)


def redis_sync():
    import redis
    return redis.from_url(SETTINGS.redis_url, decode_responses=True)


async def sse_cache_append(trace_id: str, seq: int, event: str, data: dict[str, Any], raw: str) -> None:
    """将 SSE 帧写入 Redis sse:{traceId} list，TTL 300s，供 Last-Event-ID 重放。"""
    try:
        client = redis_async()
        async with client:
            await client.rpush(sse_key(trace_id), json.dumps(
                {"seq": seq, "event": event, "data": data, "raw": raw}, ensure_ascii=False
            ))
            await client.expire(sse_key(trace_id), SETTINGS.sse_ttl)
    except Exception as exc:
        LOG.error("SSE 缓存写入失败 trace=%s seq=%s: %s", trace_id, seq, exc)


async def sse_cache_replay(trace_id: str, last_event_id: int) -> list[dict[str, Any]]:
    """读取 seq > last_event_id 的缓存帧。"""
    try:
        client = redis_async()
        async with client:
            items = await client.lrange(sse_key(trace_id), 0, -1)
        frames = [json.loads(x) for x in items]
        return [f for f in frames if int(f.get("seq", 0)) > last_event_id]
    except Exception as exc:
        LOG.error("SSE 缓存重放失败 trace=%s: %s", trace_id, exc)
        return []


async def sse_cache_last_seq(trace_id: str) -> int:
    try:
        client = redis_async()
        async with client:
            items = await client.lrange(sse_key(trace_id), -1, -1)
        return int(json.loads(items[0])["seq"]) if items else 0
    except Exception as exc:
        LOG.error("SSE 缓存读取末帧失败 trace=%s: %s", trace_id, exc)
        return 0


async def acquire_idem(key: str, ttl: int | None = None) -> bool:
    """Redis SETNX 幂等获取；成功返回 True，重复消息返回 False。"""
    client = redis_async()
    async with client:
        return bool(await client.set(idem_key(key), "1", nx=True, ex=ttl or SETTINGS.idem_ttl))


async def release_idem(key: str) -> None:
    client = redis_async()
    async with client:
        await client.delete(idem_key(key))


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


def s3_client() -> Minio | None:
    if not SETTINGS.s3_configured:
        return None
    return Minio(
        SETTINGS.s3_endpoint_host,
        access_key=SETTINGS.s3_key,
        secret_key=SETTINGS.s3_secret,
        secure=SETTINGS.s3_secure,
        region=SETTINGS.s3_region,
    )


async def s3_put_object(key: str, data: bytes, content_type: str = "application/octet-stream") -> str | None:
    """上传产物到 RustFS S3 bucket kh-artifacts；未配置时返回 None（不伪造上传）。"""
    client = s3_client()
    if client is None:
        return None

    def _put():
        if not client.bucket_exists(SETTINGS.s3_bucket):
            client.make_bucket(SETTINGS.s3_bucket)
        import io
        client.put_object(SETTINGS.s3_bucket, key, io.BytesIO(data), len(data),
                          content_type=content_type)
        return f"s3://{SETTINGS.s3_bucket}/{key}"

    return await asyncio.to_thread(_put)


async def s3_get_object(key: str) -> bytes:
    client = s3_client()
    if client is None:
        raise RuntimeError("RustFS S3 未配置（KH_S3_ENDPOINT / KH_S3_KEY / KH_S3_SECRET）")

    def _get():
        resp = client.get_object(SETTINGS.s3_bucket, key)
        try:
            return resp.read()
        finally:
            resp.close()
            resp.release_conn()

    return await asyncio.to_thread(_get)


async def emit_observability(event: str, payload: dict[str, Any]) -> None:
    """可选 OpenTelemetry/观测端点上报；未配置时仅记录日志，不静默吞掉失败。"""
    if not SETTINGS.otel_endpoint:
        return
    import httpx
    from datetime import datetime, timezone
    body = {
        "service": SETTINGS.service_name,
        "event": event,
        "ts": datetime.now(timezone.utc).isoformat(),
        **payload,
    }
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            await client.post(SETTINGS.otel_endpoint, json=body)
    except Exception as exc:
        LOG.warning("观测端点 %s 上报 %s 失败: %s", SETTINGS.otel_endpoint, event, exc)


def write_usage_record(
    *, tenant_id: str, scene: str, prompt_tokens: int = 0,
    completion_tokens: int = 0, cost_micro: int = 0,
    latency_ms: int | None = None, ttft_ms: int | None = None,
    kb_id: str | None = None, app_id: str | None = None,
) -> None:
    from .retrieval import mysql_conn
    conn = mysql_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO usage_record (tenant_id, kb_id, app_id, scene, prompt_tokens, "
                "completion_tokens, cost_micro, latency_ms, ttft_ms) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                (tenant_id, kb_id, app_id, scene, prompt_tokens, completion_tokens,
                 cost_micro, latency_ms, ttft_ms),
            )
        conn.commit()
    except Exception as exc:
        LOG.error("usage_record 写入失败 tenant=%s scene=%s: %s", tenant_id, scene, exc)
    finally:
        conn.close()
