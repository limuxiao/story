package io.knowledgehub.platform.web;

import java.io.IOException;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.regex.Pattern;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.util.AntPathMatcher;
import org.springframework.web.filter.OncePerRequestFilter;

import io.knowledgehub.platform.security.JwtService;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/**
 * 平台侧租户上下文守卫：
 * - 受保护路由必须有网关注入的 X-Tenant-Id，否则 401（绝不回落 tenant_default）；
 * - 若同时携带 JWT，校验 JWT 中的 tenant_id 与 X-Tenant-Id 一致，防止伪造；
 * - 公开路由（登录/注册/公开 Profile 与公开 SSE）在业务处理器中按资源归属解析租户。
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class TenantFilter extends OncePerRequestFilter {

    private static final Pattern TRACE_PATTERN = Pattern.compile("^[A-Za-z0-9_.-]{1,64}$");
    private static final AntPathMatcher MATCHER = new AntPathMatcher();
    private static final List<String> PUBLIC_PATHS = List.of(
            "/health", "/actuator/**",
            "/api/v1/auth/login", "/api/v1/auth/register",
            "/api/v1/apps/*/profile", "/api/v1/open/apps/*/profile",
            "/api/v1/apps/*/chat/stream", "/api/v1/open/apps/*/chat/stream",
            "/api/v1/feedback", "/api/v1/agent/grpc-health",
            "/api/v1/sessions", "/api/v1/sessions/*");

    private final JwtService jwtService;

    public TenantFilter(JwtService jwtService) { this.jwtService = jwtService; }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        String path = request.getRequestURI();
        String traceHeader = request.getHeader("X-Trace-Id");
        String traceId;
        if (traceHeader != null && !TRACE_PATTERN.matcher(traceHeader).matches()) {
            writeError(response, "AUTH_INVALID_TRACE_ID", "X-Trace-Id 格式不合法", "");
            return;
        }
        traceId = (traceHeader == null || traceHeader.isBlank())
                ? "t_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12) : traceHeader;
        response.setHeader("X-Trace-Id", traceId);
        response.setHeader("X-Accel-Buffering", "no");

        String tenantId = request.getHeader("X-Tenant-Id");
        String userId = request.getHeader("X-User-Id");
        String authType = request.getHeader("X-Auth-Type") == null ? "" : request.getHeader("X-Auth-Type");
        String scopesHeader = request.getHeader("X-Scopes");
        List<String> scopes = scopesHeader == null || scopesHeader.isBlank()
                ? List.of() : Arrays.stream(scopesHeader.split(",")).map(String::trim).toList();

        // 直接访问平台时如携带 JWT，校验签名并使 tenant/user 与令牌一致
        String bearer = request.getHeader("Authorization");
        if (bearer != null && bearer.startsWith("Bearer ") && JwtService.looksLikeJwt(bearer.substring(7).trim())) {
            var claims = jwtService.verify(bearer.substring(7).trim());
            if (claims == null) {
                writeError(response, "AUTH_INVALID_TOKEN", "JWT 无效或已过期", traceId);
                return;
            }
            String jwtTenant = Json.firstStr(claims, "tenant_id", "tid");
            if (tenantId != null && jwtTenant != null && !tenantId.equals(jwtTenant)) {
                writeError(response, "AUTH_TENANT_MISMATCH", "JWT 租户与 X-Tenant-Id 不一致", traceId);
                return;
            }
            tenantId = jwtTenant;
            userId = Json.firstStr(claims, "user_id", "uid", "sub");
            authType = "JWT";
            if (claims.get("scopes") instanceof List<?> l) {
                scopes = Json.strList(l);
            }
        }

        boolean publicRoute = isPublic(path);
        if (!publicRoute && (tenantId == null || tenantId.isBlank())) {
            writeError(response, "AUTH_TENANT_REQUIRED", "缺少网关注入的 X-Tenant-Id，禁止访问租户资源", traceId);
            return;
        }
        if (tenantId != null && tenantId.equals("null")) {
            writeError(response, "AUTH_TENANT_REQUIRED", "X-Tenant-Id 不合法", traceId);
            return;
        }

        String ip = request.getHeader("X-Forwarded-For") != null
                ? request.getHeader("X-Forwarded-For").split(",")[0].trim()
                : (request.getRemoteAddr() == null ? "" : request.getRemoteAddr());
        TenantContext.set(tenantId, userId, traceId, authType, scopes, ip);
        final String finalTraceId = traceId;
        // 将统一 traceId 注入下游请求头，保证 trace / trace_event / SSE meta 与响应头一致
        HttpServletRequest traced = new jakarta.servlet.http.HttpServletRequestWrapper(request) {
            @Override
            public String getHeader(String name) {
                return "X-Trace-Id".equalsIgnoreCase(name) ? finalTraceId : super.getHeader(name);
            }
            @Override
            public java.util.Enumeration<String> getHeaders(String name) {
                if ("X-Trace-Id".equalsIgnoreCase(name)) return java.util.Collections.enumeration(List.of(finalTraceId));
                return super.getHeaders(name);
            }
        };
        try {
            chain.doFilter(traced, response);
        } finally {
            TenantContext.clear();
        }
    }

    private boolean isPublic(String path) {
        for (String p : PUBLIC_PATHS) if (MATCHER.match(p, path)) return true;
        return false;
    }

    private void writeError(HttpServletResponse resp, String code, String message, String traceId) throws IOException {
        resp.setStatus("AUTH_INVALID_TRACE_ID".equals(code)
                ? HttpStatus.BAD_REQUEST.value() : HttpStatus.UNAUTHORIZED.value());
        resp.setContentType("application/json;charset=UTF-8");
        resp.getWriter().write(Json.write(java.util.Map.of(
                "code", code, "message", message, "traceId", traceId, "details", java.util.Map.of())));
    }
}
