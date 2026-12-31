package io.knowledgehub.platform.web;

import java.util.List;

import org.springframework.http.HttpStatus;

/** 当前请求的租户/用户/trace 上下文（由 TenantFilter 设置，请求结束清理）。 */
public final class TenantContext {
    private static final ThreadLocal<Ctx> LOCAL = new ThreadLocal<>();
    private TenantContext() {}

    public static void set(String tenantId, String userId, String traceId, String authType,
                           List<String> scopes, String clientIp) {
        LOCAL.set(new Ctx(tenantId, userId, traceId, authType, scopes, clientIp));
    }

    public static void clear() { LOCAL.remove(); }

    private static Ctx ctx() { return LOCAL.get(); }

    public static String tenantId() { Ctx c = ctx(); return c == null ? null : c.tenantId; }
    public static String userId() { Ctx c = ctx(); return c == null ? null : c.userId; }
    public static String traceId() { Ctx c = ctx(); return c == null ? "" : c.traceId; }
    public static String authType() { Ctx c = ctx(); return c == null ? "" : c.authType; }
    public static List<String> scopes() { Ctx c = ctx(); return c == null ? List.of() : c.scopes; }
    public static String clientIp() { Ctx c = ctx(); return c == null ? "" : c.clientIp; }

    /** 必填租户：受保护路由缺 X-Tenant-Id 时 deny 401（绝不回落 tenant_default）。 */
    public static String requireTenant() {
        String t = tenantId();
        if (t == null || t.isBlank()) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_TENANT_REQUIRED",
                    "缺少网关注入的 X-Tenant-Id，禁止访问租户资源");
        }
        return t;
    }

    private record Ctx(String tenantId, String userId, String traceId, String authType,
                       List<String> scopes, String clientIp) {}
}
