{{- if .Values.observability.enabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-otel-collector
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  replicas: 1
  selector: { matchLabels: { app: {{ include "knowledge-hub.fullname" . }}-otel-collector } }
  template:
    metadata:
      labels: { app: {{ include "knowledge-hub.fullname" . }}-otel-collector, kh.role: observability }
    spec:
      containers:
        - name: otel
          image: {{ .Values.observability.otelImage | quote }}
          args: ["--config=/etc/otelcol-contrib/config.yaml"]
          ports:
            - { name: otlp-grpc, containerPort: 4317 }
            - { name: otlp-http, containerPort: 4318 }
            - { name: prometheus, containerPort: 8889 }
          volumeMounts:
            - { name: config, mountPath: /etc/otelcol-contrib/config.yaml, subPath: config.yaml }
      volumes:
        - name: config
          configMap: { name: {{ include "knowledge-hub.fullname" . }}-otel-config }
---
apiVersion: v1
kind: Service
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-otel-collector
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  selector: { app: {{ include "knowledge-hub.fullname" . }}-otel-collector }
  ports:
    - { name: otlp-grpc, port: 4317, targetPort: 4317 }
    - { name: otlp-http, port: 4318, targetPort: 4318 }
    - { name: prometheus, port: 8889, targetPort: 8889 }
{{- end }}
