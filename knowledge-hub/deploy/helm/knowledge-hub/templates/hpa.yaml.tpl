{{- if .Values.autoscaling.enabled }}
{{- if .Values.gateway.enabled }}
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-gateway-hpa
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "knowledge-hub.fullname" . }}-gateway
  minReplicas: {{ .Values.gateway.replicaCount }}
  maxReplicas: {{ .Values.autoscaling.gatewayMaxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: { type: Utilization, averageUtilization: 65 }
    - type: Pods
      pods:
        metric: { name: kh_requests_per_second }
        target: { type: AverageValue, averageValue: "120" }
---
{{- end }}
{{- if .Values.platform.enabled }}
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-platform-hpa
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "knowledge-hub.fullname" . }}-platform-service
  minReplicas: {{ .Values.platform.replicaCount }}
  maxReplicas: {{ .Values.autoscaling.platformMaxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: { type: Utilization, averageUtilization: 70 }
---
{{- end }}
{{- if .Values.agent.enabled }}
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-agent-hpa
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "knowledge-hub.fullname" . }}-agent
  minReplicas: {{ .Values.agent.replicaCount }}
  maxReplicas: {{ .Values.autoscaling.agentMaxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: { type: Utilization, averageUtilization: 60 }
    - type: Pods
      pods:
        metric: { name: kh_sse_connections }
        target: { type: AverageValue, averageValue: "200" }
{{- end }}
{{- end }}
