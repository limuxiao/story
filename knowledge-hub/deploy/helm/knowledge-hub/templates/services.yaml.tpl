{{- if .Values.gateway.enabled }}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-gateway
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  selector: { app: {{ include "knowledge-hub.fullname" . }}-gateway }
  ports: [{ name: http, port: {{ .Values.gateway.port }}, targetPort: {{ .Values.gateway.port }} }]
---
{{- end }}
{{- if .Values.platform.enabled }}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-platform-service
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  selector: { app: {{ include "knowledge-hub.fullname" . }}-platform-service }
  ports: [{ name: http, port: {{ .Values.platform.port }}, targetPort: {{ .Values.platform.port }} }]
---
{{- end }}
{{- if .Values.agent.enabled }}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-agent
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  selector: { app: {{ include "knowledge-hub.fullname" . }}-agent }
  ports:
    - { name: http, port: {{ .Values.agent.httpPort }}, targetPort: {{ .Values.agent.httpPort }} }
    - { name: grpc, port: {{ .Values.agent.grpcPort }}, targetPort: {{ .Values.agent.grpcPort }} }
---
{{- end }}
{{- if .Values.web.platformEnabled }}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-web-platform
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  selector: { app: {{ include "knowledge-hub.fullname" . }}-web-platform }
  ports: [{ port: {{ .Values.web.platformPort }}, targetPort: {{ .Values.web.platformPort }} }]
---
{{- end }}
{{- if .Values.web.appRuntimeEnabled }}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-web-app-runtime
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  selector: { app: {{ include "knowledge-hub.fullname" . }}-web-app-runtime }
  ports: [{ port: {{ .Values.web.appRuntimePort }}, targetPort: {{ .Values.web.appRuntimePort }} }]
{{- end }}
