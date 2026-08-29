{{/*
Helper templates for the boop chart.
*/}}

{{/* Chart name. Override via .Values.nameOverride. */}}
{{- define "boop.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Fully-qualified app name (release + chart). */}}
{{- define "boop.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* Chart label: "app.kubernetes.io/name: <name>". */}}
{{- define "boop.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Common labels merged onto every resource. */}}
{{- define "boop.labels" -}}
helm.sh/chart: {{ include "boop.chart" . }}
{{ include "boop.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: boop
{{- with .Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/* Selector labels (subset of labels that's stable per release). */}}
{{- define "boop.selectorLabels" -}}
app.kubernetes.io/name: {{ include "boop.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app: {{ include "boop.name" . }}
{{- end -}}

{{/* Resolve the image reference. If a digest is set, use
   repository@digest; otherwise repository:tag.
   repo+tag and digest are mutually exclusive; if both are
   set, digest wins. */}}
{{- define "boop.receiverImage" -}}
{{- if .Values.image.receiverDigest -}}
{{ .Values.image.registry }}/{{ .Values.image.receiverRepository }}@{{ .Values.image.receiverDigest }}
{{- else -}}
{{ .Values.image.registry }}/{{ .Values.image.receiverRepository }}:{{ .Values.image.receiverTag }}
{{- end -}}
{{- end -}}

{{- define "boop.runnerImage" -}}
{{- if .Values.image.runnerDigest -}}
{{ .Values.image.registry }}/{{ .Values.image.runnerRepository }}@{{ .Values.image.runnerDigest }}
{{- else -}}
{{ .Values.image.registry }}/{{ .Values.image.runnerRepository }}:{{ .Values.image.runnerTag }}
{{- end -}}
{{- end -}}

{{/* ServiceAccount name. Override via .Values.serviceAccount.name. */}}
{{- define "boop.serviceAccountName" -}}
{{- if .Values.serviceAccount.name -}}
{{ .Values.serviceAccount.name }}
{{- else -}}
{{ include "boop.fullname" . }}
{{- end -}}
{{- end -}}

{{/* Secret name. The receiver expects this to exist; the
   chart does not generate raw secret values. */}}
{{- define "boop.secretName" -}}
{{- .Values.secretRefs.name -}}
{{- end -}}

{{/* Selector to match ingress hosts. Used for the stock
   Ingress + Middleware chain so rate limits and TLS
   apply to the same set of paths. */}}
{{- define "boop.ingressHosts" -}}
{{- if .Values.ingress.hosts.api -}}
- {{ .Values.ingress.hosts.primary | quote }}
- {{ .Values.ingress.hosts.api | quote }}
{{- else -}}
- {{ .Values.ingress.hosts.primary | quote }}
{{- end -}}
{{- end -}}

{{/* RateLimit Middleware name. The chart names the Middleware
   after the release so multiple releases don't collide. */}}
{{- define "boop.middlewareName" -}}
{{ include "boop.fullname" . }}-mw
{{- end -}}
