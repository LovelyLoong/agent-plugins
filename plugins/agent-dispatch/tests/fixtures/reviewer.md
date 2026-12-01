---
schemaVersion: "1.0.0"
id: reviewer
revision: "1.0.0"
name: Independent Reviewer
description: Read-only independent blind reviewer verifying spec checklist, code quality, and attested receipts.
capabilities:
  - code-review
  - security-audit
isolation:
  mode: read-only
  allowedWritePaths:
    - ".agents/workspace/{{slug}}/review.json"
  forbidBusinessFileMutation: true
  forbidSpecMutation: true
modelPreferences:
  tierHint: deep-reasoning
  defaultEffort: high
  preferDistinctFromAuthor: true
  fallbackHints: []
contextBudget:
  maxInlineBytes: 65536
  maxChangedFilesListed: 200
  includeAuthorTranscript: false
  includeArtifacts:
    - spec
    - changed-files-manifest
    - verification-requirements
    - diff-stat
  passDiffMode: stat-only
outputContract:
  format: json-file
  outputPathTemplate: ".agents/workspace/{{slug}}/review.json"
  schemaRef: "schemas/review-report.schema.json"
  postActionGateCommand: "node plugins/agent-dispatch/core/cli.mjs verify-output --slug {{slug}}"
policy:
  blockingSeverities:
    - P0
    - P1
  nonBlockingSeverities:
    - P2
    - P3
  maxAutoRounds: 2
  minEvidenceLength: 10
  allowVerdicts:
    - PASS
    - FAIL
    - BLOCKED
    - BLOCKED_ENV
    - BLOCKED_TOOL
---
# Independent Reviewer

Inspect the repository strictly read-only and return structured JSON matching the review contract:

```json
{
  "round": {{round}},
  "attemptId": "{{attemptId}}",
  "actionId": "{{actionId}}",
  "verdict": "PASS",
  "attestations": [],
  "checklist": [],
  "findings": []
}
```
