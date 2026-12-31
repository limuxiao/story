package io.knowledgehub.gateway;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.cloud.gateway.filter.GlobalFilter;
import org.springframework.core.Ordered;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;

import com.fasterxml.jackson.databind.ObjectMapper;

import reactor.core.publisher.Mono;

/**
 * Redis + Lua 令牌桶限流（按租户 × 接口）与 SSE 并发连接信号量（按租户）。
 * 429 返回统一错误体；Redis 短暂不可用时按配置 fail-open，避免全站阻断。
 */
@Component
public class GatewayRateLimitFilter implements GlobalFilter, Ordered {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /** 与 deploy/redis/ratelimit.lua 同签名：ARGV[1]=rate, ARGV[2]=burst, ARGV[3]=now, ARGV[4]=ttl；
     *  返回 {allowed, remaining, reset}。文件缺失时以内嵌等价脚本兜底。 */
    private static final String TOKEN_BUCKET_LUA = """
            local key   = KEYS[1]
            local rate  = tonumber(ARGV[1])
            local burst = tonumber(ARGV[2])
            local now   = tonumber(ARGV[3])
            local ttl   = tonumber(ARGV[4])
            if not rate or not burst or not now or not ttl or rate <= 0 or burst <= 0 or ttl <= 0 then
              return {0, 0, -1}
            end
            local state = redis.call('HMGET', key, 'tokens', 'ts')
            local tokens = tonumber(state[1])
            local ts = tonumber(state[2])
            if not tokens or not ts then tokens = burst; ts = now end
            local elapsed = math.max(0, now - ts) / 1000.0
            tokens = math.min(burst, tokens + elapsed * rate)
            local allowed = 0
            local reset = 0
            if tokens >= 1 then
              tokens = tokens - 1
              allowed = 1
            else
              reset = math.ceil((1 - tokens) / rate * 1000)
            end
            redis.call('HSET', key, 'tokens', tokens, 'ts', now)
            redis.call('PEXPIRE', key, ttl)
            return {allowed, math.floor(tokens), reset}
            """;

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

    private static RedisScript<List> TOKEN_BUCKET_SCRIPT = new DefaultRedisScript<>(TOKEN_BUCKET_LUA, List.class);
    private static final RedisScript<Long> SSE_ACQUIRE_SCRIPT = new DefaultRedisScript<>(SSE_ACQUIRE_LUA, Long.class);
    private static final RedisScript<Long> SSE_RELEASE_SCRIPT = new DefaultRedisScript<>(SSE_RELEASE_LUA, Long.class);

    private final StringRedisTemplate redis;
    @Value("${kh.gateway.ratelimit.capacity:60}") private double capacity;
    @Value("${kh.gateway.ratelimit.refill-per-second:30}") private double refillPerSecond;
    @Value("${kh.gateway.ratelimit.default-max-sse-connections:20}") private int defaultMaxSse;
    @Value("${kh.gateway.ratelimit.fail-closed:false}") private boolean failClosed;
    @Value("${kh.gateway.ratelimit.script-path:../deploy/redis/ratelimit.lua}") private String scriptPath;

    public GatewayRateLimitFilter(StringRedisTemplate redis) { this.redis = redis; }

    @jakarta.annotation.PostConstruct
    public void loadScript() {
        for (String dir : List.of(scriptPath, "deploy/redis/ratelimit.lua",
                "../deploy/redis/ratelimit.lua", "../../deploy/redis/ratelimit.lua")) {
            java.io.File f = new java.io.File(dir);
            if (f.isFile()) {
                try {
                    String content = java.nio.file.Files.readString(f.toPath(), StandardCharsets.UTF_8);
                    TOKEN_BUCKET_SCRIPT = new DefaultRedisScript<>(content, List.class);
                    return;
                } catch (Exception ignore) {
                }
            }
        }
    }

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        String path = exchange.getRequest().getPath().value();
        String traceId = exchange.getRequest().getHeaders().getFirst("X-Trace-Id");
        String tenantId = exchange.getRequest().getHeaders().getFirst("X-Tenant-Id");
        boolean sse = path.endsWith("/chat/stream");
        String tenantKey = (tenantId == null || tenantId.isBlank()) ? "anonymous" : tenantId;
        String interfaceKey = interfaceKey(exchange.getRequest().getMethod().name(), path);
        String bucketKey = "rl:{" + tenantKey + "}:" + interfaceKey;
        boolean sseAcquired = false;

        try {
            long ttlMs = (long) Math.ceil(capacity / Math.max(refillPerSecond, 0.001) * 1000) + 60000;
            List<?> res = redis.execute(TOKEN_BUCKET_SCRIPT, List.of(bucketKey),
                    String.valueOf(refillPerSecond), String.valueOf(capacity),
                    String.valueOf(System.currentTimeMillis()), String.valueOf(ttlMs));
            if (res != null && !res.isEmpty() && !"1".equals(String.valueOf(res.get(0)))) {
                long resetMs = res.size() > 2 ? Long.parseLong(String.valueOf(res.get(2))) : 1000L;
                return rateLimitError(exchange, traceId, "TENANT_RATE_LIMITED",
                        "请求过于频繁，已触发令牌桶限流", Math.max(1, (resetMs + 999) / 1000));
            }
            if (sse && tenantId != null) {
                int max = resolveMaxSseConnections(tenantId);
                Long ok = redis.execute(SSE_ACQUIRE_SCRIPT, List.of("sse:conn:" + tenantKey), String.valueOf(max));
                if (ok == null || ok.longValue() != 1L) {
                    return rateLimitError(exchange, traceId, "TENANT_SSE_LIMITED", "租户 SSE 并发连接数已达上限");
                }
                sseAcquired = true;
            }
        } catch (Exception e) {
            if (sseAcquired) releaseSse(tenantKey);
            if (failClosed) {
                return rateLimitError(exchange, traceId, "RATELIMIT_BACKEND_UNAVAILABLE", "限流后端不可用，请求被拒绝");
            }
            // fail-open：限流组件故障时放行，由租户鉴权继续把关
        }

        if (sseAcquired) {
            final String key = tenantKey;
            return chain.filter(exchange).doFinally(signal -> releaseSse(key));
        }
        return chain.filter(exchange);
    }

    private void releaseSse(String tenantKey) {
        try {
            redis.execute(SSE_RELEASE_SCRIPT, List.of("sse:conn:" + tenantKey));
        } catch (Exception ignore) {
        }
    }

    private int resolveMaxSseConnections(String tenantId) {
        try {
            String quota = redis.opsForValue().get("tenant:quota:" + tenantId);
            if (quota != null) {
                Map<?, ?> q = MAPPER.readValue(quota, Map.class);
                Object v = q.get("maxSseConnections");
                if (v != null) return Math.max(1, Integer.parseInt(String.valueOf(v)));
            }
        } catch (Exception ignore) {
        }
        return defaultMaxSse;
    }

    private static String interfaceKey(String method, String path) {
        String[] seg = path.split("/");
        StringBuilder sb = new StringBuilder(method);
        for (int i = 1; i < Math.min(seg.length, 5); i++) {
            String s = seg[i];
            if (s.isEmpty()) continue;
            // 将路径参数归一化为 *，避免高基数 Redis key
            if (s.matches("[a-zA-Z0-9_-]{1,4}_[a-zA-Z0-9_-]{6,}") || s.matches("\\d+")) s = "*";
            sb.append('/').append(s);
        }
        return sb.toString();
    }

    private Mono<Void> rateLimitError(ServerWebExchange exchange, String traceId, String code, String message) {
        return rateLimitError(exchange, traceId, code, message, 1);
    }

    private Mono<Void> rateLimitError(ServerWebExchange exchange, String traceId, String code,
                                      String message, long retryAfterSeconds) {
        var resp = exchange.getResponse();
        resp.setStatusCode(HttpStatus.TOO_MANY_REQUESTS);
        resp.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        resp.getHeaders().set("X-Accel-Buffering", "no");
        if (traceId != null) resp.getHeaders().set("X-Trace-Id", traceId);
        Map<String, Object> body = new HashMap<>();
        body.put("code", code);
        body.put("message", message);
        body.put("traceId", traceId == null ? "" : traceId);
        body.put("details", Map.of("retryAfterSeconds", retryAfterSeconds));
        try {
            byte[] bytes = MAPPER.writeValueAsBytes(body);
            return resp.writeWith(Mono.just(resp.bufferFactory().wrap(bytes)));
        } catch (Exception e) {
            return resp.setComplete();
        }
    }

    @Override
    public int getOrder() {
        return Ordered.HIGHEST_PRECEDENCE + 10;
    }
}
