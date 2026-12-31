package io.knowledgehub.platform.web;

import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;

import io.knowledgehub.platform.agent.AgentSseClient;
import io.knowledgehub.platform.config.QuotaService;
import io.knowledgehub.platform.config.RedisService;
import io.knowledgehub.platform.db.Db;
import io.knowledgehub.platform.security.AuthService;
import io.knowledgehub.platform.security.JwtService;

/**
 * 数据面 SSE 编排（v1.0 8.2 / v2.0 7.3）：
 * - 只读取 status='PUBLISHED' 且 release_version 最高的 app_release_binding，
 *   使用 bindings[].policyVersion / profileVersion / indexVersion 覆盖请求上下文；
 * - 强制 app.status='PUBLISHED' 与 profile.access.mode（public/token/member/sso）；
 * - 透传 id/event/data 帧，注入 15s : ping，支持 Last-Event-ID 从 Redis 续推；
 * - 全路径落 trace / trace_event / session / message / usage_record；
 * - 错误帧永不泄漏原始异常消息。
 */
@RestController
public class ChatController {
    private final Db db;
    private final AgentSseClient agent;
    private final AuthService auth;
    private final JwtService jwt;
    private final QuotaService quota;
    private final RedisService redis;

    public ChatController(Db db, AgentSseClient agent, AuthService auth, JwtService jwt,
                          QuotaService quota, RedisService redis) {
        this.db = db;
        this.agent = agent;
        this.auth = auth;
        this.jwt = jwt;
        this.quota = quota;
        this.redis = redis;
    }

    @PostMapping(value = "/api/v1/apps/{appSlug}/chat/stream",
            produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public ResponseEntity<StreamingResponseBody> chatStream(
            @PathVariable String appSlug,
            @RequestBody(required = false) Map<String, Object> body,
            @RequestHeader(value = "X-Trace-Id", required = false) String traceHeader,
            @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId,
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @RequestHeader(value = "X-API-Key", required = false) String apiKeyHeader) throws Exception {
        return prepareAndStream(appSlug, body == null ? Map.of() : body, traceHeader, lastEventId,
                authorization, apiKeyHeader, false);
    }

    @PostMapping(value = "/api/v1/open/apps/{appSlug}/chat/stream",
            produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public ResponseEntity<StreamingResponseBody> openChatStream(
            @PathVariable String appSlug,
            @RequestBody(required = false) Map<String, Object> body,
            @RequestHeader(value = "X-Trace-Id", required = false) String traceHeader,
            @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId,
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @RequestHeader(value = "X-API-Key", required = false) String apiKeyHeader) throws Exception {
        return prepareAndStream(appSlug, body == null ? Map.of() : body, traceHeader, lastEventId,
                authorization, apiKeyHeader, true);
    }

    private ResponseEntity<StreamingResponseBody> prepareAndStream(
            String appSlug, Map<String, Object> body, String traceHeader, String lastEventId,
            String authorization, String apiKeyHeader, boolean openApi) throws Exception {
        String traceId = (traceHeader != null && traceHeader.matches("^[A-Za-z0-9_.-]{1,64}$"))
                ? traceHeader : "t_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        String question = Json.firstStr(body, "question", "query");
        if (question == null || question.isBlank()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "QUESTION_REQUIRED", "question 必填");
        }
        long replayAfter = parseLastEventId(lastEventId);

        // Open API 要求有效 API Key（read/chat scope），并以其租户为准
        String rawKey = extractApiKey(authorization, apiKeyHeader);
        if (openApi) {
            if (rawKey == null || auth.verifyApiKey(rawKey, "chat") == null) {
                throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_API_KEY_REQUIRED",
                        "开放 API 需要具有 chat/chat:stream 权限的有效 API Key");
            }
        }
        String tenant = PlatformController.resolveAppTenant(db, appSlug,
                openApi ? null : TenantContext.tenantId());
        if (openApi) {
            var keyRow = auth.verifyApiKey(rawKey, "chat");
            if (keyRow == null || !tenant.equals(String.valueOf(keyRow.get("tenant_id")))) {
                throw new ApiException(HttpStatus.FORBIDDEN, "AUTH_TENANT_FORBIDDEN", "API Key 与应用不属于同一租户");
            }
        }

        var app = db.tenantOne(tenant, "SELECT * FROM app WHERE {tenant} AND app_slug=?", appSlug);
        if (app == null) throw new ApiException(HttpStatus.NOT_FOUND, "APP_NOT_FOUND", "应用不存在");
        if (!"PUBLISHED".equals(String.valueOf(app.get("status")))) {
            throw new ApiException(HttpStatus.CONFLICT, "APP_NOT_PUBLISHED", "应用尚未发布，禁止对话");
        }
        String appId = String.valueOf(app.get("app_id"));

        // 唯一真相：status='PUBLISHED' 且 release_version 最高的发布绑定
        var activeRel = db.tenantOne(tenant,
                "SELECT release_version, binding_json FROM app_release_binding "
                        + "WHERE {tenant} AND app_id=? AND status='PUBLISHED' "
                        + "ORDER BY release_version DESC LIMIT 1", appId);
        if (activeRel == null) {
            throw new ApiException(HttpStatus.CONFLICT, "APP_RELEASE_NOT_FOUND", "未找到生效的应用发布绑定");
        }
        Map<String, Object> binding = Json.map(activeRel.get("binding_json"));
        List<Map<String, Object>> bindings = new ArrayList<>();
        for (Object o : Json.list(binding.get("bindings"))) bindings.add(Json.map(o));
        if (bindings.isEmpty()) {
            throw new ApiException(HttpStatus.CONFLICT, "APP_RELEASE_INVALID", "发布绑定未包含任何知识库");
        }
        int profileVersion = Json.intVal(bindings.get(0).get("profileVersion"),
                Json.intVal(app.get("profile_version"), 1));
        for (Map<String, Object> b : bindings) {
            profileVersion = Math.max(profileVersion, Json.intVal(b.get("profileVersion"), 1));
        }
        var profileRow = db.tenantOne(tenant,
                "SELECT profile_json FROM app_profile WHERE {tenant} AND app_id=? AND profile_version=?",
                appId, profileVersion);
        if (profileRow == null) {
            throw new ApiException(HttpStatus.NOT_FOUND, "APP_PROFILE_NOT_FOUND", "发布绑定的 Profile 版本不存在");
        }
        Map<String, Object> profile = Json.map(profileRow.get("profile_json"));
        Map<String, Object> access = Json.map(profile.get("access"));
        String mode = Json.str(access.getOrDefault("mode", "public"));
        enforceAccessMode(tenant, mode, authorization, apiKeyHeader, openApi);

        // 按绑定的 policyVersion / indexVersion 组装扁平 agent-rpc 请求
        List<String> kbIds = new ArrayList<>();
        Map<String, Object> indexVersions = new LinkedHashMap<>();
        Map<String, Object> policyByKb = new LinkedHashMap<>();
        String firstPolicy = null;
        String firstIndex = null;
        for (Map<String, Object> b : bindings) {
            String kbId = Json.firstStr(b, "kbId", "kb_id");
            if (kbId == null) continue;
            int pv = Json.intVal(b.get("policyVersion"), 1);
            String iv = Json.firstStr(b, "indexVersion", "index_version");
            var policyRow = db.tenantOne(tenant,
                    "SELECT p.policy_json FROM kb_policy p JOIN kb k ON k.kb_id=p.kb_id "
                            + "WHERE k.{tenant} AND p.kb_id=? AND p.policy_version=?",
                    kbId, pv);
            if (policyRow == null) {
                throw new ApiException(HttpStatus.CONFLICT, "KB_POLICY_NOT_FOUND",
                        "发布绑定的策略版本不存在", Map.of("kbId", kbId, "policyVersion", pv));
            }
            if (iv != null && !iv.isBlank()) {
                var idxRow = db.tenantOne(tenant,
                        "SELECT i.index_version FROM kb_index_version i JOIN kb k ON k.kb_id=i.kb_id "
                                + "WHERE k.{tenant} AND i.kb_id=? AND i.index_version=?", kbId, iv);
                if (idxRow == null) {
                    throw new ApiException(HttpStatus.CONFLICT, "KB_INDEX_VERSION_NOT_FOUND",
                            "发布绑定的索引版本不存在", Map.of("kbId", kbId, "indexVersion", iv));
                }
            }
            kbIds.add(kbId);
            indexVersions.put(kbId, iv == null ? "" : iv);
            policyByKb.put(kbId, Json.map(policyRow.get("policy_json")));
            if (firstPolicy == null) {
                firstPolicy = String.valueOf(policyRow.get("policy_json"));
                firstIndex = iv;
            }
        }
        if (kbIds.isEmpty()) throw new ApiException(HttpStatus.CONFLICT, "APP_RELEASE_INVALID", "发布绑定无有效 KB");
        quota.checkMonthlyTokens(tenant);
        String sseTenant = quota.acquireSseConnection(tenant);

        String sessionId = Json.firstStr(body, "sessionId", "session_id");
        if (sessionId == null || sessionId.isBlank()) sessionId = "sess_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        var existingSession = db.tenantOne(tenant, "SELECT session_id FROM session WHERE {tenant} AND session_id=?", sessionId);
        if (existingSession == null) {
            db.update("INSERT INTO session (session_id, tenant_id, app_id, user_id, title) VALUES (?,?,?,?,?)",
                    sessionId, tenant, appId, TenantContext.userId(), Json.truncate(question, 200));
        }
        String userId = TenantContext.userId();
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("trace_id", traceId);
        req.put("app_id", appId);
        req.put("tenant_id", tenant);
        if (userId != null) req.put("user_id", userId);
        req.put("session_id", sessionId);
        req.put("kb_ids", kbIds);
        req.put("question", question);
        req.put("policy", Json.readMap(firstPolicy));
        req.put("history", body.getOrDefault("history", List.of()));
        req.put("capabilities", Map.of());
        req.put("access", access);
        Map<String, Object> options = new LinkedHashMap<>();
        options.put("stream", true);
        options.put("indexVersions", indexVersions);
        options.put("policiesByKb", policyByKb);
        options.put("releaseVersion", activeRel.get("release_version"));
        if (body.get("options") instanceof Map<?, ?> opts) options.putAll(Json.map(opts));
        req.put("options", options);
        if (firstIndex != null) req.put("index_version", firstIndex);

        final String finalTenant = tenant;
        final String finalSseTenant = sseTenant;
        final String finalAppId = appId;
        final String finalQuestion = question;
        final String finalSessionId = sessionId;
        final String finalKbId = kbIds.get(0);
        final String finalUserId = userId;
        final Map<String, Object> finalReq = req;
        final long finalReplayAfter = replayAfter;
        final String finalTraceId = traceId;

        StreamingResponseBody stream = out -> {
            StreamState st = new StreamState();
            ScheduledExecutorService heartbeat = Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, "kh-sse-ping-" + traceId);
                t.setDaemon(true);
                return t;
            });
            try {
                heartbeat.scheduleAtFixedRate(() -> {
                    try {
                        synchronized (out) {
                            out.write(": ping\n\n".getBytes(StandardCharsets.UTF_8));
                            out.flush();
                        }
                    } catch (Exception ignore) {
                        // 客户端断开时静默停止心跳
                    }
                }, 15, 15, TimeUnit.SECONDS);

                // Last-Event-ID 断点续推
                if (finalReplayAfter >= 0) {
                    List<String> cached = redis.sseReplay(finalTraceId, finalReplayAfter);
                    boolean finished = false;
                    for (String frame : cached) {
                        writeFrame(out, frame);
                        if (frame.contains("event: done") || frame.contains("event: error")) finished = true;
                    }
                    if (finished) {
                        st.replayedOnly = true;
                        return;
                    }
                    st.seq = finalReplayAfter + 1;
                }

                // 用户消息落库（与 agent 编排共用 message_id，避免同一次问答产生重复消息）
                db.update("INSERT INTO message (message_id, session_id, tenant_id, app_id, role, content, trace_id) "
                                + "VALUES (?,?,?,?,'user',?,?) ON DUPLICATE KEY UPDATE content=VALUES(content)",
                        "msg_" + finalTraceId + "_u", finalSessionId, finalTenant, finalAppId, finalQuestion, finalTraceId);

                agent.stream(finalReq, frame -> {
                    if ("ping".equals(frame.event()) || frame.raw().startsWith(":")) return;
                    Map<String, Object> d = frame.json();
                    long started = System.currentTimeMillis();
                    if (st.ttftMs == 0) st.ttftMs = (int) (started - st.started);
                    String event = frame.event() == null ? "message" : frame.event();
                    String outgoing = "id: " + st.seq + "\nevent: " + event + "\ndata: " + frame.data() + "\n\n";
                    try {
                        redis.sseAppend(finalTraceId, outgoing);
                        db.update("INSERT IGNORE INTO trace_event (trace_id, seq, tenant_id, event_type, payload_json) "
                                        + "VALUES (?,?,?,?,?)",
                                finalTraceId, (int) st.seq, finalTenant, event, frame.data());
                        writeFrame(out, outgoing);
                    } catch (Exception e) {
                        throw new IllegalStateException("SSE_FRAME_WRITE_FAILED", e);
                    }
                    switch (event) {
                        case "meta" -> st.model = Json.firstStr(d, "model");
                        case "reference" -> {
                            st.refs = Json.write(d.get("blocks") == null ? List.of() : d.get("blocks"));
                            if (d.containsKey("refusal") && d.get("refusal") != null
                                    && !"null".equals(String.valueOf(d.get("refusal")))) st.refused = true;
                        }
                        case "delta" -> {
                            if (d.get("text") != null) st.answer.append(d.get("text"));
                        }
                        case "usage" -> {
                            st.promptTokens = Json.intVal(d.containsKey("prompt_tokens")
                                    ? d.get("prompt_tokens") : d.get("promptTokens"), st.promptTokens);
                            st.completionTokens = Json.intVal(d.containsKey("completion_tokens")
                                    ? d.get("completion_tokens") : d.get("completionTokens"), st.completionTokens);
                            st.costMicro = Json.intVal(d.containsKey("cost_micro")
                                    ? d.get("cost_micro") : d.get("costMicro"), st.costMicro);
                        }
                        case "done" -> {
                            if (Json.bool(d.get("refused"))) st.refused = true;
                        }
                        case "error" -> {
                            st.hasError = true;
                            st.errorCode = Json.firstStr(d, "code", "errorCode");
                            if (st.errorCode == null) st.errorCode = "CHAT_ORCHESTRATION_ERROR";
                        }
                        default -> { }
                    }
                    st.seq++;
                });
            } catch (Exception e) {
                st.hasError = true;
                st.errorCode = "CHAT_ORCHESTRATION_ERROR";
                String safeFrame = "id: " + (st.seq++) + "\nevent: error\ndata: "
                        + Json.write(Map.of("code", "CHAT_ORCHESTRATION_ERROR",
                        "message", "上游编排异常，请稍后重试", "traceId", finalTraceId)) + "\n\n";
                try {
                    redis.sseAppend(finalTraceId, safeFrame);
                    writeFrame(out, safeFrame);
                } catch (Exception ignore) {
                }
            } finally {
                heartbeat.shutdownNow();
                st.latencyMs = (int) (System.currentTimeMillis() - st.started);
                try {
                    persistOutcome(finalTenant, finalAppId, finalSessionId, finalKbId, finalTraceId, finalQuestion,
                            finalUserId, st);
                } catch (Exception ignore) {
                }
                quota.releaseSseConnection(finalSseTenant);
            }
        };
        return ResponseEntity.ok()
                .header(HttpHeaders.CACHE_CONTROL, "no-cache, no-transform")
                .header("X-Accel-Buffering", "no")
                .header("Connection", "keep-alive")
                .header("X-Trace-Id", traceId)
                .contentType(MediaType.parseMediaType("text/event-stream;charset=UTF-8"))
                .body(stream);
    }

    private static void writeFrame(OutputStream out, String frame) throws Exception {
        synchronized (out) {
            out.write(frame.getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
    }

    private long parseLastEventId(String v) {
        if (v == null || v.isBlank()) return -1;
        try { return Long.parseLong(v.trim()); }
        catch (NumberFormatException e) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_LAST_EVENT_ID", "Last-Event-ID 必须为数字");
        }
    }

    private static String extractApiKey(String authorization, String apiKeyHeader) {
        if (authorization != null && authorization.startsWith("Bearer ")) {
            String token = authorization.substring(7).trim();
            if (token.startsWith("kh_")) return token;
        }
        return apiKeyHeader == null || apiKeyHeader.isBlank() ? null : apiKeyHeader.trim();
    }

    private void enforceAccessMode(String tenant, String mode, String authorization,
                                   String apiKeyHeader, boolean openApi) throws Exception {
        switch (mode) {
            case "public" -> { }
            case "token" -> {
                String raw = extractApiKey(authorization, apiKeyHeader);
                if (raw == null || auth.verifyApiKey(raw, "chat") == null) {
                    throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_API_KEY_REQUIRED",
                            "该应用要求有效的 API Key（chat 权限）");
                }
            }
            case "member" -> {
                boolean validJwt = "JWT".equals(TenantContext.authType()) && TenantContext.userId() != null;
                if (!validJwt && authorization != null && authorization.startsWith("Bearer ")) {
                    String token = authorization.substring(7).trim();
                    var claims = jwt.verify(token);
                    validJwt = claims != null && tenant.equals(Json.firstStr(claims, "tenant_id", "tid"));
                }
                if (!validJwt) {
                    throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_LOGIN_REQUIRED",
                            "该应用要求成员 JWT 登录态");
                }
            }
            case "sso" -> throw new ApiException(HttpStatus.NOT_IMPLEMENTED, "AUTH_SSO_NOT_IMPLEMENTED",
                    "SSO 单点登录尚未实现");
            default -> throw new ApiException(HttpStatus.CONFLICT, "APP_ACCESS_MODE_INVALID",
                    "未知的应用访问策略: " + mode);
        }
    }

    private void persistOutcome(String tenant, String appId, String sessionId, String kbId, String traceId,
                                String question, String userId, StreamState st) throws Exception {
        String status = st.hasError ? "ERROR" : (st.refused ? "REFUSED" : "SUCCESS");
        String assistantMsgId = "msg_" + traceId + "_a";
        String answer = st.answer.toString();
        db.update("INSERT INTO trace (trace_id, tenant_id, app_id, session_id, message_id, kb_id, question, answer, "
                        + "refused, error_code, status, latency_ms, ttft_ms, prompt_tokens, completion_tokens, "
                        + "cost_micro, model) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                        + "ON DUPLICATE KEY UPDATE tenant_id=VALUES(tenant_id), answer=VALUES(answer), "
                        + "refused=VALUES(refused), error_code=VALUES(error_code), status=VALUES(status), "
                        + "latency_ms=VALUES(latency_ms), ttft_ms=VALUES(ttft_ms), "
                        + "prompt_tokens=VALUES(prompt_tokens), completion_tokens=VALUES(completion_tokens), "
                        + "cost_micro=VALUES(cost_micro), model=VALUES(model)",
                traceId, tenant, appId, sessionId, assistantMsgId, kbId, question, answer,
                st.refused ? 1 : 0, st.errorCode, status, st.latencyMs, st.ttftMs,
                st.promptTokens, st.completionTokens, st.costMicro, st.model);
        db.update("INSERT INTO message (message_id, session_id, tenant_id, app_id, role, content, refs_json, "
                        + "trace_id, model, prompt_tokens, completion_tokens, cost_micro) "
                        + "VALUES (?,?,?,?,'assistant',?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE content=VALUES(content), "
                        + "refs_json=VALUES(refs_json), prompt_tokens=VALUES(prompt_tokens), "
                        + "completion_tokens=VALUES(completion_tokens), cost_micro=VALUES(cost_micro)",
                assistantMsgId, sessionId, tenant, appId, answer, st.refs, traceId, st.model,
                st.promptTokens, st.completionTokens, st.costMicro);
        db.update("INSERT INTO usage_record (tenant_id, kb_id, app_id, scene, prompt_tokens, completion_tokens, "
                        + "cost_micro, latency_ms, ttft_ms) VALUES (?,?,?,'chat',?,?,?,?,?)",
                tenant, kbId, appId, st.promptTokens, st.completionTokens, st.costMicro, st.latencyMs, st.ttftMs);
        db.update("UPDATE session SET updated_at=NOW(3) WHERE tenant_id=? AND session_id=?", tenant, sessionId);
    }

    private static final class StreamState {
        final long started = System.currentTimeMillis();
        long seq = 0;
        final StringBuilder answer = new StringBuilder();
        String model = "";
        String refs = "[]";
        String errorCode = null;
        boolean refused = false;
        boolean hasError = false;
        boolean replayedOnly = false;
        int ttftMs = 0;
        int latencyMs = 0;
        int promptTokens = 0;
        int completionTokens = 0;
        int costMicro = 0;
    }
}
