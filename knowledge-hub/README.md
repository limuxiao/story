# KnowledgeHub 知识库中台（v2.0 企业级目标栈实现）

先搭可复用基座、再长应用：运营在 Platform 零代码完成「建库 → 上传 → 切分预览 → 黄金集 Gate → 一键衍生应用」，终端用户打开 `/a/{appSlug}` 即用。新增领域只靠 `apps/` 下的资产（domain / template / golden / profile / store），不改 `services/`、`ai/`、`web-app-runtime/` 核心代码。

> **版本差异为有意选择，不得回退**：运行栈为 Python 3.12、MySQL 8.4、Milvus 3.0.8、Redis 8.2、RabbitMQ 4.4、RustFS（S3 兼容，替代已归档的 MinIO，保留 compose 服务名 `minio` 与 9000/9001 端口）、etcd 3.5.37。方案稿中出现的 Python 3.11 / MySQL 8.0 / Milvus 2.4 / Redis 7 / MinIO 为历史基线，均按 EOL/停服事实升级。

## 架构与端口

```
浏览器 ── web-platform :5173 / web-app-runtime :5174 ──► gateway :8080
                                                          │ JWT / API Key / Redis+Lua 限流 /
                                                          │ 熔断 / 灰度路由 / X-Tenant-Id 注入
                                                          ▼
                                                 platform-service :8081 ──► ai-agent :8001 (HTTP SSE)
                                                   │  │                 └── ai-agent :50051 (gRPC AgentInternal)
                                                   │  └── RabbitMQ 4.4 ──► ingest-worker（KEDA 0→N）
                                                   ▼
                       MySQL 8.4 (38 表) · Milvus 3.0.8 · Redis 8.2 · RustFS/S3 · etcd 3.5.37
                                                   │
                       OTel Collector :4317/:4318 → Prometheus :9090 / Loki :3100 → Grafana :3000
```

| 层 | 组件 | 端口 | 职责 |
| --- | --- | --- | --- |
| 前端 | `web-platform` | 5173 | 运营控制台：10 个 P0 模块 |
| 前端 | `web-app-runtime` | 5174 | 一套通用应用外壳，按 `appSlug` 拉 Profile，按 Evidence Block `type` 渲染 citation/kv/table/relation |
| 网关 | `gateway`（Spring Cloud Gateway） | 8080 | 统一入口、`require-api-key: true`、JWT/API Key、Redis+Lua 令牌桶、Resilience4j 熔断、灰度路由、SSE 关缓冲 |
| 业务控制面/数据面 | `platform-service`（Java 21 / Spring Boot 3.3） | 8081 | 30+ REST 端点、真实 Gate、SSE 编排、发布绑定与整体回滚、MQ 生产、RustFS S3、审计 |
| Agent 端 | `ai-agent`（Python 3.12 / FastAPI） | 8001 | 查询理解、多 KB 混合检索 + RRF + 重排、引用校验、反注入、拒答、Evidence Block、SSE 帧缓存 |
| Agent 端 gRPC | `ai/agent/grpc_server.py` | 50051 | `kh.agent.v1.AgentInternal`（Embed / Rerank / Retrieve / Health），强制 `trace_id` + `tenant_id` |
| Agent 端 Worker | `ai/agent/ingest_worker.py` | — | 消费 `q.ingest.*`，7 种切分策略、向量化、MySQL/Milvus 双写与原子索引切换 |
| 中间件 | MySQL 8.4 / Milvus 3.0.8 / Redis 8.2 / RustFS / RabbitMQ 4.4 / etcd | 3306 / 19530,9091 / 6379 / 9000,9001 / 5672,15672 / 2379 | 见下表与 `deploy/docker-compose.yml` |
| 可观测 | OTel Collector / Prometheus / Grafana / Loki | 4317,4318,8889,13133 / 9090 / 3000 / 3100 | v1.0 11.1 三层可观测体系 |

## 目录

```
contracts/          版本化契约（app-profile / evidence-block / release-binding / agent-rpc + proto/agent_rpc.proto）
deploy/
  docker-compose.yml   6 个中间件 + 4 个可观测服务（全部带 healthcheck）
  db/V1__init_schema.sql  MySQL 8.4 38 张业务表（已应用于本地实例）
  rabbitmq/definitions.json 4 交换器 / 12 quorum 队列 / 43 绑定（三级 TTL+DLX 退避）
  redis/ratelimit.lua    分布式令牌桶（KEYS[1], rate, burst, now, ttl → {allowed, remaining, reset}）
  observability/         otel-collector.yaml / prometheus.yml / loki-config.yaml / grafana provisioning + kh-overview.json
  k8s/                   namespace / quota / networkpolicy / statefulset / deployment / service / hpa / keda / observability
  helm/knowledge-hub/    Chart.yaml / values.yaml / templates（含 ingress、HPA、KEDA）
  argocd/application.yaml GitOps Application
  backup.sh              MySQL 每日全备 + binlog 增量 + Milvus 快照/重建兜底
  .env.example           全量环境变量占位符（无任何真实密钥）
services/           Java 21 gateway + platform-service
ai/agent/           Python 3.12 Agent（app / blocks / chunking / config / contracts / gateway / grpc_server /
                    infra / ingest_worker / milvus_schema / parsing / retrieval / pb）
web-platform/       运营控制台
web-app-runtime/    通用应用前端运行时
apps/chem_process/  化工工艺（模板 / 黄金集 / 导入器）
apps/tcm_classics/  中医经典（零代码扩展验证资产）
tests/              契约 / 切分 / 检索质量 / API 规约 / 部署拓扑 / 零代码护栏 / E2E 验收
```

## 中间件与共享拓扑

| 服务 | 镜像 | 关键配置 |
| --- | --- | --- |
| MySQL | `mysql:8.4` | `--ngram_token_size=2`；`deploy/db/V1__init_schema.sql`（38 表），`kb_chunk` 保存 chunk 原文可作 Milvus 重建兜底 |
| etcd | `quay.io/coreos/etcd:v3.5.37` | Milvus 元数据 |
| RustFS（服务名 `minio`） | `rustfs/rustfs:1.1.0` | 9000 S3 API / 9001 控制台；原文与解析产物归档 |
| Milvus | `milvusdb/milvus:v3.0.8` | `kh_chunk` 稠密 HNSW + 原生 BM25 sparse；`milvus-volume-init` 修复非 root 卷属主 |
| Redis | `redis:8.2-alpine` | `sse:{traceId}` TTL 300s（Last-Event-ID 续推）、`idem:{key}` TTL 86400s（幂等）、`deploy/redis/ratelimit.lua` 令牌桶 |
| RabbitMQ | `rabbitmq:4.4-management` | 启动时 `RABBITMQ_LOAD_DEFINITIONS` 导入 `deploy/rabbitmq/definitions.json` |

**RabbitMQ 拓扑**（全部 quorum queue）：
- `kb.ingest` (topic) → `q.ingest.parse` / `q.ingest.chunk` / `q.ingest.embed` / `q.ingest.index`
- `kb.eval` (topic) → `q.eval.run`；`kb.event` (topic) → `q.billing.usage` / `q.observe.feedback` / `q.notify.doc`
- `kb.retry` (direct) + `q.retry.5s` / `q.retry.30s` / `q.retry.180s`（`x-message-ttl` 5000 / 30000 / 180000 ms）+ `q.dlq`；工作队列 `x-dead-letter-exchange=kb.retry`，三级退避后 3 次仍失败进 `q.dlq`。

**gRPC**：`contracts/proto/agent_rpc.proto` 定义 `kh.agent.v1.AgentInternal`，所有 RPC 必须携带 `trace_id` 与 `tenant_id`。

## 模型接入（严禁离线假答案）

Agent 模型端点由环境变量提供（可统一走 ai-gateway，也可跨供应商分别指定）：

| 变量 | 用途 |
| --- | --- |
| `KH_AI_GATEWAY_BASE_URL` / `KH_AI_GATEWAY_API_KEY` | 统一 OpenAI 兼容网关 |
| `KH_EMBED_BASE_URL` / `KH_EMBED_API_KEY` / `KH_EMBED_MODEL` | Embedding（`bge-m3`，1024 维） |
| `KH_RERANK_BASE_URL` / `KH_RERANK_API_KEY` / `KH_RERANK_MODEL` | Rerank（`bge-reranker-v2-m3`） |
| `KH_CHAT_BASE_URL` / `KH_CHAT_API_KEY` / `KH_CHAT_MODEL` | 生成模型（豆包 / DeepSeek / vLLM） |

跨供应商时分别设置 `KH_EMBED_*` / `KH_RERANK_*` / `KH_CHAT_*`，并 `unset KH_AI_GATEWAY_BASE_URL KH_AI_GATEWAY_API_KEY`，避免生成请求错发到向量供应商。三类端点任一缺失时 Agent 以 `event: error` + `MODEL_NOT_CONFIGURED` 收束，Gate 直接判不通过，绝不返回离线抽取式假答案。

## 快速启动

```bash
cd /Users/yanli/cb_ws/story/knowledge-hub

# 1. 环境变量（本地 .env 已加入 .gitignore，勿提交真实密钥）
cp deploy/.env.example .env
# 编辑 .env 填入真实模型端点、KH_JWT_SECRET、KH_BOOTSTRAP_ADMIN_PASSWORD 等

# 2. 中间件 + 可观测栈（10 个服务，全部带 healthcheck）
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml ps
docker exec -i kh-mysql mysql -uroot -p"${MYSQL_ROOT_PASSWORD:-kh_root_pwd}" < deploy/db/V1__init_schema.sql

# 3. Python 3.12 虚拟环境与语料导入
/opt/homebrew/bin/python3.12 -m venv ai/.venv
ai/.venv/bin/pip install -r ai/requirements.txt
set -a; source .env; set +a
ai/.venv/bin/python apps/chem_process/import_corpus.py
KH_DOMAIN_DIR=apps/tcm_classics ai/.venv/bin/python apps/chem_process/import_corpus.py

# 4. 启动 Agent 端：HTTP SSE :8001 + gRPC :50051 + 入库 Worker（三个进程）
export PYTHONPATH=ai
ai/.venv/bin/uvicorn agent.app:app --app-dir ai --host 0.0.0.0 --port 8001
ai/.venv/bin/python -m agent.grpc_server
ai/.venv/bin/python -m agent.ingest_worker

# 5. 启动 Java 21 后端：网关 :8080 / 平台服务 :8081
export JAVA_HOME=/opt/homebrew/opt/openjdk@21
(cd services && mvn spring-boot:run -pl gateway)
(cd services && mvn spring-boot:run -pl platform-service \
  -Dspring-boot.run.arguments=--kh.contracts.dir=/Users/yanli/cb_ws/story/knowledge-hub/contracts)

# 6. 启动前端
(cd web-platform && npm install && npm run dev)     # 运营控制台 :5173
(cd web-app-runtime && npm install && npm run dev)  # 通用应用运行时 :5174

# 7. 离线契约 / 切分 / 检索质量 / API 规约 / 部署拓扑 / 零代码护栏测试
ai/.venv/bin/python -m unittest discover -s tests -v
```

访问入口：
- 运营控制台 `http://localhost:5173`；通用应用 `http://localhost:5174/a/chem-process`、`/a/tcm-classics`
- API 网关 `http://localhost:8080`；平台服务 `http://localhost:8081`
- Agent 健康检查 `http://localhost:8001/health`；gRPC `127.0.0.1:50051`
- Grafana `http://localhost:3000`（默认 `admin` / `KH_GRAFANA_PASSWORD`，见 `.env.example`），Prometheus `http://localhost:9090`，Loki `http://localhost:3100`，RabbitMQ 控制台 `http://localhost:15672`

**登录与鉴权**：首次启动平台服务自动创建初始管理员（`KH_BOOTSTRAP_ADMIN_USER=admin`，`KH_BOOTSTRAP_ADMIN_PASSWORD` 见 `.env`，默认 `Admin@123`（与运营台登录页一致））。调用 `POST /api/v1/auth/login` 获取 JWT，后续请求带 `Authorization: Bearer <jwt>` 与 `X-Tenant-Id`（由网关注入，业务不接受前端直传）；开放 API 使用 `POST /api/v1/tenants/{tenantId}/api-keys` 签发的 `kh_...` API Key（仅存哈希、可吊销）。写操作建议携带 `Idempotency-Key`（Redis 去重 24h）。

## 核心端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/v1/auth/login` · `/api/v1/auth/register` | 登录 / 注册，返回 JWT + tenantId |
| GET/POST | `/api/v1/kbs` · `/api/v1/kbs/{kbId}` | 建库 / 详情 / 游标分页列表 |
| PUT | `/api/v1/kbs/{kbId}/policy` | 策略热更新（切分、通道、拒答阈值、Prompt） |
| POST/GET | `/api/v1/kbs/{kbId}/documents` · `/api/v1/kbs/{kbId}/ingest` | 上传与 MQ 入库编排 |
| POST/GET | `/api/v1/kbs/{kbId}/eval` | 真实 Gate：Recall@10 ≥ 0.85、引用准确率 ≥ 0.90、拒答准确率 ≥ 0.90 |
| POST | `/api/v1/apps/derive` · `/publish` · `/rollback` | 一键衍生应用、发布版本绑定、整体回滚 |
| GET | `/api/v1/apps/{appSlug}/profile` · `/releases` | 下发 Profile / 查询发布版本链 |
| POST | `/api/v1/apps/{appSlug}/chat/stream` | SSE：`id:` + `meta → reference → delta* → usage → done`，`: ping` 心跳，支持 `Last-Event-ID` |
| POST | `/api/v1/open/apps/{appSlug}/chat/stream` | 开放 API（API Key 鉴权） |
| GET/POST | `/api/v1/traces` · `/api/v1/traces/{traceId}` · `/api/v1/feedback` | 全链路下钻与反馈 |
| GET | `/api/v1/workbench/overview` · `/api/v1/workbench/metrics` | 工作台总览与指标 |
| POST | `/agent/v1/answer` | 后端 ↔ Agent 扁平契约（v2.0 7.3） |

统一错误体：`{"code":"...","message":"...","traceId":"...","details":{}}`；列表游标分页 `?cursor=&limit=` → `nextCursor`。

## 可观测栈

- `otel-collector`（`otel/opentelemetry-collector-contrib:0.114.0`）：OTLP gRPC 4317 / HTTP 4318；metrics → Prometheus exporter `:8889`，logs → Loki exporter，traces → debug；health_check 扩展 `:13133`；配置 `deploy/observability/otel-collector.yaml`。
- `prometheus`（`prom/prometheus:v3.2.1`）：抓取 gateway `:8080`、platform-service `:8081`、agent `:8001`、otel-collector `:8889`；`deploy/observability/prometheus.yml`。Java 侧如需 `/actuator/prometheus`，启动时追加 `--management.endpoints.web.exposure.include=health,info,metrics,prometheus` 并引入 `micrometer-registry-prometheus`。
- `loki`（`grafana/loki:3.4.2`）：TSDB 文件系统单节点；`deploy/observability/loki-config.yaml`。
- `grafana`（`grafana/grafana:11.5.2`）：自动加载 Prometheus + Loki 数据源与 `kh-overview.json`（QPS、TTFT P95、Error Rate、Gate Pass Rate），配置在 `deploy/observability/grafana/`。

## 生产部署与备份

- **K8s**：`deploy/k8s/` 提供 namespace、ResourceQuota/LimitRange、NetworkPolicy、MySQL/Milvus/Redis/RabbitMQ/etcd/RustFS StatefulSet、无状态 Deployments/Services、HPA 与按 RabbitMQ 队列长度 0→N 扩容的 KEDA ScaledObject、可观测栈清单。部署前创建 `kh-secrets` 与 `kh-rabbitmq-definitions` ConfigMap（命令见清单注释）。
- **Helm**：`deploy/helm/knowledge-hub/`（`helm lint deploy/helm/knowledge-hub` 通过）；`helm upgrade --install knowledge-hub deploy/helm/knowledge-hub -n knowledge-hub --create-namespace -f values.yaml`。
- **ArgoCD**：`deploy/argocd/application.yaml` 指向 `deploy/helm/knowledge-hub`，`automated.prune/selfHeal` 开启。
- **备份**：`deploy/backup.sh`（`KH_BACKUP_MODE=full|binlog|milvus|all|dry-run`）。MySQL 每日 `mysqldump --single-transaction --master-data=2 --flush-logs` 全备 + 每 15 min binlog 增量；Milvus 定期快照，损坏时从 MySQL `kb_chunk` 重建向量。**RPO ≤ 15 min，RTO ≤ 2 h**。

## 验收清单

```bash
# 离线护栏（无需模型端点）
ai/.venv/bin/python -m unittest discover -s tests -v

# 端到端验收（需 source .env、启动全部服务与真实模型端点；自动加载根目录 .env）
ai/.venv/bin/python -m unittest tests.test_e2e_acceptance -v
```

| # | 验收项 | 判定 |
| --- | --- | --- |
| 1 | 运营闭环 | 建库 → 上传 → 预览切分 → 黄金集 Gate → 一键衍生应用，零代码 |
| 2 | 用户即用 | `/a/chem-process` Profile 渲染正确，`[n]` 引用与 `kv`/`table` 块、版本回溯与拒答正确 |
| 3 | 中医零代码 | 仅改 `apps/tcm_classics/` 资产；核心代码哈希基线与 Evidence Block 通用性护栏通过 |
| 4 | 契约一致性 | SSE 顺序 `meta→reference→delta→usage→done`、`id:` 帧、`: ping`、`sourceIdx` 有效、可下钻 traceId |
| 5 | Gate 生效 | Recall@10 ≥ 0.85、引用/拒答准确率 ≥ 0.90；低质量策略或 `MODEL_NOT_CONFIGURED` 禁止发布（409） |
| 6 | 回滚生效 | `publish → rollback` 恢复 `app.release_version`、KB 策略、索引版本与 Profile，问答行为随之恢复 |
| 7 | 部署/观测 | `docker compose config`、RabbitMQ definitions 导入、Redis Lua 令牌桶、Grafana 面板、Helm lint、备份脚本可执行 |

> 核心代码基线 `tests/core_baseline.sha256` 仅在核心平台升级全部完成后由编排器执行 `python3 tests/test_zero_code.py --update` 统一刷新；日常新增领域不得更新基线。

## 环境前置项

JDK 21（`/opt/homebrew/opt/openjdk@21`）、Python 3.12、Node.js 18+、Docker Compose、Helm（生产）、可访问的 Maven Central / PyPI / npm 源。所有组件均使用生产级选型，不以 SQLite / 单机 / 静态页等降级实现替代。
