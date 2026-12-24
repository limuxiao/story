"""离线可用的确定性 Embeddings，实现 LangChain 统一的 Embeddings 接口。

原理：中文按字 / 2-gram / 3-gram、英文按词切分 → 哈希到 384 维桶 → 词频累加 → L2 归一化。
生产环境请替换为 OpenAIEmbeddings / HuggingFaceEmbeddings / OllamaEmbeddings，
因为它们捕捉的是语义相似度，而哈希词袋只捕捉字面/ n-gram 重叠。
"""

from __future__ import annotations

import hashlib
import math
import os
import re
from typing import List

from langchain_core.embeddings import Embeddings

DIM = 384


def tokenize(text: str) -> List[str]:
    tokens: List[str] = []
    lower = text.lower()
    tokens.extend(re.findall(r"[a-z0-9]+(?:\.[0-9]+)?", lower))
    for seg in re.findall(r"[\u4e00-\u9fff]+", lower):
        for i in range(len(seg)):
            tokens.append(seg[i])
        for i in range(len(seg) - 1):
            tokens.append(seg[i : i + 2])
        for i in range(len(seg) - 2):
            tokens.append(seg[i : i + 3])
    return tokens


def _bucket(token: str) -> int:
    digest = hashlib.blake2b(token.encode("utf-8"), digest_size=4).digest()
    return int.from_bytes(digest, "big") % DIM


def embed_one(text: str) -> List[float]:
    vec = [0.0] * DIM
    for token in tokenize(text):
        vec[_bucket(token)] += 1.0
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [round(v / norm, 6) for v in vec]


class HashNgramEmbeddings(Embeddings):
    """零依赖、零网络、结果可复现的教学用 Embeddings。"""

    def embed_documents(self, texts: List[str]) -> List[List[float]]:
        return [embed_one(t) for t in texts]

    def embed_query(self, text: str) -> List[float]:
        return embed_one(text)


def build_embeddings() -> Embeddings:
    """通过 EMBEDDING_PROVIDER 切换：offline（默认）或 openai。"""
    provider = os.getenv("EMBEDDING_PROVIDER", "offline").lower()
    if provider == "openai":
        try:
            from langchain_openai import OpenAIEmbeddings
        except ImportError as exc:
            raise RuntimeError("请先安装：pip install langchain-openai") from exc
        return OpenAIEmbeddings(model="text-embedding-3-small")
    if provider == "offline":
        return HashNgramEmbeddings()
    raise ValueError(f"未知 EMBEDDING_PROVIDER: {provider}")
