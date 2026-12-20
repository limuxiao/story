# ChemRAG Demo（化工工艺 RAG 开发手册配套）

一个**零安装、可离线运行**的端到端 Demo，演示手册中的核心设计：文档解析产物入库、四路混合检索（位号精确 / 全文 / 向量 / 结构化）、带引用问答、表格系列与多实例、版本回溯、前端可视化关系配置、链路追踪。

## 运行

```bash
cd /Users/yanli/cb_ws/story/化工rag/chem-rag-demo
npm start
# 打开 http://localhost:4173
```

不需要 `npm install`，不需要 Docker / PostgreSQL / Redis。Node 18+ 即可。首次启动会在 `data/store.json` 生成种子数据。

恢复初始数据：

```bash
npm run reset
```

可选：接入 OpenAI 兼容的大模型（不配置则使用离线抽取式回答，所有功能仍可演示）：

```bash
LLM_BASE_URL=https://api.deepseek.com/v1 LLM_API_KEY=sk-xxx LLM_MODEL=deepseek-chat npm start
```

## 页面与功能

| 页面 | 演示内容 |
| --- | --- |
| 聊天助手 | SSE 流式回答、答案内 `[n]` 角标、右侧引用面板、快捷提问、👍/👎 |
| 表格数据 | 表系列（日生产 / 月产值 / 工资 / 设备表 / 联锁清单）、按周期查询、当前版本与时间回溯、行详情与版本链 |
| 关系配置 | 可视化配置字段映射、规范化器、时间对齐、聚合规则；试跑预览、复核启用、关系图谱 |
| 链路追踪 | 问题理解、召回片段与得分、引用、耗时、模型模式 |

推荐试这几个问题：

- `P-101A 的设计压力是多少？` — 位号 + 结构化精确查询
- `FV-101 附近有哪些联锁？` — 位号关联与跨表关系
- `2026年3月产值是多少？` — 多实例表按月查询，返回修订后版本
- `修订前的产值是多少？` — 版本链与 as-of 回溯
- `2026年3月产值比2月增长多少？` — 服务端计算，明确标注「非文档原文」
- `装置明年计划产量是多少？` — 数据不足时拒答

## 架构对应手册

| 手册章节 | Demo 实现 |
| --- | --- |
| 第 2 章 写/读链路 | `lib/seed.js` 生成解析产物；`lib/retrieve.js` 四路检索 + RRF + rerank |
| 第 4.2 节 位号精确检索 | `lib/util.js` 位号正则与别名归一；`lib/retrieve.js` tag 通道最高权重 |
| 第 11 章 表格建模 | `table_schema_registry` / `table_instance` / `table_row` / `entity_relation` |
| 第 12 章 多实例与时序 | `table_series`、`period_key`、`version_seq`、`valid_from/valid_to`、`relation_def`、前端关系配置台 |
| 第 5 / 8 章 前端与护栏 | 引用面板、免责声明、拒答、审计日志与 Trace |

## 主要接口

```
GET  /api/health
GET  /api/bootstrap
POST /api/chat                       # SSE：meta / delta / done
GET  /api/series
GET  /api/series/:id/instances?from=&to=&version=current|asof&asOf=
POST /api/table/query
GET  /api/rows/:id/history
GET  /api/relations
POST /api/relations
POST /api/relations/:id/preview
POST /api/relations/:id/review
GET  /api/traces
GET  /api/traces/:id
GET  /api/audit
POST /api/reset
```

## 与生产方案的差异（Demo 简化项）

- 用 JSON 文件替代 PostgreSQL + pgvector；向量为本地确定性哈希词袋（`lib/embed.js`），生产中换 BGE / text-embedding-3-large 即可。
- 未接 MinerU / OCR；种子数据直接模拟解析后的 Markdown、表格行与元数据。
- 未接 Redis 队列、权限 ACL 执行层、Langfuse；审计与 Trace 落在本地 JSON。
- 前端用静态 SPA 替代 Next.js；生产建议按手册第 5 章拆三页并接 SSR。
- 未配置大模型时使用抽取式回答；配置后调用 OpenAI 兼容 `/chat/completions`，失败自动回退。

数据均为演示构造，不代表真实装置参数，不得用于实际生产操作。
