# 多 Agent 工单审批平台（脚手架）

配套手册：`../../03-多Agent工单审批平台.html`。

## 文件

- `workflow.py`：状态图执行器、SQLite Checkpointer、interrupt/resume 人工审批、RefundTool 权限与幂等。
- `demo.py`：高风险工单中断 → 主管批准恢复执行；低风险自动通过。
- `test_workflow.py`：单元测试（含进程重启恢复、拒绝不执行、幂等与权限）。

## 运行

```bash
python3 demo.py
python3 -m unittest -v test_workflow.py
```

## 从脚手架到生产

1. 替换为 LangGraph `StateGraph` + Postgres Checkpointer + `interrupt`（见 01、02 手册）。
2. 接入真实工单系统、知识库检索与模型决策节点（见 05、19、04 手册）。
3. 工具执行统一走 Harness：权限裁决、错误分类、超时、人工审批、审计（见 15、07 手册）。
4. 加并发队列、限流与 SSE 进度推送（见 16、03 手册）；建评测集与线上采样闭环（见 06 手册）。
5. 验收：高风险操作无审批不执行、重启后能恢复、重复回调不重复退款、全程有审计。
