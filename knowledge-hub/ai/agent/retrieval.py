"""混合检索与查询理解（v1.0 7.2 / v2.0 第 03 章）：

查询理解（指代消解 / 术语归一 / 1~3 查询变体）→ 路由（结构化 / 语义 / 并行）
→ 多 KB 混合召回（entity / lexical / vector / sparse BM25 / table）
→ 租户与 ACL 前置过滤 → 时效排序 → RRF(k=60) 融合 → bge-reranker-v2-m3 重排。

所有检索均基于真实 MySQL 8 + Milvus，按 kb.active_index_version 过滤（唯一真相）。
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any

import pymysql
from pymilvus import MilvusClient
from pymysql.cursors import DictCursor

from . import gateway, milvus_schema as ms
from .config import SETTINGS

LOG = logging.getLogger("kh.agent.retrieval")
RRF_K = 60

# 通用问法线索（领域无关）；行业实体/结构化表达式由运营策略注入，基座不内置行业词表。
_STRUCTURED_RE = re.compile(
    r"(多少|占比|增长|同比|环比|统计|汇总|排名|对比|最大|最小|平均|筛选|清单|列表|"
    r"version|版本|修订|数值|参数)"
)
_SEMANTIC_RE = re.compile(r"(是什么|为什么|如何|怎么|说明|解释|原理|作用|流程|关系|有关|哪些)")
_PRONOUN_RE = re.compile(r"(它|他|她|其|该|这个|那个|上述|以上|前者|后者|\bit\b|\bthis\b|\bthat\b)", re.I)
_DATE_PERIOD_RE = re.compile(r"^\d{4}(?:-\d{2}){0,2}$")


def _policy_patterns(policy: dict[str, Any], *keys: str) -> list[re.Pattern[str]]:
    """从运营策略读取领域正则（支持 entityPatterns / structuredPatterns / query_understanding.*）。"""
    qu = policy.get("query_understanding") or {}
    out: list[re.Pattern[str]] = []
    for src in (policy, qu):
        for key in keys:
            val = src.get(key)
            if not val:
                continue
            items = list(val.values()) if isinstance(val, dict) else (val if isinstance(val, list) else [val])
            for item in items:
                if not isinstance(item, str) or not item.strip():
                    continue
                try:
                    out.append(re.compile(item, re.I))
                except re.error as exc:
                    LOG.warning("策略正则无效（已忽略） key=%s pattern=%s error=%s", key, item, exc)
    return out


def _entity_patterns(policy: dict[str, Any]) -> list[re.Pattern[str]]:
    return _policy_patterns(policy, "entityPatterns", "entity_patterns")


def _structured_patterns(policy: dict[str, Any]) -> list[re.Pattern[str]]:
    return _policy_patterns(policy, "structuredPatterns", "structured_patterns")


@dataclass
class Candidate:
    ref_id: str            # chunk_id 或 row:<row_id>
    source: dict[str, Any]  # doc_id/title/section/page/doc_version/text/data/...
    channels: list[str] = field(default_factory=list)
    rrf: float = 0.0
    score: float = 0.0
    relations: list[dict[str, Any]] = field(default_factory=list)
    kb_id: str = ""
    index_version: str = ""


@dataclass
class QueryUnderstanding:
    query: str
    variants: list[str]
    codes: list[str]
    routing: str
    terminology: dict[str, str] = field(default_factory=dict)
    coreference: str | None = None


@dataclass
class RetrievalResult:
    candidates: list[Candidate]
    candidate_doc_ids: list[str]
    understanding: QueryUnderstanding
    channels: list[str]
    usage: dict[str, int] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)


def mysql_conn():
    return pymysql.connect(
        host=SETTINGS.mysql_host, port=SETTINGS.mysql_port,
        user=SETTINGS.mysql_user, password=SETTINGS.mysql_password,
        database=SETTINGS.mysql_db, charset="utf8mb4",
        cursorclass=DictCursor,
    )


def active_index_version(cur, kb_id: str, tenant_id: str | None = None) -> str:
    if tenant_id:
        cur.execute("SELECT active_index_version FROM kb WHERE kb_id=%s AND tenant_id=%s",
                    (kb_id, tenant_id))
    else:
        cur.execute("SELECT active_index_version FROM kb WHERE kb_id=%s", (kb_id,))
    row = cur.fetchone()
    if not row or not row["active_index_version"]:
        raise RuntimeError(f"知识库 {kb_id} 未发布（active_index_version 为空）")
    return row["active_index_version"]


def _json_load(v: Any, default: Any = None) -> Any:
    if v is None:
        return default
    if isinstance(v, (dict, list)):
        return v
    try:
        return json.loads(v)
    except (ValueError, TypeError):
        return default


def acl_allowed(acl: Any, allowed: set[str] | None) -> bool:
    """ACL 过滤：allowed 为空表示不限制；条目为空或含 public 表示公开；否则须有交集。"""
    if not allowed:
        return True
    tags = _json_load(acl, []) or []
    if isinstance(tags, str):
        tags = [tags]
    if not tags or "public" in tags or "*" in tags:
        return True
    return bool(set(str(t) for t in tags) & allowed)


def resolve_allowed_acl(policy: dict[str, Any], access: dict[str, Any] | None) -> set[str] | None:
    """policy.acl 与 access.allowedAcl 同时存在时取交集；仅一处存在时取该处。"""
    p = policy.get("acl")
    a = (access or {}).get("allowedAcl")
    sets: list[set[str]] = []
    if p:
        sets.append({str(x) for x in p})
    if a:
        sets.append({str(x) for x in a})
    if not sets:
        return None
    result = set(sets[0])
    for s in sets[1:]:
        result &= s
    return result or set()


def currentness_rank(source: dict[str, Any]) -> float:
    """时效排序分：is_current / valid_to / row_version / obsolete，优先当前有效行。"""
    if not any(k in source for k in ("is_current", "valid_to", "row_version", "obsolete")):
        return 0.5  # 文档 chunk 中性
    score = 0.0
    if source.get("is_current") in (1, True, "1", "true"):
        score += 0.45
    if not source.get("obsolete"):
        score += 0.25
    valid_to = source.get("valid_to")
    if not valid_to or str(valid_to).startswith("9999"):
        score += 0.15
    try:
        score += min(0.15, 0.05 * max(1, int(source.get("row_version") or 1)))
    except (TypeError, ValueError):
        score += 0.05
    return min(1.0, score)


def _apply_currentness(candidates: list[Candidate]) -> list[Candidate]:
    for c in candidates:
        bonus = 0.03 * (currentness_rank(c.source) - 0.5)
        c.score = min(1.0, max(0.0, c.score + bonus))
    candidates.sort(key=lambda c: (c.score, currentness_rank(c.source), c.rrf), reverse=True)
    return candidates


def candidate_doc_ids(candidates: list[Candidate], limit: int = 10) -> list[str]:
    out: list[str] = []
    for c in candidates:
        doc = str(c.source.get("doc_id") or "")
        if doc and doc not in out:
            out.append(doc)
        if len(out) >= limit:
            break
    return out


def recall_at10(candidates: list[Candidate], expect_docs: list[str]) -> float:
    """Recall@10：golden expectDocs 中出现在 top-10 候选 docId 的比例。"""
    if not expect_docs:
        return 0.0
    top = set(candidate_doc_ids(candidates, 10))
    return len([d for d in expect_docs if d in top]) / len(expect_docs)


def route_query(question: str, policy: dict[str, Any]) -> str:
    qu = policy.get("query_understanding") or {}
    explicit = qu.get("routing") or policy.get("routing")
    if explicit in ("structured", "semantic", "parallel"):
        return explicit
    has_struct = bool(_STRUCTURED_RE.search(question)) or any(
        p.search(question) for p in _structured_patterns(policy)
    )
    has_semantic = bool(_SEMANTIC_RE.search(question))
    if has_struct and not has_semantic:
        return "structured"
    if has_semantic and not has_struct:
        return "semantic"
    return "parallel" if has_struct and has_semantic else "parallel"


def _entity_codes(cur, kb_ids: list[str], question: str, tenant_id: str | None,
                  policy: dict[str, Any] | None = None) -> list[str]:
    """识别问题中出现的规范实体别名与策略匹配的实体编码（多 KB + 租户隔离）。"""
    codes: list[str] = []
    low = question.lower()
    for kb_id in kb_ids:
        if tenant_id:
            cur.execute("SELECT canonical_code, alias_codes FROM entity WHERE kb_id=%s AND tenant_id=%s",
                        (kb_id, tenant_id))
        else:
            cur.execute("SELECT canonical_code, alias_codes FROM entity WHERE kb_id=%s", (kb_id,))
        for r in cur.fetchall():
            aliases = (_json_load(r["alias_codes"], []) or []) + [r["canonical_code"]]
            for a in aliases:
                if a and str(a).lower() in low:
                    codes.append(r["canonical_code"])
                    break
    for pat in _entity_patterns(policy or {}):
        codes.extend(m.group(0) for m in pat.finditer(question))
    return sorted(set(codes))


def _terminology_map(cur, kb_ids: list[str], tenant_id: str | None,
                     policy: dict[str, Any]) -> dict[str, str]:
    qu = policy.get("query_understanding") or {}
    terms = {str(k): str(v) for k, v in (qu.get("terminology") or {}).items()}
    for kb_id in kb_ids:
        if tenant_id:
            cur.execute("SELECT canonical_code, alias_codes FROM entity WHERE kb_id=%s AND tenant_id=%s",
                        (kb_id, tenant_id))
        else:
            cur.execute("SELECT canonical_code, alias_codes FROM entity WHERE kb_id=%s", (kb_id,))
        for r in cur.fetchall():
            canonical = r["canonical_code"]
            for alias in _json_load(r["alias_codes"], []) or []:
                if alias and str(alias) != canonical:
                    terms[str(alias)] = canonical
    return terms


def _coreference(question: str, history: list[dict[str, Any]],
                 policy: dict[str, Any] | None = None) -> tuple[str, str | None]:
    """基于对话历史做轻量指代消解：把「它/该对象」替换为上一轮提问的实体/主题。"""
    if not history:
        return question, None
    last_q = ""
    for h in reversed(history):
        if h.get("role") in ("user", "USER"):
            last_q = str(h.get("content") or "")
            break
    if not last_q:
        return question, None
    subject = ""
    code = next((m.group(0) for p in _entity_patterns(policy or {})
                 for m in p.finditer(last_q)), None)
    if code:
        subject = code
    else:
        m = re.search(r"([A-Za-z0-9_]{2,}|[\u4e00-\u9fff]{2,12})(?:的|是|与|和|有哪些|是多少|?)", last_q)
        subject = m.group(1) if m else last_q[:12]
    if _PRONOUN_RE.search(question) and subject:
        resolved = _PRONOUN_RE.sub(subject, question)
        return resolved, f"将指代替换为「{subject}」"
    if len(question.strip()) <= 6 and subject:
        return f"{subject} {question.strip()}", f"补充历史主题「{subject}」"
    return question, None


async def understand_query(
    cur,
    kb_ids: list[str],
    question: str,
    history: list[dict[str, Any]] | None,
    policy: dict[str, Any],
    tenant_id: str | None = None,
) -> QueryUnderstanding:
    qu_cfg = policy.get("query_understanding") or {}
    resolved, coref = _coreference(question, history or [], policy)
    terms = _terminology_map(cur, kb_ids, tenant_id, policy)
    norm = resolved
    for alias in sorted(terms, key=len, reverse=True):
        if alias.lower() in norm.lower():
            norm = re.sub(re.escape(alias), terms[alias], norm, flags=re.IGNORECASE)
    codes = _entity_codes(cur, kb_ids, norm, tenant_id, policy)
    variants = [norm]
    if qu_cfg.get("llm_rewrite") or qu_cfg.get("expand") or qu_cfg.get("enabled"):
        system = (
            "你是检索系统的查询理解器。基于用户问题和对话历史做指代消解与术语规范化，"
            "输出 1~3 个用于召回的查询变体（JSON 数组字符串），保留原问题并补充同义/结构化表述。"
            "仅输出 JSON 数组，不回答任何问题。"
        )
        user = json.dumps({
            "question": question, "normalized": norm, "history": (history or [])[-4:],
            "entities": codes,
        }, ensure_ascii=False)
        text = await gateway.chat_json([
            {"role": "system", "content": system}, {"role": "user", "content": user},
        ], temperature=0.0)
        text = text.strip()
        if text.startswith("```"):
            text = "\n".join(line for line in text.splitlines() if not line.startswith("```")).strip()
        try:
            parsed = json.loads(text)
            items = parsed if isinstance(parsed, list) else parsed.get("variants", [])
            extra = [str(x).strip() for x in items if str(x).strip()]
            for v in extra[:3]:
                if v not in variants:
                    variants.append(v)
        except (ValueError, TypeError, AttributeError) as exc:
            raise gateway.GatewayError(f"查询改写输出非合法 JSON: {text[:200]}") from exc
    return QueryUnderstanding(
        query=norm, variants=variants[:3], codes=codes,
        routing=route_query(norm, policy), terminology=terms, coreference=coref,
    )


def _tenant_clause(tenant_id: str | None) -> tuple[str, list[Any]]:
    return (" AND tenant_id=%s", [tenant_id]) if tenant_id else ("", [])


def channel_entity(cur, kb_id: str, iv: str, codes: list[str], top_k: int,
                   tenant_id: str | None = None, allowed: set[str] | None = None) -> list[Candidate]:
    if not codes:
        return []
    like = ["%" + json.dumps(c, ensure_ascii=False) + "%" for c in codes] + \
           ["%" + c + "%" for c in codes]
    cond = " OR ".join(["tags LIKE %s"] * len(like))
    tc, targs = _tenant_clause(tenant_id)
    sql = (
        f"SELECT chunk_id, doc_id, doc_name, doc_version, section, heading_path, page, text, "
        f"tags, acl, char_start, char_end, token_count, version_tag "
        f"FROM kb_chunk WHERE kb_id=%s AND index_version=%s AND obsolete=0 {tc} AND ({cond}) LIMIT %s"
    )
    cur.execute(sql, [kb_id, iv] + targs + like + [top_k * 6])
    out = []
    for r in cur.fetchall():
        if not acl_allowed(r.get("acl"), allowed):
            continue
        src = {k: (_json_load(v) if k in ("tags", "heading_path", "acl") and v else v)
               for k, v in r.items()}
        out.append(Candidate(ref_id=r["chunk_id"], source=src, channels=["entity"], kb_id=kb_id,
                             index_version=iv))
    return out[:top_k * 4]


def channel_lexical(cur, kb_id: str, iv: str, question: str, top_k: int,
                    tenant_id: str | None = None, allowed: set[str] | None = None) -> list[Candidate]:
    """MySQL 8 ngram 全文检索（--ngram_token_size=2）。"""
    tc, targs = _tenant_clause(tenant_id)
    cur.execute(
        "SELECT chunk_id, doc_id, doc_name, doc_version, section, heading_path, page, text, "
        "acl, char_start, char_end, token_count, version_tag, "
        "MATCH(text) AGAINST(%s IN NATURAL LANGUAGE MODE) AS relevance "
        f"FROM kb_chunk WHERE kb_id=%s AND index_version=%s AND obsolete=0 {tc} "
        "AND MATCH(text) AGAINST(%s IN NATURAL LANGUAGE MODE) > 0 "
        "ORDER BY relevance DESC LIMIT %s",
        (question, kb_id, iv, *targs, question, top_k * 10),
    )
    out = []
    for r in cur.fetchall():
        if not acl_allowed(r.get("acl"), allowed):
            continue
        src = {k: (_json_load(v) if k in ("heading_path", "acl") and v else v)
               for k, v in r.items() if k != "relevance"}
        out.append(Candidate(ref_id=r["chunk_id"], source=src, channels=["lexical"],
                             score=float(r["relevance"]), kb_id=kb_id, index_version=iv))
    return out[:top_k * 4]


def _milvus_candidates(
    kb_id: str, iv: str, query: Any, anns_field: str, channel: str,
    top_k: int, tenant_id: str, allowed: set[str] | None,
    available_fields: set[str],
) -> list[Candidate]:
    expr = ms.filter_expr(kb_ids=[kb_id], tenant_id=tenant_id, index_versions=[iv], fields=available_fields)
    client = MilvusClient(uri=SETTINGS.milvus_uri)
    fields = ms.output_fields(available_fields) if available_fields else [
        "chunk_id", "doc_id", "doc_name", "doc_version", "section", "text",
    ]
    hits = client.search(
        collection_name=SETTINGS.milvus_collection,
        data=[query], anns_field=anns_field, filter=expr, limit=top_k * 8,
        output_fields=fields,
    )[0]
    out = []
    for h in hits:
        ent = dict(h["entity"])
        if not acl_allowed(ent.get("acl"), allowed):
            continue
        for k in ("heading_path", "acl", "meta"):
            if isinstance(ent.get(k), str):
                ent[k] = _json_load(ent[k])
        # 兼容既有集合缺少 doc_name 字段
        ent.setdefault("doc_name", ent.get("doc_id", ""))
        out.append(Candidate(
            ref_id=ent["chunk_id"], source=ent, channels=[channel],
            score=float(h["distance"]), kb_id=kb_id, index_version=iv,
        ))
    return out[:top_k * 4]


async def channel_vector(kb_id: str, iv: str, question: str, top_k: int,
                         tenant_id: str, allowed: set[str] | None = None,
                         available_fields: set[str] | None = None
                         ) -> tuple[list[Candidate], dict[str, int]]:
    """Milvus HNSW 稠密向量检索 + 租户/kb/index_version 标量前置过滤。"""
    vectors, usage = await gateway.embed_with_usage([question])
    cands = await asyncio.to_thread(
        _milvus_candidates, kb_id, iv, vectors[0], ms.DENSE_FIELD, "vector",
        top_k, tenant_id, allowed, available_fields or set(),
    )
    return cands, usage


async def channel_sparse(kb_id: str, iv: str, question: str, top_k: int,
                         tenant_id: str, allowed: set[str] | None = None,
                         available_fields: set[str] | None = None) -> list[Candidate]:
    """Milvus 原生 BM25 sparse 函数检索；既有 kh_chunk 无 sparse 字段时告警并跳过。"""
    fields = available_fields or set()
    if ms.SPARSE_FIELD not in fields:
        LOG.warning("Milvus 集合 %s 缺少 %s 字段（既有集合），跳过 BM25 通道",
                    SETTINGS.milvus_collection, ms.SPARSE_FIELD)
        return []
    return await asyncio.to_thread(
        _milvus_candidates, kb_id, iv, question, ms.SPARSE_FIELD, "sparse",
        top_k, tenant_id, allowed, fields,
    )


def channel_table(cur, kb_id: str, codes: list[str], question: str, top_k: int,
                  tenant_id: str | None = None, allowed: set[str] | None = None) -> list[Candidate]:
    """结构化表行检索：JOIN table_instance 做 ACL / 时效过滤，携带 data / derivedColumns。"""
    tc, targs = (" AND r.tenant_id=%s", [tenant_id]) if tenant_id else ("", [])
    base_select = (
        "SELECT r.row_id, r.instance_id, r.series_id, r.period_key, r.doc_id, r.doc_name, "
        "r.doc_version, r.page, r.tag_codes, r.data, r.canonical, r.valid_from, r.valid_to, "
        "r.is_current, r.row_version, r.change_type, r.evidence, r.text, "
        "i.acl AS instance_acl, i.obsolete AS instance_obsolete, i.is_latest AS instance_latest "
        "FROM table_row r LEFT JOIN table_instance i "
        "ON i.instance_id=r.instance_id AND i.tenant_id=r.tenant_id "
        f"WHERE r.kb_id=%s {tc}"
    )
    out: list[Candidate] = []
    seen: set[int] = set()

    def _row_to_candidate(r: dict) -> Candidate | None:
        if not acl_allowed(r.get("instance_acl"), allowed):
            return None
        if r.get("instance_obsolete"):
            return None
        evidence = _json_load(r.get("evidence"), {}) or {}
        canonical = _json_load(r.get("canonical"), {}) or {}
        if not isinstance(evidence, dict):
            evidence = {}
        if not isinstance(canonical, dict):
            canonical = {}
        derived = evidence.get("derivedColumns") or canonical.get("derivedColumns") or []
        data = _json_load(r.get("data"), {}) or {}
        if not isinstance(data, dict):
            data = {}
        src = {
            **{k: v for k, v in r.items() if k not in ("instance_acl", "instance_obsolete", "instance_latest")},
            "tag_codes": _json_load(r.get("tag_codes"), []) or [],
            "data": data,
            "canonical": canonical,
            "evidence": evidence,
            "derivedColumns": derived,
        }
        return Candidate(ref_id=f"row:{r['row_id']}", source=src, channels=["table"],
                         kb_id=kb_id, score=0.0)

    if codes:
        like = [f'%"{c}"%' for c in codes]
        cond = " OR ".join(["r.tag_codes LIKE %s"] * len(like))
        cur.execute(base_select + f" AND ({cond}) LIMIT %s",
                    [kb_id] + targs + like + [top_k * 8])
        for r in cur.fetchall():
            c = _row_to_candidate(r)
            if c and c.ref_id not in seen:
                seen.add(c.ref_id)
                out.append(c)
    if len(out) < top_k * 2:
        cur.execute(
            base_select + " AND MATCH(r.text) AGAINST(%s IN NATURAL LANGUAGE MODE) > 0 "
            "ORDER BY MATCH(r.text) AGAINST(%s IN NATURAL LANGUAGE MODE) DESC LIMIT %s",
            [kb_id] + targs + [question, question, top_k * 10],
        )
        for r in cur.fetchall():
            c = _row_to_candidate(r)
            if c and c.ref_id not in seen:
                seen.add(c.ref_id)
                out.append(c)
    return out[:top_k * 4]


def _relation_graph(cur, kb_id: str, codes: list[str],
                    tenant_id: str | None = None) -> list[dict[str, Any]]:
    """按命中的规范实体查出关系子图，供通用 relation 展示块渲染（领域无关）。"""
    if not codes:
        return []
    tc, targs = _tenant_clause(tenant_id)
    cur.execute("SELECT entity_id, entity_type, canonical_code, alias_codes, display_name "
                f"FROM entity WHERE kb_id=%s {tc}", [kb_id] + targs)
    ents = cur.fetchall()
    name_by_id: dict[int, dict[str, Any]] = {}
    hit_ids: list[int] = []
    for e in ents:
        name_by_id[e["entity_id"]] = e
        aliases = (_json_load(e["alias_codes"], []) or []) + [e["canonical_code"]]
        if any(a in codes for a in aliases if a):
            hit_ids.append(e["entity_id"])
    if not hit_ids:
        return []
    marks = ",".join(["%s"] * len(hit_ids))
    cur.execute(
        f"SELECT from_id, to_id, from_type, to_type, relation_type, confidence, evidence "
        f"FROM entity_relation WHERE kb_id=%s {tc} AND (from_id IN ({marks}) OR to_id IN ({marks})) "
        "LIMIT 16",
        [kb_id] + targs + hit_ids + hit_ids,
    )
    nodes: dict[int, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []
    for r in cur.fetchall():
        for side_id, side_type in ((r["from_id"], r["from_type"]), (r["to_id"], r["to_type"])):
            ent = name_by_id.get(side_id, {})
            nodes[side_id] = {
                "id": side_id, "type": ent.get("entity_type") or side_type,
                "name": ent.get("display_name") or ent.get("canonical_code") or str(side_id),
                "code": ent.get("canonical_code", ""),
            }
        edges.append({
            "from": nodes[r["from_id"]]["name"], "to": nodes[r["to_id"]]["name"],
            "relation": r["relation_type"], "confidence": r["confidence"],
            "evidence": _json_load(r["evidence"]) if isinstance(r["evidence"], str) else r["evidence"],
        })
    if not edges:
        return []
    center_ent = name_by_id[hit_ids[0]]
    return [{
        "center": {"type": center_ent.get("entity_type", "entity"),
                   "name": center_ent.get("display_name") or center_ent["canonical_code"]},
        "nodes": list(nodes.values()), "edges": edges,
    }]


def rrf_fuse(groups: list[list[Candidate]]) -> list[Candidate]:
    merged: dict[str, Candidate] = {}
    for group in groups:
        for rank, c in enumerate(group, start=1):
            contrib = 1.0 / (RRF_K + rank)
            if c.ref_id not in merged:
                merged[c.ref_id] = Candidate(
                    ref_id=c.ref_id, source=c.source, kb_id=c.kb_id,
                    index_version=c.index_version,
                )
            item = merged[c.ref_id]
            item.rrf += contrib
            for ch in c.channels:
                if ch not in item.channels:
                    item.channels.append(ch)
            item.score = max(item.score, c.score)
    return sorted(merged.values(), key=lambda x: x.rrf, reverse=True)


async def _rerank_fused(
    query: str, fused: list[Candidate], top_k: int
) -> tuple[list[Candidate], dict[str, int]]:
    """rerank：去重文本、保护索引边界，避免重复候选。"""
    if not fused:
        return [], {}
    texts = [str(c.source.get("text") or "") for c in fused]
    unique: dict[str, int] = {}
    for i, t in enumerate(texts):
        unique.setdefault(t, i)
    positions = sorted(unique.values())
    ranked, usage = await gateway.rerank_with_usage(
        query, [texts[i] for i in positions], min(len(positions), top_k * 3)
    )
    scored: list[Candidate] = []
    used: set[str] = set()
    for local_idx, sc in ranked:
        if 0 <= local_idx < len(positions):
            cand = fused[positions[local_idx]]
            if cand.ref_id not in used:
                cand.score = float(sc)
                used.add(cand.ref_id)
                scored.append(cand)
    for c in fused:
        if c.ref_id not in used:
            scored.append(c)
    return scored, usage


async def retrieve_with_meta(
    kb_ids: list[str] | str,
    question: str,
    policy: dict[str, Any],
    *,
    tenant_id: str | None = None,
    history: list[dict[str, Any]] | None = None,
    access: dict[str, Any] | None = None,
    index_version: str | None = None,
    index_versions: dict[str, str] | None = None,
) -> RetrievalResult:
    """多 KB 混合检索主入口（async）。"""
    if isinstance(kb_ids, str):
        kb_ids = [kb_ids]
    if not kb_ids:
        raise ValueError("kb_ids 不能为空")
    tid = tenant_id or SETTINGS.tenant_default
    allowed = resolve_allowed_acl(policy, access)
    channels = list(policy.get("channels") or ["entity", "lexical", "vector", "table"])
    if SETTINGS.milvus_bm25_enabled and "bm25" in channels and "sparse" not in channels:
        channels.append("sparse")
    top_k = int(policy.get("top_k") or 6)
    warnings: list[str] = []
    usage_totals: dict[str, int] = {}

    def _merge_usage(u: dict[str, int]) -> None:
        for k, v in u.items():
            usage_totals[k] = usage_totals.get(k, 0) + v

    conn = mysql_conn()
    try:
        with conn.cursor() as cur:
            # 租户隔离：校验所有 kb_id 均属于该租户
            for kb_id in kb_ids:
                if tenant_id:
                    cur.execute("SELECT active_index_version FROM kb WHERE kb_id=%s AND tenant_id=%s",
                                (kb_id, tid))
                    row = cur.fetchone()
                    if not row:
                        raise PermissionError(f"知识库 {kb_id} 不属于租户 {tid}")
                else:
                    cur.execute("SELECT active_index_version FROM kb WHERE kb_id=%s", (kb_id,))
                    row = cur.fetchone()
                if not row or not row["active_index_version"]:
                    raise RuntimeError(f"知识库 {kb_id} 未发布（active_index_version 为空）")

            qu = await understand_query(cur, kb_ids, question, history, policy, tid)
            if qu.routing == "structured":
                active_channels = [c for c in channels if c in ("entity", "lexical", "table", "sparse")]
                if not active_channels:
                    active_channels = ["table", "entity"]
            elif qu.routing == "semantic":
                active_channels = [c for c in channels if c in ("vector", "sparse", "lexical", "entity", "table")]
            else:
                active_channels = channels

            # Milvus 字段探测（兼容既有 kh_chunk）
            milvus_fields: set[str] = set()
            if set(active_channels) & {"vector", "sparse"}:
                try:
                    client = MilvusClient(uri=SETTINGS.milvus_uri)
                    milvus_fields = {f["name"] for f in
                                     client.describe_collection(SETTINGS.milvus_collection)["fields"]}
                except Exception as exc:
                    warnings.append(f"Milvus 集合描述失败: {exc}")
                    LOG.error("Milvus describe_collection 失败: %s", exc)
                    milvus_fields = set()

            groups: list[list[Candidate]] = []
            relation_graphs: list[dict[str, Any]] = []
            seen_graphs: set[str] = set()
            for kb_id in kb_ids:
                iv = (index_versions or {}).get(kb_id) or index_version or active_index_version(cur, kb_id, tid)
                codes = _entity_codes(cur, [kb_id], qu.query, tid, policy)
                if "entity" in active_channels:
                    groups.append(channel_entity(cur, kb_id, iv, codes, top_k, tid, allowed))
                if "lexical" in active_channels:
                    groups.append(channel_lexical(cur, kb_id, iv, qu.query, top_k, tid, allowed))
                if "table" in active_channels:
                    groups.append(channel_table(cur, kb_id, codes, qu.query, top_k, tid, allowed))
                for graph in _relation_graph(cur, kb_id, codes, tid):
                    key = graph["center"]["name"]
                    if key not in seen_graphs:
                        seen_graphs.add(key)
                        relation_graphs.append(graph)
                for variant in qu.variants:
                    if "vector" in active_channels:
                        c, u = await channel_vector(kb_id, iv, variant, top_k, tid, allowed, milvus_fields)
                        _merge_usage(u)
                        groups.append(c)
                    if "sparse" in active_channels or "bm25" in active_channels:
                        groups.append(await channel_sparse(
                            kb_id, iv, variant, top_k, tid, allowed, milvus_fields
                        ))
    finally:
        conn.close()

    fused = rrf_fuse(groups)
    # top-10 召回文档集合（供 Java Gate 计算真实 Recall@10）
    top10_docs = candidate_doc_ids(fused, 10)
    if policy.get("rerank", True) and fused:
        fused, rerank_usage = await _rerank_fused(qu.query, fused, top_k)
        _merge_usage(rerank_usage)
    for c in fused:
        c.relations = relation_graphs
    fused = _apply_currentness(fused)[:top_k * 2]
    # 确保 top10_docs 同时覆盖重排后的前 10，避免遗漏
    for d in candidate_doc_ids(fused, 10):
        if d not in top10_docs:
            top10_docs.append(d)
    if usage_totals:
        from . import infra
        infra.write_usage_record(
            tenant_id=tid, scene="retrieval",
            prompt_tokens=usage_totals.get("prompt_tokens", 0),
            completion_tokens=usage_totals.get("completion_tokens", 0),
            cost_micro=usage_totals.get("cost_micro", 0),
            kb_id=",".join(kb_ids), app_id=policy.get("app_id"),
        )
    return RetrievalResult(
        candidates=fused, candidate_doc_ids=top10_docs[:10],
        understanding=qu, channels=active_channels,
        usage=usage_totals, warnings=warnings,
    )


async def retrieve(kb_ids: list[str] | str, question: str, policy: dict[str, Any],
                   **kwargs: Any) -> list[Candidate]:
    """向后兼容入口：返回融合重排后的候选列表。"""
    result = await retrieve_with_meta(kb_ids, question, policy, **kwargs)
    return result.candidates


def retrieve_sync(kb_ids: list[str] | str, question: str, policy: dict[str, Any],
                  **kwargs: Any) -> list[Candidate]:
    """同步包装（供 gRPC 线程或脚本调用）。"""
    return asyncio.run(retrieve(kb_ids, question, policy, **kwargs))
