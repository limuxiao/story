"""LangChain + Embedding 最小可运行示例：切分 → 向量化 → 检索 → LCEL 生成。

默认完全离线（无需 API Key）：
  python demo.py

切换真实模型（需自备 Key 与依赖）：
  pip install langchain-openai
  EMBEDDING_PROVIDER=openai LLM_PROVIDER=openai OPENAI_API_KEY=sk-... python demo.py
"""

from __future__ import annotations

import os
from typing import List

from langchain_core.documents import Document
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.runnables import Runnable, RunnableLambda, RunnablePassthrough
from langchain_core.vectorstores import InMemoryVectorStore
from langchain_text_splitters import RecursiveCharacterTextSplitter

from embeddings import HashNgramEmbeddings, build_embeddings

SAMPLE_DOCS = [
    Document(
        page_content=(
            "Embedding（嵌入）把文本、图片等非结构化数据映射为高维浮点向量。"
            "语义相近的内容在向量空间中的距离更近，常用余弦相似度衡量。"
            "索引文档和查询提问必须使用同一个 Embedding 模型，否则向量不在同一空间，检索结果会失真。"
        ),
        metadata={"source": "01-embedding.md", "category": "基础"},
    ),
    Document(
        page_content=(
            "LangChain 是编排大模型应用的框架，核心抽象包括 Embeddings、VectorStore、"
            "Retriever、ChatModel、PromptTemplate 与 OutputParser。"
            "通过 LCEL（管道符 |）可以把这些组件组合成可流式、可重试、可追踪的 Runnable 链。"
        ),
        metadata={"source": "02-langchain.md", "category": "基础"},
    ),
    Document(
        page_content=(
            "RAG（检索增强生成）分两步：先离线把文档切块、Embedding 后写入向量库；"
            "再在线把用户问题 Embedding，检索 Top-K 相似片段，拼进 Prompt 交给大模型生成答案。"
            "这样能降低幻觉、让答案可溯源，并支持知识热更新而无需重新训练模型。"
        ),
        metadata={"source": "03-rag.md", "category": "架构"},
    ),
    Document(
        page_content=(
            "文本切分（Chunking）直接影响 RAG 质量：块太大引入噪声且浪费上下文，"
            "块太小丢失上下文语义。常用 RecursiveCharacterTextSplitter，"
            "设置 chunk_size=500~1000、chunk_overlap=50~200，按段落和句号优先切分，并保留来源元数据。"
        ),
        metadata={"source": "04-chunking.md", "category": "实践"},
    ),
    Document(
        page_content=(
            "向量索引常用 HNSW（图索引）或 IVF/PQ（聚类与量化）实现近似最近邻 ANN 检索。"
            "百万级以内且已有 PostgreSQL 时，用 pgvector 即可；千万级以上高并发再考虑 Milvus、Qdrant。"
            "混合检索把关键词/BM25 与向量相似度结合，并叠加元数据过滤提升准确率。"
        ),
        metadata={"source": "05-vector-db.md", "category": "实践"},
    ),
]


def format_docs(docs: List[Document]) -> str:
    return "\n\n".join(f"[{d.metadata['source']}] {d.page_content}" for d in docs)


def build_offline_llm() -> Runnable:
    """离线抽取式「模型」：不调用外部 API，仅基于检索片段拼装答案，便于跑通链路。"""

    def _answer(prompt_value) -> str:
        text = prompt_value.to_messages()[-1].content
        # 从渲染后的 Prompt 中取出【资料】部分，模拟「根据上下文作答」
        context = text.split("\n【资料】\n", 1)[-1].split("\n【问题】\n", 1)[0].strip()
        question = text.split("\n【问题】\n", 1)[-1].strip()
        return (
            f"【离线抽取式回答｜问题：{question}】\n"
            "以下为检索到的最相关片段（接入真实 LLM 后由模型基于这些资料生成答案）：\n\n"
            + context
        )

    return RunnableLambda(_answer)


def build_llm() -> Runnable:
    provider = os.getenv("LLM_PROVIDER", "offline").lower()
    if provider == "openai":
        try:
            from langchain.chat_models import init_chat_model
        except ImportError as exc:
            raise RuntimeError("请先安装：pip install langchain-openai") from exc
        return init_chat_model("openai:gpt-4o-mini", temperature=0)
    if provider == "offline":
        return build_offline_llm()
    raise ValueError(f"未知 LLM_PROVIDER: {provider}")


def main() -> None:
    embeddings = build_embeddings()
    print(f"Embeddings: {type(embeddings).__name__}, 维度 = {len(embeddings.embed_query('测试'))}")

    # 1. 切分文档（中文友好分隔符，保留重叠与来源元数据）
    splitter = RecursiveCharacterTextSplitter(
        chunk_size=180,
        chunk_overlap=30,
        separators=["\n\n", "\n", "。", "，", " ", ""],
    )
    splits = splitter.split_documents(SAMPLE_DOCS)
    print(f"切分后得到 {len(splits)} 个 chunk")

    # 2. 向量化并写入向量库（InMemoryVectorStore 自动调用 embed_documents）
    vector_store = InMemoryVectorStore(embedding=embeddings)
    vector_store.add_documents(splits)
    retriever = vector_store.as_retriever(search_kwargs={"k": 3})

    # 3. 直接检索：带分数的相似度搜索 + 元数据过滤
    query = "RAG 中文档为什么要切块，以及该用多大块？"
    print(f"\n查询：{query}")
    print("--- similarity_search_with_score ---")
    for doc, score in vector_store.similarity_search_with_score(query, k=3):
        print(f"  score={score:.4f} | {doc.metadata['source']} | {doc.page_content[:48]}...")

    print("--- 元数据过滤：只看 category='实践' ---")
    for doc in vector_store.similarity_search(
        query, k=3, filter=lambda d: d.metadata.get("category") == "实践"
    ):
        print(f"  {doc.metadata['source']} | {doc.page_content[:48]}...")

    # 4. LCEL 组装 RAG 链：retriever → prompt → llm → parser
    prompt = ChatPromptTemplate.from_template(
        "只根据下面的【资料】回答问题，并在结尾列出引用来源；资料不足时请说明不知道。\n\n"
        "【资料】\n{context}\n\n【问题】\n{question}"
    )
    llm = build_llm()
    chain = (
        {"context": retriever | format_docs, "question": RunnablePassthrough()}
        | prompt
        | llm
        | StrOutputParser()
    )
    print(f"\n--- LCEL RAG 链（LLM: {type(llm).__name__}）---")
    print(chain.invoke(query))


if __name__ == "__main__":
    main()
