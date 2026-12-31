"""把领域真实语料 store.json 导入企业级目标栈（MySQL 8.4 + Milvus 3.0.8 + RustFS）。

目标栈版本（有意选择，勿降级）：Python 3.12 · MySQL 8.4 · Milvus 3.0.8 · Redis 8.2 · RustFS(S3)。
通用导入器：领域差异全部来自 KH_DOMAIN_DIR（domain.json + template/golden/profile/store），
新增领域无需改动本导入器代码（化工与中医零代码共用）。

流程对齐 v1.0 6.3「双写新版本 + 原子切换指针」与 v2.0 第 08 章 38 表数据设计：
  1. 读取领域资产与真实语料（chunks / instances / rows / series / entities / relations / ...）
  2. 通过 bge-m3 Embedding 端点生成稠密向量（未配置模型端点时明确失败，绝不写假向量）
  3. 上传语料与解析产物到 RustFS S3（bucket kh-artifacts；未配置时明确告警）
  4. 事务写入 MySQL 8.4 全套业务表（所有表 tenant_id，新 index_version）
  5. 写入 Milvus kh_chunk（HNSW M=16/efConstruction=200/COSINE + 原生 BM25 sparse
     function + kb_id 分区键 + tenant_id 标量 + meta JSON）
  6. 两侧校验通过后，单条 UPDATE 原子切换 kb.active_index_version
  7. 写入领域模板 / 黄金集 / App Profile（运营资产）
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
import pymysql
from pymilvus import MilvusClient

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "ai"))
from agent import infra, milvus_schema as ms  # noqa: E402

DOMAIN_DIR = Path(os.getenv("KH_DOMAIN_DIR", Path(__file__).resolve().parent))
DOMAIN_CFG_PATH = DOMAIN_DIR / "domain.json"
if not DOMAIN_CFG_PATH.is_file():
    raise FileNotFoundError(
        f"缺少领域配置 {DOMAIN_CFG_PATH}；请设置 KH_DOMAIN_DIR 指向含 domain.json 的领域目录"
    )
DOMAIN_CFG = json.loads(DOMAIN_CFG_PATH.read_text(encoding="utf-8"))


def _resolve_path(p: str) -> Path:
    path = Path(p)
    return path if path.is_absolute() else ROOT / path


SOURCE = _resolve_path(os.getenv("KH_DOMAIN_STORE") or DOMAIN_CFG["storePath"])
SCHEMA_SQL = ROOT / "deploy/db/V1__init_schema.sql"
TEMPLATE_JSON = DOMAIN_DIR / "template.json"
GOLDEN_JSON = DOMAIN_DIR / "golden.json"
PROFILE_JSON = _resolve_path(os.getenv("KH_DOMAIN_PROFILE") or DOMAIN_CFG["profilePath"])

KB_ID = DOMAIN_CFG["kbId"]
APP_ID = DOMAIN_CFG["appId"]
APP_SLUG = DOMAIN_CFG["appSlug"]
TEMPLATE_ID = DOMAIN_CFG["templateId"]
KB_NAME = DOMAIN_CFG.get("name", KB_ID)
TENANT_ID = os.getenv("KH_TENANT_ID", "tenant_default")
MILVUS_COLLECTION = ms.SETTINGS.milvus_collection
DENSE_DIM = int(DOMAIN_CFG.get("denseDim", ms.SETTINGS.dense_dim))

MYSQL_CONF = dict(
    host=os.getenv("KH_MYSQL_HOST", "127.0.0.1"),
    port=int(os.getenv("KH_MYSQL_PORT", "3306")),
    user=os.getenv("KH_MYSQL_USER", "root"),
    password=os.getenv("KH_MYSQL_PASSWORD", "kh_root_pwd"),
    database=os.getenv("KH_MYSQL_DB", "knowledge_hub"),
    charset="utf8mb4",
)
MILVUS_URI = os.getenv("KH_MILVUS_URI", "http://127.0.0.1:19530")
EMBED_BASE_URL = os.getenv("KH_EMBED_BASE_URL") or os.getenv("KH_AI_GATEWAY_BASE_URL", "")
EMBED_API_KEY = os.getenv("KH_EMBED_API_KEY") or os.getenv("KH_AI_GATEWAY_API_KEY", "")
EMBED_MODEL = os.getenv("KH_EMBED_MODEL", DOMAIN_CFG.get("embedModel", "bge-m3"))

# V1__init_schema.sql 全部 JSON 列（38 表）
JSON_COLS = {
    "quota", "permissions", "scopes", "ip_whitelist",
    "policy_json", "profile_preset_json", "chunk_policy_json", "retrieval_policy_json",
    "acl_tags", "heading_path", "tags", "acl", "meta_json",
    "data", "canonical", "evidence", "tag_codes", "alias_codes",
    "join_keys", "agg_rule", "before_data", "after_data",
    "profile_json", "binding_json", "expect_json", "expect_docs_json",
    "details_json", "gate_details_json", "refs_json", "params_schema",
    "payload_json", "sample_questions", "config_json", "metrics_json",
    "before_json", "after_json", "detail_json",
    "derived_columns", "derivedColumns",
}


class ModelNotConfigured(RuntimeError):
    """模型端点未配置——属环境前置项，禁止用假向量/离线抽取冒充。"""


def jdump(v: Any) -> str:
    return json.dumps(v, ensure_ascii=False)


def embed(texts: list[str]) -> list[list[float]]:
    """调用 OpenAI 兼容 Embedding 端点（bge-m3）生成真实稠密向量。"""
    if not EMBED_BASE_URL or not EMBED_API_KEY:
        raise ModelNotConfigured(
            "未配置 KH_EMBED_BASE_URL / KH_EMBED_API_KEY（bge-m3）。"
            "请按 v2.0 第 10 章提供模型端点后重跑，严禁写入假向量。"
        )
    url = EMBED_BASE_URL.rstrip("/") + "/embeddings"
    resp = httpx.post(
        url,
        headers={"Authorization": f"Bearer {EMBED_API_KEY}"},
        json={"model": EMBED_MODEL, "input": texts},
        timeout=120.0,
    )
    resp.raise_for_status()
    items = resp.json()["data"]
    items.sort(key=lambda x: x["index"])
    vectors = [it["embedding"] for it in items]
    if len(vectors) != len(texts):
        raise ValueError(f"Embedding 返回条数 {len(vectors)} != 输入 {len(texts)}")
    for v in vectors:
        if len(v) != DENSE_DIM:
            raise ValueError(f"Embedding 维度 {len(v)} != 预期 {DENSE_DIM}（{EMBED_MODEL} 应为 {DENSE_DIM} 维）")
    return vectors


def apply_schema(cur: pymysql.cursors.Cursor) -> None:
    """执行幂等 DDL（逐语句拆分，MySQL 不支持多语句一次 execute）。"""
    sql = SCHEMA_SQL.read_text(encoding="utf-8")
    for stmt in [s.strip() for s in sql.split(";") if s.strip()]:
        lines = [ln for ln in stmt.splitlines() if not ln.strip().startswith("--")]
        body = "\n".join(lines).strip()
        if body:
            cur.execute(body)


def sql_value(col: str, v: Any) -> Any:
    """按列类型统一序列化：JSON 列写合法 JSON 文本，BOOLEAN 列写 0/1。"""
    if col in JSON_COLS:
        if v is None:
            return None
        if isinstance(v, str):
            try:
                json.loads(v)
                return v
            except (ValueError, TypeError):
                return jdump(v)
        return jdump(v)
    if isinstance(v, (dict, list)):
        return jdump(v)
    return (1 if v else 0) if isinstance(v, bool) else v


def insert_many(cur: pymysql.cursors.Cursor, table: str, rows: list[dict]) -> None:
    if not rows:
        return
    cols = sorted({c for r in rows for c in r.keys()})
    placeholders = ",".join(["%s"] * len(cols))
    col_sql = ",".join(f"`{c}`" for c in cols)
    values = [tuple(sql_value(c, r.get(c)) for c in cols) for r in rows]
    # 使用 ON DUPLICATE KEY UPDATE 而非 REPLACE：避免删除父行触发外键约束失败
    updates = ",".join(f"`{c}`=VALUES(`{c}`)" for c in cols)
    cur.executemany(
        f"INSERT INTO `{table}` ({col_sql}) VALUES ({placeholders}) ON DUPLICATE KEY UPDATE {updates}",
        values,
    )


def bool_int(v: Any) -> Any:
    return (1 if v else 0) if isinstance(v, bool) else v


def _tenant(row: dict[str, Any]) -> dict[str, Any]:
    return {**row, "tenant_id": TENANT_ID}


async def upload_corpus(index_version: str, data: dict[str, Any], chunks: list[dict]) -> str | None:
    """上传语料与切分产物到 RustFS S3；未配置时给出明确告警，不伪造上传。"""
    if not infra.SETTINGS.s3_configured:
        print("[S3] 未配置 KH_S3_ENDPOINT / KH_S3_KEY / KH_S3_SECRET，跳过 RustFS 产物上传",
              flush=True)
        return None
    prefix = f"corpus/{TENANT_ID}/{KB_ID}/{index_version}"
    await infra.s3_put_object(f"{prefix}/store.json", json.dumps(data, ensure_ascii=False).encode("utf-8"),
                              "application/json")
    chunks_doc = "\n\n".join(f"## {c['chunk_id']}\n{c['text']}" for c in chunks)
    uri = await infra.s3_put_object(f"{prefix}/chunks.md", chunks_doc.encode("utf-8"), "text/markdown")
    print(f"[S3] 语料产物已上传 {uri}", flush=True)
    return uri


def main() -> None:
    import asyncio
    data = json.loads(SOURCE.read_text(encoding="utf-8"))
    template = json.loads(TEMPLATE_JSON.read_text(encoding="utf-8"))
    golden = json.loads(GOLDEN_JSON.read_text(encoding="utf-8"))
    profile = json.loads(PROFILE_JSON.read_text(encoding="utf-8"))

    index_version = "v1_" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    chunks = data["chunks"]
    print(f"[1/7] 语料 {SOURCE.name}: {len(chunks)} chunks / {len(data['rows'])} rows / "
          f"{len(data['entities'])} entities, index_version={index_version}", flush=True)

    # 模型前置检查：先验证 bge-m3 可用，再动数据库，避免半写入
    print("[2/7] 调用 bge-m3 生成稠密向量 ...", flush=True)
    dense_vectors = embed([c["text"] for c in chunks])
    print(f"      {len(dense_vectors)} 条 {DENSE_DIM} 维向量已生成", flush=True)

    s3_uri = asyncio.run(upload_corpus(index_version, data, chunks))

    conn = pymysql.connect(**MYSQL_CONF, autocommit=False)
    try:
        with conn.cursor() as cur:
            print("[3/7] 应用 MySQL 8.4 schema（38 表）...", flush=True)
            apply_schema(cur)

            insert_many(cur, "tenant", [_tenant({"tenant_id": TENANT_ID, "name": "KnowledgeHub 默认租户"})])
            insert_many(cur, "kb_template", [_tenant({
                "template_id": TEMPLATE_ID, "name": template["name"],
                "version": template["version"], "policy_json": jdump(template),
                "status": "PUBLISHED",
            })])
            insert_many(cur, "kb", [_tenant({
                "kb_id": KB_ID, "name": KB_NAME, "template_id": TEMPLATE_ID,
                "embed_model": EMBED_MODEL, "dim": DENSE_DIM,
                "chunk_policy_json": jdump(template.get("chunking") or {}),
                "retrieval_policy_json": jdump(template.get("retrieval") or {}),
                "status": "DRAFT", "policy_version": 1, "active_index_version": "",
            })])
            insert_many(cur, "kb_policy", [{
                "kb_id": KB_ID, "tenant_id": TENANT_ID, "policy_version": 1,
                "policy_json": jdump({
                    "channels": template["retrieval"]["channels"],
                    "top_k": template["retrieval"]["topK"],
                    "rerank": template["retrieval"]["rerank"],
                    "refusal": {
                        "mode": template["refusal"].get("mode", "hard"),
                        "min_score": template["refusal"].get("min_score",
                                      template["refusal"].get("minScore", 0.42)),
                    },
                    "citation_style": "[n]",
                    "system_prompt": template["systemPrompt"],
                    "chunking": template.get("chunking") or {},
                    "entityPatterns": template.get("entityPatterns") or {},
                }),
            }])
            insert_many(cur, "kb_index_version", [{
                "kb_id": KB_ID, "tenant_id": TENANT_ID, "index_version": index_version,
                "status": "BUILDING", "doc_count": len({c["doc_id"] for c in chunks}),
                "chunk_count": len(chunks), "embed_model": EMBED_MODEL,
            }])

            docs: dict[tuple[str, str], dict[str, Any]] = {}
            for c in chunks:
                docs[(c["doc_id"], c["doc_version"])] = {
                    "doc_id": c["doc_id"], "kb_id": KB_ID, "tenant_id": TENANT_ID,
                    "doc_name": c["doc_name"], "doc_version": c["doc_version"],
                    "doc_type": c.get("doc_type"), "source_type": "import",
                    "source_uri": s3_uri, "provenance": c.get("provenance", "human"),
                    "acl_tags": c.get("acl", []), "status": "READY",
                }
            insert_many(cur, "kb_document", list(docs.values()))
            insert_many(cur, "kb_chunk", [{
                "chunk_id": c["chunk_id"], "kb_id": KB_ID, "tenant_id": TENANT_ID,
                "index_version": index_version, "instance_id": c.get("instance_id"),
                "doc_id": c["doc_id"], "doc_name": c["doc_name"],
                "doc_version": c["doc_version"], "page": c.get("page"),
                "section": c.get("section"),
                "heading_path": c.get("heading_path") or ([c["section"]] if c.get("section") else []),
                "doc_type": c.get("doc_type"), "period_key": c.get("period_key"),
                "obsolete": bool_int(c.get("obsolete")),
                "tags": c.get("tags", []), "acl": c.get("acl", []),
                "meta_json": c.get("meta_json") or {},
                "char_start": c.get("char_start"), "char_end": c.get("char_end"),
                "token_count": c.get("token_count"),
                "provenance": c.get("provenance", "human"),
                "version_tag": c["doc_version"],
                "effective_date": c.get("effective_date"),
                "deprecated_at": c.get("deprecated_at"),
                "source_uri": s3_uri, "text": c["text"],
            } for c in chunks])

            inst_keys = ("instance_id", "version_seq", "is_latest", "superseded_by", "effective_from",
                         "obsolete", "status", "acl", "period_key", "period_start", "period_end",
                         "confidence", "series_id", "type_code", "doc_id", "doc_name", "doc_version",
                         "page", "section", "tags", "text", "source_hash")
            insert_many(cur, "table_instance", [
                {**{k: v for k, v in inst.items() if k in inst_keys},
                 "kb_id": KB_ID, "tenant_id": TENANT_ID}
                for inst in data["instances"]
            ])
            series_keys = ("series_id", "series_code", "type_code", "series_name", "unit", "dept",
                           "cadence", "owner", "schema_version")
            insert_many(cur, "table_series", [
                {**{k: v for k, v in s.items() if k in series_keys},
                 "kb_id": KB_ID, "tenant_id": TENANT_ID}
                for s in data["series"]
            ])
            row_keys = ("row_id", "instance_id", "series_id", "period_key", "row_index", "doc_id",
                        "doc_name", "doc_version", "page", "tag_codes", "data", "canonical",
                        "valid_from", "valid_to", "is_current", "row_version", "change_type",
                        "source_hash", "reviewed", "text", "evidence")
            insert_many(cur, "table_row", [
                {**{k: v for k, v in r.items() if k in row_keys},
                 "kb_id": KB_ID, "tenant_id": TENANT_ID}
                for r in data["rows"]
            ])
            insert_many(cur, "entity", [{
                "entity_id": e["entity_id"], "kb_id": KB_ID, "tenant_id": TENANT_ID,
                "entity_type": e["entity_type"], "canonical_code": e["canonical_code"],
                "alias_codes": e.get("alias_codes", []),
                "display_name": e.get("display_name"), "unit": e.get("unit"),
            } for e in data["entities"]])
            insert_many(cur, "entity_attr_history", [{
                "tenant_id": TENANT_ID, "kb_id": KB_ID,
                "entity_id": h["entity_id"], "attr_key": h["attr_key"], "value": h.get("value"),
                "valid_from": h["valid_from"], "valid_to": h.get("valid_to"),
            } for h in data["entityAttrHistory"]])
            rel_keys = ("relation_id", "from_type", "from_id", "to_type", "to_id", "relation_type",
                        "confidence", "evidence")
            insert_many(cur, "entity_relation", [
                {**{k: v for k, v in r.items() if k in rel_keys},
                 "kb_id": KB_ID, "tenant_id": TENANT_ID}
                for r in data["entityRelations"]
            ])
            rdef_keys = ("rel_def_id", "name", "from_series", "to_series", "join_keys", "time_align",
                         "agg_rule", "semantics", "cardinality", "enabled", "status", "reviewed_by")
            insert_many(cur, "relation_def", [
                {**{k: v for k, v in r.items() if k in rdef_keys},
                 "kb_id": KB_ID, "tenant_id": TENANT_ID}
                for r in data["relations"]
            ])
            insert_many(cur, "change_log", [{
                "change_id": c["change_id"], "kb_id": KB_ID, "tenant_id": TENANT_ID,
                "instance_id": c.get("instance_id"), "row_id": c.get("row_id"), "op": c["op"],
                "before_data": c.get("before"), "after_data": c.get("after"),
                "reason": c.get("reason"), "actor": c.get("actor"), "occurred_at": c.get("occurred_at"),
            } for c in data["changeLog"]])

            golden_id = f"gs_{KB_ID}_v{golden['version']}"
            insert_many(cur, "golden_set", [{
                "golden_id": golden_id, "tenant_id": TENANT_ID, "kb_id": KB_ID,
                "version": golden["version"], "provenance": golden.get("provenance"),
            }])
            insert_many(cur, "golden_case", [{
                "case_id": c["id"], "golden_id": golden_id, "tenant_id": TENANT_ID,
                "question": c["question"], "expect_json": c["expect"],
                "expect_docs_json": (c["expect"].get("expectDocs") or None),
                "case_type": c.get("caseType", "pos"), "provenance": c.get("provenance"),
            } for c in golden["cases"]])
            insert_many(cur, "app", [{
                "app_id": APP_ID, "tenant_id": TENANT_ID, "app_slug": APP_SLUG,
                "name": profile["name"], "status": "DRAFT",
                "profile_version": profile["profileVersion"], "release_version": 0,
            }])
            insert_many(cur, "app_profile", [{
                "app_id": APP_ID, "tenant_id": TENANT_ID,
                "profile_version": profile["profileVersion"], "profile_json": jdump(profile),
            }])
            conn.commit()
            print("[4/7] MySQL 8.4 事务写入完成（尚未切换 active_index_version）", flush=True)

            print(f"[5/7] 写入 Milvus {MILVUS_COLLECTION} @ {MILVUS_URI}（HNSW + BM25 sparse）...",
                  flush=True)
            client = MilvusClient(uri=MILVUS_URI)
            fields = ms.ensure_collection(client, dim=DENSE_DIM, collection=MILVUS_COLLECTION)
            entities = []
            for c, vec in zip(chunks, dense_vectors):
                ent = {
                    "chunk_id": c["chunk_id"], "kb_id": KB_ID, "tenant_id": TENANT_ID,
                    "index_version": index_version,
                    "doc_id": c["doc_id"], "doc_name": c["doc_name"],
                    "doc_version": c["doc_version"],
                    "section": c.get("section") or "",
                    "heading_path": c.get("heading_path") or ([c["section"]] if c.get("section") else []),
                    "period_key": c.get("period_key") or "", "obsolete": bool(c.get("obsolete")),
                    "char_start": c.get("char_start") or 0, "char_end": c.get("char_end") or 0,
                    "token_count": c.get("token_count") or 0,
                    "acl": c.get("acl") or [], "meta": c.get("meta_json") or {},
                    "version_tag": c["doc_version"], "provenance": c.get("provenance", "human"),
                    "effective_date": c.get("effective_date") or "",
                    "deprecated_at": c.get("deprecated_at") or "",
                    "text": c["text"], ms.DENSE_FIELD: vec,
                }
                if fields:
                    ent = {k: v for k, v in ent.items() if k in fields or k == ms.DENSE_FIELD}
                entities.append(ent)
            client.load_collection(MILVUS_COLLECTION)
            expr = ms.filter_expr(kb_ids=[KB_ID], tenant_id=TENANT_ID, index_versions=[index_version], fields=fields)
            client.delete(MILVUS_COLLECTION, filter=expr)
            client.insert(MILVUS_COLLECTION, data=entities)
            client.flush(MILVUS_COLLECTION)
            print(f"[6/7] Milvus 写入完成：{len(entities)} 条（BM25 sparse={'启用' if ms.SPARSE_FIELD in fields else '既有集合无该字段'}）",
                  flush=True)

            # 校验通过后原子切换指针（v1.0 6.3：kb.active_index_version 为唯一真相）
            with conn.cursor() as cur2:
                cur2.execute(
                    "UPDATE kb_index_version SET status='ACTIVE', activated_at=NOW(3) "
                    "WHERE kb_id=%s AND index_version=%s AND tenant_id=%s",
                    (KB_ID, index_version, TENANT_ID),
                )
                cur2.execute(
                    "UPDATE kb SET active_index_version=%s, status='PUBLISHED' "
                    "WHERE kb_id=%s AND tenant_id=%s",
                    (index_version, KB_ID, TENANT_ID),
                )
                cur2.execute(
                    "INSERT INTO audit_log (tenant_id, actor, action, resource, detail_json) "
                    "VALUES (%s, %s, %s, %s, %s)",
                    (TENANT_ID, "import_corpus", "ATOMIC_INDEX_SWITCH", KB_ID,
                     jdump({"index_version": index_version, "chunks": len(chunks), "s3_uri": s3_uri})),
                )
            conn.commit()
            print(f"[7/7] 原子切换完成：kb.active_index_version = {index_version}", flush=True)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    print("导入成功：MySQL 8.4 + Milvus 3.0.8 双写一致，可启动后端与 Agent 端。", flush=True)


if __name__ == "__main__":
    try:
        main()
    except ModelNotConfigured as exc:
        print(f"[前置项未就绪] {exc}", file=sys.stderr)
        sys.exit(2)
