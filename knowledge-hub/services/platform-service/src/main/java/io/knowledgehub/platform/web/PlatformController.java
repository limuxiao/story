package io.knowledgehub.platform.web;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;

import com.networknt.schema.JsonSchema;
import com.networknt.schema.JsonSchemaFactory;
import com.networknt.schema.SpecVersion;
import com.networknt.schema.ValidationMessage;

import io.knowledgehub.platform.agent.AgentSseClient;
import io.knowledgehub.platform.config.MqConfig;
import io.knowledgehub.platform.config.QuotaService;
import io.knowledgehub.platform.config.RedisService;
import io.knowledgehub.platform.db.Db;
import io.knowledgehub.platform.security.AuthService;
import io.knowledgehub.platform.storage.S3StorageService;

/**
 * Platform 控制面 + 数据面编排（对齐 v1.0 第 06/08 章与 v2.0 第 05/07/11 章）：
 * 工作台 / 租户权限 / 知识库 / 文档接入 / 评测 Gate / 应用衍生发布回滚 / 观测沉淀。
 * 所有 /api/v1 接口按网关注入的 tenant_id 隔离；写操作留 audit_log；列表统一 items/nextCursor。
 */
@RestController
public class PlatformController {
    private final Db db;
    private final AgentSseClient agent;
    private final AuthService auth;
    private final QuotaService quota;
    private final RedisService redis;
    private final RabbitTemplate rabbit;
    private final S3StorageService s3;
    @Value("${kh.contracts.dir:../contracts}") private String contractsDir;

    public PlatformController(Db db, AgentSseClient agent, AuthService auth, QuotaService quota,
                              RedisService redis, RabbitTemplate rabbit, S3StorageService s3) {
        this.db = db;
        this.agent = agent;
        this.auth = auth;
        this.quota = quota;
        this.redis = redis;
        this.rabbit = rabbit;
        this.s3 = s3;
    }

    private static String newId(String prefix) {
        return prefix + "_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
    }

    @GetMapping("/health")
    public Map<String, Object> health() { return Map.of("status", "up", "service", "platform-service"); }

    private Map<String, Object> getTenantKb(String tenantId, String kbId) throws SQLException {
        Map<String, Object> kb = db.tenantOne(tenantId, "SELECT * FROM kb WHERE {tenant} AND kb_id=?", kbId);
        if (kb == null) throw new ApiException(HttpStatus.NOT_FOUND, "KB_NOT_FOUND", "知识库不存在或不属于当前租户");
        return kb;
    }

    private Map<String, Object> getTenantApp(String tenantId, String appSlug) throws SQLException {
        Map<String, Object> app = db.tenantOne(tenantId, "SELECT * FROM app WHERE {tenant} AND app_slug=?", appSlug);
        if (app == null) throw new ApiException(HttpStatus.NOT_FOUND, "APP_NOT_FOUND", "应用不存在或不属于当前租户");
        return app;
    }

    private void audit(String tenantId, String action, String resource, Object before, Object after) {
        try {
            db.update("INSERT INTO audit_log (tenant_id, actor, action, resource, before_json, after_json, ip, trace_id) "
                            + "VALUES (?,?,?,?,?,?,?,?)",
                    tenantId, TenantContext.userId() == null ? "api_key" : TenantContext.userId(),
                    action, resource, before == null ? null : Json.write(before),
                    after == null ? null : Json.write(after), TenantContext.clientIp(), TenantContext.traceId());
        } catch (Exception ignore) {
        }
    }

    // ---------- 工作台总览 ----------
    @GetMapping("/api/v1/workbench/overview")
    public Map<String, Object> overview() throws SQLException {
        String tenant = TenantContext.requireTenant();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("tenantId", tenant);
        for (String t : List.of("kb", "app", "kb_document", "golden_case", "eval_run", "trace", "feedback",
                "ingest_task", "qa_asset", "knowledge_gap")) {
            out.put(t, db.tenantOne(tenant, "SELECT COUNT(*) AS n FROM " + t + " WHERE {tenant}").get("n"));
        }
        int passed = Json.intVal(db.tenantOne(tenant,
                "SELECT COUNT(*) AS n FROM eval_run WHERE {tenant} AND passed=1").get("n"), 0);
        int failed = Json.intVal(db.tenantOne(tenant,
                "SELECT COUNT(*) AS n FROM eval_run WHERE {tenant} AND passed=0").get("n"), 0);
        out.put("gatePassed", passed);
        out.put("gateFailed", failed);
        out.put("gatePassRate", passed + failed == 0 ? 0.0 : round(passed / (double) (passed + failed)));
        var usage = db.tenantOne(tenant,
                "SELECT COALESCE(SUM(prompt_tokens + completion_tokens),0) AS tokens, "
                        + "COALESCE(SUM(cost_micro),0) AS costMicro, COUNT(*) AS calls FROM usage_record WHERE {tenant}");
        out.put("usage", usage);
        out.put("totalTokens", usage.get("tokens"));
        out.put("costMicro", usage.get("costMicro"));
        int gaps = Json.intVal(db.tenantOne(tenant,
                "SELECT COUNT(*) AS n FROM knowledge_gap WHERE {tenant}").get("n"), 0);
        int resolved = Json.intVal(db.tenantOne(tenant,
                "SELECT COUNT(*) AS n FROM knowledge_gap WHERE {tenant} AND status='RESOLVED'").get("n"), 0);
        out.put("coverageRate", gaps == 0 ? 1.0 : round(resolved / (double) gaps));
        out.put("pendingTasks", db.tenantOne(tenant,
                "SELECT COUNT(*) AS n FROM ingest_task WHERE {tenant} AND status IN ('QUEUED','RUNNING','RETRY')").get("n"));
        out.put("quota", quota.quotaOf(tenant));
        return out;
    }

    private static double round(double v) { return Math.round(v * 10000.0) / 10000.0; }

    // ---------- 领域模板库 ----------
    @GetMapping("/api/v1/templates")
    public Map<String, Object> templates(@RequestParam(required = false) String cursor,
                                         @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT template_id, tenant_id, name, version, status, policy_json, profile_preset_json, created_at "
                + "FROM kb_template WHERE {tenant}" + (c != null ? " AND template_id > ?" : "")
                + " ORDER BY template_id";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, c) : db.tenantPage(tenant, sql, lim);
        return ApiResponse.page(rows, "template_id", lim);
    }

    @PostMapping("/api/v1/templates")
    public Map<String, Object> upsertTemplate(@RequestBody Map<String, Object> body) throws SQLException {
        String tenant = TenantContext.requireTenant();
        String id = Json.firstStr(body, "templateId", "template_id");
        if (id == null || id.isBlank()) throw new ApiException(HttpStatus.BAD_REQUEST, "TEMPLATE_ID_REQUIRED", "templateId 必填");
        db.update("INSERT INTO kb_template (template_id, tenant_id, name, version, policy_json, profile_preset_json, status) "
                        + "VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name), version=VALUES(version), "
                        + "policy_json=VALUES(policy_json), profile_preset_json=VALUES(profile_preset_json), status=VALUES(status)",
                id, tenant, body.getOrDefault("name", id), Json.intVal(body.get("version"), 1),
                Json.write(body.get("policyJson") == null ? Map.of() : body.get("policyJson")),
                body.get("profilePresetJson") == null ? null : Json.write(body.get("profilePresetJson")),
                Json.str(body.getOrDefault("status", "PUBLISHED")));
        audit(tenant, "UPSERT_TEMPLATE", "/api/v1/templates", null, body);
        return Map.of("ok", true, "templateId", id, "tenantId", tenant);
    }

    // ---------- 租户与权限 ----------
    @GetMapping("/api/v1/tenants")
    public Map<String, Object> tenants() throws SQLException {
        String tenant = TenantContext.requireTenant();
        return ApiResponse.pageOf(db.tenantQuery(tenant,
                "SELECT tenant_id, name, plan, quota, status, isolation_level, data_region, budget_cents, created_at "
                        + "FROM tenant WHERE {tenant}"));
    }

    @PostMapping("/api/v1/tenants")
    public Map<String, Object> upsertTenant(@RequestBody Map<String, Object> body) throws SQLException {
        String current = TenantContext.requireTenant();
        String id = Json.firstStr(body, "tenantId", "tenant_id");
        // 修复 "null" 字符串与空 ID 的输入 bug
        if (id == null || id.isBlank() || "null".equals(id)) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "TENANT_ID_REQUIRED", "tenantId 必填且不能为 null");
        }
        if (!id.equals(current)) {
            boolean privileged = "API_KEY".equals(TenantContext.authType())
                    || auth.hasPermission(current, TenantContext.userId(), "*")
                    || auth.hasPermission(current, TenantContext.userId(), "tenant:write");
            if (!privileged) {
                throw new ApiException(HttpStatus.FORBIDDEN, "AUTH_TENANT_FORBIDDEN", "禁止跨租户创建或修改租户");
            }
        }
        Object quotaJson = body.get("quota");
        String q = quotaJson == null ? auth.defaultQuota() : Json.write(quotaJson);
        db.update("INSERT INTO tenant (tenant_id, name, plan, quota, status) VALUES (?,?,?,?,?) "
                        + "ON DUPLICATE KEY UPDATE name=VALUES(name), plan=VALUES(plan), quota=VALUES(quota), status=VALUES(status)",
                id, body.getOrDefault("name", id), body.getOrDefault("plan", "standard"), q,
                body.getOrDefault("status", "ACTIVE"));
        redis.cacheTenantQuota(id, q);
        audit(current, "UPSERT_TENANT", "/api/v1/tenants", null, Map.of("tenantId", id));
        return Map.of("ok", true, "tenantId", id);
    }

    @GetMapping("/api/v1/tenants/{tenantId}/api-keys")
    public Map<String, Object> apiKeys(@PathVariable String tenantId,
                                       @RequestParam(required = false) String cursor,
                                       @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        if (!tenant.equals(tenantId)) throw new ApiException(HttpStatus.FORBIDDEN, "AUTH_TENANT_FORBIDDEN", "禁止跨租户查询 API Key");
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT key_id, tenant_id, app_id, name, scopes, ip_whitelist, status, expires_at, created_at "
                + "FROM api_key WHERE {tenant}" + (c != null ? " AND key_id > ?" : "") + " ORDER BY key_id";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, c) : db.tenantPage(tenant, sql, lim);
        return ApiResponse.page(rows, "key_id", lim);
    }

    /** 签发 API Key：仅返回一次明文，库中只存 SHA-256 摘要（网关按 key_hash 解析租户）。 */
    @PostMapping("/api/v1/tenants/{tenantId}/api-keys")
    public Map<String, Object> issueApiKey(@PathVariable String tenantId,
                                           @RequestBody(required = false) Map<String, Object> body) throws Exception {
        String tenant = TenantContext.requireTenant();
        if (!tenant.equals(tenantId)) throw new ApiException(HttpStatus.FORBIDDEN, "AUTH_TENANT_FORBIDDEN", "禁止跨租户签发 API Key");
        Map<String, Object> b = body == null ? Map.of() : body;
        String raw = "kh_" + UUID.randomUUID().toString().replace("-", "");
        String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(raw.getBytes(StandardCharsets.UTF_8)));
        String keyId = newId("key");
        db.update("INSERT INTO api_key (key_id, tenant_id, app_id, name, key_hash, scopes, ip_whitelist, status) "
                        + "VALUES (?,?,?,?,?,?,?,'ACTIVE')",
                keyId, tenant, b.get("appId"), b.get("name"), hash,
                Json.write(b.getOrDefault("scopes", List.of("read", "write", "chat", "chat:stream", "publish"))),
                b.get("ipWhitelist") == null ? null : Json.write(b.get("ipWhitelist")));
        audit(tenant, "ISSUE_API_KEY", "/api/v1/tenants/" + tenantId + "/api-keys", null,
                Map.of("keyId", keyId, "scopes", b.getOrDefault("scopes", List.of())));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("keyId", keyId);
        out.put("apiKey", raw);
        out.put("tenantId", tenant);
        return out;
    }

    @PostMapping("/api/v1/api-keys/{keyId}/revoke")
    public Map<String, Object> revokeApiKey(@PathVariable String keyId) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int n = db.tenantUpdate(tenant, "UPDATE api_key SET status='REVOKED' WHERE {tenant} AND key_id=?", keyId);
        if (n == 0) throw new ApiException(HttpStatus.NOT_FOUND, "API_KEY_NOT_FOUND", "API Key 不存在或不属于当前租户");
        audit(tenant, "REVOKE_API_KEY", "/api/v1/api-keys/" + keyId, null, Map.of("status", "REVOKED"));
        return Map.of("ok", true, "keyId", keyId, "status", "REVOKED");
    }

    @GetMapping("/api/v1/audit")
    public Map<String, Object> audit(@RequestParam(required = false) String cursor,
                                     @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT * FROM audit_log WHERE {tenant}" + (c != null ? " AND audit_id < ?" : "")
                + " ORDER BY audit_id DESC";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, c) : db.tenantPage(tenant, sql, lim);
        return ApiResponse.page(rows, "audit_id", lim);
    }

    // ---------- 知识库与策略热更新 ----------
    @GetMapping("/api/v1/kbs")
    public Map<String, Object> kbs(@RequestParam(required = false) String cursor,
                                   @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT kb_id, tenant_id, name, domain, template_id, status, policy_version, "
                + "active_index_version, visibility, created_at, updated_at FROM kb WHERE {tenant}"
                + (c != null ? " AND kb_id > ?" : "") + " ORDER BY kb_id";
        List<Map<String, Object>> rows = c != null ? db.tenantPage(tenant, sql, lim, c) : db.tenantPage(tenant, sql, lim);
        return ApiResponse.page(rows, "kb_id", lim);
    }

    /** 建库向导：选领域模板 → 生成策略 v1 → 创建 KB（DRAFT）。 */
    @PostMapping("/api/v1/kbs")
    public Map<String, Object> createKb(@RequestBody Map<String, Object> body) throws SQLException {
        String tenant = TenantContext.requireTenant();
        quota.checkKbs(tenant);
        String name = Json.firstStr(body, "name");
        if (name == null || name.isBlank()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "KB_NAME_REQUIRED", "知识库名称必填");
        }
        String kbId = Json.firstStr(body, "kbId");
        if (kbId == null || kbId.isBlank()) kbId = newId("kb");
        if (db.tenantOne(tenant, "SELECT kb_id FROM kb WHERE {tenant} AND kb_id=?", kbId) != null) {
            throw new ApiException(HttpStatus.CONFLICT, "KB_ALREADY_EXISTS", "知识库 ID 已存在");
        }
        String templateId = Json.firstStr(body, "templateId", "template_id");
        Map<String, Object> policy = new LinkedHashMap<>();
        if (templateId != null) {
            var tpl = db.tenantOne(tenant, "SELECT policy_json FROM kb_template WHERE {tenant} AND template_id=?", templateId);
            if (tpl == null) {
                throw new ApiException(HttpStatus.NOT_FOUND, "TEMPLATE_NOT_FOUND", "领域模板不存在或不属于当前租户");
            }
            policy = normalizePolicy(Json.map(tpl.get("policy_json")));
        } else {
            policy = normalizePolicy(body.containsKey("policy") ? Json.map(body.get("policy")) : Map.of());
        }
        final String finalName = name;
        final String finalKbId = kbId;
        final Map<String, Object> finalPolicy = policy;
        db.tx(c -> {
            try (PreparedStatement ps = c.prepareStatement(
                    "INSERT INTO kb (kb_id, tenant_id, name, domain, template_id, embed_model, status, "
                            + "policy_version, active_index_version, visibility) VALUES (?,?,?,?,?,?,'DRAFT',1,'','PRIVATE')")) {
                ps.setString(1, finalKbId); ps.setString(2, tenant); ps.setString(3, finalName);
                ps.setString(4, Json.firstStr(body, "domain")); ps.setString(5, templateId);
                String embedModel = Json.firstStr(body, "embedModel", "embed_model");
                ps.setString(6, embedModel == null ? "bge-m3" : embedModel);
                ps.executeUpdate();
            }
            try (PreparedStatement ps = c.prepareStatement(
                    "INSERT INTO kb_policy (kb_id, policy_version, policy_json) VALUES (?,1,?)")) {
                ps.setString(1, finalKbId); ps.setString(2, Json.write(finalPolicy)); ps.executeUpdate();
            }
            return 0;
        });
        String safeTemplateId = templateId == null ? "" : templateId;
        audit(tenant, "CREATE_KB", "/api/v1/kbs", null, Map.of("kbId", kbId, "templateId", safeTemplateId));
        return Map.of("ok", true, "kbId", kbId, "tenantId", tenant, "policyVersion", 1,
                "templateId", safeTemplateId);
    }

    private static Map<String, Object> normalizePolicy(Map<String, Object> raw) {
        Map<String, Object> policy = new LinkedHashMap<>(raw);
        Map<String, Object> retrieval = Json.map(raw.get("retrieval"));
        if (!policy.containsKey("channels")) policy.put("channels", retrieval.getOrDefault("channels", List.of("entity", "lexical", "vector")));
        if (!policy.containsKey("top_k")) policy.put("top_k", retrieval.getOrDefault("topK", 8));
        if (!policy.containsKey("rerank")) policy.put("rerank", retrieval.getOrDefault("rerank", true));
        if (!policy.containsKey("refusal")) policy.put("refusal", raw.getOrDefault("refusal", Map.of("mode", "hard", "min_score", 0.42)));
        if (!policy.containsKey("citation_style")) policy.put("citation_style", "[n]");
        if (!policy.containsKey("system_prompt")) policy.put("system_prompt", raw.getOrDefault("systemPrompt", "仅依据给定证据回答，并标注引用编号。"));
        return policy;
    }

    @GetMapping("/api/v1/kbs/{kbId}")
    public Map<String, Object> kb(@PathVariable String kbId) throws SQLException {
        return getTenantKb(TenantContext.requireTenant(), kbId);
    }

    @PutMapping("/api/v1/kbs/{kbId}/policy")
    public Map<String, Object> updatePolicy(@PathVariable String kbId,
                                            @RequestBody Map<String, Object> policy) throws SQLException {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        int next = db.tx(c -> {
            int v;
            try (PreparedStatement ps = c.prepareStatement("SELECT COALESCE(MAX(policy_version),0)+1 FROM kb_policy WHERE kb_id=?")) {
                ps.setString(1, kbId);
                try (ResultSet rs = ps.executeQuery()) { rs.next(); v = rs.getInt(1); }
            }
            try (PreparedStatement ps = c.prepareStatement("INSERT INTO kb_policy (kb_id, policy_version, policy_json) VALUES (?,?,?)")) {
                ps.setString(1, kbId); ps.setInt(2, v); ps.setString(3, Json.write(policy)); ps.executeUpdate();
            }
            try (PreparedStatement ps = c.prepareStatement("UPDATE kb SET policy_version=? WHERE kb_id=? AND tenant_id=?")) {
                ps.setInt(1, v); ps.setString(2, kbId); ps.setString(3, tenant); ps.executeUpdate();
            }
            return v;
        });
        audit(tenant, "UPDATE_KB_POLICY", "/api/v1/kbs/" + kbId + "/policy", null, Map.of("policyVersion", next));
        return Map.of("ok", true, "policyVersion", next);
    }

    // ---------- 文档接入 / RustFS 存储 / 切分预览 ----------
    @GetMapping("/api/v1/kbs/{kbId}/documents")
    public Map<String, Object> documents(@PathVariable String kbId,
                                         @RequestParam(required = false) String cursor,
                                         @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT doc_id, doc_name, doc_version, doc_type, source_type, source_uri, checksum, "
                + "version_tag, provenance, acl_tags, status, created_at FROM kb_document "
                + "WHERE {tenant} AND kb_id=?" + (c != null ? " AND doc_id > ?" : "") + " ORDER BY doc_id";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, kbId, c)
                : db.tenantPage(tenant, sql, lim, kbId);
        return ApiResponse.page(rows, "doc_id", lim);
    }

    /** 上传文档到 RustFS/S3 并记录 kb_document（checksum / provenance / acl_tags）。 */
    @PostMapping(value = "/api/v1/kbs/{kbId}/documents", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public Map<String, Object> uploadDocument(@PathVariable String kbId,
                                              @RequestPart("file") MultipartFile file,
                                              @RequestParam(required = false) String docId,
                                              @RequestParam(required = false) String docVersion,
                                              @RequestParam(required = false) String docType,
                                              @RequestParam(required = false) String sourceType,
                                              @RequestParam(required = false) String versionTag,
                                              @RequestParam(required = false) String effectiveDate,
                                              @RequestParam(required = false) String provenance,
                                              @RequestParam(required = false) String aclTags,
                                              @RequestParam(defaultValue = "false") boolean presign) throws Exception {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        quota.checkDocs(tenant);
        if (file.isEmpty()) throw new ApiException(HttpStatus.BAD_REQUEST, "DOC_EMPTY", "上传文件不能为空");
        String name = file.getOriginalFilename() == null ? "document" : file.getOriginalFilename();
        String id = (docId == null || docId.isBlank()) ? newId("doc") : docId;
        String ver = (docVersion == null || docVersion.isBlank()) ? "v1" : docVersion;
        byte[] bytes = file.getBytes();
        String checksum = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        String objectKey = s3.objectKey(tenant, kbId, id, ver, name);
        String contentType = file.getContentType() == null ? "application/octet-stream" : file.getContentType();
        if (presign) {
            Map<String, Object> out = s3.presignPut(objectKey, contentType);
            out.put("ok", true);
            out.put("docId", id);
            out.put("docVersion", ver);
            out.put("checksum", checksum);
            return out;
        }
        s3.putObject(objectKey, bytes, contentType);
        String acl = aclTags == null || aclTags.isBlank() ? Json.write(List.of()) : aclTags;
        db.update("INSERT INTO kb_document (doc_id, kb_id, tenant_id, doc_name, doc_version, doc_type, "
                        + "source_type, source_uri, checksum, version_tag, effective_date, provenance, acl_tags, status) "
                        + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'PENDING') ON DUPLICATE KEY UPDATE doc_name=VALUES(doc_name), "
                        + "source_uri=VALUES(source_uri), checksum=VALUES(checksum), provenance=VALUES(provenance), "
                        + "acl_tags=VALUES(acl_tags), status='PENDING'",
                id, kbId, tenant, name, ver, docType,
                sourceType == null ? "upload" : sourceType, objectKey, checksum,
                versionTag, effectiveDate, provenance == null ? "human" : provenance, acl);
        try {
            MqConfig.publish(rabbit, MqConfig.EX_EVENT, "doc.ready", id, Map.of(
                    "tenant_id", tenant, "kb_id", kbId, "doc_id", id, "doc_version", ver,
                    "checksum", checksum, "object_key", objectKey));
        } catch (Exception ignore) {
        }
        audit(tenant, "UPLOAD_DOCUMENT", "/api/v1/kbs/" + kbId + "/documents", null,
                Map.of("docId", id, "docVersion", ver, "checksum", checksum));
        return Map.of("ok", true, "docId", id, "docVersion", ver, "checksum", checksum,
                "objectKey", objectKey, "status", "PENDING", "tenantId", tenant);
    }

    /** 切分预览：优先读 kb_chunk，未入库时从对象存储读取文本做确定性预览切分。 */
    @GetMapping("/api/v1/kbs/{kbId}/documents/{docId}/preview")
    public Map<String, Object> previewDocument(@PathVariable String kbId, @PathVariable String docId,
                                               @RequestParam(required = false) String cursor,
                                               @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT chunk_id, doc_id, doc_name, doc_version, page, section, char_start, char_end, "
                + "token_count, text FROM kb_chunk WHERE {tenant} AND kb_id=? AND doc_id=?"
                + (c != null ? " AND chunk_id > ?" : "") + " ORDER BY chunk_id";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, kbId, docId, c)
                : db.tenantPage(tenant, sql, lim, kbId, docId);
        if (!rows.isEmpty()) {
            Map<String, Object> out = ApiResponse.page(rows, "chunk_id", lim);
            out.put("docId", docId);
            out.put("source", "kb_chunk");
            return out;
        }
        var doc = db.tenantOne(tenant,
                "SELECT doc_name, doc_version, source_uri FROM kb_document WHERE {tenant} AND kb_id=? AND doc_id=? LIMIT 1",
                kbId, docId);
        List<Map<String, Object>> preview = new ArrayList<>();
        String source = "none";
        if (doc != null && doc.get("source_uri") != null) {
            String text = s3.readObjectText(String.valueOf(doc.get("source_uri")), 256 * 1024);
            if (text != null) {
                source = "object_storage";
                int size = 800;
                for (int i = 0, idx = 1; i < text.length(); i += size, idx++) {
                    int end = Math.min(text.length(), i + size);
                    preview.add(Map.of("chunkId", "preview_" + docId + "_" + idx, "idx", idx,
                            "charStart", i, "charEnd", end,
                            "text", text.substring(i, end)));
                }
            }
        }
        Map<String, Object> out = ApiResponse.pageOf(preview);
        out.put("docId", docId);
        out.put("source", source);
        return out;
    }

    /** 触发入库管线：写 ingest_task 并发布 RabbitMQ kb.ingest（失败不伪装 QUEUED）。 */
    @PostMapping("/api/v1/kbs/{kbId}/ingest")
    public Map<String, Object> createIngestTask(@PathVariable String kbId,
                                                @RequestBody(required = false) Map<String, Object> body) throws Exception {
        String tenant = TenantContext.requireTenant();
        var kb = getTenantKb(tenant, kbId);
        Map<String, Object> b = body == null ? Map.of() : body;
        String taskId = newId("task");
        String idempotencyKey = TenantContext.traceId() + ":" + taskId;
        db.update("INSERT INTO ingest_task (task_id, tenant_id, kb_id, doc_id, stage, index_version, status, "
                        + "progress, attempt, idempotency_key, payload_json) VALUES (?,?,?,?,'QUEUED',?,'QUEUED',0,0,?,?)",
                taskId, tenant, kbId, Json.firstStr(b, "docId", "doc_ids"),
                Json.firstStr(b, "indexVersion"), idempotencyKey, Json.write(b));
        Map<String, Object> event = new LinkedHashMap<>();
        event.put("trace_id", TenantContext.traceId());
        event.put("tenant_id", tenant);
        event.put("task_id", taskId);
        event.put("kb_id", kbId);
        event.put("doc_id", Json.firstStr(b, "docId", "doc_ids"));
        event.put("index_version", kb.get("active_index_version"));
        event.put("stage", "QUEUED");
        event.put("idempotency_key", idempotencyKey);
        event.put("payload", b);
        try {
            MqConfig.publish(rabbit, MqConfig.EX_INGEST, "ingest.parse", taskId, event);
        } catch (Exception e) {
            db.update("UPDATE ingest_task SET status='FAILED', stage='QUEUED', error_code='MQ_PUBLISH_FAILED', "
                    + "error_message=? WHERE task_id=? AND tenant_id=?", "RabbitMQ 发布失败", taskId, tenant);
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "MQ_PUBLISH_FAILED", "入库任务消息发布失败");
        }
        audit(tenant, "CREATE_INGEST_TASK", "/api/v1/kbs/" + kbId + "/ingest", null, Map.of("taskId", taskId));
        return Map.of("ok", true, "taskId", taskId, "status", "QUEUED", "stage", "QUEUED");
    }

    @GetMapping("/api/v1/kbs/{kbId}/tasks")
    public Map<String, Object> tasks(@PathVariable String kbId,
                                     @RequestParam(required = false) String cursor,
                                     @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT task_id, kb_id, doc_id, stage, status, progress, attempt, error_code, "
                + "error_message, created_at, updated_at FROM ingest_task WHERE {tenant} AND kb_id=?"
                + (c != null ? " AND created_at < ?" : "") + " ORDER BY created_at DESC";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, kbId, c)
                : db.tenantPage(tenant, sql, lim, kbId);
        return ApiResponse.page(rows, "created_at", lim);
    }

    // ---------- 黄金集与评测 Gate ----------
    @GetMapping("/api/v1/kbs/{kbId}/golden")
    public Map<String, Object> golden(@PathVariable String kbId,
                                      @RequestParam(required = false) String cursor,
                                      @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT gc.case_id, gc.question, gc.expect_json, gc.expect_docs_json, gc.case_type, gc.provenance "
                + "FROM golden_case gc JOIN golden_set gs ON gs.golden_id=gc.golden_id "
                + "WHERE gc.{tenant} AND gs.tenant_id=gc.tenant_id AND gs.kb_id=?"
                + (c != null ? " AND gc.case_id > ?" : "") + " ORDER BY gc.case_id";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, kbId, c)
                : db.tenantPage(tenant, sql, lim, kbId);
        return ApiResponse.page(rows, "case_id", lim);
    }

    @PostMapping("/api/v1/kbs/{kbId}/golden/{caseId}")
    public Map<String, Object> upsertGolden(@PathVariable String kbId, @PathVariable String caseId,
                                            @RequestBody Map<String, Object> body) throws SQLException {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        String goldenId = "gs_" + kbId + "_v1";
        db.update("INSERT INTO golden_set (golden_id, tenant_id, kb_id, name, version) VALUES (?,?,?,'默认黄金集',1) "
                        + "ON DUPLICATE KEY UPDATE name=VALUES(name)",
                goldenId, tenant, kbId);
        Object expectDocs = body.get("expectDocs") == null ? body.get("expect_docs") : body.get("expectDocs");
        db.update("INSERT INTO golden_case (case_id, golden_id, tenant_id, question, expect_json, "
                        + "expect_docs_json, case_type, provenance) VALUES (?,?,?,?,?,?,?,?) "
                        + "ON DUPLICATE KEY UPDATE tenant_id=VALUES(tenant_id), question=VALUES(question), "
                        + "expect_json=VALUES(expect_json), expect_docs_json=VALUES(expect_docs_json), "
                        + "case_type=VALUES(case_type), provenance=VALUES(provenance)",
                caseId, goldenId, tenant, body.get("question"),
                Json.write(body.get("expect") == null ? Map.of() : body.get("expect")),
                expectDocs == null ? null : Json.write(expectDocs),
                body.getOrDefault("caseType", "pos"), body.get("provenance"));
        audit(tenant, "UPSERT_GOLDEN", "/api/v1/kbs/" + kbId + "/golden/" + caseId, null, body);
        return Map.of("ok", true, "caseId", caseId);
    }

    /** 真实 Recall@10 / 引用正确率 / 拒答准确率 Gate；任何 error 帧（含 MODEL_NOT_CONFIGURED）直接判失败。 */
    @PostMapping("/api/v1/kbs/{kbId}/eval")
    public Map<String, Object> runEval(@PathVariable String kbId) throws Exception {
        String tenant = TenantContext.requireTenant();
        var kb = getTenantKb(tenant, kbId);
        String activeIndex = Json.str(kb.get("active_index_version"));
        if (activeIndex.isBlank()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "KB_NOT_PUBLISHED", "知识库尚无生效索引版本");
        }
        var policyRow = db.tenantOne(tenant,
                "SELECT p.policy_json FROM kb_policy p JOIN kb k ON k.kb_id=p.kb_id "
                        + "WHERE k.{tenant} AND p.kb_id=? AND p.policy_version=?",
                kbId, kb.get("policy_version"));
        if (policyRow == null) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "POLICY_NOT_FOUND", "未找到当前策略版本");
        }
        Map<String, Object> policy = Json.map(policyRow.get("policy_json"));
        List<Map<String, Object>> cases = goldenCases(tenant, kbId);
        if (cases.isEmpty()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "GOLDEN_SET_EMPTY", "黄金集为空，无法评测");
        }

        int recallDenom = 0, recallHit = 0;
        int citationDenom = 0, citationHit = 0;
        int refusalDenom = 0, refusalHit = 0;
        List<Map<String, Object>> details = new ArrayList<>();
        List<Map<String, Object>> caseErrors = new ArrayList<>();
        for (Map<String, Object> c : cases) {
            Map<String, Object> expect = Json.map(c.get("expect_json"));
            List<String> expectDocs = Json.strList(expect.containsKey("expectDocs")
                    ? expect.get("expectDocs") : (expect.containsKey("expect_docs")
                    ? expect.get("expect_docs") : c.get("expect_docs_json")));
            boolean wantRefuse = Json.bool(expect.get("refuse"));

            Map<String, Object> req = new LinkedHashMap<>();
            req.put("trace_id", newId("eval"));
            req.put("app_id", "eval");
            req.put("tenant_id", tenant);
            req.put("kb_ids", List.of(kbId));
            req.put("question", c.get("question"));
            req.put("policy", policy);
            SsePayload p;
            try {
                p = parseFrames(agent.collect(req));
            } catch (Exception e) {
                p = new SsePayload();
                p.hasError = true;
                p.errorCode = "AGENT_CALL_FAILED";
            }
            if (p.hasError) {
                caseErrors.add(Map.of("caseId", c.get("case_id"), "errorCode", p.errorCode,
                        "reason", "Agent 返回 error 事件，禁止计为成功拒答或成功引用"));
            }
            // 真实 Recall@10：期望文档与 reference 的 top-10 candidateDocIds 求交
            if (!expectDocs.isEmpty()) {
                recallDenom++;
                List<String> top10 = p.candidateDocIds.size() > 10
                        ? p.candidateDocIds.subList(0, 10) : p.candidateDocIds;
                Set<String> expSet = new HashSet<>(expectDocs);
                if (top10.stream().anyMatch(expSet::contains)) recallHit++;
            }
            boolean ok;
            if (wantRefuse) {
                refusalDenom++;
                // error 帧绝不视为正确拒答
                ok = !p.hasError && p.refused;
                if (ok) refusalHit++;
            } else {
                citationDenom++;
                int minCitation = Json.intVal(expect.get("minCitation"), 0);
                boolean blockTypesOk = p.blockTypes.containsAll(Json.strList(expect.get("blockTypes")));
                final SsePayload fp = p;
                boolean mustContainOk = Json.strList(expect.get("mustContain")).stream()
                        .allMatch(kw -> fp.answer.toString().contains(kw)
                                || fp.evidenceText.toString().contains(kw));
                boolean citationOk = minCitation <= 0 || p.citationCount >= minCitation;
                ok = !p.hasError && !p.refused && citationOk && blockTypesOk && mustContainOk;
                if (ok) citationHit++;
            }
            details.add(Map.of("caseId", c.get("case_id"), "passed", ok, "refused", p.refused,
                    "errorCode", p.errorCode, "candidateDocIds", p.candidateDocIds,
                    "expectDocs", expectDocs, "blockTypes", p.blockTypes));
        }
        double recallAt10 = recallDenom == 0 ? 1.0 : round(recallHit / (double) recallDenom);
        double citationAcc = citationDenom == 0 ? 1.0 : round(citationHit / (double) citationDenom);
        double refusalAcc = refusalDenom == 0 ? 1.0 : round(refusalHit / (double) refusalDenom);
        final double RECALL_MIN = 0.85, CITATION_MIN = 0.90, REFUSAL_MIN = 0.90;
        List<Map<String, Object>> gateReasons = new ArrayList<>();
        if (recallAt10 < RECALL_MIN) gateReasons.add(Map.of("metric", "recallAt10", "threshold", RECALL_MIN,
                "actual", recallAt10, "reason", "Recall@10 低于 0.85"));
        if (citationAcc < CITATION_MIN) gateReasons.add(Map.of("metric", "citationAccuracy", "threshold", CITATION_MIN,
                "actual", citationAcc, "reason", "引用正确率低于 0.90"));
        if (refusalAcc < REFUSAL_MIN) gateReasons.add(Map.of("metric", "refusalAccuracy", "threshold", REFUSAL_MIN,
                "actual", refusalAcc, "reason", "拒答准确率低于 0.90"));
        for (Map<String, Object> ce : caseErrors) {
            gateReasons.add(Map.of("metric", "agentError", "caseId", ce.get("caseId"),
                    "code", ce.get("errorCode"), "reason", ce.get("reason")));
        }
        boolean passed = gateReasons.isEmpty();
        Map<String, Object> gateDetails = Map.of(
                "thresholds", Map.of("recallAt10", RECALL_MIN, "citationAccuracy", CITATION_MIN,
                        "refusalAccuracy", REFUSAL_MIN),
                "metrics", Map.of("recallAt10", recallAt10, "citationAccuracy", citationAcc,
                        "refusalAccuracy", refusalAcc, "recallEvaluatedCases", recallDenom),
                "passed", passed, "reasons", gateReasons, "caseErrors", caseErrors);
        String evalId = newId("eval");
        db.update("INSERT INTO eval_run (eval_id, tenant_id, kb_id, policy_version, index_version, passed, "
                        + "recall_at10, citation_accuracy, refusal_accuracy, details_json, gate_details_json) "
                        + "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                evalId, tenant, kbId, kb.get("policy_version"), activeIndex, passed ? 1 : 0,
                recallAt10, citationAcc, refusalAcc, Json.write(details), Json.write(gateDetails));
        audit(tenant, "RUN_EVAL", "/api/v1/kbs/" + kbId + "/eval", null,
                Map.of("evalId", evalId, "passed", passed, "gateReasons", gateReasons));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("evalId", evalId);
        out.put("kbId", kbId);
        out.put("passed", passed);
        out.put("recallAt10", recallAt10);
        out.put("citationAccuracy", citationAcc);
        out.put("refusalAccuracy", refusalAcc);
        out.put("gateReasons", gateReasons);
        out.put("details", details);
        return out;
    }

    private List<Map<String, Object>> goldenCases(String tenant, String kbId) throws SQLException {
        return db.tenantQuery(tenant,
                "SELECT gc.case_id, gc.question, gc.expect_json, gc.expect_docs_json FROM golden_case gc "
                        + "JOIN golden_set gs ON gs.golden_id=gc.golden_id "
                        + "WHERE gc.{tenant} AND gs.tenant_id=gc.tenant_id AND gs.kb_id=? ORDER BY gc.case_id", kbId);
    }

    /** 解析 Agent SSE reference 帧中的 candidateDocIds、blocks 以及 delta 答案、error 帧。 */
    static SsePayload parseFrames(List<AgentSseClient.SseFrame> frames) {
        SsePayload p = new SsePayload();
        Set<String> docs = new LinkedHashSet<>();
        for (AgentSseClient.SseFrame f : frames) {
            Map<String, Object> d = f.json();
            if (d.isEmpty()) continue;
            switch (f.event() == null ? "" : f.event()) {
                case "reference" -> {
                    docs.addAll(Json.strList(d.containsKey("candidateDocIds")
                            ? d.get("candidateDocIds") : d.get("candidate_doc_ids")));
                    for (Object b : Json.list(d.get("blocks"))) {
                        Map<String, Object> bm = Json.map(b);
                        String type = Json.str(bm.get("type"));
                        p.blockTypes.add(type);
                        if ("citation".equals(type)) {
                            p.citationCount++;
                            String docId = Json.firstStr(bm, "docId", "doc_id");
                            if (docId != null) docs.add(docId);
                            String txt = Json.firstStr(bm, "text");
                            if (txt != null) p.evidenceText.append(txt).append('\n');
                        } else if ("kv".equals(type) || "table".equals(type)) {
                            String txt = Json.write(bm);
                            if (txt != null) p.evidenceText.append(txt).append('\n');
                        }
                    }
                    if (d.containsKey("refusal") && d.get("refusal") != null
                            && !"null".equals(String.valueOf(d.get("refusal")))) p.refused = true;
                }
                case "delta" -> {
                    if (d.get("text") != null) p.answer.append(d.get("text"));
                }
                case "done" -> {
                    if (Json.bool(d.get("refused"))) p.refused = true;
                    if (d.get("citations") instanceof List<?> l) p.citationCount = Math.max(p.citationCount, l.size());
                }
                case "error" -> {
                    p.hasError = true;
                    if (p.errorCode.isBlank()) p.errorCode = Json.firstStr(d, "code", "errorCode");
                    if (p.errorCode.isBlank()) p.errorCode = "EVAL_AGENT_ERROR";
                }
                default -> { }
            }
        }
        p.candidateDocIds.addAll(docs);
        return p;
    }

    static final class SsePayload {
        final StringBuilder answer = new StringBuilder();
        final StringBuilder evidenceText = new StringBuilder();
        final Set<String> blockTypes = new LinkedHashSet<>();
        final List<String> candidateDocIds = new ArrayList<>();
        int citationCount = 0;
        boolean refused = false;
        boolean hasError = false;
        String errorCode = "";
    }

    @GetMapping("/api/v1/kbs/{kbId}/eval")
    public Map<String, Object> evalHistory(@PathVariable String kbId,
                                           @RequestParam(required = false) String cursor,
                                           @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        getTenantKb(tenant, kbId);
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT * FROM eval_run WHERE {tenant} AND kb_id=?"
                + (c != null ? " AND evaluated_at < ?" : "") + " ORDER BY evaluated_at DESC";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, kbId, c)
                : db.tenantPage(tenant, sql, lim, kbId);
        return ApiResponse.page(rows, "evaluated_at", lim);
    }

    // ---------- 应用管理与发布 / 回滚 ----------
    @GetMapping("/api/v1/apps")
    public Map<String, Object> apps(@RequestParam(required = false) String cursor,
                                    @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT app_id, tenant_id, app_slug, name, domain, status, profile_version, release_version, "
                + "created_at, updated_at FROM app WHERE {tenant}"
                + (c != null ? " AND app_id > ?" : "") + " ORDER BY app_id";
        List<Map<String, Object>> rows = c != null ? db.tenantPage(tenant, sql, lim, c) : db.tenantPage(tenant, sql, lim);
        return ApiResponse.page(rows, "app_id", lim);
    }

    /** 对外 Profile：公开路由按 app_slug 定位租户，受保护路由直接使用网关注入的 tenant_id。 */
    @GetMapping("/api/v1/apps/{appSlug}/profile")
    public Map<String, Object> profile(@PathVariable String appSlug) throws SQLException {
        String tenant = resolvePublicAppTenant(appSlug);
        return loadPublishedProfile(tenant, appSlug);
    }

    static String resolveAppTenant(Db db, String appSlug, String headerTenant) throws SQLException {
        if (headerTenant != null && !headerTenant.isBlank()) {
            var row = db.tenantOne(headerTenant, "SELECT tenant_id FROM app WHERE {tenant} AND app_slug=?", appSlug);
            if (row != null) return headerTenant;
        }
        List<Map<String, Object>> rows = db.query("SELECT tenant_id FROM app WHERE app_slug=?", appSlug);
        if (rows.size() == 1) return String.valueOf(rows.get(0).get("tenant_id"));
        throw new ApiException(HttpStatus.NOT_FOUND, "APP_NOT_FOUND", "应用不存在或存在多个同名应用，请提供 X-Tenant-Id");
    }

    private String resolvePublicAppTenant(String appSlug) throws SQLException {
        return resolveAppTenant(db, appSlug, TenantContext.tenantId());
    }

    public static Map<String, Object> loadPublishedProfile(Db db, String tenant, String appSlug) throws SQLException {
        var app = db.tenantOne(tenant, "SELECT app_id, profile_version FROM app WHERE {tenant} AND app_slug=?", appSlug);
        if (app == null) throw new ApiException(HttpStatus.NOT_FOUND, "APP_NOT_FOUND", "应用不存在");
        int profileVersion = Json.intVal(app.get("profile_version"), 1);
        var active = db.tenantOne(tenant,
                "SELECT binding_json FROM app_release_binding WHERE {tenant} AND app_id=? AND status='PUBLISHED' "
                        + "ORDER BY release_version DESC LIMIT 1", app.get("app_id"));
        if (active != null) {
            for (Object b : Json.list(Json.map(active.get("binding_json")).get("bindings"))) {
                Map<String, Object> bm = Json.map(b);
                profileVersion = Math.max(profileVersion, Json.intVal(bm.get("profileVersion"), profileVersion));
            }
        }
        var row = db.tenantOne(tenant,
                "SELECT profile_json FROM app_profile WHERE {tenant} AND app_id=? AND profile_version=?",
                app.get("app_id"), profileVersion);
        if (row == null) {
            row = db.tenantOne(tenant,
                    "SELECT profile_json FROM app_profile WHERE {tenant} AND app_id=? ORDER BY profile_version DESC LIMIT 1",
                    app.get("app_id"));
        }
        if (row == null) throw new ApiException(HttpStatus.NOT_FOUND, "APP_PROFILE_NOT_FOUND", "应用 Profile 不存在");
        String json = String.valueOf(row.get("profile_json"));
        try {
            validateSchema(json, "app-profile.schema.json");
        } catch (Exception e) {
            throw new ApiException(HttpStatus.INTERNAL_SERVER_ERROR, "PROFILE_CONTRACT_VIOLATION",
                    "Profile 不符合契约", Map.of("detail", Json.truncate(e.getMessage(), 300)));
        }
        return Json.readMap(json);
    }

    private Map<String, Object> loadPublishedProfile(String tenant, String appSlug) throws SQLException {
        return loadPublishedProfile(db, tenant, appSlug);
    }

    @GetMapping("/api/v1/apps/{appSlug}/releases")
    public Map<String, Object> releases(@PathVariable String appSlug,
                                        @RequestParam(required = false) String cursor,
                                        @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        var app = getTenantApp(tenant, appSlug);
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT release_version, status, published_at, published_by, rollback_to, binding_json "
                + "FROM app_release_binding WHERE {tenant} AND app_id=?"
                + (c != null ? " AND release_version < ?" : "") + " ORDER BY release_version DESC";
        List<Map<String, Object>> rows = c != null
                ? db.tenantPage(tenant, sql, lim, app.get("app_id"), c)
                : db.tenantPage(tenant, sql, lim, app.get("app_id"));
        return ApiResponse.page(rows, "release_version", lim);
    }

    /** 一键衍生应用（修复 null 强转与 REPLACE INTO 外键风险）。 */
    @PostMapping("/api/v1/apps/derive")
    public Map<String, Object> deriveApp(@RequestBody Map<String, Object> body) throws Exception {
        String tenant = TenantContext.requireTenant();
        String kbId = Json.firstStr(body, "kbId", "kb_ids");
        String slug = Json.firstStr(body, "appSlug", "app_slug");
        if (kbId == null || slug == null || !slug.matches("^[a-z0-9-]+$")) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_DERIVE_PARAMS",
                    "kbId 与合法的 appSlug（小写字母/数字/连字符）必填");
        }
        getTenantKb(tenant, kbId);
        String appId = "app_" + slug.replace("-", "_");
        String name = Json.firstStr(body, "name");
        if (name == null || name.isBlank()) name = slug;
        Map<String, Object> profile = new LinkedHashMap<>();
        profile.put("appId", appId);
        profile.put("appSlug", slug);
        profile.put("name", name);
        profile.put("status", "DRAFT");
        profile.put("profileVersion", 1);
        profile.put("kbIds", List.of(kbId));
        Map<String, Object> brand = new LinkedHashMap<>();
        brand.put("primaryColor", Json.firstStr(body, "primaryColor") == null ? "#1F4FD8" : body.get("primaryColor"));
        brand.put("title", name);
        brand.put("welcome", body.getOrDefault("welcome", "请输入您的问题"));
        brand.put("suggestedQuestions", body.getOrDefault("suggestedQuestions", List.of()));
        brand.put("disclaimer", body.getOrDefault("disclaimer", "答案仅供参考，请核对原文。"));
        if (body.get("logoUrl") != null) brand.put("logoUrl", body.get("logoUrl"));
        profile.put("brand", brand);
        profile.put("interaction", Map.of("multiTurn", true, "stream", true,
                "citationStyle", "[n]", "language", "zh-CN"));
        profile.put("widgets", body.getOrDefault("widgets", List.of("citation", "kv", "table", "relation")));
        profile.put("access", Map.of("mode", body.getOrDefault("accessMode", "public")));
        validateSchema(Json.write(profile), "app-profile.schema.json");
        final String finalName = name;
        db.tx(c -> {
            try (PreparedStatement ps = c.prepareStatement(
                    "INSERT INTO app (app_id, tenant_id, app_slug, name, status, profile_version, release_version) "
                            + "VALUES (?,?,?,?,'DRAFT',1,0) ON DUPLICATE KEY UPDATE name=VALUES(name), updated_at=NOW(3)")) {
                ps.setString(1, appId); ps.setString(2, tenant); ps.setString(3, slug); ps.setString(4, finalName);
                ps.executeUpdate();
            }
            try (PreparedStatement ps = c.prepareStatement(
                    "INSERT INTO app_profile (app_id, tenant_id, profile_version, profile_json) VALUES (?,?,1,?) "
                            + "ON DUPLICATE KEY UPDATE profile_json=VALUES(profile_json)")) {
                ps.setString(1, appId); ps.setString(2, tenant); ps.setString(3, Json.write(profile));
                ps.executeUpdate();
            }
            return 0;
        });
        audit(tenant, "DERIVE_APP", "/api/v1/apps/derive", null, Map.of("appId", appId, "appSlug", slug));
        return Map.of("ok", true, "appId", appId, "appSlug", slug, "url", "/a/" + slug, "tenantId", tenant);
    }

    /** 应用发布：Gate 必须通过；生成 release_version 绑定 KB×策略×Profile×索引版本。 */
    @PostMapping("/api/v1/apps/{appSlug}/publish")
    public Map<String, Object> publish(@PathVariable String appSlug,
                                       @RequestBody(required = false) Map<String, Object> body) throws Exception {
        String tenant = TenantContext.requireTenant();
        var app = getTenantApp(tenant, appSlug);
        String appId = String.valueOf(app.get("app_id"));
        Map<String, Object> b = body == null ? Map.of() : body;
        List<String> kbIds = Json.strList(b.get("kbIds"));
        if (kbIds.isEmpty()) {
            var p = db.tenantOne(tenant,
                    "SELECT profile_json FROM app_profile WHERE {tenant} AND app_id=? AND profile_version=?",
                    appId, app.get("profile_version"));
            if (p != null) kbIds = Json.strList(Json.map(p.get("profile_json")).get("kbIds"));
        }
        if (kbIds.isEmpty()) throw new ApiException(HttpStatus.BAD_REQUEST, "KB_IDS_REQUIRED", "发布必须绑定至少一个 KB");
        List<Map<String, Object>> bindings = new ArrayList<>();
        for (String kbId : kbIds) {
            var kb = db.tenantOne(tenant, "SELECT * FROM kb WHERE {tenant} AND kb_id=?", kbId);
            if (kb == null) throw new ApiException(HttpStatus.NOT_FOUND, "KB_NOT_FOUND", "知识库不存在: " + kbId);
            String idx = Json.str(kb.get("active_index_version"));
            if (idx.isBlank()) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "KB_NOT_PUBLISHED", "知识库尚无生效索引版本",
                        Map.of("kbId", kbId));
            }
            var gate = db.tenantOne(tenant,
                    "SELECT passed FROM eval_run WHERE {tenant} AND kb_id=? AND policy_version=? "
                            + "AND index_version=? ORDER BY evaluated_at DESC LIMIT 1",
                    kbId, kb.get("policy_version"), idx);
            boolean gatePassed = gate != null && Json.bool(gate.get("passed"));
            if (!gatePassed) {
                throw new ApiException(HttpStatus.CONFLICT, "GATE_NOT_PASSED",
                        "评测 Gate 未通过，禁止发布", Map.of("kbId", kbId));
            }
            bindings.add(Map.of("kbId", kbId, "policyVersion", Json.intVal(kb.get("policy_version"), 1),
                    "profileVersion", Json.intVal(app.get("profile_version"), 1), "indexVersion", idx));
        }
        int rev = db.tx(c -> {
            int next;
            try (PreparedStatement ps = c.prepareStatement(
                    "SELECT COALESCE(MAX(release_version),0)+1 FROM app_release_binding WHERE app_id=?")) {
                ps.setString(1, appId);
                try (ResultSet rs = ps.executeQuery()) { rs.next(); next = rs.getInt(1); }
            }
            Map<String, Object> binding = new LinkedHashMap<>();
            binding.put("appId", appId);
            binding.put("releaseVersion", next);
            binding.put("bindings", bindings);
            binding.put("publishedAt", java.time.Instant.now().toString());
            binding.put("publishedBy", b.getOrDefault("publishedBy", "op_console"));
            binding.put("status", "PUBLISHED");
            try (PreparedStatement ps = c.prepareStatement(
                    "UPDATE app_release_binding SET status='DEPRECATED' WHERE app_id=? AND status='PUBLISHED'")) {
                ps.setString(1, appId); ps.executeUpdate();
            }
            try (PreparedStatement ps = c.prepareStatement(
                    "INSERT INTO app_release_binding (app_id, tenant_id, release_version, binding_json, status, "
                            + "published_at, published_by) VALUES (?,?,?,?,'PUBLISHED',NOW(3),?)")) {
                ps.setString(1, appId); ps.setString(2, tenant); ps.setInt(3, next);
                ps.setString(4, Json.write(binding)); ps.setString(5, String.valueOf(binding.get("publishedBy")));
                ps.executeUpdate();
            }
            try (PreparedStatement ps = c.prepareStatement(
                    "UPDATE app SET release_version=?, status='PUBLISHED' WHERE app_id=? AND tenant_id=?")) {
                ps.setInt(1, next); ps.setString(2, appId); ps.setString(3, tenant); ps.executeUpdate();
            }
            return next;
        });
        audit(tenant, "PUBLISH_APP", "/api/v1/apps/" + appSlug + "/publish", null,
                Map.of("releaseVersion", rev, "bindings", bindings));
        return Map.of("ok", true, "appId", appId, "releaseVersion", rev, "bindings", bindings);
    }

    /** 回滚到历史发布版本：恢复 target PUBLISHED、app.release_version、KB 策略与索引版本、Profile 版本。 */
    @PostMapping("/api/v1/apps/{appSlug}/rollback")
    public Map<String, Object> rollback(@PathVariable String appSlug,
                                        @RequestBody Map<String, Object> body) throws SQLException {
        String tenant = TenantContext.requireTenant();
        var app = getTenantApp(tenant, appSlug);
        String appId = String.valueOf(app.get("app_id"));
        int to;
        try {
            to = Integer.parseInt(String.valueOf(body.get("releaseVersion")));
        } catch (Exception e) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_RELEASE_VERSION", "releaseVersion 必须为整数");
        }
        var rel = db.tenantOne(tenant,
                "SELECT binding_json FROM app_release_binding WHERE {tenant} AND app_id=? AND release_version=?",
                appId, to);
        if (rel == null) throw new ApiException(HttpStatus.NOT_FOUND, "RELEASE_NOT_FOUND", "目标发布版本不存在");
        Map<String, Object> binding = Json.map(rel.get("binding_json"));
        List<Map<String, Object>> bindings = new ArrayList<>();
        for (Object o : Json.list(binding.get("bindings"))) bindings.add(Json.map(o));
        db.tx(c -> {
            try (PreparedStatement ps = c.prepareStatement(
                    "UPDATE app_release_binding SET status='DEPRECATED' WHERE app_id=? AND status='PUBLISHED'")) {
                ps.setString(1, appId); ps.executeUpdate();
            }
            try (PreparedStatement ps = c.prepareStatement(
                    "UPDATE app_release_binding SET status='PUBLISHED', rollback_to=? "
                            + "WHERE app_id=? AND tenant_id=? AND release_version=?")) {
                ps.setInt(1, to); ps.setString(2, appId); ps.setString(3, tenant); ps.setInt(4, to);
                ps.executeUpdate();
            }
            int profileVersion = Json.intVal(app.get("profile_version"), 1);
            for (Map<String, Object> b : bindings) {
                String kbId = Json.firstStr(b, "kbId", "kb_id");
                int policyVersion = Json.intVal(b.get("policyVersion"), 1);
                String indexVersion = Json.firstStr(b, "indexVersion", "index_version");
                profileVersion = Math.max(profileVersion, Json.intVal(b.get("profileVersion"), 1));
                if (kbId != null) {
                    try (PreparedStatement ps = c.prepareStatement(
                            "UPDATE kb SET policy_version=?, active_index_version=? WHERE kb_id=? AND tenant_id=?")) {
                        ps.setInt(1, policyVersion); ps.setString(2, indexVersion == null ? "" : indexVersion);
                        ps.setString(3, kbId); ps.setString(4, tenant); ps.executeUpdate();
                    }
                    if (indexVersion != null) {
                        try (PreparedStatement ps = c.prepareStatement(
                                "UPDATE kb_index_version SET status='ROLLBACK' WHERE kb_id=? AND status='ACTIVE'")) {
                            ps.setString(1, kbId); ps.executeUpdate();
                        }
                        try (PreparedStatement ps = c.prepareStatement(
                                "UPDATE kb_index_version SET status='ACTIVE', activated_at=NOW(3) "
                                        + "WHERE kb_id=? AND index_version=?")) {
                            ps.setString(1, kbId); ps.setString(2, indexVersion); ps.executeUpdate();
                        }
                    }
                }
            }
            try (PreparedStatement ps = c.prepareStatement(
                    "UPDATE app SET release_version=?, profile_version=?, status='PUBLISHED' WHERE app_id=? AND tenant_id=?")) {
                ps.setInt(1, to); ps.setInt(2, profileVersion); ps.setString(3, appId); ps.setString(4, tenant);
                ps.executeUpdate();
            }
            return to;
        });
        audit(tenant, "ROLLBACK_APP", "/api/v1/apps/" + appSlug + "/rollback",
                Map.of("releaseVersion", app.get("release_version")),
                Map.of("rollbackTo", to, "bindings", bindings));
        return Map.of("ok", true, "rollbackTo", to, "appId", appId, "bindings", bindings);
    }

    // ---------- 观测与反馈 ----------
    @GetMapping("/api/v1/traces")
    public Map<String, Object> traces(@RequestParam(required = false) String appId,
                                      @RequestParam(required = false) String cursor,
                                      @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT * FROM trace WHERE {tenant}" + (appId != null ? " AND app_id=?" : "")
                + (c != null ? " AND created_at < ?" : "") + " ORDER BY created_at DESC";
        List<Map<String, Object>> rows;
        if (appId != null && c != null) rows = db.tenantPage(tenant, sql, lim, appId, c);
        else if (appId != null) rows = db.tenantPage(tenant, sql, lim, appId);
        else if (c != null) rows = db.tenantPage(tenant, sql, lim, c);
        else rows = db.tenantPage(tenant, sql, lim);
        return ApiResponse.page(rows, "created_at", lim);
    }

    @GetMapping("/api/v1/traces/{traceId}")
    public Map<String, Object> traceDetail(@PathVariable String traceId) throws SQLException {
        String tenant = TenantContext.requireTenant();
        var t = db.tenantOne(tenant, "SELECT * FROM trace WHERE {tenant} AND trace_id=?", traceId);
        if (t == null) throw new ApiException(HttpStatus.NOT_FOUND, "TRACE_NOT_FOUND", "Trace 不存在或不属于当前租户");
        return Map.of("trace", t, "events", db.tenantQuery(tenant,
                "SELECT seq, event_type, payload_json, created_at FROM trace_event "
                        + "WHERE {tenant} AND trace_id=? ORDER BY seq", traceId));
    }

    /** 反馈沉淀：高赞 promoted 到 qa_asset；低分/拒答进入 knowledge_gap。 */
    @PostMapping("/api/v1/feedback")
    public Map<String, Object> feedback(@RequestBody Map<String, Object> body) throws SQLException {
        String traceId = Json.firstStr(body, "traceId", "trace_id");
        if (traceId == null) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "TRACE_ID_REQUIRED", "traceId 必填");
        }
        var trace = db.one("SELECT * FROM trace WHERE trace_id=?", traceId);
        String tenant = TenantContext.tenantId();
        if (tenant == null && trace != null) tenant = Json.firstStr(trace, "tenant_id");
        if (tenant == null || tenant.isBlank()) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_TENANT_REQUIRED", "无法确定反馈所属租户");
        }
        if (trace != null && trace.get("tenant_id") != null && !tenant.equals(String.valueOf(trace.get("tenant_id")))) {
            throw new ApiException(HttpStatus.FORBIDDEN, "AUTH_TENANT_FORBIDDEN", "反馈 trace 不属于当前租户");
        }
        String id = newId("fb");
        String vote = Json.firstStr(body, "vote");
        if (vote == null) vote = "up";
        String status = "NEW";
        String kbId = trace == null ? Json.firstStr(body, "kbId") : Json.firstStr(trace, "kb_id");
        String appId = trace == null ? Json.firstStr(body, "appId") : Json.firstStr(trace, "app_id");
        db.update("INSERT INTO feedback (feedback_id, tenant_id, app_id, trace_id, session_id, message_id, "
                        + "vote, correction, status) VALUES (?,?,?,?,?,?,?,?,'NEW')",
                id, tenant, appId, traceId, body.get("sessionId"), body.get("messageId"),
                vote, body.get("correction"));
        if (body.get("messageId") != null) {
            db.update("UPDATE message SET feedback=? WHERE tenant_id=? AND message_id=?",
                    vote, tenant, String.valueOf(body.get("messageId")));
        }
        if ("up".equals(vote) || Json.bool(body.get("promote"))) {
            if (trace != null && trace.get("answer") != null && !Json.str(trace.get("answer")).isBlank()) {
                db.update("INSERT INTO qa_asset (qa_id, tenant_id, kb_id, question, answer, source_message_id, "
                                + "status, provenance) VALUES (?,?,?,?,?,?,'candidate','ai_assisted')",
                        newId("qa"), tenant, kbId == null ? "" : kbId,
                        Json.str(trace.get("question")), Json.str(trace.get("answer")),
                        body.get("messageId") == null ? (trace.get("message_id") == null ? "" : trace.get("message_id"))
                                : String.valueOf(body.get("messageId")));
                status = "PROCESSED";
            }
        } else if ("down".equals(vote) || "correction".equals(vote)) {
            double score = Json.doubleVal(body.get("score"), 0.2);
            boolean refused = trace != null && Json.bool(trace.get("refused"));
            if (score <= 0.3 || refused) {
                db.update("INSERT INTO knowledge_gap (gap_id, tenant_id, kb_id, cluster_id, sample_questions, "
                                + "hit_rate, priority, status) VALUES (?,?,?,?,?,0.0,'HIGH','OPEN')",
                        newId("gap"), tenant, kbId == null ? "" : kbId, "cluster_" + traceId,
                        Json.write(List.of(trace == null ? Json.str(body.get("question")) : Json.str(trace.get("question")))));
                status = "PROCESSED";
            }
        }
        db.update("UPDATE feedback SET status=? WHERE feedback_id=? AND tenant_id=?", status, id, tenant);
        try {
            MqConfig.publish(rabbit, MqConfig.EX_EVENT, "feedback.created", id, Map.of(
                    "tenant_id", tenant, "feedback_id", id, "trace_id", traceId, "vote", vote));
        } catch (Exception ignore) {
        }
        return Map.of("ok", true, "feedbackId", id, "status", status, "tenantId", tenant);
    }

    // ---------- 契约校验护栏 ----------
    public static void validateSchema(String json, String file) throws Exception {
        File schemaFile = null;
        String cwd = System.getProperty("user.dir");
        List<String> candidates = new ArrayList<>(List.of(
                "../contracts", "contracts", "services/platform-service/../../contracts",
                cwd + "/../../contracts", cwd + "/../contracts", cwd + "/contracts"));
        for (String dir : candidates) {
            File candidate = new File(dir, file);
            if (candidate.isFile()) { schemaFile = candidate; break; }
        }
        if (schemaFile == null) {
            throw new IllegalStateException("契约文件未找到: " + file);
        }
        var mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        JsonSchema schema = JsonSchemaFactory.getInstance(SpecVersion.VersionFlag.V202012)
                .getSchema(mapper.readTree(schemaFile));
        var violations = schema.validate(mapper.readTree(json));
        if (!violations.isEmpty()) {
            throw new IllegalArgumentException("契约校验失败 " + file + ": "
                    + violations.stream().map(ValidationMessage::getMessage).toList());
        }
    }
}
