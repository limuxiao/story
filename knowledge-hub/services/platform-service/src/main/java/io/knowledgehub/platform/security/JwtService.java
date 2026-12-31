package io.knowledgehub.platform.security;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import io.knowledgehub.platform.web.Json;

/** HS256 JWT 签发与验签（与网关共用 kh.jwt.secret / kh.jwt.issuer）。 */
@Service
public class JwtService {
    private final String secret;
    private final String issuer;
    private final long ttlSeconds;

    public JwtService(@Value("${kh.jwt.secret:knowledge-hub-dev-jwt-secret-change-in-production-2026}") String secret,
                      @Value("${kh.jwt.issuer:knowledge-hub}") String issuer,
                      @Value("${kh.jwt.ttl-seconds:43200}") long ttlSeconds) {
        this.secret = secret;
        this.issuer = issuer;
        this.ttlSeconds = ttlSeconds;
    }

    public static boolean looksLikeJwt(String token) {
        return token != null && token.split("\\.", -1).length == 3;
    }

    public String issue(String tenantId, String userId, String username, List<String> permissions) {
        long now = Instant.now().getEpochSecond();
        Map<String, Object> header = Map.of("alg", "HS256", "typ", "JWT");
        Map<String, Object> claims = new LinkedHashMap<>();
        claims.put("iss", issuer);
        claims.put("iat", now);
        claims.put("nbf", now);
        claims.put("exp", now + ttlSeconds);
        claims.put("sub", userId);
        claims.put("tenant_id", tenantId);
        claims.put("user_id", userId);
        claims.put("username", username);
        claims.put("scopes", permissions == null ? List.of() : permissions);
        Base64.Encoder enc = Base64.getUrlEncoder().withoutPadding();
        String h = enc.encodeToString(Json.write(header).getBytes(StandardCharsets.UTF_8));
        String p = enc.encodeToString(Json.write(claims).getBytes(StandardCharsets.UTF_8));
        String signingInput = h + "." + p;
        String sig = enc.encodeToString(hmac(signingInput));
        return signingInput + "." + sig;
    }

    public Map<String, Object> verify(String token) {
        if (!looksLikeJwt(token)) return null;
        String[] parts = token.split("\\.", -1);
        try {
            Base64.Decoder dec = Base64.getUrlDecoder();
            byte[] sig = dec.decode(parts[2]);
            byte[] expected = hmac(parts[0] + "." + parts[1]);
            if (!MessageDigest.isEqual(sig, expected)) return null;
            Map<?, ?> header = Json.readMap(new String(dec.decode(parts[0]), StandardCharsets.UTF_8));
            if (!"HS256".equals(header.get("alg"))) return null;
            Map<String, Object> claims = Json.readMap(new String(dec.decode(parts[1]), StandardCharsets.UTF_8));
            long now = Instant.now().getEpochSecond();
            Object exp = claims.get("exp");
            if (exp != null && now >= Long.parseLong(String.valueOf(exp))) return null;
            Object nbf = claims.get("nbf");
            if (nbf != null && now < Long.parseLong(String.valueOf(nbf))) return null;
            if (issuer != null && !issuer.equals(claims.get("iss"))) return null;
            return claims;
        } catch (Exception e) {
            return null;
        }
    }

    public long ttlSeconds() { return ttlSeconds; }

    private byte[] hmac(String data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new IllegalStateException("HMAC 初始化失败", e);
        }
    }
}
