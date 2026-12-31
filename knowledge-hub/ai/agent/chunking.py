"""KB 级切分策略（v1.0 7.1，7 种策略全部实现）。

策略与默认参数：
  heading_hierarchical  标题层级 + 面包屑，max_tokens=500, overlap=60
  clause                按「第 X 条」边界切，条款不可截断（超长再按款切）
  semantic              句子级 embedding 相似度阈值 0.75 聚合
  table_whole           表格整块不切，超长按行组切并复制表头
  qa_pair               一问一答为一个 chunk
  parent_child          child 128 token 检索、parent 800 token 补上下文
  fixed                 兜底 512 token / overlap 64

所有 chunk 均携带 heading_path、char_start / char_end（原文偏移）、token_count。
配置来自 policy["chunking"]（或模板 policy_json["chunking"]）。
"""
from __future__ import annotations

import asyncio
import json
import math
import re
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from . import gateway

STRATEGIES = (
    "heading_hierarchical", "clause", "semantic", "table_whole",
    "qa_pair", "parent_child", "fixed",
)

DEFAULTS: dict[str, dict[str, Any]] = {
    "heading_hierarchical": {"max_tokens": 500, "overlap": 60, "keep_heading_path": True},
    "clause": {"max_tokens": 800, "overlap": 0, "keep_heading_path": True},
    "semantic": {"max_tokens": 500, "overlap": 0, "threshold": 0.75, "keep_heading_path": True},
    "table_whole": {"max_tokens": 500, "overlap": 0, "max_rows_per_chunk": 40, "keep_heading_path": True},
    "qa_pair": {"max_tokens": 500, "overlap": 0, "keep_heading_path": True},
    "parent_child": {"max_tokens": 800, "child_max_tokens": 128, "overlap": 16, "keep_heading_path": True},
    "fixed": {"max_tokens": 512, "overlap": 64, "keep_heading_path": False},
}

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_CLAUSE_RE = re.compile(r"(?=第[一二三四五六七八九十百零〇\d]+[条章节款])")
_SUBCLAUSE_RE = re.compile(r"(?=(?:（[一二三四五六七八九十\d]+）|\([一二三四五六七八九十\d]+\)))")
_SENTENCE_RE = re.compile(r"[^。！？!?；;\n]+[。！？!?；;]?")
_FRONT_MATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n", re.DOTALL)


@dataclass
class Chunk:
    chunk_id: str
    text: str
    char_start: int
    char_end: int
    token_count: int
    heading_path: list[str] = field(default_factory=list)
    strategy: str = "fixed"
    meta: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "chunk_id": self.chunk_id, "text": self.text,
            "char_start": self.char_start, "char_end": self.char_end,
            "token_count": self.token_count, "heading_path": self.heading_path,
            "strategy": self.strategy, "meta": self.meta,
        }


def estimate_tokens(text: str) -> int:
    """领域无关 token 估算：CJK 单字≈1 token，ASCII 按 4 字符≈1 token。"""
    if not text:
        return 0
    cjk = len(re.findall(r"[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]", text))
    other = re.sub(r"[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]", " ", text)
    words = [w for w in re.split(r"[\s\W_]+", other) if w]
    return cjk + sum(max(1, math.ceil(len(w) / 4)) for w in words)


def _cfg(policy: dict[str, Any] | None) -> tuple[str, dict[str, Any]]:
    cfg = (policy or {}).get("chunking") or {}
    if isinstance(cfg, str):
        cfg = {"strategy": cfg}
    strategy = str(cfg.get("strategy") or (policy or {}).get("strategy") or "heading_hierarchical")
    if strategy not in STRATEGIES:
        raise ValueError(f"未知切分策略 {strategy!r}，支持: {', '.join(STRATEGIES)}")
    opts = dict(DEFAULTS[strategy])
    opts.update({k: v for k, v in cfg.items() if k != "strategy"})
    return strategy, opts


def _line_offsets(text: str) -> list[tuple[int, int]]:
    """返回每行 (start, end) 绝对偏移（不含换行符）。"""
    out: list[tuple[int, int]] = []
    start = 0
    for line in text.splitlines(keepends=True):
        body = line.rstrip("\r\n")
        out.append((start, start + len(body)))
        start += len(line)
    return out


def _parse_headings(text: str) -> list[dict[str, Any]]:
    headings: list[dict[str, Any]] = []
    for start, end in _line_offsets(text):
        m = _HEADING_RE.match(text[start:end])
        if m:
            headings.append({
                "level": len(m.group(1)), "title": m.group(2).strip(),
                "start": start, "end": end,
            })
    return headings


def _heading_path_at(pos: int, headings: list[dict[str, Any]]) -> list[str]:
    stack: list[dict[str, Any]] = []
    for h in headings:
        if h["start"] > pos:
            break
        while stack and stack[-1]["level"] >= h["level"]:
            stack.pop()
        stack.append(h)
    return [h["title"] for h in stack]


def _breadcrumb(path: list[str], opts: dict[str, Any]) -> str:
    if not opts.get("keep_heading_path", True) or not path:
        return ""
    return " > ".join(path) + "\n"


def _make_chunks(
    spans: list[tuple[int, int, list[str], str]],
    text: str,
    strategy: str,
    opts: dict[str, Any],
    doc_id: str,
    prefix: str,
    meta: dict[str, Any] | None = None,
) -> list[Chunk]:
    """spans: [(char_start, char_end, heading_path, extra_meta_tag)]"""
    out: list[Chunk] = []
    for idx, (start, end, path, tag) in enumerate(spans, start=1):
        body = text[start:end].strip()
        if not body:
            continue
        payload = _breadcrumb(path, opts) + body
        cid = f"{prefix}:{strategy}:{idx}" if prefix else f"{strategy}:{idx}"
        out.append(Chunk(
            chunk_id=cid, text=payload,
            char_start=start, char_end=end,
            token_count=estimate_tokens(payload),
            heading_path=list(path), strategy=strategy,
            meta={**(meta or {}), "doc_id": doc_id, "tag": tag},
        ))
    return out


def _scan_tokens(text: str, pos: int, max_tokens: int) -> int:
    """从 pos 起扫描至累计 max_tokens 个字符位置（CJK 1 token，ASCII 词 4 字符 1 token）。"""
    tokens = 0
    cur = pos
    n = len(text)
    word_len = 0
    while cur < n and tokens < max_tokens:
        ch = text[cur]
        if _is_cjk(ch):
            tokens += 1
            word_len = 0
        elif ch.isspace():
            word_len = 0
        elif ch.isalnum():
            if word_len == 0:
                tokens += 1
            elif word_len % 4 == 0:
                tokens += 1
            word_len += 1
        else:
            tokens += 1
            word_len = 0
        cur += 1
    return cur


def _token_windows(text: str, start: int, max_tokens: int, overlap: int) -> list[tuple[int, int]]:
    """按 token 预算扫描出 (abs_start, abs_end) 窗口，支持 token 级 overlap。"""
    max_tokens = max(1, int(max_tokens))
    overlap = max(0, min(int(overlap), max_tokens - 1))
    spans: list[tuple[int, int]] = []
    pos = 0
    n = len(text)
    while pos < n:
        end = _scan_tokens(text, pos, max_tokens)
        while end < n and text[end] not in " \t\r\n，。；、,.!?;:":
            end += 1
        if end == pos:
            end = pos + 1
        spans.append((start + pos, start + end))
        if end >= n:
            break
        back = 0
        back_tokens = 0
        while pos + back < end and back_tokens < overlap:
            ch = text[end - 1 - back]
            back_tokens += 1 if _is_cjk(ch) or not ch.isalnum() else 0
            back += 1
        pos = max(pos + 1, end - back)
    return spans


def _is_cjk(ch: str) -> bool:
    return "\u3400" <= ch <= "\u9fff" or "\uf900" <= ch <= "\ufaff"


def _split_paragraph_spans(text: str, start: int, end: int) -> list[tuple[int, int]]:
    """按空行切分段落，返回绝对偏移。"""
    out: list[tuple[int, int]] = []
    pos = start
    for m in re.finditer(r"\n\s*\n", text[start:end]):
        piece = text[pos:start + m.start()]
        if piece.strip():
            out.append((pos, start + m.start()))
        pos = start + m.end()
    tail = text[pos:end]
    if tail.strip():
        out.append((pos, end))
    return out or [(start, end)]


def _pack_paragraphs(
    text: str, start: int, end: int, max_tokens: int, overlap: int
) -> list[tuple[int, int]]:
    """优先按整段聚合，超长段落再滑窗；overlap 通过借用前一段尾部实现。"""
    paragraphs = _split_paragraph_spans(text, start, end)
    packed: list[tuple[int, int]] = []
    cur_start = paragraphs[0][0]
    cur_end = paragraphs[0][1]
    for p_start, p_end in paragraphs[1:]:
        candidate_start = cur_start
        if packed:
            # 从上一个窗口尾部借 overlap 个 token 的文本作为重叠
            prev_text = text[cur_start:cur_end]
            back_chars = max(0, int(overlap))
            candidate_start = max(cur_start, cur_end - min(back_chars, len(prev_text)))
        if estimate_tokens(text[candidate_start:p_end]) <= max_tokens:
            cur_start, cur_end = candidate_start, p_end
        else:
            packed.append((cur_start, cur_end))
            cur_start, cur_end = p_start, p_end
    packed.append((cur_start, cur_end))
    # 若聚合后的窗口仍超长（单段过长），滑窗切分
    final: list[tuple[int, int]] = []
    for s, e in packed:
        if estimate_tokens(text[s:e]) > max_tokens:
            final.extend(_token_windows(text[s:e], s, max_tokens, overlap))
        else:
            final.append((s, e))
    return final


def _heading_hierarchical(text: str, opts: dict[str, Any], doc_id: str, prefix: str) -> list[Chunk]:
    headings = _parse_headings(text)
    max_tokens = int(opts["max_tokens"])
    overlap = int(opts["overlap"])
    # 每个标题起始一段，直到下一个标题（或文末）
    sections: list[tuple[int, int, list[str]]] = []
    for i, h in enumerate(headings):
        body_start = h["end"] + 1
        body_end = headings[i + 1]["start"] if i + 1 < len(headings) else len(text)
        path = _heading_path_at(h["start"], headings)
        sections.append((body_start, body_end, path))
    if not headings:
        sections.append((0, len(text), []))
    spans: list[tuple[int, int, list[str], str]] = []
    for s, e, path in sections:
        for w_start, w_end in _pack_paragraphs(text, s, e, max_tokens, overlap):
            spans.append((w_start, w_end, path, "section"))
    return _make_chunks(spans, text, "heading_hierarchical", opts, doc_id, prefix)


def _clause(text: str, opts: dict[str, Any], doc_id: str, prefix: str) -> list[Chunk]:
    headings = _parse_headings(text)
    max_tokens = int(opts["max_tokens"])
    spans: list[tuple[int, int, list[str], str]] = []
    # 条款边界切分，保留绝对偏移
    cuts = [m.start() for m in _CLAUSE_RE.finditer(text)]
    if 0 not in cuts:
        cuts = [0] + cuts
    for i, start in enumerate(cuts):
        end = cuts[i + 1] if i + 1 < len(cuts) else len(text)
        clause_text = text[start:end]
        if not clause_text.strip():
            continue
        path = _heading_path_at(start, headings)
        header = clause_text.splitlines()[0][:60] if clause_text.strip() else ""
        # 条款不可截断：若超过 max_tokens，仅按「款」或段落再切，并复制条款号
        if estimate_tokens(clause_text) > max_tokens:
            subcuts = [start] + [start + m.start() for m in _SUBCLAUSE_RE.finditer(clause_text)]
            for j, sub_start in enumerate(subcuts):
                sub_end = subcuts[j + 1] if j + 1 < len(subcuts) else end
                piece = text[sub_start:sub_end]
                if not piece.strip():
                    continue
                span_text = (header + "\n" + piece) if sub_start != start else piece
                if estimate_tokens(span_text) > max_tokens * 2:
                    for w_s, w_e in _token_windows(text[sub_start:sub_end], sub_start, max_tokens, 0):
                        spans.append((w_s, w_e, path, "clause_window"))
                else:
                    spans.append((sub_start, sub_end, path, "clause_part"))
        else:
            spans.append((start, end, path, "clause"))
    return _make_chunks(spans, text, "clause", opts, doc_id, prefix)


def _table_whole(text: str, opts: dict[str, Any], doc_id: str, prefix: str) -> list[Chunk]:
    headings = _parse_headings(text)
    max_tokens = int(opts["max_tokens"])
    max_rows = int(opts.get("max_rows_per_chunk", 40))
    lines = _line_offsets(text)
    spans: list[tuple[int, int, list[str], str]] = []
    i = 0
    while i < len(lines):
        s, e = lines[i]
        if text[s:e].lstrip().startswith("|"):
            t_start = s
            table_lines: list[tuple[int, int]] = []
            while i < len(lines) and text[lines[i][0]:lines[i][1]].lstrip().startswith("|"):
                table_lines.append(lines[i])
                i += 1
            t_end = table_lines[-1][1]
            path = _heading_path_at(t_start, headings)
            header_rows = [ln for ln in table_lines[:2]
                           if not re.fullmatch(r"[\s|:-]+", text[ln[0]:ln[1]])]
            body_rows = table_lines[len(header_rows):]
            header_text = "\n".join(text[a:b] for a, b in header_rows)
            group: list[tuple[int, int]] = []
            for row in body_rows:
                candidate = header_text + "\n" + "\n".join(
                    text[a:b] for a, b in (group + [row])
                )
                if group and (estimate_tokens(candidate) > max_tokens or len(group) >= max_rows):
                    spans.append((t_start, group[-1][1], path, "table_part"))
                    group = [row]
                else:
                    group.append(row)
            spans.append((t_start, (group[-1] if group else table_lines[-1])[1], path, "table"))
        else:
            seg_start = s
            while i < len(lines) and not text[lines[i][0]:lines[i][1]].lstrip().startswith("|"):
                i += 1
            seg_end = lines[i - 1][1]
            path = _heading_path_at(seg_start, headings)
            for w_s, w_e in _pack_paragraphs(text, seg_start, seg_end, max_tokens, int(opts["overlap"])):
                spans.append((w_s, w_e, path, "text"))
    return _make_chunks(spans, text, "table_whole", opts, doc_id, prefix)


def _qa_pair(text: str, opts: dict[str, Any], doc_id: str, prefix: str) -> list[Chunk]:
    headings = _parse_headings(text)
    pairs: list[tuple[int, int, str, str]] = []
    # 形态 1：JSON 数组 [{"question":..., "answer":...}]
    stripped = text.strip()
    if stripped.startswith("["):
        try:
            arr = json.loads(stripped)
            if isinstance(arr, list) and arr and all(
                isinstance(x, dict) and ("question" in x or "q" in x) for x in arr
            ):
                offset = text.find(stripped)
                for item in arr:
                    q = str(item.get("question") or item.get("q") or "")
                    a = str(item.get("answer") or item.get("a") or "")
                    pairs.append((offset, offset + len(stripped), q, a))
        except (ValueError, TypeError):
            pass
    if not pairs:
        q_re = re.compile(r"(?:^|\n)\s*(?:Q|问|问题)\s*[:：]\s*(.+)")
        a_re = re.compile(r"(?:^|\n)\s*(?:A|答|答案)\s*[:：]\s*((?:(?!\n\s*(?:Q|问|问题)\s*[:：]).)*)", re.DOTALL)
        q_matches = list(q_re.finditer(text))
        for qi, qm in enumerate(q_matches):
            q_start = qm.start(1)
            q_end = qm.end(1)
            a_start_limit = q_matches[qi + 1].start() if qi + 1 < len(q_matches) else len(text)
            am = a_re.search(text, qm.end(), a_start_limit)
            if not am:
                continue
            pairs.append((q_start, am.end(1), qm.group(1).strip(), am.group(1).strip()))
    out: list[Chunk] = []
    for idx, (start, end, q, a) in enumerate(pairs, start=1):
        payload = f"问：{q}\n答：{a}"
        path = _heading_path_at(start, headings)
        out.append(Chunk(
            chunk_id=f"{prefix}:qa_pair:{idx}" if prefix else f"qa_pair:{idx}",
            text=_breadcrumb(path, opts) + payload,
            char_start=start, char_end=end,
            token_count=estimate_tokens(payload),
            heading_path=path, strategy="qa_pair",
            meta={"question": q, "answer": a, "doc_id": doc_id, "tag": "qa_pair"},
        ))
    return out


def _parent_child(text: str, opts: dict[str, Any], doc_id: str, prefix: str) -> list[Chunk]:
    headings = _parse_headings(text)
    parent_size = int(opts["max_tokens"])
    child_size = int(opts["child_max_tokens"])
    overlap = int(opts["overlap"])
    parents = _heading_hierarchical(text, {**opts, "max_tokens": parent_size, "overlap": overlap}, doc_id, prefix)
    out: list[Chunk] = []
    for p_idx, parent in enumerate(parents, start=1):
        parent_id = f"{prefix}:parent:{p_idx}" if prefix else f"parent:{p_idx}"
        parent.meta = {**parent.meta, "chunk_id": parent_id, "role": "parent"}
        parent.chunk_id = parent_id
        out.append(parent)
        body = text[parent.char_start:parent.char_end]
        for c_idx, (s, e) in enumerate(_token_windows(body, parent.char_start, child_size, overlap), start=1):
            child_body = text[s:e].strip()
            if not child_body:
                continue
            payload = _breadcrumb(parent.heading_path, opts) + child_body
            out.append(Chunk(
                chunk_id=f"{parent_id}:child:{c_idx}",
                text=payload, char_start=s, char_end=e,
                token_count=estimate_tokens(payload),
                heading_path=list(parent.heading_path), strategy="parent_child",
                meta={"parent_id": parent_id, "role": "child", "doc_id": doc_id, "tag": "child"},
            ))
    return out


def _fixed(text: str, opts: dict[str, Any], doc_id: str, prefix: str) -> list[Chunk]:
    spans = [(s, e, [], "fixed") for s, e in
             _token_windows(text, 0, int(opts["max_tokens"]), int(opts["overlap"]))]
    return _make_chunks(spans, text, "fixed", opts, doc_id, prefix)


def _cosine(a: list[float], b: list[float]) -> float:
    import numpy as np
    va, vb = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    denom = float(np.linalg.norm(va) * np.linalg.norm(vb))
    return float(np.dot(va, vb) / denom) if denom else 0.0


async def _semantic(
    text: str,
    opts: dict[str, Any],
    doc_id: str,
    prefix: str,
    embed_fn: Callable[[list[str]], Awaitable[list[list[float]]]] | None,
) -> list[Chunk]:
    threshold = float(opts.get("threshold", 0.75))
    max_tokens = int(opts["max_tokens"])
    headings = _parse_headings(text)
    sentences = [(m.start(), m.end()) for m in _SENTENCE_RE.finditer(text) if m.group().strip()]
    if not sentences:
        return []
    embed = embed_fn or (lambda xs: gateway.embed(xs))
    vecs = await embed([text[s:e] for s, e in sentences])
    if len(vecs) != len(sentences):
        raise ValueError("semantic 切分 embedding 返回条数与句子数不一致")
    groups: list[list[int]] = []
    for i in range(len(sentences)):
        if not groups:
            groups.append([i])
            continue
        last = groups[-1]
        sim = _cosine(vecs[i], vecs[last[-1]])
        candidate_tokens = estimate_tokens(text[sentences[last[0]][0]:sentences[i][1]])
        if sim >= threshold and candidate_tokens <= max_tokens:
            last.append(i)
        else:
            groups.append([i])
    spans: list[tuple[int, int, list[str], str]] = []
    for g in groups:
        s, e = sentences[g[0]][0], sentences[g[-1]][1]
        if estimate_tokens(text[s:e]) > max_tokens:
            for w_s, w_e in _token_windows(text[s:e], s, max_tokens, int(opts["overlap"])):
                spans.append((w_s, w_e, _heading_path_at(w_s, headings), "semantic"))
        else:
            spans.append((s, e, _heading_path_at(s, headings), "semantic"))
    chunks = _make_chunks(spans, text, "semantic", opts, doc_id, prefix)
    if chunks:
        chunks[0].meta["threshold"] = threshold
    return chunks


async def chunk_text(
    markdown: str,
    policy: dict[str, Any] | None = None,
    *,
    doc_id: str = "",
    chunk_id_prefix: str = "",
    embed_fn: Callable[[list[str]], Awaitable[list[list[float]]]] | None = None,
) -> list[Chunk]:
    """按 policy['chunking'] 异步切分 Markdown，返回带完整定位元数据的 Chunk 列表。"""
    strategy, opts = _cfg(policy)
    # 移除 YAML frontmatter 但不破坏后续偏移
    fm = _FRONT_MATTER_RE.match(markdown)
    text = markdown[fm.end():] if fm else markdown
    offset_delta = fm.end() if fm else 0

    async def _run() -> list[Chunk]:
        if strategy == "heading_hierarchical":
            return _heading_hierarchical(text, opts, doc_id, chunk_id_prefix)
        if strategy == "clause":
            return _clause(text, opts, doc_id, chunk_id_prefix)
        if strategy == "semantic":
            return await _semantic(text, opts, doc_id, chunk_id_prefix, embed_fn)
        if strategy == "table_whole":
            return _table_whole(text, opts, doc_id, chunk_id_prefix)
        if strategy == "qa_pair":
            return _qa_pair(text, opts, doc_id, chunk_id_prefix)
        if strategy == "parent_child":
            return _parent_child(text, opts, doc_id, chunk_id_prefix)
        return _fixed(text, opts, doc_id, chunk_id_prefix)

    chunks = await _run()
    if offset_delta:
        for c in chunks:
            c.char_start += offset_delta
            c.char_end += offset_delta
    return chunks


def chunk_markdown(
    markdown: str,
    policy: dict[str, Any] | None = None,
    *,
    doc_id: str = "",
    chunk_id_prefix: str = "",
) -> list[Chunk]:
    """同步入口：semantic 策略需调用真实 embedding，请用 await chunk_text()。"""
    strategy, _ = _cfg(policy)
    if strategy == "semantic":
        raise RuntimeError("semantic 切分需要异步 embedding，请调用 await chunk_text()")
    return asyncio.run(chunk_text(markdown, policy, doc_id=doc_id, chunk_id_prefix=chunk_id_prefix))
