# 企业知识库 RAG 平台（脚手架）

配套手册：`../../01-企业知识库RAG平台.html`（在浏览器打开）。

## 文件

- `rag_core.py`：切分、BM25、哈希向量、多路召回、RRF、改写、引用 prompt（仅标准库）。
- `demo.py`：演示租户过滤 + 改写 + 混合检索。
- `test_rag_core.py`：单元测试。
- `app.py`：FastAPI API 骨架（需要额外安装 requirements 中的依赖）。

## 运行

```bash
python3 demo.py
python3 -m unittest -v test_rag_core.py
```

## 从脚手架到生产

1. 把 `HashEmbedding` 换成真实 embedding 模型，`BM25Index` 换成 Elasticsearch / 向量库。
2. 文档/分块/租户/ACL 落 PostgreSQL，检索必须带 `tenant_id` 与权限过滤。
3. 接入问题改写、重排模型与模型网关（见 05、19、14、04 手册）。
4. 建固定评测集，门禁指标：Recall@5、引用正确率、跨租户泄露=0、P95 延迟与单请求成本。
