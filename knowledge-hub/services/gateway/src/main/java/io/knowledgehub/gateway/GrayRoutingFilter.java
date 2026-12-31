package io.knowledgehub.gateway;

import java.net.URI;
import java.util.Arrays;
import java.util.List;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.cloud.gateway.filter.GlobalFilter;
import org.springframework.cloud.gateway.support.ServerWebExchangeUtils;
import org.springframework.core.Ordered;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;

import reactor.core.publisher.Mono;

/**
 * 灰度路由：按 X-Gray-Version 头将匹配版本的请求转发到灰度实例，
 * 并透传灰度头让下游按版本处理。
 */
@Component
public class GrayRoutingFilter implements GlobalFilter, Ordered {

    @Value("${kh.gateway.gray.header:X-Gray-Version}") private String header;
    @Value("${kh.gateway.gray.values:gray,v2,canary}") private String values;
    @Value("${kh.gateway.gray.target:http://127.0.0.1:8082}") private String target;

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        String gray = exchange.getRequest().getHeaders().getFirst(header);
        if (gray != null && !gray.isBlank()) {
            List<String> allowed = Arrays.stream(values.split(",")).map(String::trim).toList();
            if (allowed.contains(gray.trim().toLowerCase())) {
                URI original = exchange.getAttribute(ServerWebExchangeUtils.GATEWAY_REQUEST_URL_ATTR);
                if (original != null && !original.getPath().startsWith("/agent/")) {
                    URI grayUri = URI.create(target + exchange.getRequest().getURI().getRawPath());
                    exchange.getAttributes().put(ServerWebExchangeUtils.GATEWAY_REQUEST_URL_ATTR, grayUri);
                }
            }
        }
        return chain.filter(exchange);
    }

    @Override
    public int getOrder() {
        // 必须晚于 RouteToRequestUrlFilter(10000) 改写目标 URI，且早于 NettyRoutingFilter
        return 10001;
    }
}
