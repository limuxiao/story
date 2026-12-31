package io.knowledgehub.platform.security;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import io.knowledgehub.platform.config.RedisService;
import io.knowledgehub.platform.db.Db;
import io.knowledgehub.platform.web.ApiException;
import io.knowledgehub.platform.web.Json;

/** 认证、RBAC、资源 ACL 与首启默认管理员种子。密码采用 PBKDF2WithHmacSHA256。 */
@Service
public class AuthService implements ApplicationRunner {

    private static final int PBKDF2_ITERATIONS = 120000;
    private static final int PBKDF2_KEY_BITS = 256;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final Db db;
    private final JwtService jwt;
    private final RedisService redis;

    @Value("${kh.bootstrap.tenant-id:tenant_default}") private String bootstrapTenantId;
    @Value("${kh.bootstrap.admin-username:admin}") private String adminUsername;
    @Value("${kh.bootstrap.admin-password:Admin@123}") private String adminPassword;
    @Value("${kh.bootstrap.default-quota:{maxKbs:50,maxDocs:5000,maxTokensPerMonth:5000000,maxSseConnections:20,maxStorageMb:10240}}")
    private String defaultQuota;

    public AuthService(Db db, JwtService jwt, RedisService redis) {
        this.db = db;
        this.jwt = jwt;
        this.redis = redis;
    }

    /** 首次启动（无管理员账号）时，幂等创建默认租户、admin/member 角色与默认管理员账号。 */
    @Override
    public void run(ApplicationArguments args) throws Exception {
        try {
            Object n = db.one("SELECT COUNT(*) AS n FROM kh_user").get("n");
            if (n != null && Json.intVal(n, 0) > 0) return;
            db.tx(c -> {
                try (var ps = c.prepareStatement(
                        "INSERT INTO tenant (tenant_id, name, plan, quota, status) VALUES (?,?,?,?,'ACTIVE') "
                                + "ON DUPLICATE KEY UPDATE name=VALUES(name)")) {
                    ps.setString(1, bootstrapTenantId);
                    ps.setString(2, "KnowledgeHub 默认租户");
                    ps.setString(3, "standard");
                    ps.setString(4, defaultQuota);
                    ps.executeUpdate();
                }
                try (var ps = c.prepareStatement(
                        "INSERT INTO role (role_id, tenant_id, name, permissions, description) VALUES (?,?,?,?,?) "
                                + "ON DUPLICATE KEY UPDATE permissions=VALUES(permissions)")) {
                    ps.setString(1, "role_admin_" + bootstrapTenantId);
                    ps.setString(2, bootstrapTenantId);
                    ps.setString(3, "admin");
                    ps.setString(4, Json.write(List.of("*")));
                    ps.setString(5, "租户超级管理员");
                    ps.executeUpdate();
                }
                try (var ps = c.prepareStatement(
                        "INSERT INTO role (role_id, tenant_id, name, permissions, description) VALUES (?,?,?,?,?) "
                                + "ON DUPLICATE KEY UPDATE permissions=VALUES(permissions)")) {
                    ps.setString(1, "role_member_" + bootstrapTenantId);
                    ps.setString(2, bootstrapTenantId);
                    ps.setString(3, "member");
                    ps.setString(4, Json.write(List.of("read", "chat:stream", "feedback:write")));
                    ps.setString(5, "普通成员");
                    ps.executeUpdate();
                }
                String adminId = "usr_admin";
                try (var ps = c.prepareStatement(
                        "INSERT INTO kh_user (user_id, tenant_id, username, email, display_name, password_hash, status) "
                                + "VALUES (?,?,?,?,?,?,'ACTIVE') ON DUPLICATE KEY UPDATE password_hash=VALUES(password_hash)")) {
                    ps.setString(1, adminId);
                    ps.setString(2, bootstrapTenantId);
                    ps.setString(3, adminUsername);
                    ps.setString(4, "admin@knowledge-hub.local");
                    ps.setString(5, "系统管理员");
                    ps.setString(6, hashPassword(adminPassword));
                    ps.executeUpdate();
                }
                try (var ps = c.prepareStatement(
                        "INSERT INTO user_role (tenant_id, user_id, role_id) VALUES (?,?,?) "
                                + "ON DUPLICATE KEY UPDATE role_id=VALUES(role_id)")) {
                    ps.setString(1, bootstrapTenantId);
                    ps.setString(2, adminId);
                    ps.setString(3, "role_admin_" + bootstrapTenantId);
                    ps.executeUpdate();
                }
                return 0;
            });
            redis.cacheTenantQuota(bootstrapTenantId, defaultQuota);
        } catch (Exception e) {
            System.err.println("[AuthService] bootstrap failed: " + e);
        }
    }

    public static String hashPassword(String raw) {
        byte[] salt = new byte[16];
        RANDOM.nextBytes(salt);
        byte[] hash;
        try { hash = pbkdf2(raw.toCharArray(), salt); }
        catch (Exception e) { throw new IllegalStateException("PBKDF2 计算失败", e); }
        return "PBKDF2WithHmacSHA256:" + HexFormat.of().formatHex(salt) + ":" + HexFormat.of().formatHex(hash);
    }

    public static boolean verifyPassword(String raw, String stored) {
        if (stored == null) return false;
        String[] parts = stored.split(":");
        if (parts.length != 3 || !"PBKDF2WithHmacSHA256".equals(parts[0])) return false;
        try {
            byte[] salt = HexFormat.of().parseHex(parts[1]);
            byte[] expected = HexFormat.of().parseHex(parts[2]);
            return MessageDigest.isEqual(pbkdf2(raw.toCharArray(), salt), expected);
        } catch (Exception e) {
            return false;
        }
    }

    private static byte[] pbkdf2(char[] password, byte[] salt) throws Exception {
        PBEKeySpec spec = new PBEKeySpec(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEY_BITS);
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
        } finally {
            spec.clearPassword();
        }
    }

    public Map<String, Object> register(Map<String, Object> body) throws SQLException {
        String username = Json.firstStr(body, "username", "userName");
        String password = Json.firstStr(body, "password");
        String tenantId = Json.firstStr(body, "tenantId");
        if (username == null || username.length() < 2 || username.length() > 64) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "AUTH_INVALID_USERNAME", "用户名长度须为 2-64 位");
        }
        if (password == null || password.length() < 6) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "AUTH_INVALID_PASSWORD", "密码长度至少 6 位");
        }
        if (tenantId == null) tenantId = bootstrapTenantId;
        if (!tenantId.matches("^[A-Za-z0-9_-]{2,64}$")) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "AUTH_INVALID_TENANT", "租户 ID 格式不合法");
        }
        if (db.tenantOne(tenantId, "SELECT tenant_id FROM tenant WHERE {tenant}") == null) {
            db.update("INSERT INTO tenant (tenant_id, name, plan, quota, status) VALUES (?,?,?,?,'ACTIVE')",
                    tenantId, tenantId, "standard", defaultQuota);
            redis.cacheTenantQuota(tenantId, defaultQuota);
        }
        if (db.tenantOne(tenantId, "SELECT user_id FROM kh_user WHERE {tenant} AND username=?", username) != null) {
            throw new ApiException(HttpStatus.CONFLICT, "AUTH_USER_EXISTS", "该租户下用户名已存在");
        }
        String userId = "usr_" + java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        db.update("INSERT INTO kh_user (user_id, tenant_id, username, email, display_name, password_hash, status) "
                        + "VALUES (?,?,?,?,?,?,'ACTIVE')",
                userId, tenantId, username, Json.firstStr(body, "email"),
                Json.firstStr(body, "displayName", "display_name"), hashPassword(password));
        ensureMemberRole(tenantId);
        db.update("INSERT INTO user_role (tenant_id, user_id, role_id) VALUES (?,?,?)",
                tenantId, userId, "role_member_" + tenantId);
        List<String> permissions = permissionsOf(tenantId, userId);
        String token = jwt.issue(tenantId, userId, username, permissions);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("userId", userId);
        out.put("tenantId", tenantId);
        out.put("username", username);
        out.put("permissions", permissions);
        out.put("token", token);
        out.put("tokenType", "Bearer");
        out.put("expiresIn", jwt.ttlSeconds());
        return out;
    }

    private void ensureMemberRole(String tenantId) throws SQLException {
        if (db.tenantOne(tenantId, "SELECT role_id FROM role WHERE {tenant} AND name='member'") == null) {
            db.update("INSERT INTO role (role_id, tenant_id, name, permissions) VALUES (?,?,'member',?)",
                    "role_member_" + tenantId, tenantId, Json.write(List.of("read", "chat:stream", "feedback:write")));
        }
    }

    public Map<String, Object> login(Map<String, Object> body) throws SQLException {
        String username = Json.firstStr(body, "username", "userName");
        String password = Json.firstStr(body, "password");
        String tenantId = Json.firstStr(body, "tenantId");
        if (username == null || password == null) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "AUTH_CREDENTIALS_REQUIRED", "用户名与密码必填");
        }
        List<Map<String, Object>> rows = tenantId != null
                ? db.tenantQuery(tenantId, "SELECT * FROM kh_user WHERE {tenant} AND username=?", username)
                : db.query("SELECT * FROM kh_user WHERE username=?", username);
        if (rows.size() > 1) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "AUTH_TENANT_REQUIRED", "存在多个租户同名用户，请指定 tenantId");
        }
        if (rows.isEmpty()) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_INVALID_CREDENTIALS", "用户名或密码错误");
        }
        Map<String, Object> u = rows.get(0);
        String actualTenant = String.valueOf(u.get("tenant_id"));
        String status = String.valueOf(u.get("status"));
        if (!"ACTIVE".equals(status)) {
            throw new ApiException(HttpStatus.FORBIDDEN, "AUTH_USER_DISABLED", "账号已停用");
        }
        if (u.get("locked_until") != null) {
            throw new ApiException(HttpStatus.LOCKED, "AUTH_ACCOUNT_LOCKED", "账号已临时锁定，请稍后重试");
        }
        if (!verifyPassword(password, Json.str(u.get("password_hash")))) {
            int failed = Json.intVal(u.get("failed_login_count"), 0) + 1;
            if (failed >= 5) {
                db.update("UPDATE kh_user SET failed_login_count=?, locked_until=DATE_ADD(NOW(3), INTERVAL 15 MINUTE) "
                        + "WHERE user_id=?", failed, u.get("user_id"));
                throw new ApiException(HttpStatus.LOCKED, "AUTH_ACCOUNT_LOCKED", "连续失败 5 次，账号锁定 15 分钟");
            }
            db.update("UPDATE kh_user SET failed_login_count=? WHERE user_id=?", failed, u.get("user_id"));
            throw new ApiException(HttpStatus.UNAUTHORIZED, "AUTH_INVALID_CREDENTIALS", "用户名或密码错误");
        }
        db.update("UPDATE kh_user SET failed_login_count=0, locked_until=NULL WHERE user_id=?", u.get("user_id"));
        String userId = String.valueOf(u.get("user_id"));
        List<String> permissions = permissionsOf(actualTenant, userId);
        String token = jwt.issue(actualTenant, userId, username, permissions);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("token", token);
        out.put("tokenType", "Bearer");
        out.put("expiresIn", jwt.ttlSeconds());
        out.put("userId", userId);
        out.put("tenantId", actualTenant);
        out.put("username", username);
        out.put("permissions", permissions);
        return out;
    }

    public List<String> permissionsOf(String tenantId, String userId) throws SQLException {
        List<Map<String, Object>> rows = db.tenantQuery(tenantId,
                "SELECT r.permissions FROM user_role ur JOIN role r ON r.role_id=ur.role_id "
                        + "WHERE ur.{tenant} AND ur.user_id=?", userId);
        List<String> out = new ArrayList<>();
        for (Map<String, Object> row : rows) out.addAll(Json.strList(row.get("permissions")));
        return out;
    }

    public String primaryRole(String tenantId, String userId) throws SQLException {
        var row = db.tenantOne(tenantId,
                "SELECT r.name FROM user_role ur JOIN role r ON r.role_id=ur.role_id "
                        + "WHERE ur.{tenant} AND ur.user_id=? ORDER BY r.name LIMIT 1", userId);
        return row == null ? "member" : String.valueOf(row.get("name"));
    }

    public boolean hasPermission(String tenantId, String userId, String permission) throws SQLException {
        if (userId == null) return false;
        for (String p : permissionsOf(tenantId, userId)) {
            if ("*".equals(p) || p.equals(permission)) return true;
        }
        return false;
    }

    public void requirePermission(String tenantId, String userId, String permission) throws SQLException {
        if (!hasPermission(tenantId, userId, permission)) {
            throw new ApiException(HttpStatus.FORBIDDEN, "AUTH_PERMISSION_DENIED", "缺少权限: " + permission);
        }
    }

    public boolean hasResourceAcl(String tenantId, String userId, String resourceType,
                                  String resourceId, String permission) throws SQLException {
        if (userId == null) return false;
        var row = db.tenantOne(tenantId,
                "SELECT acl_id FROM resource_acl WHERE {tenant} AND resource_type=? AND resource_id=? "
                        + "AND principal=? AND permission=? LIMIT 1",
                resourceType, resourceId, userId, permission);
        return row != null || hasPermission(tenantId, userId, "*");
    }

    /** 校验 API Key（开放 API / token 模式访问）：SHA-256 + ACTIVE + 过期 + scopes。 */
    public Map<String, Object> verifyApiKey(String rawKey, String requiredScope) throws SQLException {
        if (rawKey == null || rawKey.isBlank()) return null;
        try {
            String hash = HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(rawKey.getBytes(StandardCharsets.UTF_8)));
            var row = db.one("SELECT tenant_id, app_id, key_id, scopes FROM api_key "
                            + "WHERE key_hash=? AND status='ACTIVE' AND (expires_at IS NULL OR expires_at > NOW(3)) LIMIT 1",
                    hash);
            if (row == null) return null;
            List<String> scopes = Json.strList(row.get("scopes"));
            if (requiredScope != null && !scopes.contains(requiredScope) && !scopes.contains("*")
                    && !("chat".equals(requiredScope) && scopes.contains("chat:stream"))) {
                return null;
            }
            return row;
        } catch (Exception e) {
            return null;
        }
    }

    public String bootstrapTenantId() { return bootstrapTenantId; }
    public String defaultQuota() { return defaultQuota; }
}
