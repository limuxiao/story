# 智能体中台管理平台（脚手架）

配套手册：`../../02-智能体中台管理平台.html`。

## 文件

- `hub_core.py`：Skill 清单校验与 zip 安全解包、MCP 端点校验（防 SSRF/危险命令）、Agent 配置校验、版本发布/回滚、租户隔离、运行时解析、审计日志。
- `demo.py`：上传 Skill、注册 MCP、发布 Agent、解析运行时、回滚。
- `test_hub_core.py`：单元测试（含路径穿越、符号链接、内网地址、跨租户用例）。

## 运行

```bash
python3 demo.py
python3 -m unittest -v test_hub_core.py
```

## 从脚手架到生产

1. 元数据落 PostgreSQL（agents / agent_versions / skills / mcp_servers / audit_logs），Skill 文件放对象存储。
2. 上传异步化：杀毒扫描、人工审核、签名与内容寻址；运行时沙箱执行脚本（见 15 手册）。
3. 运行时：按发布版本解析配置，工具调用经权限裁决与配额熔断；模型调用走 04 的模型网关。
4. 前端控制台：Agent 配置表单、版本 diff、灰度发布、调用日志与成本看板。
5. 验收：越权/路径穿越/SSRF 用例全部拦截，发布与回滚可追溯，并发与成本在预算内。
