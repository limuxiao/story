package io.knowledgehub.platform.config;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.List;
import java.util.concurrent.TimeUnit;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.stereotype.Service;

/**
 * Redis 协作原语：
 * - idem:{key} TTL 86400s：Idempotency-Key 去重；
 * - sse:{traceId} list TTL 300s：SSE 帧缓存供 Last-Event-ID 断点续推；
 * - sse:conn:{tenantId}：租户 SSE 并发连接计数（QuotaService 使用）。
 */
@Service
public class RedisService {
    private static final long IDEM_TTL_SECONDS = 86400L;
    private static final long SSE_TTL_SECONDS = 300L;

    private static final String SSE_ACQUIRE_LUA = """
            local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
            local limit = tonumber(ARGV[1])
            if cur >= limit then return 0 end
            redis.call('INCR', KEYS[1])
            redis.call('EXPIRE', KEYS[1], 3600)
            return 1
            """;
    private static final String SSE_RELEASE_LUA = """
            local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
            if cur > 0 then redis.call('DECR', KEYS[1]) end
            return 1
            """;
    private static final RedisScript<Long> ACQUIRE = new DefaultRedisScript<>(SSE_ACQUIRE_LUA, Long.class);
    private static final RedisScript<Long> RELEASE = new DefaultRedisScript<>(SSE_RELEASE_LUA, Long.class);

    private final StringRedisTemplate redis;

    public RedisService(StringRedisTemplate redis) { this.redis = redis; }

    public static String idemKey(String rawKey) {
        try {
            String hash = HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(rawKey.getBytes(StandardCharsets.UTF_8)));
            return "idem:" + hash.substring(0, 40);
        } catch (Exception e) {
            return "idem:" + rawKey.replaceAll("[^A-Za-z0-9_.:-]", "_");
        }
    }

    /** 返回 true 表示获得执行权；false 表示重复请求。 */
    public boolean idemAcquire(String key, String traceId) {
        return Boolean.TRUE.equals(redis.opsForValue().setIfAbsent(key, traceId, IDEM_TTL_SECONDS, TimeUnit.SECONDS));
    }

    public String idemGet(String key) { return redis.opsForValue().get(key); }

    public void idemSetResponse(String key, String body) {
        redis.opsForValue().set(key, body, IDEM_TTL_SECONDS, TimeUnit.SECONDS);
    }

    public void idemRelease(String key) { redis.delete(key); }

    /** 追加一帧 SSE（含 id:/event:/data: 与空行），TTL 5 分钟。 */
    public void sseAppend(String traceId, String frame) {
        String key = "sse:" + traceId;
        redis.opsForList().rightPush(key, frame);
        redis.expire(key, SSE_TTL_SECONDS, TimeUnit.SECONDS);
    }

    /** 按 Last-Event-ID 回放缓存帧（只返回 seq > lastSeq 的 id 帧，跳过心跳）。 */
    public List<String> sseReplay(String traceId, long lastSeq) {
        List<String> all = redis.opsForList().range("sse:" + traceId, 0, -1);
        if (all == null) return List.of();
        List<String> out = new java.util.ArrayList<>();
        for (String frame : all) {
            Long seq = frameSeq(frame);
            if (seq != null && seq > lastSeq) out.add(frame);
        }
        return out;
    }

    public static Long frameSeq(String frame) {
        for (String line : frame.split("\n")) {
            if (line.startsWith("id: ")) {
                try { return Long.parseLong(line.substring(4).trim()); } catch (NumberFormatException ignore) { }
            }
        }
        return null;
    }

    public boolean sseAcquireConnection(String tenantId, int max) {
        Long r = redis.execute(ACQUIRE, List.of("sse:conn:" + tenantId), String.valueOf(max));
        return r != null && r.longValue() == 1L;
    }

    public void sseReleaseConnection(String tenantId) {
        try { redis.execute(RELEASE, List.of("sse:conn:" + tenantId)); } catch (Exception ignore) { }
    }

    public void cacheTenantQuota(String tenantId, String quotaJson) {
        redis.opsForValue().set("tenant:quota:" + tenantId, quotaJson, 300, TimeUnit.SECONDS);
    }
}
