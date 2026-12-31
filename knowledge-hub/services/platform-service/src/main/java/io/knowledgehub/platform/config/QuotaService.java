package io.knowledgehub.platform.config;

import java.sql.SQLException;
import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import io.knowledgehub.platform.db.Db;
import io.knowledgehub.platform.web.ApiException;
import io.knowledgehub.platform.web.Json;

/** 租户配额：maxKbs / maxDocs / maxTokensPerMonth / maxSseConnections。 */
@Service
public class QuotaService {
    private final Db db;
    private final RedisService redis;

    public QuotaService(Db db, RedisService redis) {
        this.db = db;
        this.redis = redis;
    }

    public Map<String, Object> quotaOf(String tenantId) throws SQLException {
        var row = db.tenantOne(tenantId, "SELECT quota FROM tenant WHERE {tenant}");
        String raw = row == null || row.get("quota") == null ? null : String.valueOf(row.get("quota"));
        if (raw == null || raw.isBlank() || "null".equals(raw)) raw = defaultQuota();
        Map<String, Object> q = Json.readMap(raw);
        redis.cacheTenantQuota(tenantId, raw);
        return q;
    }

    private String defaultQuota() {
        return "{\"maxKbs\":50,\"maxDocs\":5000,\"maxTokensPerMonth\":5000000,\"maxSseConnections\":20,\"maxStorageMb\":10240}";
    }

    public void checkKbs(String tenantId) throws SQLException {
        int max = Json.intVal(quotaOf(tenantId).get("maxKbs"), 50);
        long used = Json.intVal(db.tenantOne(tenantId, "SELECT COUNT(*) AS n FROM kb WHERE {tenant}").get("n"), 0);
        if (used >= max) throw quota("maxKbs", used, max);
    }

    public void checkDocs(String tenantId) throws SQLException {
        int max = Json.intVal(quotaOf(tenantId).get("maxDocs"), 5000);
        long used = Json.intVal(db.tenantOne(tenantId, "SELECT COUNT(*) AS n FROM kb_document WHERE {tenant}").get("n"), 0);
        if (used >= max) throw quota("maxDocs", used, max);
    }

    public void checkMonthlyTokens(String tenantId) throws SQLException {
        int max = Json.intVal(quotaOf(tenantId).get("maxTokensPerMonth"), 5000000);
        var row = db.tenantOne(tenantId,
                "SELECT COALESCE(SUM(prompt_tokens + completion_tokens),0) AS n FROM usage_record "
                        + "WHERE {tenant} AND ts >= DATE_FORMAT(NOW(3), '%Y-%m-01')");
        long used = Json.intVal(row.get("n"), 0);
        if (used >= max) throw quota("maxTokensPerMonth", used, max);
    }

    /** 获取 SSE 并发连接许可，调用方必须在流结束时 release。 */
    public String acquireSseConnection(String tenantId) throws SQLException {
        int max = Json.intVal(quotaOf(tenantId).get("maxSseConnections"), 20);
        if (!redis.sseAcquireConnection(tenantId, max)) throw quota("maxSseConnections", max, max);
        return tenantId;
    }

    public void releaseSseConnection(String tenantId) {
        if (tenantId != null) redis.sseReleaseConnection(tenantId);
    }

    private ApiException quota(String field, long used, long max) {
        return new ApiException(HttpStatus.CONFLICT, "TENANT_QUOTA_EXCEEDED",
                "租户配额已用尽: " + field, Map.of("field", field, "used", used, "limit", max));
    }
}
