package io.knowledgehub.platform.grpc;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import io.grpc.StatusRuntimeException;
import io.knowledgehub.agent.grpc.AgentInternalGrpc;
import io.knowledgehub.agent.grpc.EmbedRequest;
import io.knowledgehub.agent.grpc.HealthRequest;
import io.knowledgehub.agent.grpc.RerankRequest;
import io.knowledgehub.agent.grpc.RetrieveRequest;
import io.knowledgehub.platform.web.ApiException;
import jakarta.annotation.PreDestroy;

/**
 * 服务间 gRPC 客户端：对接 Python Agent 的 kh.agent.v1.AgentInternal。
 * 默认目标 127.0.0.1:50051（KH_AGENT_GRPC_TARGET），检索超时 800ms、Embedding 300ms。
 */
@Service
public class AgentGrpcClient {
    private final ManagedChannel channel;
    private final AgentInternalGrpc.AgentInternalBlockingStub stub;

    public AgentGrpcClient(@Value("${kh.agent.grpc-target:${KH_AGENT_GRPC_TARGET:127.0.0.1:50051}}") String target) {
        this.channel = ManagedChannelBuilder.forTarget(target).usePlaintext().build();
        this.stub = AgentInternalGrpc.newBlockingStub(channel);
    }

    @PreDestroy
    public void shutdown() {
        channel.shutdownNow();
        try { channel.awaitTermination(2, TimeUnit.SECONDS); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    public Map<String, Object> health(String traceId) {
        try {
            var resp = stub.withDeadlineAfter(3, TimeUnit.SECONDS)
                    .health(HealthRequest.newBuilder().setTraceId(traceId).build());
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("modelsReady", resp.getModelsReady());
            out.put("version", resp.getVersion());
            out.put("transport", "grpc");
            return out;
        } catch (StatusRuntimeException e) {
            throw unavailable(e);
        }
    }

    public Map<String, Object> embed(String traceId, String tenantId, List<String> texts, String model) {
        if (texts == null || texts.isEmpty()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_REQUEST", "texts 不能为空");
        }
        EmbedRequest.Builder b = EmbedRequest.newBuilder()
                .setTraceId(traceId).setTenantId(tenantId).addAllTexts(texts);
        if (model != null) b.setModel(model);
        try {
            var resp = stub.withDeadlineAfter(300, TimeUnit.MILLISECONDS).embed(b.build());
            List<List<Float>> vectors = new ArrayList<>();
            resp.getVectorsList().forEach(v -> vectors.add(new ArrayList<>(v.getValuesList())));
            return Map.of("dim", resp.getDim(), "vectors", vectors, "count", vectors.size());
        } catch (StatusRuntimeException e) {
            throw unavailable(e);
        }
    }

    public Map<String, Object> rerank(String traceId, String tenantId, String query,
                                      List<String> documents, int topN, String model) {
        RerankRequest.Builder b = RerankRequest.newBuilder()
                .setTraceId(traceId).setTenantId(tenantId).setQuery(query)
                .addAllDocuments(documents == null ? List.of() : documents).setTopN(topN);
        if (model != null) b.setModel(model);
        try {
            var resp = stub.withDeadlineAfter(3, TimeUnit.SECONDS).rerank(b.build());
            List<Map<String, Object>> results = new ArrayList<>();
            resp.getResultsList().forEach(r -> results.add(Map.of(
                    "index", r.getIndex(), "relevanceScore", r.getRelevanceScore())));
            return Map.of("results", results);
        } catch (StatusRuntimeException e) {
            throw unavailable(e);
        }
    }

    public Map<String, Object> retrieve(String traceId, String tenantId, String kbId, String query,
                                        int topK, String indexVersion, Map<String, Object> policy) {
        RetrieveRequest.Builder b = RetrieveRequest.newBuilder()
                .setTraceId(traceId).setTenantId(tenantId).setKbId(kbId).setQuery(query).setTopK(topK);
        if (indexVersion != null) b.setIndexVersion(indexVersion);
        if (policy != null) {
            var pb = io.knowledgehub.agent.grpc.RetrievalPolicy.newBuilder()
                    .addAllChannels(io.knowledgehub.platform.web.Json.strList(policy.get("channels")))
                    .setTopK(io.knowledgehub.platform.web.Json.intVal(policy.get("top_k"), topK))
                    .setRerank(io.knowledgehub.platform.web.Json.bool(policy.get("rerank")))
                    .addAllAcl(io.knowledgehub.platform.web.Json.strList(policy.get("acl")));
            var refusal = io.knowledgehub.platform.web.Json.map(policy.get("refusal"));
            if (!refusal.isEmpty()) {
                pb.setRefusalMinScore(io.knowledgehub.platform.web.Json.doubleVal(
                        refusal.containsKey("min_score") ? refusal.get("min_score") : refusal.get("minScore"), 0.0));
            }
            b.setPolicy(pb.build());
        }
        try {
            var resp = stub.withDeadlineAfter(800, TimeUnit.MILLISECONDS).retrieve(b.build());
            List<Map<String, Object>> hits = new ArrayList<>();
            resp.getHitsList().forEach(h -> hits.add(Map.of(
                    "chunkId", h.getChunkId(), "docId", h.getDocId(), "docName", h.getDocName(),
                    "text", h.getText(), "score", h.getScore(), "rerankScore", h.getRerankScore(),
                    "indexVersion", h.getIndexVersion(), "source", h.getSource())));
            return Map.of("hits", hits, "latencyMs", resp.getLatencyMs(),
                    "indexVersion", resp.getIndexVersion());
        } catch (StatusRuntimeException e) {
            throw unavailable(e);
        }
    }

    private ApiException unavailable(StatusRuntimeException e) {
        return new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "AGENT_GRPC_UNAVAILABLE",
                "Agent gRPC 服务不可用: " + e.getStatus().getCode(),
                Map.of("code", e.getStatus().getCode().name()));
    }
}
