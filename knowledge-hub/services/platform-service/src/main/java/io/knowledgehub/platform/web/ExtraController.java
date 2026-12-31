package io.knowledgehub.platform.web;

import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import io.knowledgehub.platform.db.Db;
import io.knowledgehub.platform.grpc.AgentGrpcClient;
import io.knowledgehub.platform.security.AuthService;

/** 计量趋势 / 沉淀台账 / 覆盖率曲线 / 开放 API / gRPC 代理端点。 */
@RestController
public class ExtraController {
    private final Db db;
    private final AgentGrpcClient grpc;
    private final AuthService auth;

    public ExtraController(Db db, AgentGrpcClient grpc, AuthService auth) {
        this.db = db;
        this.grpc = grpc;
        this.auth = auth;
    }

    /** TTFT / 延迟 / 成本趋势（按租户按天聚合）。 */
    @GetMapping("/api/v1/workbench/metrics")
    public Map<String, Object> metrics(@RequestParam(required = false) String cursor,
                                       @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT DATE_FORMAT(ts, '%Y-%m-%d') AS date, COUNT(*) AS calls, "
                + "AVG(ttft_ms) AS avgTtftMs, AVG(latency_ms) AS avgLatencyMs, "
                + "SUM(prompt_tokens + completion_tokens) AS totalTokens, SUM(cost_micro) AS costMicro "
                + "FROM usage_record WHERE {tenant}"
                + (c != null ? " AND DATE_FORMAT(ts, '%Y-%m-%d') < ?" : "")
                + " GROUP BY DATE_FORMAT(ts, '%Y-%m-%d') ORDER BY date DESC";
        List<Map<String, Object>> rows = c != null
                ? db.tenantQuery(tenant, sql, c) : db.tenantQuery(tenant, sql);
        return ApiResponse.page(rows, "date", lim);
    }

    @GetMapping("/api/v1/qa-assets")
    public Map<String, Object> qaAssets(@RequestParam(required = false) String status,
                                        @RequestParam(required = false) String cursor,
                                        @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT * FROM qa_asset WHERE {tenant}"
                + (status != null ? " AND status=?" : "")
                + (c != null ? " AND qa_id > ?" : "") + " ORDER BY qa_id";
        List<Map<String, Object>> rows = c != null
                ? (status != null ? db.tenantPage(tenant, sql, lim, status, c) : db.tenantPage(tenant, sql, lim, c))
                : (status != null ? db.tenantPage(tenant, sql, lim, status) : db.tenantPage(tenant, sql, lim));
        return ApiResponse.page(rows, "qa_id", lim);
    }

    @GetMapping("/api/v1/knowledge-gaps")
    public Map<String, Object> knowledgeGaps(@RequestParam(required = false) String status,
                                             @RequestParam(required = false) String cursor,
                                             @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT * FROM knowledge_gap WHERE {tenant}"
                + (status != null ? " AND status=?" : "")
                + (c != null ? " AND gap_id > ?" : "") + " ORDER BY gap_id";
        List<Map<String, Object>> rows = c != null
                ? (status != null ? db.tenantPage(tenant, sql, lim, status, c) : db.tenantPage(tenant, sql, lim, c))
                : (status != null ? db.tenantPage(tenant, sql, lim, status) : db.tenantPage(tenant, sql, lim));
        return ApiResponse.page(rows, "gap_id", lim);
    }

    @GetMapping("/api/v1/experiments")
    public Map<String, Object> experiments(@RequestParam(required = false) String kbId,
                                           @RequestParam(required = false) String cursor,
                                           @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String sql = "SELECT * FROM experiment WHERE {tenant}"
                + (kbId != null ? " AND kb_id=?" : "")
                + (c != null ? " AND experiment_id > ?" : "") + " ORDER BY experiment_id";
        List<Map<String, Object>> rows = c != null
                ? (kbId != null ? db.tenantPage(tenant, sql, lim, kbId, c) : db.tenantPage(tenant, sql, lim, c))
                : (kbId != null ? db.tenantPage(tenant, sql, lim, kbId) : db.tenantPage(tenant, sql, lim));
        return ApiResponse.page(rows, "experiment_id", lim);
    }

    @PostMapping("/api/v1/experiments")
    public Map<String, Object> createExperiment(@RequestBody Map<String, Object> body) throws SQLException {
        String tenant = TenantContext.requireTenant();
        String category = Json.firstStr(body, "category");
        if (category == null || category.isBlank()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "CATEGORY_REQUIRED", "category 必填");
        }
        String id = "exp_" + java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        db.update("INSERT INTO experiment (experiment_id, tenant_id, kb_id, category, config_json, metrics_json, notes) "
                        + "VALUES (?,?,?,?,?,?,?)",
                id, tenant, Json.firstStr(body, "kbId"), category,
                body.get("config") == null ? null : Json.write(body.get("config")),
                body.get("metrics") == null ? null : Json.write(body.get("metrics")),
                body.get("notes"));
        return Map.of("ok", true, "experimentId", id, "tenantId", tenant);
    }

    /** 覆盖率曲线：按 knowledge_gap 解决日期累计 RESOLVED 比例。 */
    @GetMapping("/api/v1/kbs/{kbId}/coverage")
    public Map<String, Object> coverage(@PathVariable String kbId,
                                        @RequestParam(required = false) String cursor,
                                        @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = TenantContext.requireTenant();
        if (db.tenantOne(tenant, "SELECT kb_id FROM kb WHERE {tenant} AND kb_id=?", kbId) == null) {
            throw new ApiException(HttpStatus.NOT_FOUND, "KB_NOT_FOUND", "知识库不存在或不属于当前租户");
        }
        List<Map<String, Object>> gaps = db.tenantQuery(tenant,
                "SELECT gap_id, status, created_at FROM knowledge_gap WHERE {tenant} AND kb_id=? ORDER BY created_at", kbId);
        Map<String, Integer> createdByDay = new LinkedHashMap<>();
        Map<String, Integer> resolvedByDay = new LinkedHashMap<>();
        for (Map<String, Object> g : gaps) {
            String day = String.valueOf(g.get("created_at")).substring(0, 10);
            createdByDay.merge(day, 1, Integer::sum);
            if ("RESOLVED".equals(g.get("status"))) resolvedByDay.merge(day, 1, Integer::sum);
        }
        int total = 0, resolved = 0;
        List<Map<String, Object>> curve = new ArrayList<>();
        for (String day : createdByDay.keySet()) {
            total += createdByDay.get(day);
            resolved += resolvedByDay.getOrDefault(day, 0);
            curve.add(Map.of("date", day, "totalGaps", total, "resolvedGaps", resolved,
                    "coverageRate", total == 0 ? 1.0 : Math.round(resolved / (double) total * 10000.0) / 10000.0));
        }
        Map<String, Object> out = ApiResponse.pageOf(curve);
        out.put("kbId", kbId);
        out.put("coverageRate", total == 0 ? 1.0 : Math.round(resolved / (double) total * 10000.0) / 10000.0);
        return out;
    }

    /** 开放 API Profile（校验 API Key read scope）。 */
    @GetMapping("/api/v1/open/apps/{appSlug}/profile")
    public Map<String, Object> openProfile(@PathVariable String appSlug,
                                           @RequestParam(required = false) String apiKey,
                                           @RequestHeader(value = "X-API-Key", required = false) String keyHeader) throws SQLException {
        String raw = keyHeader != null && !keyHeader.isBlank() ? keyHeader : apiKey;
        var row = auth.verifyApiKey(raw, "read");
        if (row == null) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_API_KEY_REQUIRED",
                    "开放 API 需要具有 read 权限的有效 API Key");
        }
        String tenant = String.valueOf(row.get("tenant_id"));
        return PlatformController.loadPublishedProfile(db, tenant, appSlug);
    }

    // ---------- Agent gRPC 内部端点（真正打通 contracts/proto/agent_rpc.proto） ----------
    @GetMapping("/api/v1/agent/grpc-health")
    public Map<String, Object> grpcHealth() {
        return grpc.health(TenantContext.traceId());
    }

    @PostMapping("/api/v1/agent/embed")
    public Map<String, Object> embed(@RequestBody Map<String, Object> body) {
        String tenant = TenantContext.requireTenant();
        return grpc.embed(TenantContext.traceId(), tenant,
                Json.strList(body.get("texts")), Json.firstStr(body, "model"));
    }

    @PostMapping("/api/v1/agent/rerank")
    public Map<String, Object> rerank(@RequestBody Map<String, Object> body) {
        String tenant = TenantContext.requireTenant();
        return grpc.rerank(TenantContext.traceId(), tenant,
                Json.str(body.get("query")), Json.strList(body.get("documents")),
                Json.intVal(body.get("topN"), 10), Json.firstStr(body, "model"));
    }

    @PostMapping("/api/v1/agent/retrieve")
    public Map<String, Object> retrieve(@RequestBody Map<String, Object> body) {
        String tenant = TenantContext.requireTenant();
        String kbId = Json.firstStr(body, "kbId", "kb_id");
        if (kbId == null) throw new ApiException(HttpStatus.BAD_REQUEST, "KB_ID_REQUIRED", "kbId 必填");
        return grpc.retrieve(TenantContext.traceId(), tenant, kbId,
                Json.str(body.getOrDefault("query", "")), Json.intVal(body.get("topK"), 10),
                Json.firstStr(body, "indexVersion", "index_version"), Json.map(body.get("policy")));
    }

    // ---------- 会话与消息（服务端持久化读写，供 web-app-runtime 恢复历史） ----------

    /** 公开应用按 appSlug 解析租户；已认证请求直接使用网关注入的租户上下文。 */
    private String sessionTenant(String appSlug) throws SQLException {
        String tenant = TenantContext.tenantId();
        if (tenant != null && !tenant.isBlank()) return tenant;
        if (appSlug == null || appSlug.isBlank()) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_TENANT_REQUIRED", "缺少租户上下文或 appSlug");
        }
        var app = db.one("SELECT tenant_id FROM app WHERE app_slug=?", appSlug);
        if (app == null) throw new ApiException(HttpStatus.NOT_FOUND, "APP_NOT_FOUND", "应用不存在");
        return String.valueOf(app.get("tenant_id"));
    }

    private String resolveAppId(String tenant, String appSlug) throws SQLException {
        if (appSlug == null || appSlug.isBlank()) return null;
        var app = db.tenantOne(tenant, "SELECT app_id FROM app WHERE {tenant} AND app_slug=?", appSlug);
        return app == null ? null : String.valueOf(app.get("app_id"));
    }

    private Map<String, Object> messageDto(Map<String, Object> r) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", r.get("message_id"));
        m.put("role", r.get("role"));
        m.put("text", r.get("content"));
        m.put("blocks", Json.list(r.get("refs_json")));
        m.put("traceId", r.get("trace_id"));
        Map<String, Object> usage = new LinkedHashMap<>();
        usage.put("prompt_tokens", Json.intVal(r.get("prompt_tokens"), 0));
        usage.put("completion_tokens", Json.intVal(r.get("completion_tokens"), 0));
        m.put("usage", usage);
        if (r.get("feedback") != null) m.put("feedback", r.get("feedback"));
        if (Json.bool(r.get("trace_refused"))) {
            m.put("refused", true);
            m.put("refusal", Map.of("mode", "hard"));
        }
        String err = Json.firstStr(r, "trace_error_code");
        if (err != null) m.put("error", "回答生成失败：" + err);
        return m;
    }

    private List<Map<String, Object>> messagesOf(String tenant, String sessionId) throws SQLException {
        List<Map<String, Object>> rows = db.query(
                "SELECT m.message_id, m.role, m.content, m.refs_json, m.trace_id, m.model, "
                        + "m.prompt_tokens, m.completion_tokens, m.cost_micro, m.feedback, m.created_at, "
                        + "t.refused AS trace_refused, t.error_code AS trace_error_code "
                        + "FROM message m LEFT JOIN trace t ON t.trace_id=m.trace_id "
                        + "WHERE m.tenant_id=? AND m.session_id=? ORDER BY m.created_at, m.message_id",
                tenant, sessionId);
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> r : rows) out.add(messageDto(r));
        return out;
    }

    private Map<String, Object> sessionDto(Map<String, Object> row, boolean withMessages) throws SQLException {
        String tenant = String.valueOf(row.get("tenant_id"));
        String sid = String.valueOf(row.get("session_id"));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("sessionId", sid);
        out.put("appId", row.get("app_id"));
        out.put("userId", row.get("user_id"));
        out.put("title", row.get("title"));
        out.put("status", row.get("status"));
        out.put("createdAt", row.get("created_at"));
        out.put("updatedAt", row.get("updated_at"));
        if (withMessages) out.put("messages", messagesOf(tenant, sid));
        return out;
    }

    @GetMapping("/api/v1/sessions")
    public Map<String, Object> sessions(@RequestParam(required = false) String appSlug,
                                        @RequestParam(required = false) String cursor,
                                        @RequestParam(required = false) Integer limit) throws SQLException {
        String tenant = sessionTenant(appSlug);
        String appId = resolveAppId(tenant, appSlug);
        if (appSlug != null && !appSlug.isBlank() && appId == null) return ApiResponse.pageOf(List.of());
        int lim = ApiResponse.limit(limit);
        String c = ApiResponse.decodeCursor(cursor);
        String uid = TenantContext.userId();
        String sql = "SELECT * FROM session WHERE {tenant}"
                + (appId != null ? " AND app_id=?" : "")
                + " AND " + (uid != null ? "user_id=?" : "user_id IS NULL")
                + (c != null ? " AND session_id > ?" : "")
                + " ORDER BY session_id";
        List<Object> args = new ArrayList<>();
        if (appId != null) args.add(appId);
        if (uid != null) args.add(uid);
        if (c != null) args.add(c);
        List<Map<String, Object>> rows = db.tenantPage(tenant, sql, lim, args.toArray());
        Map<String, Object> page = ApiResponse.page(rows, "session_id", lim);
        List<Map<String, Object>> items = new ArrayList<>();
        for (Map<String, Object> r : (List<Map<String, Object>>) page.get("items")) {
            items.add(sessionDto(r, true));
        }
        items.sort((a, b) -> String.valueOf(b.get("updatedAt")).compareTo(String.valueOf(a.get("updatedAt"))));
        Map<String, Object> out = ApiResponse.pageOf(items);
        out.put("nextCursor", page.get("nextCursor"));
        return out;
    }

    @GetMapping("/api/v1/sessions/{sessionId}")
    public Map<String, Object> getSession(@PathVariable String sessionId,
                                          @RequestParam(required = false) String appSlug) throws SQLException {
        String tenant = sessionTenant(appSlug);
        var row = db.tenantOne(tenant, "SELECT * FROM session WHERE {tenant} AND session_id=?", sessionId);
        if (row == null) throw new ApiException(HttpStatus.NOT_FOUND, "SESSION_NOT_FOUND", "会话不存在或不属于当前租户");
        String uid = TenantContext.userId();
        Object owner = row.get("user_id");
        if (uid != null ? !uid.equals(owner) : owner != null) {
            throw new ApiException(HttpStatus.NOT_FOUND, "SESSION_NOT_FOUND", "会话不存在或不属于当前用户");
        }
        return sessionDto(row, true);
    }

    @PostMapping("/api/v1/sessions")
    public Map<String, Object> createSession(@RequestBody Map<String, Object> body) throws SQLException {
        String appSlug = Json.firstStr(body, "appSlug", "app_slug");
        String tenant = sessionTenant(appSlug);
        String appId = resolveAppId(tenant, appSlug);
        if (appId == null) throw new ApiException(HttpStatus.NOT_FOUND, "APP_NOT_FOUND", "应用不存在或不属于当前租户");
        String sid = Json.firstStr(body, "sessionId", "session_id");
        if (sid == null || sid.isBlank()) sid = "sess_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        var existing = db.tenantOne(tenant, "SELECT * FROM session WHERE {tenant} AND session_id=?", sid);
        if (existing != null) return sessionDto(existing, true);
        String title = Json.firstStr(body, "title");
        db.update("INSERT INTO session (session_id, tenant_id, app_id, user_id, title) VALUES (?,?,?,?,?)",
                sid, tenant, appId, TenantContext.userId(), title == null ? "" : title);
        return sessionDto(db.tenantOne(tenant, "SELECT * FROM session WHERE {tenant} AND session_id=?", sid), true);
    }
}
