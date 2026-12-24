# LangChain + Embedding 最小可运行 Demo

一条完整的 RAG 链路：**文档切分 → Embedding → 向量入库 → 相似度检索 / 元数据过滤 → LCEL 组装 Prompt 与生成**。默认完全离线运行，不需要 API Key；需要真实语义理解时，改两个环境变量即可切换到 OpenAI 模型。

## 快速运行（离线，零 API Key）

```bash
cd 全栈学习/langchain-embedding-demo
python3 -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python demo.py
```

## 切换到真实模型（可选）

```bash
pip install langchain-openai
export OPENAI_API_KEY=sk-...
EMBEDDING_PROVIDER=openai LLM_PROVIDER=openai python demo.py
```

> 也可用本地模型替代：`langchain-ollama` 的 `OllamaEmbeddings` + `langchain-ollama` 的 `ChatOllama`，或 `langchain-huggingface` 的 `HuggingFaceEmbeddings`（中文推荐 `BAAI/bge-small-zh-v1.5` / `bge-m3`）。只需改 `embeddings.py` 的 `build_embeddings()` 和 `demo.py` 的 `build_llm()`，其余链路完全不变——这正是 LangChain 统一抽象的价值。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `embeddings.py` | 定义 `HashNgramEmbeddings(Embeddings)`：中文 n-gram + 哈希 + L2 归一化，384 维，离线可复现；`build_embeddings()` 负责按环境变量切换提供方 |
| `demo.py` | 5 篇中文示例文档 → `RecursiveCharacterTextSplitter` → `InMemoryVectorStore` → `similarity_search_with_score` / 元数据过滤 → LCEL RAG 链 |

## 观察点

1. **统一接口**：`HashNgramEmbeddings` 只要实现 `embed_documents(texts)` 与 `embed_query(text)`，就能无缝替换成 OpenAI / Ollama / BGE，向量库与检索代码一行不改。
2. **检索分数**：`similarity_search_with_score` 返回余弦相似度（越接近 1 越相似）；本 Demo 的哈希词袋只衡量字面/n-gram 重叠，换成语义 Embedding 后「意思相近但用词不同」也能召回。
3. **元数据过滤**：`filter=lambda d: ...` 在相似度检索时叠加结构化条件（如 `category='实践'`），这是 RAG 落地中权限/位号过滤的标准做法。
4. **LCEL 组合**：`{"context": retriever | format_docs, "question": RunnablePassthrough()} | prompt | llm | StrOutputParser()` 中，两个分支并行执行后汇入 Prompt。
5. **离线回答的局限**：`build_offline_llm()` 只是抽取式 `RunnableLambda`，用于零成本跑通链路；真实问答请切换 `LLM_PROVIDER=openai` 或本地 Ollama。

## 配套手册

见 `../LangChain与Embedding学习手册.html`，包含 Embedding 原理、模型选型、LangChain 1.x 组件、LCEL、RAG 优化与 Agent 用法。
