package io.knowledgehub.gateway;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.cloud.gateway.filter.GlobalFilter;
import org.springframework.core.Ordered;
import org.springframework.core.env.Environment;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.server.reactive.ServerHttpRequestDecorator;
import org.springframework.stereotype.Component;
import org.springframework.util.AntPathMatcher;
import jakarta.annotation.PostConstruct;
import org.springframework.web.server.ServerWebExchange;

import com.fasterxml.jackson.databind.ObjectMapper;

import reactor.core.publisher.Mono;

/**
 * 网关统一鉴权与租户上下文注入（对齐 v1.0 8.1 / v2.0 7.5）：
 * - 业务不接受前端直传 X-Tenant-Id（防越权），一律由网关注入；
 * - 校验 X-Trace-Id 格式并统一透传；
 * - API Key（Authorization: Bearer kh_... 或 X-API-Key）按 SHA-256 查 api_key，
 *   检查 status/expiry/scopes/ip_whitelist；
 * - JWT HS256 验签后注入 X-Tenant-Id / X-User-Id / X-Scopes；
 * - 数据库异常一律 fail-closed（返回 503 AUTH_BACKEND_UNAVAILABLE，绝不降级为公开通道）；
 * - kh.gateway.require-api-key 默认 true，仅白名单路径允许匿名访问；
 * - SSE 全链路关闭缓冲。
 */
@Component
public class TenantContextFilter implements GlobalFilter, Ordered {

    private static final Pattern TRACE_PATTERN = Pattern.compile("^[A-Za-z0-9_.-]{1,64}$");
    private static final AntPathMatcher PATH_MATCHER = new AntPathMatcher();
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Value("${kh.mysql.jdbc:jdbc:mysql://127.0.0.1:3306/knowledge_hub?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC}")
    private String jdbcUrl;
    @Value("${kh.mysql.user:root}")
    private String dbUser;
    @Value("${kh.mysql.password:kh_root_pwd}")
    private String dbPassword;
    @Value("${kh.gateway.require-api-key:true}")
    private boolean requireApiKey;
    private static final List<String> DEFAULT_PUBLIC_PATHS = List.of(
            "/health", "/actuator/health", "/api/v1/auth/login", "/api/v1/auth/register",
            "/api/v1/apps/*/profile", "/api/v1/open/apps/*/profile",
            "/api/v1/apps/*/chat/stream", "/api/v1/open/apps/*/chat/stream",
            "/api/v1/feedback", "/api/v1/sessions", "/api/v1/sessions/*");

    private final Environment environment;
    private List<String> publicPaths = DEFAULT_PUBLIC_PATHS;

    public TenantContextFilter(Environment environment) {
        this.environment = environment;
    }

    @PostConstruct
    public void initPublicPaths() {
        publicPaths = Binder.get(environment)
                .bind("kh.gateway.public-paths", Bindable.listOf(String.class))
                .orElse(DEFAULT_PUBLIC_PATHS);
    }

    @Value("${kh.jwt.secret:knowledge-hub-dev-jwt-secret-change-in-production-2026}")
    private String jwtSecret;
    @Value("${kh.jwt.issuer:knowledge-hub}")
    private String jwtIssuer;

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        HttpHeaders headers = exchange.getRequest().getHeaders();
        String path = exchange.getRequest().getPath().value();
        String traceId = headers.getFirst("X-Trace-Id");
        if (traceId != null && !TRACE_PATTERN.matcher(traceId).matches()) {
            return error(exchange, HttpStatus.BAD_REQUEST, "AUTH_INVALID_TRACE_ID",
                    "X-Trace-Id 格式不合法（仅允许 1-64 位字母、数字、下划线、点或连字符）", null);
        }
        if (traceId == null || traceId.isBlank()) {
            traceId = "t_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        }
        final String finalTraceId = traceId;

        // 防越权：客户端直传 X-Tenant-Id 直接拒绝（后端注入的值由网关装饰器写入）
        if (headers.containsKey("X-Tenant-Id")) {
            return error(exchange, HttpStatus.BAD_REQUEST, "AUTH_TENANT_HEADER_FORBIDDEN",
                    "禁止客户端直传 X-Tenant-Id，租户上下文由网关注入", traceId);
        }

        String credential = extractCredential(headers);
        AuthResult auth = null;
        try {
            if (credential != null) {
                if (isJwt(credential)) {
                    auth = verifyJwt(credential);
                    if (auth == null) {
                        return error(exchange, HttpStatus.UNAUTHORIZED, "AUTH_INVALID_TOKEN",
                                "JWT 无效或已过期", traceId);
                    }
                } else {
                    auth = resolveApiKey(credential, exchange);
                    if (auth == null) {
                        return error(exchange, HttpStatus.UNAUTHORIZED, "AUTH_INVALID_API_KEY",
                                "API Key 无效、已过期、已吊销或不在 IP 白名单", traceId);
                    }
                }
            }
        } catch (Exception e) {
            // fail-closed：数据库或鉴权后端不可用时不得放行为公开请求
            return error(exchange, HttpStatus.SERVICE_UNAVAILABLE, "AUTH_BACKEND_UNAVAILABLE",
                    "鉴权后端暂不可用，请求被拒绝", traceId);
        }

        boolean publicPath = isPublicPath(path);
        if (requireApiKey && auth == null && !publicPath) {
            return error(exchange, HttpStatus.UNAUTHORIZED, "AUTH_REQUIRED",
                    "需要有效的 API Key 或 JWT", traceId);
        }

        final AuthResult finalAuth = auth;
        ServerHttpRequestDecorator decorated = new ServerHttpRequestDecorator(exchange.getRequest()) {
            @Override
            public HttpHeaders getHeaders() {
                HttpHeaders h = new HttpHeaders();
                h.putAll(super.getHeaders());
                h.remove("X-Tenant-Id");
                h.remove("X-User-Id");
                h.remove("X-Scopes");
                h.remove("X-Auth-Type");
                h.set("X-Trace-Id", finalTraceId);
                if (finalAuth != null) {
                    if (finalAuth.tenantId != null) h.set("X-Tenant-Id", finalAuth.tenantId);
                    if (finalAuth.userId != null) h.set("X-User-Id", finalAuth.userId);
                    if (finalAuth.scopes != null) h.set("X-Scopes", String.join(",", finalAuth.scopes));
                    h.set("X-Auth-Type", finalAuth.type);
                    if (finalAuth.apiKeyId != null) h.set("X-API-Key-Id", finalAuth.apiKeyId);
                    if (finalAuth.appId != null) h.set("X-API-Key-App-Id", finalAuth.appId);
                }
                return h;
            }
        };
        ServerWebExchange mutated = exchange.mutate().request(decorated).build();
        mutated.getResponse().getHeaders().set("X-Accel-Buffering", "no");
        mutated.getResponse().getHeaders().set("Cache-Control", "no-cache");
        mutated.getResponse().getHeaders().set("X-Trace-Id", traceId);
        return chain.filter(mutated);
    }

    private boolean isPublicPath(String path) {
        for (String pattern : publicPaths) {
            if (PATH_MATCHER.match(pattern, path)) return true;
        }
        return false;
    }

    private String extractCredential(HttpHeaders headers) {
        String auth = headers.getFirst(HttpHeaders.AUTHORIZATION);
        if (auth != null && auth.regionMatches(true, 0, "Bearer ", 0, 7)) {
            String v = auth.substring(7).trim();
            return v.isEmpty() ? null : v;
        }
        String key = headers.getFirst("X-API-Key");
        return (key == null || key.isBlank()) ? null : key.trim();
    }

    private static boolean isJwt(String credential) {
        return credential.split("\\.", -1).length == 3;
    }

    /** SHA-256 查找 api_key，校验 ACTIVE / expires_at / scopes / ip_whitelist。 */
    private AuthResult resolveApiKey(String apiKey, ServerWebExchange exchange) throws Exception {
        String hash = HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(apiKey.getBytes(StandardCharsets.UTF_8)));
        String sql = "SELECT tenant_id, app_id, key_id, scopes, ip_whitelist, status, expires_at "
                + "FROM api_key WHERE key_hash=? AND status='ACTIVE' "
                + "AND (expires_at IS NULL OR expires_at > NOW(3)) LIMIT 1";
        try (var c = java.sql.DriverManager.getConnection(jdbcUrl, dbUser, dbPassword);
             var ps = c.prepareStatement(sql)) {
            ps.setString(1, hash);
            try (var rs = ps.executeQuery()) {
                if (!rs.next()) return null;
                String tenantId = rs.getString("tenant_id");
                if (tenantId == null || tenantId.isBlank()) return null;
                String scopesJson = rs.getString("scopes");
                String whitelistJson = rs.getString("ip_whitelist");
                if (whitelistJson != null && !whitelistJson.isBlank() && !"null".equals(whitelistJson)) {
                    List<?> allowed = MAPPER.readValue(whitelistJson, List.class);
                    String ip = clientIp(exchange);
                    if (!allowed.contains(ip) && !allowed.contains("*")) return null;
                }
                List<String> scopes = scopesJson == null || scopesJson.isBlank()
                        ? List.of() : MAPPER.readValue(scopesJson, List.class);
                return new AuthResult("API_KEY", tenantId, null, scopes, rs.getString("key_id"), rs.getString("app_id"));
            }
        }
    }

    private String clientIp(ServerWebExchange exchange) {
        String forwarded = exchange.getRequest().getHeaders().getFirst("X-Forwarded-For");
        if (forwarded != null && !forwarded.isBlank()) return forwarded.split(",")[0].trim();
        return exchange.getRequest().getRemoteAddress() == null
                ? "" : exchange.getRequest().getRemoteAddress().getAddress().getHostAddress();
    }

    /** HS256 JWT 验签：校验 signature / exp / nbf / iss，提取 tenant_id 与 user_id。 */
    private AuthResult verifyJwt(String token) throws Exception {
        String[] parts = token.split("\\.", -1);
        if (parts.length != 3 || parts[0].isBlank() || parts[1].isBlank() || parts[2].isBlank()) return null;
        Base64.Decoder dec = Base64.getUrlDecoder();
        byte[] sig = dec.decode(parts[2]);
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(jwtSecret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        byte[] expected = mac.doFinal((parts[0] + "." + parts[1]).getBytes(StandardCharsets.UTF_8));
        if (!MessageDigest.isEqual(sig, expected)) return null;

        Map<?, ?> header = MAPPER.readValue(dec.decode(parts[0]), Map.class);
        if (!"HS256".equals(String.valueOf(header.get("alg")))) return null;
        Map<?, ?> claims = MAPPER.readValue(dec.decode(parts[1]), Map.class);
        if (jwtIssuer != null && !jwtIssuer.equals(claims.get("iss"))) return null;
        Number exp = (Number) claims.get("exp");
        if (exp != null && Instant.now().getEpochSecond() >= exp.longValue()) return null;
        Number nbf = (Number) claims.get("nbf");
        if (nbf != null && Instant.now().getEpochSecond() < nbf.longValue()) return null;
        String tenantId = firstString(claims, "tenant_id", "tid");
        String userId = firstString(claims, "user_id", "uid", "sub");
        if (tenantId == null || tenantId.isBlank()) return null;
        List<String> scopes = claims.get("scopes") instanceof List<?> list
                ? list.stream().map(String::valueOf).toList() : List.of();
        return new AuthResult("JWT", tenantId, userId, scopes, null, null);
    }

    private static String firstString(Map<?, ?> m, String... keys) {
        for (String k : keys) {
            Object v = m.get(k);
            if (v != null && !String.valueOf(v).isBlank()) return String.valueOf(v);
        }
        return null;
    }

    private Mono<Void> error(ServerWebExchange exchange, HttpStatus status, String code,
                             String message, String traceId) {
        var resp = exchange.getResponse();
        resp.setStatusCode(status);
        resp.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        resp.getHeaders().set("X-Accel-Buffering", "no");
        if (traceId != null) resp.getHeaders().set("X-Trace-Id", traceId);
        Map<String, Object> body = new HashMap<>();
        body.put("code", code);
        body.put("message", message);
        body.put("traceId", traceId == null ? "" : traceId);
        body.put("details", Map.of());
        byte[] bytes;
        try {
            bytes = MAPPER.writeValueAsBytes(body);
        } catch (Exception e) {
            bytes = ("{\"code\":\"" + code + "\",\"message\":\"error\",\"traceId\":\"\",\"details\":{}}")
                    .getBytes(StandardCharsets.UTF_8);
        }
        return resp.writeWith(Mono.just(resp.bufferFactory().wrap(bytes)));
    }

    private static final class AuthResult {
        final String type;
        final String tenantId;
        final String userId;
        final List<String> scopes;
        final String apiKeyId;
        final String appId;

        AuthResult(String type, String tenantId, String userId, List<String> scopes,
                   String apiKeyId, String appId) {
            this.type = type;
            this.tenantId = tenantId;
            this.userId = userId;
            this.scopes = scopes;
            this.apiKeyId = apiKeyId;
            this.appId = appId;
        }
    }

    @Override
    public int getOrder() {
        return Ordered.HIGHEST_PRECEDENCE;
    }
}
