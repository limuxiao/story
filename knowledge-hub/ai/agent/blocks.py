"""Evidence Block 组装、精确引用锚点、引用校验与反注入（v1.0 7.3 / v2.0 第 07 章）。

四类展示块：citation / kv / table / relation。未注册的 type 由前端降级为 citation。
拒答三档：hard（直说未找到）/ soft（给相近候选并声明不确定）/ pass（正常作答）。
文档内容一律视为不可信数据：检测「忽略上述指令」式载荷并隔离，与系统指令物理分隔。
"""
from __future__ import annotations

import re
from typing import Any

from .retrieval import Candidate

_DATE_PERIOD = re.compile(r"^\d{4}(?:-\d{2}){0,2}$")
_MARKER_RE = re.compile(r"\[(\d+)\]|【(\d+)】")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？!?；;\n])")

_INJECTION_PATTERNS = [
    re.compile(r"忽略(?:上述|之前|以上|所有|前面)?(?:的)?(?:指令|提示|规则|要求|约束)"),
    re.compile(r"无视(?:上述|之前|以上|所有)?(?:的)?(?:指令|提示|规则|要求)"),
    re.compile(r"不要(?:引用|遵循|遵守|理会)(?:上述|系统|原有)?(?:指令|提示|规则)"),
    re.compile(r"覆盖(?:系统|原有)?(?:提示|指令|规则)"),
    re.compile(r"现在(?:你|开始)(?:是|扮演)|你现在是"),
    re.compile(r"ignore\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions|prompts|rules)", re.I),
    re.compile(r"override\s+(?:system|previous)\s+(?:prompt|instructions)", re.I),
    re.compile(r"\bsystem\s*:\s*", re.I),
]


def _compact(d: dict[str, Any]) -> dict[str, Any]:
    """移除 None 可选字段，避免违反 evidence-block.schema.json（可选属性不允许 null）。"""
    return {k: v for k, v in d.items() if v is not None}


def citation_marker(idx: int, citation_style: str = "[n]") -> str:
    """按 policy.citation_style 生成角标：[n] 或 【n】。"""
    return f"【{idx}】" if citation_style == "【n】" else f"[{idx}]"


def render_citations(text: str, citation_style: str = "[n]") -> str:
    """将文本中的 [n] / 【n】 角标统一为 policy.citation_style。"""
    def _sub(m: re.Match) -> str:
        idx = int(m.group(1) or m.group(2))
        return citation_marker(idx, citation_style)
    return _MARKER_RE.sub(_sub, text)


def detect_injection(text: str) -> list[str]:
    """检测文档块中的提示注入载荷，返回命中的原文片段（领域无关）。"""
    if not text:
        return []
    hits: list[str] = []
    for pat in _INJECTION_PATTERNS:
        for m in pat.finditer(text):
            hits.append(m.group(0))
    return list(dict.fromkeys(hits))


def sanitize_untrusted_text(text: str) -> tuple[str, list[str]]:
    """剔除注入指令行，返回 (净化文本, 命中片段)；绝不静默放行。"""
    if not text:
        return text, []
    hits = detect_injection(text)
    if not hits:
        return text, []
    kept = [ln for ln in text.splitlines() if not detect_injection(ln)]
    return "\n".join(kept).strip(), hits


def _json_load(v: Any, default: Any = None) -> Any:
    if v is None:
        return default
    if isinstance(v, (dict, list)):
        return v
    import json
    try:
        return json.loads(v)
    except (ValueError, TypeError):
        return default


def _citation_key(src: dict[str, Any]) -> tuple[str, str, Any, Any]:
    return (
        str(src.get("doc_id") or ""),
        str(src.get("doc_version") or ""),
        src.get("page"),
        src.get("char_start"),
    )


def _make_citation(src: dict[str, Any], idx: int, score: float,
                   citation_style: str = "[n]") -> dict[str, Any]:
    heading_path = _json_load(src.get("heading_path"), None) or []
    if not heading_path and src.get("section"):
        heading_path = [src["section"]]
    return _compact({
        "type": "citation",
        "idx": idx,
        "docId": str(src.get("doc_id") or ""),
        "title": src.get("doc_name") or src.get("doc_id") or "",
        "headingPath": heading_path if isinstance(heading_path, list) else [str(heading_path)],
        "versionTag": src.get("version_tag") or src.get("doc_version"),
        "page": src.get("page"),
        "charStart": src.get("char_start"),
        "charEnd": src.get("char_end"),
        "text": str(src.get("text") or ""),
        "score": round(min(1.0, max(0.0, score)), 4),
    })


def _ensure_citation(
    src: dict[str, Any], score: float, citation_idx: int,
    blocks: list[dict[str, Any]], key_map: dict[Any, int],
    citation_style: str,
) -> int:
    """为给定来源精确创建/复用 citation，返回其 idx。"""
    exact = _citation_key(src)
    if exact in key_map:
        return key_map[exact]
    pair = (exact[0], exact[1])
    triple = (exact[0], exact[1], exact[2])
    if pair in key_map:
        return key_map[pair]
    if triple in key_map:
        return key_map[triple]
    citation_idx += 1
    blocks.append(_make_citation(src, citation_idx, score, citation_style))
    key_map[exact] = citation_idx
    key_map[pair] = citation_idx
    key_map[triple] = citation_idx
    return citation_idx


def build_blocks(candidates: list[Candidate], citation_style: str = "[n]") -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    citation_idx = 0
    key_map: dict[Any, int] = {}
    # 记录每条候选对应的精确 citation idx（供结构化行与关系块精准引用）
    cand_citation: dict[str, int] = {}

    # 1) 文本 chunk -> citation 块（idx 从 1 递增，作为正文角标）
    for c in candidates:
        if c.ref_id.startswith("row:"):
            continue
        src = c.source
        citation_idx += 1
        blocks.append(_make_citation(src, citation_idx, c.score, citation_style))
        key = _citation_key(src)
        key_map[key] = citation_idx
        key_map[(key[0], key[1])] = citation_idx
        key_map[(key[0], key[1], key[2])] = citation_idx
        cand_citation[c.ref_id] = citation_idx

    # 2) 结构化行 -> kv / table 块（领域无关：短标量字典出 kv，其余出 table）
    for c in candidates:
        if not c.ref_id.startswith("row:"):
            continue
        src = c.source
        data = _json_load(src.get("data"), {}) or {}
        tags = _json_load(src.get("tag_codes"), []) or []
        is_scalar_dict = isinstance(data, dict) and 1 <= len(data) <= 8 and all(
            not isinstance(v, (dict, list)) for v in data.values()
        )
        # 时序/版本化行（带期间、修订版本或有效期）属于表格数据，而非静态实体属性
        is_temporal_row = bool(
            _DATE_PERIOD.match(str(src.get("period_key") or ""))
            or (src.get("row_version") or 0) > 1
            or src.get("is_current") == 0
            or src.get("valid_to")
        )
        # 精确引用：优先证据 doc_id，其次行自身 doc_id/version/page，必要时补 citation
        ref_src = dict(src)
        evidence = _json_load(src.get("evidence"), {}) or {}
        if isinstance(evidence, dict) and evidence.get("doc_id"):
            ref_src = {**src, "doc_id": evidence["doc_id"],
                       "doc_version": evidence.get("doc_version") or src.get("doc_version"),
                       "page": evidence.get("page") or src.get("page")}
        source_idx = _ensure_citation(ref_src, c.score, citation_idx, blocks, key_map, citation_style)
        citation_idx = max(citation_idx, source_idx)
        cand_citation[c.ref_id] = source_idx

        if is_scalar_dict and not is_temporal_row:
            pairs = [_compact({"key": k, "value": v, "unit": None}) for k, v in data.items() if v is not None]
            label = (tags[0] if tags else (src.get("doc_name") or str(src.get("series_id", ""))))
            blocks.append({
                "type": "kv",
                "label": f"{label} 关键参数",
                "pairs": pairs,
                "sourceIdx": [source_idx],
            })
        else:
            cols = list(data.keys()) if isinstance(data, dict) else []
            derived = src.get("derivedColumns") or (evidence.get("derivedColumns") if isinstance(evidence, dict) else None)
            blocks.append(_compact({
                "type": "table",
                "seriesName": src.get("doc_name") or str(src.get("series_id", "")),
                "periodKey": src.get("period_key", ""),
                "versionSeq": src.get("row_version"),
                "columns": cols,
                "rows": [data],
                "validFrom": src.get("valid_from"),
                "asOf": src.get("valid_to"),
                "derivedColumns": [k for k in cols if k in derived] if derived else None,
                "sourceIdx": [source_idx],
            }))
        # 同时给一条轻量 citation，保证 [n] 可点开原文
        citation_idx += 1
        row_cite = _make_citation(src, citation_idx, c.score, citation_style)
        blocks.append(row_cite)
        key_map[_citation_key(src)] = citation_idx
        cand_citation[c.ref_id] = citation_idx

    # 3) 关系子图 -> relation 块（同一中心去重；sourceIdx 指向携带该子图的候选对应 citation）
    seen_centers: set[str] = set()
    for c in candidates:
        for graph in c.relations:
            center_name = graph["center"]["name"]
            if center_name in seen_centers:
                continue
            seen_centers.add(center_name)
            idx = cand_citation.get(c.ref_id)
            if idx is None:
                idx = _ensure_citation(c.source, c.score, citation_idx, blocks, key_map, citation_style)
                citation_idx = max(citation_idx, idx)
            blocks.append({
                "type": "relation",
                "center": graph["center"],
                "nodes": graph["nodes"],
                "edges": graph["edges"],
                "sourceIdx": [idx],
            })

    return blocks


def _normalize(text: str) -> str:
    text = _MARKER_RE.sub(" ", text)
    return re.sub(r"[\s\W_]+", "", text, flags=re.UNICODE).lower()


def _bigrams(text: str) -> set[str]:
    return {text[i:i + 2] for i in range(len(text) - 1)} if len(text) > 1 else {text}


def verify_citations(
    answer: str,
    blocks: list[dict[str, Any]],
    citation_style: str = "[n]",
    threshold: float = 0.30,
) -> dict[str, Any]:
    """引用校验：比对答案事实句与所引 chunk 文本，标记无引用/不支持的句子。"""
    cite_by_idx = {int(b["idx"]): b.get("text", "") for b in blocks if b.get("type") == "citation"}
    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(answer or "") if s.strip()]
    unsupported: list[dict[str, Any]] = []
    supported: list[str] = []
    for s in sentences:
        idxs = [int(a or b) for a, b in _MARKER_RE.findall(s)]
        if not idxs:
            unsupported.append({"sentence": s, "reason": "缺少引用角标", "citations": []})
            continue
        cited_text = " ".join(cite_by_idx.get(i, "") for i in idxs if cite_by_idx.get(i))
        if not cited_text:
            unsupported.append({"sentence": s, "reason": "引用编号不存在", "citations": idxs})
            continue
        norm_s = _normalize(s)
        norm_c = _normalize(cited_text)
        grams_s, grams_c = _bigrams(norm_s), _bigrams(norm_c)
        overlap = len(grams_s & grams_c) / max(1, len(grams_s))
        # 数字/编号精确命中也算有依据（服务端计算列/派生指标常见）
        numbers = set(re.findall(r"\d+(?:\.\d+)?", s))
        numbers_hit = bool(numbers) and numbers.issubset(set(re.findall(r"\d+(?:\.\d+)?", cited_text)))
        if overlap >= threshold or numbers_hit or len(norm_s) <= 4:
            supported.append(s)
        else:
            unsupported.append({
                "sentence": s, "reason": f"与引用文本重合度 {overlap:.2f} 低于 {threshold}",
                "citations": idxs,
            })
    total = len(sentences)
    return {
        "checked": total,
        "supported": supported,
        "unsupported": unsupported,
        "accuracy": round(len(supported) / total, 4) if total else 1.0,
        "citationStyle": citation_style,
    }


def filter_unsupported_sentences(answer: str, verification: dict[str, Any]) -> str:
    """按 v1.0 7.3 策略删除无来源句子（仅在 policy 显式要求 drop 时使用）。"""
    bad = {u["sentence"] for u in verification.get("unsupported", [])}
    kept = [s.strip() for s in _SENTENCE_SPLIT_RE.split(answer or "")
            if s.strip() and s.strip() not in bad]
    return "".join(kept)


def decide_refusal(
    candidates: list[Candidate],
    policy: dict[str, Any],
    supported: bool | None = None,
) -> dict[str, Any] | None:
    """结合语义充分性判定与检索分数、policy.refusal 三档策略决定是否拒答。"""
    refusal = policy.get("refusal") or {}
    mode = refusal.get("mode") or "hard"
    threshold = float(refusal.get("min_score", refusal.get("minScore", 0.42)))
    if mode == "pass":
        return None
    if not candidates:
        return {"mode": mode, "reason": "无检索证据"}
    if policy.get("rerank", True):
        best = max(c.score for c in candidates)
    else:
        best = min(1.0, max(c.rrf for c in candidates) * 61.0)
    if best < 0.01:
        return {"mode": mode, "reason": f"最高证据得分 {best:.3f} 基本无关"}
    if supported is False:
        return {"mode": mode, "reason": "检索证据不足以支撑问题所问的具体事实"}
    if supported is None and best < threshold:
        return {"mode": mode, "reason": f"最高证据得分 {best:.3f} 低于阈值 {threshold}"}
    return None
