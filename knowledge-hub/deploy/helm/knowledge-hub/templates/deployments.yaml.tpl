{{- if .Values.gateway.enabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-gateway
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  replicas: {{ .Values.gateway.replicaCount }}
  selector: { matchLabels: { app: {{ include "knowledge-hub.fullname" . }}-gateway } }
  template:
    metadata:
      labels: { app: {{ include "knowledge-hub.fullname" . }}-gateway, kh.role: gateway }
    spec:
      containers:
        - name: gateway
          image: {{ .Values.gateway.image | quote }}
          imagePullPolicy: {{ .Values.global.imagePullPolicy }}
          {{- include "knowledge-hub.envFrom" . | nindent 10 }}
          ports: [{ containerPort: {{ .Values.gateway.port }} }]
          readinessProbe:
            httpGet: { path: /actuator/health, port: {{ .Values.gateway.port }} }
            initialDelaySeconds: 20
          resources: {{- toYaml .Values.gateway.resources | nindent 12 }}
---
{{- end }}
{{- if .Values.platform.enabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-platform-service
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  replicas: {{ .Values.platform.replicaCount }}
  selector: { matchLabels: { app: {{ include "knowledge-hub.fullname" . }}-platform-service } }
  template:
    metadata:
      labels: { app: {{ include "knowledge-hub.fullname" . }}-platform-service, kh.role: service }
    spec:
      containers:
        - name: platform-service
          image: {{ .Values.platform.image | quote }}
          imagePullPolicy: {{ .Values.global.imagePullPolicy }}
          {{- include "knowledge-hub.envFrom" . | nindent 10 }}
          ports: [{ containerPort: {{ .Values.platform.port }} }]
          readinessProbe:
            httpGet: { path: /api/v1/health, port: {{ .Values.platform.port }} }
            initialDelaySeconds: 20
          resources: {{- toYaml .Values.platform.resources | nindent 12 }}
---
{{- end }}
{{- if .Values.agent.enabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-agent
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  replicas: {{ .Values.agent.replicaCount }}
  selector: { matchLabels: { app: {{ include "knowledge-hub.fullname" . }}-agent } }
  template:
    metadata:
      labels: { app: {{ include "knowledge-hub.fullname" . }}-agent, kh.role: agent }
    spec:
      containers:
        - name: ai-agent
          image: {{ .Values.agent.image | quote }}
          imagePullPolicy: {{ .Values.global.imagePullPolicy }}
          command: ["/bin/sh", "-c"]
          args:
            - |
              python -m ai.agent.grpc_server &
              exec uvicorn agent.app:app --app-dir ai --host 0.0.0.0 --port {{ .Values.agent.httpPort }}
          {{- include "knowledge-hub.envFrom" . | nindent 10 }}
          ports:
            - { name: http, containerPort: {{ .Values.agent.httpPort }} }
            - { name: grpc, containerPort: {{ .Values.agent.grpcPort }} }
          readinessProbe:
            httpGet: { path: /health, port: {{ .Values.agent.httpPort }} }
            initialDelaySeconds: 15
          resources: {{- toYaml .Values.agent.resources | nindent 12 }}
---
{{- end }}
{{- if .Values.ingestWorker.enabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-ingest-worker
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  replicas: {{ .Values.ingestWorker.minReplicas }}
  selector: { matchLabels: { app: {{ include "knowledge-hub.fullname" . }}-ingest-worker } }
  template:
    metadata:
      labels: { app: {{ include "knowledge-hub.fullname" . }}-ingest-worker, kh.role: worker }
    spec:
      containers:
        - name: ingest-worker
          image: {{ .Values.ingestWorker.image | quote }}
          imagePullPolicy: {{ .Values.global.imagePullPolicy }}
          command: ["python", "-m", "ai.agent.ingest_worker"]
          {{- include "knowledge-hub.envFrom" . | nindent 10 }}
          resources:
            requests: { cpu: 250m, memory: 512Mi }
            limits: { cpu: "1", memory: 2Gi }
---
{{- end }}
{{- if .Values.web.platformEnabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-web-platform
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  replicas: 1
  selector: { matchLabels: { app: {{ include "knowledge-hub.fullname" . }}-web-platform } }
  template:
    metadata:
      labels: { app: {{ include "knowledge-hub.fullname" . }}-web-platform, kh.role: web-platform }
    spec:
      containers:
        - name: web-platform
          image: {{ .Values.web.platformImage | quote }}
          ports: [{ containerPort: {{ .Values.web.platformPort }} }]
---
{{- end }}
{{- if .Values.web.appRuntimeEnabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-web-app-runtime
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
spec:
  replicas: 1
  selector: { matchLabels: { app: {{ include "knowledge-hub.fullname" . }}-web-app-runtime } }
  template:
    metadata:
      labels: { app: {{ include "knowledge-hub.fullname" . }}-web-app-runtime, kh.role: web-app-runtime }
    spec:
      containers:
        - name: web-app-runtime
          image: {{ .Values.web.appRuntimeImage | quote }}
          ports: [{ containerPort: {{ .Values.web.appRuntimePort }} }]
{{- end }}
