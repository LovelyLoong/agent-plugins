---
name: agent-flow
description: >-
  Manual-only composable workflow orchestration and cross-harness handoff toolset (agent-flow-mcp).
  Activate ONLY when the user explicitly names agent-flow, flow_*, a specific workflow ID
  (wf-multi-plan, wf-compile-fix-review, wf-config-table), or explicitly asks to create, test,
  run, or resume an agent-flow workflow. NEVER auto-trigger built-in workflows proactively from
  general planning, coding, Unity compilation, or config-table requests.
---

# Agent Flow (`agent-flow-mcp`) — Authoring & Handoff Skill

> **Strict Manual-Trigger Policy**: All built-in `agent-flow` workflows (`wf-multi-plan`, `wf-compile-fix-review`, `wf-config-table`) are **experimental and strictly manual-only (`triggerMode: "manual"`)**.
> - **NEVER** auto-trigger any `triggerMode: "manual"` workflow proactively from general planning, coding, Unity compilation, or config-table requests, or from background hooks/rules.
> - Only call `flow_run` with `manualConfirm: true` (or `agent-flow run ... --manual` on the CLI) when the user has **explicitly requested** running that specific workflow in the current conversation.
> - Resuming an already manually-started run via `flow_resume(runId, { signal })` does not require `manualConfirm` again.

Use **`agent-flow-mcp`** when the user explicitly asks to author, test, run, or resume a **durable, validated, resumable workflow recipe** with `agent-flow`.

> **Important (Global MCP Usage)**: Always pass `workspaceDir: "/abs/path/to/repo"` (the current workspace root) when calling `agent-flow-mcp` tools so project overlays (`.agent-flow/`) and workspace hashes target the exact repository you are working in.

---

## 1. MCP Tools (`agent-flow-mcp`, 11 Tools)

| MCP Tool | CLI Equivalent | Purpose |
|---|---|---|
| **`flow_list_actions`** | `agent-flow list-actions` | List all available actions across `builtin < user < project` layers |
| **`flow_list_workflows`** | `agent-flow list-workflows` | List all available workflow recipes across all 3 layers |
| **`flow_save_action`** | `agent-flow save-action` | Validate and save a new Action manifest (~12-line JSON) to `user` (default) or `project` scope |
| **`flow_save_workflow`** | `agent-flow save-workflow` | Validate and save a Workflow recipe to `user` (default) or `project` scope |
| **`flow_validate`** | `agent-flow validate` | Static JSON Schema, DAG cycle/topo-sort, composite recursion, and `inputSchema` check |
| **`flow_test`** | `agent-flow test --mock` | Zero-token `--mock` sandbox execution in an isolated temp dir (0 external calls, 0 workspace writes) |
| **`flow_run`** | `agent-flow run` | Execute a durable workflow run synchronously (persisting out-of-repo event log, blackboard artifacts, and receipts; emits MCP `notifications/progress` heartbeats) |
| **`flow_submit`** | `agent-flow submit` | Launch a non-blocking durable workflow run in a detached background worker and return `runId` immediately (poll with `flow_status`, resume with `flow_resume`) |
| **`flow_resume`** | `agent-flow resume` | Cold-start cross-harness resume using only `runId` + `signal` (100% CAS skip on completed steps) |
| **`flow_status`** | `agent-flow status` | Inspect run status, live process liveness (`active`/`stale`/`resumable`), receipts, blackboard artifact refs/contents, recent events, and `HandoffCapsule v1` |
| **`flow_invoke_tool`** | *(Scoped Gateway)* | Execute an allowlisted workflow action using a step-scoped `leaseToken` minted for an `agent` step |

---

## 2. Mandatory Agent-First Authoring Loop

Whenever the user describes a workflow in natural language, follow this exact 6-step loop:

1. **Inspect existing capabilities first**
   Call `flow_list_actions` and `flow_list_workflows` for the current `workspaceDir`. Never reinvent an action that already exists (`agent.call`, `agent.fix`, `mod.anonymize`, `unity.compile`, `config.validate`, `config.export`, `config.cleanup`, or user-saved tools).

2. **Register any missing third-party tool via `flow_save_action`**
   Any external tool fits one of the **6 open-ended protocol-family transports** — zero engine changes required:
   - `cli`: local binaries, scripts, build/lint tools (`shell: false`, per-arg `{{var}}` interpolation; opt-in `forwardOutputMeta: true | string[]` on Action manifest to forward safe `parsedOutput.meta` fields)
   - `mcp`: any stdio JSON-RPC 2.0 MCP server (`serverRef` — built-ins include `unity-pool-mcp` and `agent-dispatch-mcp` — or inline `server` + `tool`)
   - `http`: REST/webhook endpoints (`${env.VAR}` secret substitution with strict receipt redaction)
   - `agent`: heterogeneous LLM calls via `agent-dispatch` (supports `allowedTools` for Scoped Capability Gateway on Codex CLI, Claude Code, and Antigravity; not Gemini CLI yet; plus opt-in `reviewReceipt: true` and `enforceVerdict` for `cross-vendor-blind-review` and loop self-healing)
   - `module`: local ESM `.mjs` transform escape hatch (e.g. `mod.anonymize`)
   - `composite`: nested sub-workflow composition with cycle and `maxDepth` protection

   Every action declares `sideEffect` (`"read-only"`, `"workspace-write"`, or `"external-write"`). For destructive or partial-write actions, attach `compensate: "<cleanup-action-id>"` so failures automatically trigger rollback/cleanup.

3. **Author a compact declarative Workflow Recipe**
   Compose `steps[]` using:
   - `needs: ["step_a"]` for DAG dependencies (executed in deterministic topological order)
   - `forEach: [...]` (or `"$params.items"`) for parallel fan-out with locked blackboard writes
   - `kind: "loop"` with `checkUses`, `fixUses`, `maxIterations`, and optional `checkPolicies` / `fixPolicies` / `checkAllowedTools` / `fixAllowedTools` (projects only failing errors into `fixUses`; exits **only** when `checkUses` emits external `receipt.outcome === "pass"`)
   - `kind: "suspend"` with `question` and `options` (emits a `<= 2048` UTF-8 byte `HandoffCapsule v1`)
   - `when` evidence-only predicates (`{ receiptOf, outcome }`, `{ signalEquals: { path, value } }`, `{ paramTruthy }`)
   - Expressions in `with`: `$params.<path>`, `$artifact.<key>`, `$artifactRef.<key>`, `$receipt.<stepId>`, `$item`, `$index`, `$signal`, `$workspace`, `$runId`

4. **Mandatory pre-flight verification (`flow_validate` + `flow_test`)**
   Before saving or running for real:
   - Run `flow_validate` to catch unknown actions, duplicate step IDs, dangling `needs`, DAG cycles, composite recursion, and literal `inputSchema` errors.
   - Run `flow_test` (`--mock`) with sample `params`, optional `mocks` overrides (including optional `mocks["cross-vendor-blind-review"]` for external-receipt-only gates), and `resumeSignals` (for `suspend` gates). This exercises the full control flow at **zero token cost** and **zero workspace writes**.

5. **Save to the right scope (3-Tier Overlay: `builtin < user < project`)**
   - **Default: `scope: "user"`** (`~/.config/agent-flow/` or `$AGENT_FLOW_HOME`) — personal, reusable across every repository, **zero git repo pollution**.
   - **Opt-in: `scope: "project"`** (`<workspaceDir>/.agent-flow/`) — only when the user explicitly wants to commit and share the recipe with their team.
   - Never modify `builtin` scope; override a built-in action or workflow by saving the same `id` in `user` or `project` scope.

6. **Run & hand off across harnesses (`HandoffCapsule v1`)**
   - Start with `flow_run({ workflowId, params, harness, workspaceDir })` for synchronous runs, or `flow_submit({ workflowId, params, harness, workspaceDir })` for long multi-step workflows so you immediately get a `runId` and can poll via `flow_status` (for workflows with `triggerMode: "manual"`, include `manualConfirm: true` **only** when the user explicitly requested running that workflow).
   - When a `suspend` gate pauses execution, present the compact `HandoffCapsule v1` (`<= 2048` bytes: `question`, `options`, `verifiedEvidence`, pass-by-reference `artifacts`, and `nextCommand`) to the user.
   - Resume from **any** harness (Claude Code, Codex CLI, Antigravity, or terminal CLI) using **only `runId` + `signal`**:
     ```json
     { "runId": "run_abc123", "signal": { "decision": "Option A" }, "harness": "antigravity", "workspaceDir": "/abs/path/to/repo" }
     ```
   - All completed pre-suspend steps hit the content-addressed CAS cache with **0 re-execution**.

---

## 3. Compact Action Examples (~12-Line JSON)

### CLI Action (with `compensate`)
```json
{
  "id": "cli.build-tables",
  "transport": "cli",
  "sideEffect": "workspace-write",
  "compensate": "config.cleanup",
  "command": "${node}",
  "args": ["./scripts/build-tables.mjs", "--table", "{{table}}"]
}
```

### MCP Action (via `serverRef` or inline `server`)
```json
{
  "id": "lark.notify",
  "transport": "mcp",
  "sideEffect": "external-write",
  "serverRef": "lark-mcp",
  "tool": "send_message"
}
```

### HTTP Action (secret-safe `${env.VAR}` binding)
```json
{
  "id": "http.ci-trigger",
  "transport": "http",
  "sideEffect": "external-write",
  "url": "http://127.0.0.1:8080/api/builds",
  "method": "POST",
  "headers": { "Authorization": "Bearer ${env.CI_API_TOKEN}" },
  "expectStatus": [200, 202]
}
```

### ESM Module Action
```json
{
  "id": "mod.rank-options",
  "transport": "module",
  "sideEffect": "read-only",
  "entry": "./mod.rank-options.mjs"
}
```

### Composite Sub-Workflow Action
```json
{
  "id": "comp.sub-review",
  "transport": "composite",
  "sideEffect": "read-only",
  "workflow": "wf-multi-plan",
  "maxDepth": 5
}
```

---

## 4. Evidence-Only Policies & Scoped Capability Gateway

Attach policies at the workflow level (`workflow.policies[]`), step level (`step.policies[]`), or per loop phase (`step.checkPolicies[]` / `step.fixPolicies[]`):

| Policy Spec | Enforcement | Denial Code |
|---|---|---|
| `read-only-guard` | Verifies `ws-hash/v1` pre/post workspace hash unchanged for `read-only` steps | `READ_ONLY_VIOLATION` |
| `require-pass-receipt` | Requires external receipt `outcome === "pass"` (never trusts model self-report) | `EVIDENCE_MISMATCH` |
| `require-provenance:<id>` | Requires a passing receipt for `<actionId\|stepId\|checkId>` in run receipts or external `AttestationReceipt` store | `EVIDENCE_MISMATCH` |
| `external-write-gate` | Blocks `external-write` actions unless a prior `suspend` gate was resumed with approval or `params.allowExternalWrite === true` | `EXTERNAL_WRITE_APPROVAL_REQUIRED` |
| `cross-vendor-blind-review` | Verifies a cross-vendor blind review receipt matches the current workspace `diffHash` | `MISSING_CROSS_VENDOR_REVIEW` |
| `docsync-ace` | Runs optional docsync adapter checks when configured in the workspace (passes cleanly with advisory note otherwise) | `DOCSYNC_VIOLATION` |

### Scoped Capability Gateway (`allowedTools` -> `flow_invoke_tool`)
When an `agent` step declares `allowedTools: ["config.validate", "unity.compile"]`:
1. `FlowEngine` mints a step-scoped lease (`fls.<runId>.<hex>`, stored only as a sha256 hash and verified via `timingSafeEqual`) and injects the `leaseToken` and allowed action list into the agent's `systemPrompt`.
2. The agent invokes only allowlisted tools via `flow_invoke_tool({ leaseToken, actionId, input })`; every call is budget-checked, provenance-logged (`gateway.invoke`), and subject to `READ_ONLY_VIOLATION` and `compensate` guards.
3. The lease is revoked automatically in `finally` as soon as the step finishes.

---

## 5. Built-In Starter Templates (`triggerMode: "manual"` — Experimental / Manual-Only)

All 3 built-in starter templates declare `"triggerMode": "manual"` and are **experimental, manual-only** workflows:
- Execution requires an **explicit user request** plus `manualConfirm: true` in `flow_run` (or `--manual` in `agent-flow run`). Calling `flow_run` / `agent-flow run` without manual confirmation is denied at runtime with `MANUAL_TRIGGER_REQUIRED` and zero disk writes.
- **NEVER** auto-trigger these templates proactively from semantic intent, and **NEVER** wire them into automatic hooks or rules without explicit user opt-in.
- You may safely inspect (`flow_list_workflows`, `flow_validate`) or dry-run test them at zero token cost (`flow_test` / `agent-flow test --mock`) when requested:

- **`wf-multi-plan`** (`triggerMode: "manual"`, experimental): 3-perspective parallel divergence (minimal-kernel / adversarial-security / extensibility-ergonomics, all on the `deep-reasoning` tier model) -> `mod.anonymize` (`Proposal A/B/C`) -> synthesis -> `suspend` (`<= 2KB` capsule) -> finalize.
- **`wf-compile-fix-review`** (`triggerMode: "manual"`, experimental): Bounded `unity.compile` + `agent.fix` loop -> provenance-gated read-only blind review -> `suspend` release gate -> summary.
- **`wf-config-table`** (`triggerMode: "manual"`, experimental): `config.validate` -> `config.export` (with `config.cleanup` compensation) -> `unity.compile` (`require-pass-receipt`) -> `suspend` sign-off -> summary.
