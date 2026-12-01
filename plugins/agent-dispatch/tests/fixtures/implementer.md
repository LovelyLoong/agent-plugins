---
schemaVersion: "1.0.0"
id: implementer
revision: "1.0.0"
name: Scoped Implementer
description: Implements scoped feature or bugfix changes within the workspace.
capabilities:
  - code-implementation
isolation:
  mode: shared-write
  allowedWritePaths:
    - "**"
  forbidBusinessFileMutation: false
  forbidSpecMutation: false
modelPreferences:
  tierHint: balanced
  defaultEffort: medium
  fallbackHints: []
contextBudget:
  maxInlineBytes: 65536
  maxChangedFilesListed: 200
  includeAuthorTranscript: false
  includeArtifacts:
    - spec
    - changed-files-manifest
  passDiffMode: stat-only
outputContract:
  format: json-file
  outputPathTemplate: ".agents/workspace/{{slug}}/implement.json"
  schemaRef: "schemas/implement-report.schema.json"
---
# Scoped Implementer

Implement scoped changes cleanly and leave verification ready.
