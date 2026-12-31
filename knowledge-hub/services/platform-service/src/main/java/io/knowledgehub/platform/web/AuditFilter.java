package io.knowledgehub.platform.web;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import java.util.Map;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.ContentCachingRequestWrapper;

import io.knowledgehub.platform.db.Db;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/** 所有变更操作写 audit_log（tenant_id / actor / action / resource / detail_json / ip / trace_id）。 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 20)
public class AuditFilter extends OncePerRequestFilter {

    private final Db db;

    public AuditFilter(Db db) { this.db = db; }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        String method = request.getMethod();
        boolean mutation = "POST".equals(method) || "PUT".equals(method)
                || "PATCH".equals(method) || "DELETE".equals(method);
        if (!mutation) {
            chain.doFilter(request, response);
            return;
        }
        ContentCachingRequestWrapper wrapped = new ContentCachingRequestWrapper(request);
        try {
            chain.doFilter(wrapped, response);
        } finally {
            try {
                String body = new String(wrapped.getContentAsByteArray(), StandardCharsets.UTF_8);
                String tenant = TenantContext.tenantId();
                String actor = TenantContext.userId();
                if (actor == null || actor.isBlank()) {
                    actor = "API_KEY".equals(TenantContext.authType()) ? "api_key" : "anonymous";
                }
                String resource = Json.truncate(request.getRequestURI(), 128);
                String detail = body.isBlank() ? "{}" : Json.truncate(body, 2000);
                db.update("INSERT INTO audit_log (tenant_id, actor, action, resource, detail_json, ip, trace_id) "
                                + "VALUES (?,?,?,?,?,?,?)",
                        tenant, actor, method + " " + resource, resource, detail,
                        Json.truncate(TenantContext.clientIp(), 64), TenantContext.traceId());
            } catch (SQLException | RuntimeException ignore) {
                // 审计落库失败不得阻断主流程
            }
        }
    }
}
