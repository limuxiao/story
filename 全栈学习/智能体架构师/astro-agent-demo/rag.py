"""轻量 RAG 检索引擎：基于 TF-IDF + 中文 n-gram，纯标准库实现。

切分 -> 建索引 -> 检索 Top-K -> 返回带来源的片段。
"""

import math
import re
from collections import Counter
from pathlib import Path

STOPWORDS = set("的了和在是对于有为与这那其之也都很或等地被从到将由把而作为以及一个一种可以").union(
    set("什么怎么为什么多少是否哪些哪个请问一下请帮我告诉我介绍解释说明关于".split())
)


def tokenize(text):
    """中文按 2-gram 切，英文按单词切，跳过停用词。"""
    text = text.lower()
    parts = re.findall(r"[\u4e00-\u9fff]+|[a-zA-Z0-9]+", text)
    tokens = []
    for part in parts:
        if re.match(r"[a-zA-Z0-9]", part):
            if len(part) > 1 and part not in STOPWORDS:
                tokens.append(part)
        else:
            for i in range(len(part) - 1):
                gram = part[i : i + 2]
                if gram not in STOPWORDS:
                    tokens.append(gram)
            if len(part) == 1:
                tokens.append(part)
    return tokens


def split_document(text, source, chunk_size=320, overlap=60):
    """按段落切分，保留标题上下文，带重叠。"""
    blocks = []
    current_title = Path(source).stem
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            current_title = line.lstrip("#").strip()
            continue
        blocks.append((current_title, line))

    chunks = []
    buf_title, buf_lines, buf_len = current_title, [], 0
    for title, line in blocks:
        if buf_len + len(line) > chunk_size and buf_lines:
            chunks.append({"text": " ".join(buf_lines), "title": buf_title, "source": source})
            tail = buf_lines[-1][-overlap:] if overlap else ""
            buf_lines, buf_len = ([tail] if tail else []), len(tail)
        if title != buf_title and not buf_lines:
            buf_title = title
        buf_lines.append(line)
        buf_len += len(line)
    if buf_lines:
        chunks.append({"text": " ".join(buf_lines), "title": buf_title, "source": source})
    return chunks


class RAGIndex:
    def __init__(self, knowledge_dir):
        self.knowledge_dir = Path(knowledge_dir)
        self.chunks = []
        self.docs = []
        self.idf = {}
        self._build()

    def _build(self):
        for path in sorted(self.knowledge_dir.glob("*.md")):
            text = path.read_text(encoding="utf-8")
            self.chunks.extend(split_document(text, path.name))
        n = len(self.chunks)
        df = Counter()
        self.docs = []
        for chunk in self.chunks:
            toks = tokenize(chunk["title"] + " " + chunk["text"])
            self.docs.append(Counter(toks))
            df.update(set(toks))
        self.idf = {t: math.log((n + 1) / (d + 1)) + 1 for t, d in df.items()}

    def _vector(self, text):
        tf = Counter(tokenize(text))
        vec = {}
        for t, freq in tf.items():
            if t in self.idf:
                vec[t] = (1 + math.log(freq)) * self.idf[t]
        norm = math.sqrt(sum(v * v for v in vec.values())) or 1.0
        return {t: v / norm for t, v in vec.items()}

    def search(self, query, top_k=3):
        """返回 [(chunk, score), ...]，score 为余弦相似度。"""
        qvec = self._vector(query)
        if not qvec:
            return []
        results = []
        for chunk, dvec in zip(self.chunks, self.docs):
            score = sum(v * dvec.get(t, 0.0) for t, v in qvec.items())
            if score > 0:
                results.append((chunk, round(score, 4)))
        results.sort(key=lambda x: x[1], reverse=True)
        return results[:top_k]
