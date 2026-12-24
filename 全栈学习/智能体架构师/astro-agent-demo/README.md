# 天体物理 RAG Agent Demo

一个可离线运行的天体物理问答 Agent，来自《Agent 开发学习手册》的贯穿实战项目。

## 特性
- **零依赖起步**：RAG 检索用纯标准库实现（TF-IDF + 中文 2-gram），无需安装任何包即可运行。
- **可升级为 LLM**：配置 API Key 后自动切换为 Function Calling 模式，由模型自主选工具生成答案。
- **完整 Agent 轨迹**：打印每一步的规划、检索、工具调用与回答，便于学习理解。
- **可溯源**：回答附带引用的知识库文档。

## 目录结构
```
astro-agent-demo/
├── main.py           # CLI 入口
├── agent.py          # Agent 主体（离线 / LLM 双模式）
├── rag.py            # 轻量 RAG 检索引擎
├── tools.py          # 工具集（检索 + 计算）
├── knowledge/        # 天体物理知识文档（RAG 语料）
│   ├── 01-恒星演化.md
│   ├── 02-黑洞.md
│   ├── 03-宇宙膨胀与大爆炸.md
│   ├── 04-系外行星与宜居性.md
│   ├── 05-引力波.md
│   └── 06-星系与暗物质.md
├── requirements.txt
└── .env.example
```

## 快速开始
```bash
cd astro-agent-demo
python main.py                      # 查看示例问题
python main.py "恒星的寿命和质量有什么关系？"
python main.py "10 倍太阳质量黑洞的史瓦西半径是多少？" --json
```

## 启用 LLM 模式（可选）
```bash
pip install -r requirements.txt
cp .env.example .env
# 编辑 .env 填入 OPENAI_API_KEY，可用兼容接口（DeepSeek / 通义 / 本地模型）
python main.py "宇宙微波背景辐射说明了什么？"
```
未配置 Key 时自动使用离线抽取模式，功能不缺失。

## 工作原理
1. **切分**：`rag.py` 按段落切分 Markdown，保留标题上下文与重叠。
2. **索引**：TF-IDF 向量化中文 2-gram，构建倒排权重。
3. **检索**：余弦相似度取 Top-K 片段。
4. **工具**：识别问题中的质量/光度，调用史瓦西半径、主序寿命、宜居带计算工具。
5. **回答**：离线模式抽取关键句；LLM 模式通过 Function Calling 循环生成。

## 扩展建议
- 在 `knowledge/` 加更多 Markdown 即可扩充知识库（重启程序自动重建索引）。
- 在 `tools.py` 的 `TOOL_REGISTRY` 注册新工具，并在 `agent.py` 的 `LLM_TOOLS` 补充 Schema。
- 接入向量库（Chroma / FAISS）替换 TF-IDF，提升语义检索能力（对应 W5 手册）。
- 加多 Agent 协作：检索员 / 分析师 / 写作者（对应 W7 手册）。
