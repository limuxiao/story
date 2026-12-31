package io.knowledgehub.platform.config;

import java.util.Map;

import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.TopicExchange;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import io.knowledgehub.platform.web.Json;

/**
 * RabbitMQ 拓扑适配（对齐 deploy 预置队列）：
 * - kb.ingest (topic) → q.ingest.parse / chunk / embed / index，routing key ingest.parse|chunk|embed|index
 * - kb.eval (topic) → q.eval.run，routing key eval.run
 * - kb.event (topic) → q.notify.doc / q.observe.feedback / q.billing.usage
 * - kb.retry (direct) → q.retry.5s / 30s / 180s / q.dlq，routing key dlq / retry.* / requeue.*
 * 队列与 DLX 绑定由部署侧统一声明，本服务仅声明交换器并按契约发布消息，避免重复声明冲突。
 */
@Configuration
public class MqConfig {

    public static final String EX_INGEST = "kb.ingest";
    public static final String EX_EVAL = "kb.eval";
    public static final String EX_EVENT = "kb.event";
    public static final String EX_RETRY = "kb.retry";
    public static final String Q_DLQ = "q.dlq";

    @Bean public TopicExchange ingestExchange() { return new TopicExchange(EX_INGEST, true, false); }
    @Bean public TopicExchange evalExchange() { return new TopicExchange(EX_EVAL, true, false); }
    @Bean public TopicExchange eventExchange() { return new TopicExchange(EX_EVENT, true, false); }
    @Bean public DirectExchange retryExchange() { return new DirectExchange(EX_RETRY, true, false); }

    /** 发布消息并附带 messageId，便于消费侧幂等去重。 */
    public static void publish(RabbitTemplate template, String exchange, String routingKey,
                               String messageId, Map<String, Object> body) {
        template.convertAndSend(exchange, routingKey, Json.write(body), msg -> {
            msg.getMessageProperties().setMessageId(messageId);
            msg.getMessageProperties().setContentType("application/json");
            return msg;
        });
    }
}
