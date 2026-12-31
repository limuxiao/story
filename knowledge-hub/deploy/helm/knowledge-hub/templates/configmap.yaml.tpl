apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-config
  labels:
    {{- include "knowledge-hub.labels" . | nindent 4 }}
data:
  KH_MYSQL_HOST: {{ .Values.global.mysqlHost | quote }}
  KH_MYSQL_PORT: "3306"
  KH_MYSQL_DB: knowledge_hub
  KH_MILVUS_URI: {{ .Values.global.milvusUri | quote }}
  KH_REDIS_URL: {{ .Values.global.redisUrl | quote }}
  KH_S3_ENDPOINT: {{ .Values.global.s3Endpoint | quote }}
  KH_S3_BUCKET: knowledge-hub
  KH_AGENT_URL: "http://{{ include "knowledge-hub.fullname" . }}-agent:{{ .Values.agent.httpPort }}"
  KH_AGENT_GRPC_TARGET: "{{ include "knowledge-hub.fullname" . }}-agent:{{ .Values.agent.grpcPort }}"
  KH_GATEWAY_REQUIRE_API_KEY: {{ .Values.gateway.requireApiKey | quote }}
  KH_OTEL_EXPORTER_OTLP_ENDPOINT: {{ .Values.global.otelEndpoint | quote }}
  KH_OTEL_ENABLED: "true"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-otel-config
  labels:
    {{- include "knowledge-hub.labels" . | nindent 4 }}
data:
  config.yaml: |
    receivers:
      otlp:
        protocols:
          grpc: { endpoint: 0.0.0.0:4317 }
          http: { endpoint: 0.0.0.0:4318 }
    processors:
      batch: {}
    exporters:
      prometheus: { endpoint: 0.0.0.0:8889 }
      loki: { endpoint: http://loki:3100/loki/api/v1/push }
      debug: { verbosity: basic }
    service:
      pipelines:
        traces: { receivers: [otlp], processors: [batch], exporters: [debug] }
        metrics: { receivers: [otlp], processors: [batch], exporters: [prometheus] }
        logs: { receivers: [otlp], processors: [batch], exporters: [loki] }
