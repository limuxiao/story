package io.knowledgehub.platform.web;

import java.sql.SQLException;
import java.util.LinkedHashMap;
import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

import io.knowledgehub.platform.db.Db;
import io.knowledgehub.platform.security.AuthService;
import io.knowledgehub.platform.security.JwtService;

/** 认证入口：注册 / 登录 / 当前用户，RBAC 权限与资源 ACL 查询。 */
@RestController
public class AuthController {
    private final AuthService auth;
    private final JwtService jwt;
    private final Db db;

    public AuthController(AuthService auth, JwtService jwt, Db db) {
        this.auth = auth;
        this.jwt = jwt;
        this.db = db;
    }

    @PostMapping("/api/v1/auth/register")
    public Map<String, Object> register(@RequestBody Map<String, Object> body) throws SQLException {
        return auth.register(body);
    }

    @PostMapping("/api/v1/auth/login")
    public Map<String, Object> login(@RequestBody Map<String, Object> body) throws SQLException {
        return auth.login(body);
    }

    @GetMapping("/api/v1/auth/me")
    public Map<String, Object> me(@RequestHeader(value = "Authorization", required = false) String authHeader)
            throws SQLException {
        String tenantId = TenantContext.requireTenant();
        String token = authHeader != null && authHeader.startsWith("Bearer ")
                ? authHeader.substring(7).trim() : null;
        Map<String, Object> claims = token == null ? null : jwt.verify(token);
        String userId = claims != null ? Json.firstStr(claims, "user_id", "uid", "sub") : TenantContext.userId();
        if (userId == null || userId.isBlank()) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_LOGIN_REQUIRED", "需要有效的 JWT 登录态");
        }
        var user = db.tenantOne(tenantId,
                "SELECT user_id, tenant_id, username, email, display_name, status, created_at "
                        + "FROM kh_user WHERE {tenant} AND user_id=?", userId);
        if (user == null) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_USER_NOT_FOUND", "用户不存在或不属于当前租户");
        }
        Map<String, Object> out = new LinkedHashMap<>(user);
        out.put("role", auth.primaryRole(tenantId, userId));
        out.put("permissions", auth.permissionsOf(tenantId, userId));
        out.put("acls", db.tenantQuery(tenantId,
                "SELECT acl_id, resource_type, resource_id, permission FROM resource_acl "
                        + "WHERE {tenant} AND principal=?", userId));
        return out;
    }
}
