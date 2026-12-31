{{- if .Values.ingress.enabled }}
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: {{ include "knowledge-hub.fullname" . }}-ingress
  labels: {{- include "knowledge-hub.labels" . | nindent 4 }}
  annotations:
    {{- toYaml .Values.ingress.annotations | nindent 4 }}
spec:
  ingressClassName: {{ .Values.ingress.className }}
  {{- if .Values.ingress.tls }}
  tls:
    {{- toYaml .Values.ingress.tls | nindent 4 }}
  {{- end }}
  rules:
    - host: {{ .Values.ingress.host | quote }}
      http:
        paths:
          - path: /a/
            pathType: Prefix
            backend:
              service:
                name: {{ include "knowledge-hub.fullname" . }}-web-app-runtime
                port: { number: {{ .Values.web.appRuntimePort }} }
          - path: /
            pathType: Prefix
            backend:
              service:
                name: {{ include "knowledge-hub.fullname" . }}-web-platform
                port: { number: {{ .Values.web.platformPort }} }
{{- end }}
