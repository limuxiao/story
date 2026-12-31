{{- if .Values.ingestWorker.enabled }}
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-ingest-worker
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  scaleTargetRef:
    name: {{ include "knowledge-hub.fullname" . }}-ingest-worker
  minReplicaCount: {{ .Values.ingestWorker.minReplicas }}
  maxReplicaCount: {{ .Values.ingestWorker.maxReplicas }}
  pollingInterval: 10
  cooldownPeriod: 60
  triggers:
    - type: rabbitmq
      metadata:
        host: KH_RABBITMQ_URL
        queueName: q.ingest.parse
        queueLength: {{ .Values.ingestWorker.queueLength | quote }}
    - type: rabbitmq
      metadata:
        host: KH_RABBITMQ_URL
        queueName: q.ingest.chunk
        queueLength: {{ .Values.ingestWorker.queueLength | quote }}
    - type: rabbitmq
      metadata:
        host: KH_RABBITMQ_URL
        queueName: q.ingest.embed
        queueLength: {{ .Values.ingestWorker.queueLength | quote }}
    - type: rabbitmq
      metadata:
        host: KH_RABBITMQ_URL
        queueName: q.ingest.index
        queueLength: {{ .Values.ingestWorker.queueLength | quote }}
{{- end }}
