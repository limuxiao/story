# 私有化推理与微调对齐平台（脚手架）

配套手册：`../../04-私有化推理与微调平台.html`。

## 文件

- `ops_core.py`：显存/容量测算、成本计算、模型路由与熔断降级、发布门禁、LoRA 配置。
- `demo.py`：容量账、成本账、路由降级、门禁演示。
- `test_ops_core.py`：单元测试。
- `deploy/`：vLLM / SGLang 启动配置示例。

## 运行

```bash
python3 demo.py
python3 -m unittest -v test_ops_core.py
```

## 从脚手架到生产

1. 用 `deploy/vllm_serve.sh` 或 `deploy/sglang_serve.sh` 启动推理服务，接模型网关（见 12、04 手册）。
2. 用 `plan_capacity()` 在部署前按卡型与上下文算最大并发，再用压测校准（见 12 手册）。
3. 微调流水线：数据质检 → LoRA SFT → 基座对比评测 → `release_gate()` 通过才发布（见 13、06 手册）。
4. 加模型注册表、灰度与回滚、成本归因看板、安全审计（见 20、07 手册）。
5. 验收：显存账与压测一致、主模型故障可自动降级、微调版本指标不回退、成本按租户/功能可归因。
