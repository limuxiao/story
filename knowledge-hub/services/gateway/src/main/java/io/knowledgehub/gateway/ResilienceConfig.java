package io.knowledgehub.gateway;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;

import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.cloud.gateway.filter.GlobalFilter;
import org.springframework.core.Ordered;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;

import com.fasterxml.jackson.databind.ObjectMapper;

import io.github.resilience4j.circuitbreaker.CallNotPermittedException;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry;
import io.github.resilience4j.reactor.circuitbreaker.operator.CircuitBreakerOperator;
import reactor.core.publisher.Mono;

/**
 * Resilience4j 熔断器：对 platform-service / agent-service 上游调用熔断降级。
 * SSE 流不设总超时，普通 API 设置 60s 超时；熔断或超时返回标准错误体，绝不静默挂死。
 */
@Component
public class ResilienceConfig implements GlobalFilter, Ordered {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private final CircuitBreakerRegistry registry;

    public ResilienceConfig(CircuitBreakerRegistry registry) { this.registry = registry; }

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        String path = exchange.getRequest().getPath().value();
        CircuitBreaker breaker = registry.circuitBreaker(path.startsWith("/agent/") ? "agentService" : "platformService");
        boolean sse = path.endsWith("/chat/stream");
        String traceId = exchange.getRequest().getHeaders().getFirst("X-Trace-Id");
        Mono<Void> call = chain.filter(exchange);
        if (!sse) call = call.timeout(Duration.ofSeconds(60));
        return call.transformDeferred(CircuitBreakerOperator.of(breaker))
                .onErrorResume(CallNotPermittedException.class, e ->
                        degraded(exchange, traceId, HttpStatus.SERVICE_UNAVAILABLE,
                                "SERVICE_DEGRADED", "上游服务熔断降级，请稍后重试"))
                .onErrorResume(java.util.concurrent.TimeoutException.class, e ->
                        degraded(exchange, traceId, HttpStatus.GATEWAY_TIMEOUT,
                                "UPSTREAM_TIMEOUT", "上游服务响应超时"))
                .onErrorResume(e -> degraded(exchange, traceId, HttpStatus.SERVICE_UNAVAILABLE,
                        "SERVICE_DEGRADED", "上游服务暂不可用，请求已降级"));
    }

    private Mono<Void> degraded(ServerWebExchange exchange, String traceId, HttpStatus status,
                                String code, String message) {
        var resp = exchange.getResponse();
        if (resp.isCommitted()) return Mono.empty();
        resp.setStatusCode(status);
        resp.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        resp.getHeaders().set("X-Accel-Buffering", "no");
        if (traceId != null) resp.getHeaders().set("X-Trace-Id", traceId);
        Map<String, Object> body = new HashMap<>();
        body.put("code", code);
        body.put("message", message);
        body.put("traceId", traceId == null ? "" : traceId);
        body.put("details", Map.of("circuitBreaker", status == HttpStatus.SERVICE_UNAVAILABLE));
        try {
            byte[] bytes = MAPPER.writeValueAsBytes(body);
            return resp.writeWith(Mono.just(resp.bufferFactory().wrap(bytes)));
        } catch (Exception e) {
            return resp.setComplete();
        }
    }

    @Override
    public int getOrder() {
        return Ordered.HIGHEST_PRECEDENCE + 20;
    }
}
