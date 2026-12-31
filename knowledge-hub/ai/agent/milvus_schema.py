"""Milvus 3.0.8 集合与索引公共定义（HNSW + 原生 BM25 sparse function）。

供 Agent 检索侧与 import_corpus / ingest_worker 共用，保证 schema 一致：
  - dense: FLOAT_VECTOR(dim=1024), HNSW(M=16, efConstruction=200, COSINE)
  - sparse: SPARSE_FLOAT_VECTOR，FunctionType.BM25(text -> sparse)
  - kb_id: partition key；tenant_id / index_version / acl 等标量前置过滤
  - meta: JSON 动态筛选字段（支持 inverted index）
  - 兼容既有 kh_chunk 集合：已有集合缺少 sparse 时不重建，由调用方降级为稠密检索
"""
from __future__ import annotations

import re
from typing import Any

from pymilvus import (
    CollectionSchema, DataType, FieldSchema, Function, FunctionType, MilvusClient,
)
from pymilvus.milvus_client.index import IndexParams

from .config import SETTINGS

DENSE_FIELD = "dense"
SPARSE_FIELD = "sparse"

OUTPUT_FIELDS = [
    "chunk_id", "kb_id", "tenant_id", "index_version", "doc_id", "doc_name",
    "doc_version", "section", "heading_path", "period_key", "obsolete",
    "text", "char_start", "char_end", "token_count", "acl", "meta",
    "version_tag", "provenance", "effective_date", "deprecated_at",
]

# 字符串字面量转义：防止 Milvus 过滤表达式注入
_ESCAPE_MAP = {"\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def escape_expr(value: Any) -> str:
    """转义 Milvus 表达式中的字符串值（不含外层引号）。"""
    s = str(value if value is not None else "")
    return "".join(_ESCAPE_MAP.get(ch, ch) for ch in s)


def quoted(value: Any) -> str:
    return f'"{escape_expr(value)}"'


def in_expr(field: str, values: list[str]) -> str:
    return f"{field} in [{', '.join(quoted(v) for v in values)}]"


def build_schema(dim: int | None = None, *, bm25: bool = True) -> CollectionSchema:
    dim = int(dim or SETTINGS.dense_dim)
    fields = [
        FieldSchema("chunk_id", DataType.VARCHAR, is_primary=True, max_length=128),
        FieldSchema("kb_id", DataType.VARCHAR, max_length=64, is_partition_key=True),
        FieldSchema("tenant_id", DataType.VARCHAR, max_length=64),
        FieldSchema("index_version", DataType.VARCHAR, max_length=64),
        FieldSchema("doc_id", DataType.VARCHAR, max_length=128),
        FieldSchema("doc_name", DataType.VARCHAR, max_length=256),
        FieldSchema("doc_version", DataType.VARCHAR, max_length=64),
        FieldSchema("section", DataType.VARCHAR, max_length=512),
        FieldSchema("heading_path", DataType.JSON),
        FieldSchema("period_key", DataType.VARCHAR, max_length=64),
        FieldSchema("obsolete", DataType.BOOL),
        FieldSchema("char_start", DataType.INT64),
        FieldSchema("char_end", DataType.INT64),
        FieldSchema("token_count", DataType.INT64),
        FieldSchema("acl", DataType.JSON),
        FieldSchema("meta", DataType.JSON),
        FieldSchema("version_tag", DataType.VARCHAR, max_length=64),
        FieldSchema("provenance", DataType.VARCHAR, max_length=32),
        FieldSchema("effective_date", DataType.VARCHAR, max_length=32),
        FieldSchema("deprecated_at", DataType.VARCHAR, max_length=32),
        FieldSchema("text", DataType.VARCHAR, max_length=65535, enable_analyzer=True),
    ]
    if bm25:
        fields.append(FieldSchema(SPARSE_FIELD, DataType.SPARSE_FLOAT_VECTOR))
    fields.append(FieldSchema(DENSE_FIELD, DataType.FLOAT_VECTOR, dim=dim))
    functions = []
    if bm25:
        functions.append(Function(
            name="bm25", function_type=FunctionType.BM25,
            input_field_names="text", output_field_names=SPARSE_FIELD,
            description="native BM25 sparse vector function",
        ))
    return CollectionSchema(fields, description="KnowledgeHub chunk vectors (bge-m3 + BM25)",
                            functions=functions)


def build_index_params(*, bm25: bool = True) -> IndexParams:
    ip = IndexParams()
    ip.add_index(
        DENSE_FIELD,
        index_type="HNSW",
        metric_type="COSINE",
        params={"M": SETTINGS.milvus_hnsw_m, "efConstruction": SETTINGS.milvus_ef_construction},
    )
    if bm25:
        ip.add_index(SPARSE_FIELD, index_type="SPARSE_INVERTED_INDEX", metric_type="BM25")
    return ip


def ensure_collection(client: MilvusClient, dim: int | None = None,
                      collection: str | None = None) -> set[str]:
    """幂等创建集合与 HNSW / BM25 索引；返回已存在字段名集合。"""
    name = collection or SETTINGS.milvus_collection
    bm25 = SETTINGS.milvus_bm25_enabled
    if not client.has_collection(name):
        client.create_collection(
            collection_name=name, schema=build_schema(dim, bm25=bm25),
            index_params=build_index_params(bm25=bm25),
        )
    else:
        indexes = set(client.list_indexes(name))
        ip = IndexParams()
        if DENSE_FIELD not in indexes:
            ip.add_index(
                DENSE_FIELD, index_type="HNSW", metric_type="COSINE",
                params={"M": SETTINGS.milvus_hnsw_m, "efConstruction": SETTINGS.milvus_ef_construction},
            )
        try:
            fields = {f["name"] for f in client.describe_collection(name)["fields"]}
        except (KeyError, TypeError):
            fields = set()
        if bm25 and SPARSE_FIELD in fields and SPARSE_FIELD not in indexes:
            ip.add_index(SPARSE_FIELD, index_type="SPARSE_INVERTED_INDEX", metric_type="BM25")
        if ip:
            client.create_index(name, ip)
    try:
        return {f["name"] for f in client.describe_collection(name)["fields"]}
    except (KeyError, TypeError):
        return set()


def filter_expr(
    *, kb_ids: list[str], tenant_id: str, index_versions: list[str] | None = None,
    allowed_acl: list[str] | None = None, extra: list[str] | None = None,
    fields: set[str] | None = None,
) -> str:
    """构造安全转义的 Milvus 标量前置过滤表达式（兼容旧集合字段子集）。"""
    parts = []
    if fields is None or "tenant_id" in fields:
        parts.append(f"tenant_id == {quoted(tenant_id)}")
    parts.append(in_expr("kb_id", kb_ids))
    if index_versions:
        parts.append(in_expr("index_version", index_versions))
    if fields is None or "obsolete" in fields:
        parts.append("obsolete == false")
    if allowed_acl:
        # Milvus 3.0 JSON 数组交集无通用表达式；ACL 精确过滤在候选返回后由
        # retrieval.acl_allowed() 执行，仍在送入 LLM 之前完成，保证越权片段不进入上下文。
        import logging
        logging.getLogger("kh.agent.milvus").debug("ACL 精确过滤交由 acl_allowed() 后置执行")
    if extra:
        parts.extend(extra)
    return " and ".join(parts)


def output_fields(available: set[str] | None = None) -> list[str]:
    fields = [f for f in OUTPUT_FIELDS if available is None or f in available]
    if "doc_name" not in fields and (available is None or "doc_name" in available):
        fields.append("doc_name")
    return fields
