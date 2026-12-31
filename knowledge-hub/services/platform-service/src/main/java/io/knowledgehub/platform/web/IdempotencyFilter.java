package io.knowledgehub.platform.web;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.ContentCachingResponseWrapper;

import io.knowledgehub.platform.config.RedisService;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/**
 * POST/PUT 写操作 Idempotency-Key 去重（Redis TTL 86400s）。
 * SSE 流式响应不缓存；重复请求直接回放首次响应体，并发冲突返回 409。
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class IdempotencyFilter extends OncePerRequestFilter {

    private final RedisService redis;

    public IdempotencyFilter(RedisService redis) { this.redis = redis; }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        String method = request.getMethod();
        String key = request.getHeader("Idempotency-Key");
        boolean write = "POST".equals(method) || "PUT".equals(method);
        boolean sse = request.getRequestURI().endsWith("/chat/stream");
        if (!write || sse || key == null || key.isBlank()) {
            chain.doFilter(request, response);
            return;
        }
        String tenant = TenantContext.tenantId() == null ? "anonymous" : TenantContext.tenantId();
        String redisKey = RedisService.idemKey(tenant + ":" + key);
        boolean acquired;
        try {
            acquired = redis.idemAcquire(redisKey, TenantContext.traceId());
        } catch (Exception e) {
            // Redis 不可用时放行，由业务层事务保证安全
            chain.doFilter(request, response);
            return;
        }
        if (!acquired) {
            String cached = redis.idemGet(redisKey);
            if (cached != null && cached.startsWith("STATUS:")) {
                response.setStatus(HttpStatus.OK.value());
                response.setContentType("application/json;charset=UTF-8");
                response.setHeader("X-Idempotent-Replay", "true");
                response.getWriter().write(cached.substring(7));
                return;
            }
            response.setStatus(HttpStatus.CONFLICT.value());
            response.setContentType("application/json;charset=UTF-8");
            response.getWriter().write(Json.write(java.util.Map.of(
                    "code", "IDEMPOTENCY_IN_PROGRESS", "message", "相同 Idempotency-Key 的请求正在处理中",
                    "traceId", TenantContext.traceId(), "details", java.util.Map.of())));
            return;
        }
        ContentCachingResponseWrapper wrapped = new ContentCachingResponseWrapper(response);
        try {
            chain.doFilter(request, wrapped);
            int status = wrapped.getStatus();
            // copyBodyToResponse 会清空内部缓冲，必须先读取缓存的响应体
            String body = new String(wrapped.getContentAsByteArray(), StandardCharsets.UTF_8);
            wrapped.copyBodyToResponse();
            if (status >= 500) {
                redis.idemRelease(redisKey);
            } else {
                redis.idemSetResponse(redisKey, "STATUS:" + body);
            }
        } catch (Exception e) {
            redis.idemRelease(redisKey);
            throw e;
        }
    }
}
