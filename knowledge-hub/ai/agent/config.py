"""Agent 端运行时配置（全部来自环境变量，不落任何默认密钥）。

三类模型端点对齐 v2.0 第 10 章：
  - EMBED  : bge-m3（1024 维稠密向量）
  - RERANK : bge-reranker-v2-m3
  - CHAT   : 生成模型，经 ai-gateway 多供应商路由（豆包 / DeepSeek / vLLM）
可来自同一家 OpenAI 兼容供应商（如火山方舟 Ark / 硅基流动），也可分别配置。

基础设施对齐 v1.0 05 章 / v2.0 第 10 章目标栈（版本差异为有意选择）：
  Python 3.12 · MySQL 8.4 · Milvus 3.0.8 · Redis 8.2 · RustFS (S3, service=minio:9000)
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from urllib.parse import urlparse


class ModelNotConfigured(RuntimeError):
    def __init__(self, missing: list[str]):
        self.missing = missing
        super().__init__(
            "模型端点未配置：" + ", ".join(missing)
            + "。请设置 KH_AI_GATEWAY_BASE_URL / KH_AI_GATEWAY_API_KEY"
            "（或分别设置 KH_EMBED_* / KH_RERANK_* / KH_CHAT_*）后重试。"
        )


@dataclass(frozen=True)
class ModelEndpoint:
    base_url: str
    api_key: str
    model: str

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key and self.model)


@dataclass(frozen=True)
class Settings:
    embed: ModelEndpoint
    rerank: ModelEndpoint
    chat: ModelEndpoint
    mysql_host: str
    mysql_port: int
    mysql_user: str
    mysql_password: str
    mysql_db: str
    milvus_uri: str
    dense_dim: int
    # Milvus 3.0.8: HNSW(M=16, efConstruction=200, COSINE) + 原生 BM25 sparse function
    milvus_collection: str
    milvus_hnsw_m: int
    milvus_ef_construction: int
    milvus_bm25_enabled: bool
    # Redis 8.2: SSE 断点续推缓存与幂等键
    redis_url: str
    sse_ttl: int
    idem_ttl: int
    heartbeat_sec: float
    # RustFS (S3-compatible, compose service name `minio`, port 9000)
    s3_endpoint: str
    s3_key: str
    s3_secret: str
    s3_bucket: str
    s3_region: str
    # RabbitMQ (quorum queues + TTL/DLX 3-stage backoff)
    rabbitmq_url: str
    # 服务间 gRPC
    agent_grpc_host: str
    agent_grpc_port: int
    # 安全 / 观测
    jwt_secret: str
    otel_endpoint: str
    service_name: str
    tenant_default: str
    # 成本计量（每百万 token 的微单位；0 表示未配置单价，不做虚构计费）
    chat_price_prompt_micro: int
    chat_price_completion_micro: int
    embed_price_prompt_micro: int
    rerank_price_prompt_micro: int

    @property
    def models_ready(self) -> bool:
        return self.embed.configured and self.rerank.configured and self.chat.configured

    @property
    def s3_configured(self) -> bool:
        return bool(self.s3_endpoint and self.s3_key and self.s3_secret and self.s3_bucket)

    @property
    def s3_endpoint_host(self) -> str:
        parsed = urlparse(self.s3_endpoint if "://" in self.s3_endpoint else f"http://{self.s3_endpoint}")
        return parsed.netloc or self.s3_endpoint

    @property
    def s3_secure(self) -> bool:
        return self.s3_endpoint.startswith("https://")


def _endpoint(prefix: str, default_model: str) -> ModelEndpoint:
    base = os.getenv(f"KH_{prefix}_BASE_URL") or os.getenv("KH_AI_GATEWAY_BASE_URL", "")
    key = os.getenv(f"KH_{prefix}_API_KEY") or os.getenv("KH_AI_GATEWAY_API_KEY", "")
    model = os.getenv(f"KH_{prefix}_MODEL", default_model)
    return ModelEndpoint(base.rstrip("/"), key, model)


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError:
        return default


def _float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, str(default)))
    except ValueError:
        return default


def _bool(name: str, default: bool) -> bool:
    val = os.getenv(name)
    if val is None:
        return default
    return val.strip().lower() in {"1", "true", "yes", "on"}


def load_settings() -> Settings:
    return Settings(
        embed=_endpoint("EMBED", "bge-m3"),
        rerank=_endpoint("RERANK", "bge-reranker-v2-m3"),
        chat=_endpoint("CHAT", "doubao-pro-32k"),
        mysql_host=os.getenv("KH_MYSQL_HOST", "127.0.0.1"),
        mysql_port=_int("KH_MYSQL_PORT", 3306),
        mysql_user=os.getenv("KH_MYSQL_USER", "root"),
        mysql_password=os.getenv("KH_MYSQL_PASSWORD", "kh_root_pwd"),
        mysql_db=os.getenv("KH_MYSQL_DB", "knowledge_hub"),
        milvus_uri=os.getenv("KH_MILVUS_URI", "http://127.0.0.1:19530"),
        dense_dim=_int("KH_DENSE_DIM", 1024),
        milvus_collection=os.getenv("KH_MILVUS_COLLECTION", "kh_chunk"),
        milvus_hnsw_m=_int("KH_MILVUS_HNSW_M", 16),
        milvus_ef_construction=_int("KH_MILVUS_EF_CONSTRUCTION", 200),
        milvus_bm25_enabled=_bool("KH_MILVUS_BM25_ENABLED", True),
        redis_url=os.getenv("KH_REDIS_URL", "redis://127.0.0.1:6379/0"),
        sse_ttl=_int("KH_SSE_TTL", 300),
        idem_ttl=_int("KH_IDEM_TTL", 86400),
        heartbeat_sec=_float("KH_SSE_HEARTBEAT_SEC", 15.0),
        s3_endpoint=os.getenv("KH_S3_ENDPOINT", os.getenv("KH_MINIO_ENDPOINT", "http://127.0.0.1:9000")),
        s3_key=os.getenv("KH_S3_KEY", os.getenv("KH_MINIO_ACCESS_KEY", "")),
        s3_secret=os.getenv("KH_S3_SECRET", os.getenv("KH_MINIO_SECRET_KEY", "")),
        s3_bucket=os.getenv("KH_S3_BUCKET", "kh-artifacts"),
        s3_region=os.getenv("KH_S3_REGION", "us-east-1"),
        rabbitmq_url=(
            os.getenv("KH_RABBITMQ_URL")
            or f"amqp://{os.getenv('KH_RABBITMQ_USER', 'kh')}:"
               f"{os.getenv('KH_RABBITMQ_PASSWORD', os.getenv('RABBITMQ_PASSWORD', 'kh_pwd'))}"
               "@127.0.0.1:5672/"
        ),
        agent_grpc_host=os.getenv("KH_AGENT_GRPC_HOST", "0.0.0.0"),
        agent_grpc_port=_int("KH_AGENT_GRPC_PORT", 50051),
        jwt_secret=os.getenv("KH_JWT_SECRET", ""),
        otel_endpoint=os.getenv("KH_OTEL_ENDPOINT", ""),
        service_name=os.getenv("KH_SERVICE_NAME", "kh-agent"),
        tenant_default=os.getenv("KH_TENANT_ID", "tenant_default"),
        chat_price_prompt_micro=_int("KH_CHAT_PRICE_PROMPT_MICRO", 0),
        chat_price_completion_micro=_int("KH_CHAT_PRICE_COMPLETION_MICRO", 0),
        embed_price_prompt_micro=_int("KH_EMBED_PRICE_PROMPT_MICRO", 0),
        rerank_price_prompt_micro=_int("KH_RERANK_PRICE_PROMPT_MICRO", 0),
    )


def require_models() -> None:
    """推理前统一前置检查；未配置时明确报错，不触碰检索与生成。"""
    missing = [
        name for name, ep in (
            ("EMBED(bge-m3)", SETTINGS.embed),
            ("RERANK(bge-reranker-v2-m3)", SETTINGS.rerank),
            ("CHAT(生成模型)", SETTINGS.chat),
        ) if not ep.configured
    ]
    if missing:
        raise ModelNotConfigured(missing)


SETTINGS = load_settings()
