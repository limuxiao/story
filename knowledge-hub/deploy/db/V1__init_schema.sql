-- KnowledgeHub MySQL 8 schema（v1.0 第 06 章 + v2.0 第 08 章，含全量功能表）
-- 字符集 utf8mb4 + ngram 全文解析器（--ngram_token_size=2 由 compose 指定）
-- 说明：所有业务表以 tenant_id / kb_id 维度隔离；版本与时效字段对齐双写+原子切换（v1.0 6.3）

CREATE DATABASE IF NOT EXISTS knowledge_hub CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE knowledge_hub;

-- ============ 租户与权限（Platform 模块 2 · v1.0 3.1 / 9.2 / 10.1） ============
CREATE TABLE IF NOT EXISTS tenant (
  tenant_id        VARCHAR(64) PRIMARY KEY,
  name             VARCHAR(128) NOT NULL,
  plan             VARCHAR(32) NOT NULL DEFAULT 'standard',
  quota            JSON,                  -- {maxKbs,maxDocs,maxTokensPerMonth,maxSseConnections,maxStorageMb}
  status           VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  isolation_level  VARCHAR(24) NOT NULL DEFAULT 'shared', -- shared / semi / dedicated
  data_region      VARCHAR(64) DEFAULT 'local',
  budget_cents     BIGINT NOT NULL DEFAULT 0,
  created_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS kh_user (
  user_id            VARCHAR(64) PRIMARY KEY,
  tenant_id          VARCHAR(64) NOT NULL,
  username           VARCHAR(64) NOT NULL,
  email              VARCHAR(128),
  display_name       VARCHAR(128),
  password_hash      VARCHAR(255) NOT NULL, -- PBKDF2WithHmacSHA256:salt:hash
  status             VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  failed_login_count INT NOT NULL DEFAULT 0,
  locked_until       DATETIME(3),
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_tenant_user (tenant_id, username),
  CONSTRAINT fk_user_tenant FOREIGN KEY (tenant_id) REFERENCES tenant(tenant_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS role (
  role_id     VARCHAR(64) PRIMARY KEY,
  tenant_id   VARCHAR(64) NOT NULL,
  name        VARCHAR(64) NOT NULL,
  permissions JSON NOT NULL,
  description VARCHAR(256),
  UNIQUE KEY uk_tenant_role (tenant_id, name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_role (
  tenant_id   VARCHAR(64) NOT NULL,
  user_id     VARCHAR(64) NOT NULL,
  role_id     VARCHAR(64) NOT NULL,
  PRIMARY KEY (tenant_id, user_id, role_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS resource_acl (
  acl_id        VARCHAR(64) PRIMARY KEY,
  tenant_id     VARCHAR(64) NOT NULL,
  resource_type VARCHAR(32) NOT NULL,   -- kb / app
  resource_id   VARCHAR(64) NOT NULL,
  principal     VARCHAR(64) NOT NULL,   -- user_id / group
  permission    VARCHAR(32) NOT NULL,   -- read / write / publish
  KEY idx_acl_resource (tenant_id, resource_type, resource_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS api_key (
  key_id       VARCHAR(64) PRIMARY KEY,
  tenant_id    VARCHAR(64) NOT NULL,
  app_id       VARCHAR(64),
  name         VARCHAR(128),
  key_hash     VARCHAR(128) NOT NULL,
  scopes       JSON,                    -- ["read","write","chat","publish"]
  ip_whitelist JSON,
  status       VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  expires_at   DATETIME(3),
  last_used_at DATETIME(3),
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_key_hash (key_hash),
  KEY idx_key_tenant (tenant_id, status)
) ENGINE=InnoDB;

-- ============ 领域模板 / 知识库 / 策略 / 索引版本（Platform 模块 3、8） ============
CREATE TABLE IF NOT EXISTS kb_template (
  template_id           VARCHAR(64) PRIMARY KEY,
  tenant_id             VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  name                  VARCHAR(128) NOT NULL,
  version               INT NOT NULL DEFAULT 1,
  policy_json           JSON NOT NULL,   -- chunking / retrieval / refusal / systemPrompt
  profile_preset_json   JSON,
  status                VARCHAR(24) NOT NULL DEFAULT 'PUBLISHED',
  created_at            DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS kb (
  kb_id                VARCHAR(64) PRIMARY KEY,
  tenant_id            VARCHAR(64) NOT NULL,
  name                 VARCHAR(128) NOT NULL,
  domain               VARCHAR(64),
  template_id          VARCHAR(64),
  embed_model          VARCHAR(128) DEFAULT 'bge-m3',
  dim                  INT DEFAULT 1024,
  chunk_policy_json    JSON,
  retrieval_policy_json JSON,
  status               VARCHAR(24) NOT NULL DEFAULT 'DRAFT', -- DRAFT/REVIEWING/PUBLISHED/DEPRECATED/ARCHIVED
  policy_version       INT NOT NULL DEFAULT 1,
  active_index_version VARCHAR(64) NOT NULL DEFAULT '',      -- 唯一真相，原子切换指针（v1.0 6.3）
  visibility           VARCHAR(24) NOT NULL DEFAULT 'PRIVATE',
  isolation_level      VARCHAR(24) NOT NULL DEFAULT 'shared',
  created_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_kb_tenant (tenant_id),
  CONSTRAINT fk_kb_template FOREIGN KEY (template_id) REFERENCES kb_template(template_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS kb_policy (
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  policy_version  INT NOT NULL,
  policy_json     JSON NOT NULL,         -- channels / top_k / rerank / refusal / citation_style / system_prompt / chunking
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (kb_id, policy_version)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS kb_index_version (
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  index_version   VARCHAR(64) NOT NULL,
  status          VARCHAR(24) NOT NULL DEFAULT 'BUILDING', -- BUILDING/READY/ACTIVE/ROLLBACK/EXPIRED
  doc_count       INT NOT NULL DEFAULT 0,
  chunk_count     INT NOT NULL DEFAULT 0,
  embed_model     VARCHAR(128) DEFAULT 'bge-m3',
  checksum        VARCHAR(128),
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  activated_at    DATETIME(3),
  PRIMARY KEY (kb_id, index_version)
) ENGINE=InnoDB;

-- ============ 文档 / 分块（v1.0 6.1 + ngram 全文） ============
CREATE TABLE IF NOT EXISTS kb_document (
  doc_id          VARCHAR(128) NOT NULL,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL,
  doc_name        VARCHAR(256) NOT NULL,
  doc_version     VARCHAR(64) NOT NULL,
  doc_type        VARCHAR(32),
  source_type     VARCHAR(32) DEFAULT 'upload', -- upload / url / connector / import
  source_uri      VARCHAR(512),
  checksum        VARCHAR(128),
  version_tag     VARCHAR(64),
  effective_date  VARCHAR(32),
  deprecated_at   VARCHAR(32),
  provenance      VARCHAR(32) DEFAULT 'human',  -- human / external / ai_assisted / ai_generated
  acl_tags        JSON,
  page_count      INT,
  status          VARCHAR(24) NOT NULL DEFAULT 'PENDING', -- PENDING/PARSING/CHUNKING/EMBEDDING/INDEXING/READY/FAILED
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (kb_id, doc_id, doc_version),
  KEY idx_doc_kb (kb_id),
  KEY idx_doc_tenant (tenant_id, kb_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS kb_chunk (
  chunk_id        VARCHAR(128) NOT NULL,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  index_version   VARCHAR(64) NOT NULL DEFAULT '',
  instance_id     INT,
  doc_id          VARCHAR(128) NOT NULL,
  doc_name        VARCHAR(256),
  doc_version     VARCHAR(64),
  page            INT,
  section         VARCHAR(512),
  heading_path    JSON,
  doc_type        VARCHAR(32),
  period_key      VARCHAR(64),
  obsolete        BOOLEAN NOT NULL DEFAULT FALSE,
  tags            JSON,
  acl             JSON,
  meta_json       JSON,                  -- 结构化筛选字段（edition / level / department…）
  char_start      INT,
  char_end        INT,
  token_count     INT,
  provenance      VARCHAR(32) DEFAULT 'human',
  version_tag     VARCHAR(64),
  effective_date  VARCHAR(32),
  deprecated_at   VARCHAR(32),
  source_uri      VARCHAR(512),
  checksum        VARCHAR(128),
  text            TEXT NOT NULL,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (kb_id, index_version, chunk_id),
  KEY idx_chunk_doc (kb_id, doc_id),
  KEY idx_chunk_tenant (tenant_id, kb_id, index_version),
  FULLTEXT KEY ft_chunk_text (text) WITH PARSER ngram
) ENGINE=InnoDB;

-- ============ 结构化表 / 实体 / 关系（对齐样例 store.json + v1.0 6.2） ============
CREATE TABLE IF NOT EXISTS table_series (
  series_id       INT PRIMARY KEY,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  series_code     VARCHAR(64) NOT NULL,
  type_code       VARCHAR(64) NOT NULL,
  series_name     VARCHAR(256) NOT NULL,
  unit            VARCHAR(128),
  dept            VARCHAR(128),
  cadence         VARCHAR(32),
  owner           VARCHAR(64),
  schema_version  INT NOT NULL DEFAULT 1
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS table_instance (
  instance_id     INT PRIMARY KEY,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  series_id       INT NOT NULL,
  version_seq     INT NOT NULL,
  is_latest       BOOLEAN NOT NULL DEFAULT TRUE,
  superseded_by   INT,
  effective_from  VARCHAR(32),
  obsolete        BOOLEAN NOT NULL DEFAULT FALSE,
  status          VARCHAR(32),
  acl             JSON,
  period_key      VARCHAR(64),
  period_start    VARCHAR(32),
  period_end      VARCHAR(32),
  confidence      DOUBLE,
  type_code       VARCHAR(64),
  doc_id          VARCHAR(128),
  doc_name        VARCHAR(256),
  doc_version     VARCHAR(64),
  page            INT,
  section         VARCHAR(512),
  tags            JSON,
  text            TEXT,
  source_hash     VARCHAR(128),
  KEY idx_inst_series (kb_id, series_id, is_latest)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS table_row (
  row_id          INT PRIMARY KEY,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  instance_id     INT NOT NULL,
  series_id       INT NOT NULL,
  period_key      VARCHAR(64),
  row_index       INT,
  doc_id          VARCHAR(128),
  doc_name        VARCHAR(256),
  doc_version     VARCHAR(64),
  page            INT,
  tag_codes       JSON,
  data            JSON NOT NULL,
  canonical       JSON,
  valid_from      VARCHAR(32),
  valid_to        VARCHAR(32),
  is_current      BOOLEAN NOT NULL DEFAULT TRUE,
  row_version     INT,
  change_type     VARCHAR(32),
  source_hash     VARCHAR(128),
  reviewed        BOOLEAN,
  text            TEXT,
  evidence        JSON,
  KEY idx_row_series (kb_id, series_id, period_key),
  KEY idx_row_instance (instance_id),
  FULLTEXT KEY ft_row_text (text) WITH PARSER ngram
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS entity (
  entity_id       INT PRIMARY KEY,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  entity_type     VARCHAR(32) NOT NULL,
  canonical_code  VARCHAR(64) NOT NULL,
  alias_codes     JSON,
  display_name    VARCHAR(256),
  unit            VARCHAR(128),
  KEY idx_entity_code (kb_id, canonical_code)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS entity_attr_history (
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  kb_id           VARCHAR(64) NOT NULL DEFAULT '',
  entity_id       INT NOT NULL,
  attr_key        VARCHAR(64) NOT NULL,
  value           VARCHAR(256),
  valid_from      VARCHAR(32),
  valid_to        VARCHAR(32),
  PRIMARY KEY (entity_id, attr_key, valid_from)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS entity_relation (
  relation_id     INT PRIMARY KEY,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  from_type       VARCHAR(32) NOT NULL,
  from_id         INT NOT NULL,
  to_type         VARCHAR(32) NOT NULL,
  to_id           INT NOT NULL,
  relation_type   VARCHAR(64) NOT NULL,
  confidence      DOUBLE,
  evidence        JSON,
  KEY idx_rel_from (kb_id, from_type, from_id),
  KEY idx_rel_to (kb_id, to_type, to_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS relation_def (
  rel_def_id      INT PRIMARY KEY,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  name            VARCHAR(256),
  from_series     INT,
  to_series       INT,
  join_keys       JSON,
  time_align      VARCHAR(64),
  agg_rule        JSON,
  semantics       VARCHAR(64),
  cardinality     VARCHAR(32),
  enabled         BOOLEAN,
  status          VARCHAR(32),
  reviewed_by     VARCHAR(64)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS change_log (
  change_id       INT PRIMARY KEY,
  kb_id           VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  instance_id     INT,
  row_id          INT,
  op              VARCHAR(32),
  before_data     JSON,
  after_data      JSON,
  reason          VARCHAR(512),
  actor           VARCHAR(64),
  occurred_at     VARCHAR(64)
) ENGINE=InnoDB;

-- ============ 应用 / Profile / 发布版本绑定（Platform 模块 6 + v2.0 7.1/7.4） ============
CREATE TABLE IF NOT EXISTS app (
  app_id          VARCHAR(64) PRIMARY KEY,
  tenant_id       VARCHAR(64) NOT NULL,
  app_slug        VARCHAR(64) NOT NULL,
  name            VARCHAR(128) NOT NULL,
  domain          VARCHAR(64),
  status          VARCHAR(24) NOT NULL DEFAULT 'DRAFT',
  profile_version INT NOT NULL DEFAULT 1,
  release_version INT NOT NULL DEFAULT 0,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_tenant_slug (tenant_id, app_slug),
  KEY idx_app_tenant (tenant_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS app_profile (
  app_id          VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  profile_version INT NOT NULL,
  profile_json    JSON NOT NULL,         -- 符合 app-profile.schema.json
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (app_id, profile_version)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS app_release_binding (
  app_id          VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  release_version INT NOT NULL,
  binding_json    JSON NOT NULL,         -- 符合 release-binding.schema.json（KB×策略×Profile×索引版本）
  status          VARCHAR(24) NOT NULL DEFAULT 'DRAFT',
  rollback_to     INT,
  published_at    DATETIME(3),
  published_by    VARCHAR(64),
  PRIMARY KEY (app_id, release_version),
  KEY idx_release_status (tenant_id, app_id, status)
) ENGINE=InnoDB;

-- ============ 黄金集 / 评测 / Gate（Platform 模块 5 + v2.0 第 11 章） ============
CREATE TABLE IF NOT EXISTS golden_set (
  golden_id       VARCHAR(64) PRIMARY KEY,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  kb_id           VARCHAR(64) NOT NULL,
  name            VARCHAR(128),
  version         INT NOT NULL DEFAULT 1,
  provenance      VARCHAR(128),
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_golden_kb (tenant_id, kb_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS golden_case (
  case_id         VARCHAR(64) NOT NULL,
  golden_id       VARCHAR(64) NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  question        TEXT NOT NULL,
  expect_json     JSON NOT NULL,         -- refuse / minCitation / blockTypes / mustContain / expectDocs
  expect_docs_json JSON,
  case_type       VARCHAR(16) DEFAULT 'pos', -- pos / neg / trap
  provenance      VARCHAR(128),
  PRIMARY KEY (golden_id, case_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS eval_run (
  eval_id            VARCHAR(64) PRIMARY KEY,
  tenant_id          VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  kb_id              VARCHAR(64) NOT NULL,
  policy_version     INT NOT NULL,
  index_version      VARCHAR(64) NOT NULL,
  passed             BOOLEAN NOT NULL,
  recall_at10        DOUBLE,             -- 真实期望文档命中 top-10 比例
  citation_accuracy  DOUBLE,
  refusal_accuracy   DOUBLE,
  details_json       JSON,
  gate_details_json  JSON,               -- 各门槛阈值与未通过原因
  evaluated_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_eval_kb (tenant_id, kb_id, evaluated_at)
) ENGINE=InnoDB;

-- ============ 会话 / 消息 / Prompt 版本（v1.0 6.1 / 11.3） ============
CREATE TABLE IF NOT EXISTS session (
  session_id    VARCHAR(64) PRIMARY KEY,
  tenant_id     VARCHAR(64) NOT NULL,
  app_id        VARCHAR(64) NOT NULL,
  user_id       VARCHAR(64),
  title         VARCHAR(256),
  status        VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_session_app (tenant_id, app_id, updated_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS message (
  message_id         VARCHAR(64) PRIMARY KEY,
  session_id         VARCHAR(64) NOT NULL,
  tenant_id          VARCHAR(64) NOT NULL,
  app_id             VARCHAR(64) NOT NULL,
  role               VARCHAR(16) NOT NULL, -- user / assistant
  content            TEXT NOT NULL,
  refs_json          JSON,
  trace_id           VARCHAR(64),
  model              VARCHAR(128),
  prompt_tokens      INT,
  completion_tokens  INT,
  cost_micro         BIGINT,
  feedback           VARCHAR(16),
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_message_session (tenant_id, session_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS prompt_template (
  prompt_id      VARCHAR(64) PRIMARY KEY,
  tenant_id      VARCHAR(64) NOT NULL,
  kb_id          VARCHAR(64) NOT NULL,
  scene          VARCHAR(64) NOT NULL,
  version        VARCHAR(32) NOT NULL,   -- semver
  content        TEXT NOT NULL,
  params_schema  JSON,
  status         VARCHAR(24) NOT NULL DEFAULT 'DRAFT',
  traffic_ratio  DOUBLE DEFAULT 0,
  eval_run_id    VARCHAR(64),
  created_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_prompt_version (tenant_id, kb_id, scene, version)
) ENGINE=InnoDB;

-- ============ 观测 / trace / 反馈 / 入库任务 / 沉淀 / 计量 / 台账 ============
CREATE TABLE IF NOT EXISTS trace (
  trace_id           VARCHAR(64) PRIMARY KEY,
  tenant_id          VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  app_id             VARCHAR(64),
  session_id         VARCHAR(64),
  message_id         VARCHAR(64),
  kb_id              VARCHAR(64),
  question           TEXT NOT NULL,
  answer             TEXT,
  refused            BOOLEAN NOT NULL DEFAULT FALSE,
  error_code         VARCHAR(64),
  status             VARCHAR(24) NOT NULL DEFAULT 'SUCCESS', -- SUCCESS / REFUSED / ERROR
  latency_ms         INT,
  ttft_ms            INT,
  prompt_tokens      INT,
  completion_tokens  INT,
  cost_micro         BIGINT,
  model              VARCHAR(128),
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_trace_app (tenant_id, app_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS trace_event (
  trace_id        VARCHAR(64) NOT NULL,
  seq             INT NOT NULL,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  event_type      VARCHAR(32) NOT NULL,  -- meta / reference / delta / usage / done / error / retrieval
  payload_json    JSON,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (trace_id, seq)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS feedback (
  feedback_id     VARCHAR(64) PRIMARY KEY,
  tenant_id       VARCHAR(64) NOT NULL DEFAULT 'tenant_default',
  app_id          VARCHAR(64),
  trace_id        VARCHAR(64) NOT NULL,
  session_id      VARCHAR(64),
  message_id      VARCHAR(64),
  vote            VARCHAR(16) NOT NULL,  -- up / down / correction
  correction      TEXT,
  status          VARCHAR(24) NOT NULL DEFAULT 'NEW', -- NEW / PROCESSED / IGNORED
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_feedback_trace (tenant_id, trace_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ingest_task (
  task_id          VARCHAR(64) PRIMARY KEY,
  tenant_id        VARCHAR(64) NOT NULL,
  kb_id            VARCHAR(64) NOT NULL,
  doc_id           VARCHAR(128),
  stage            VARCHAR(32) DEFAULT 'QUEUED', -- QUEUED/PARSE/CHUNK/EMBED/INDEX/VERIFY/DONE
  index_version    VARCHAR(64),
  status           VARCHAR(24) NOT NULL DEFAULT 'QUEUED', -- QUEUED/RUNNING/SUCCEEDED/FAILED/RETRY
  progress         INT NOT NULL DEFAULT 0,
  attempt          INT NOT NULL DEFAULT 0,
  error_code       VARCHAR(64),
  error_message    TEXT,
  idempotency_key  VARCHAR(128),
  payload_json     JSON,
  started_at       DATETIME(3),
  ended_at         DATETIME(3),
  created_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_task_kb (tenant_id, kb_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS qa_asset (
  qa_id              VARCHAR(64) PRIMARY KEY,
  tenant_id          VARCHAR(64) NOT NULL,
  kb_id              VARCHAR(64) NOT NULL,
  question           TEXT NOT NULL,
  answer             TEXT NOT NULL,
  source_message_id  VARCHAR(64),
  status             VARCHAR(24) NOT NULL DEFAULT 'candidate', -- candidate / approved / published
  usage_count        INT NOT NULL DEFAULT 0,
  provenance         VARCHAR(32) DEFAULT 'ai_assisted',
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_qa_kb (tenant_id, kb_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS knowledge_gap (
  gap_id            VARCHAR(64) PRIMARY KEY,
  tenant_id         VARCHAR(64) NOT NULL,
  kb_id             VARCHAR(64) NOT NULL,
  cluster_id        VARCHAR(64),
  sample_questions  JSON,
  hit_rate          DOUBLE,
  priority          VARCHAR(16),
  status            VARCHAR(24) NOT NULL DEFAULT 'OPEN', -- OPEN/IN_PROGRESS/RESOLVED
  created_at        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_gap_kb (tenant_id, kb_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS usage_record (
  usage_id           BIGINT AUTO_INCREMENT PRIMARY KEY,
  tenant_id          VARCHAR(64) NOT NULL,
  kb_id              VARCHAR(64),
  app_id             VARCHAR(64),
  scene              VARCHAR(32),       -- chat / embed / rerank / ingest
  prompt_tokens      INT NOT NULL DEFAULT 0,
  completion_tokens  INT NOT NULL DEFAULT 0,
  cost_micro         BIGINT NOT NULL DEFAULT 0,
  latency_ms         INT,
  ttft_ms            INT,
  ts                 DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_usage_tenant (tenant_id, ts),
  KEY idx_usage_app (tenant_id, app_id, ts)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS experiment (
  experiment_id  VARCHAR(64) PRIMARY KEY,
  tenant_id      VARCHAR(64) NOT NULL,
  kb_id          VARCHAR(64),
  category       VARCHAR(32) NOT NULL,  -- chunking / retrieval_ablation / threshold_scan / model_compare / prompt_version
  config_json    JSON,
  metrics_json   JSON,
  notes          TEXT,
  created_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_exp_kb (tenant_id, kb_id, category)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS audit_log (
  audit_id        BIGINT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       VARCHAR(64),
  actor           VARCHAR(64),
  action          VARCHAR(64) NOT NULL,
  resource        VARCHAR(128),
  before_json     JSON,
  after_json      JSON,
  detail_json     JSON,
  ip              VARCHAR(64),
  trace_id        VARCHAR(64),
  occurred_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_audit_time (occurred_at),
  KEY idx_audit_tenant (tenant_id, occurred_at)
) ENGINE=InnoDB;
