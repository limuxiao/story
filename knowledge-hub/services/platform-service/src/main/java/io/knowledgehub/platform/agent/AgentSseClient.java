package io.knowledgehub.platform.agent;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import io.knowledgehub.platform.web.Json;

/**
 * Agent 端 HTTP/SSE 客户端：调用 POST /agent/v1/answer（扁平 agent-rpc 契约），
 * 逐帧解析 id:/event:/data: 并保留原始帧用于透传。
 */
@Service
public class AgentSseClient {
    @Value("${kh.agent.url:http://127.0.0.1:8001}") private String agentUrl;

    public record SseFrame(Long id, String event, String data, String raw) {
        public Map<String, Object> json() {
            try { return Json.readMap(data); } catch (Exception e) { return Map.of(); }
        }
    }

    public List<SseFrame> collect(Map<String, Object> flatReq) throws Exception {
        List<SseFrame> frames = new ArrayList<>();
        stream(flatReq, frames::add);
        return frames;
    }

    /** 逐帧回调；返回 HTTP 状态码，非 2xx 抛出异常。 */
    public int stream(Map<String, Object> flatReq, Consumer<SseFrame> onFrame) throws Exception {
        HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(10)).build();
        HttpRequest req = HttpRequest.newBuilder(URI.create(agentUrl + "/agent/v1/answer"))
                .timeout(Duration.ofMinutes(5))
                .header("Content-Type", "application/json")
                .header("Accept", "text/event-stream")
                .POST(HttpRequest.BodyPublishers.ofString(Json.write(flatReq))).build();
        HttpResponse<java.io.InputStream> resp = client.send(req, HttpResponse.BodyHandlers.ofInputStream());
        if (resp.statusCode() / 100 != 2) {
            throw new IllegalStateException("AGENT_HTTP_" + resp.statusCode());
        }
        try (BufferedReader br = new BufferedReader(new InputStreamReader(resp.body(), StandardCharsets.UTF_8))) {
            StringBuilder raw = new StringBuilder();
            StringBuilder data = new StringBuilder();
            Long id = null;
            String event = "message";
            String line;
            while ((line = br.readLine()) != null) {
                raw.append(line).append('\n');
                if (line.isEmpty()) {
                    if (!data.isEmpty() || event != null) {
                        onFrame.accept(new SseFrame(id, event, data.toString().trim(), raw.toString() + "\n"));
                    }
                    raw.setLength(0);
                    data.setLength(0);
                    id = null;
                    event = "message";
                    continue;
                }
                if (line.startsWith("id:")) {
                    String v = line.substring(3).trim();
                    try { id = Long.parseLong(v); } catch (NumberFormatException ignore) { }
                } else if (line.startsWith("event:")) {
                    event = line.substring(6).trim();
                } else if (line.startsWith("data:")) {
                    if (!data.isEmpty()) data.append('\n');
                    data.append(line.substring(5).trim());
                } else if (line.startsWith(": ping")) {
                    raw.setLength(0); // 心跳不向下游透传原始注释帧
                }
            }
            if (!data.isEmpty()) {
                onFrame.accept(new SseFrame(id, event, data.toString().trim(), raw.toString() + "\n"));
            }
        }
        return resp.statusCode();
    }

    public String agentUrl() { return agentUrl; }
}
