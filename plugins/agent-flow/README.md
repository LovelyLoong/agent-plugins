# agent-flow (`agent-flow-mcp`)

Zero-dependency durable workflow orchestration and cross-harness handoff fabric for AI coding agents (**Claude Code**, **Codex CLI**, **Antigravity**, and **Gemini CLI**).

Author declarative workflow recipes combining heterogeneous LLM agents, local CLIs, third-party stdio MCP servers, HTTP APIs, ESM modules, and nested sub-workflows; validate and dry-run test at **0 token cost** (`--mock`); and suspend/resume across harnesses via bounded `<= 2KB` `HandoffCapsule v1` payloads with **100% CAS skip-on-resume** and evidence-only policy gates.

---

## Architecture Overview

```text
plugins/agent-flow/
├── cli.mjs                  # Structured JSON CLI (`agent-flow`)
├── mcp-server.mjs           # 11-tool stdio JSON-RPC 2.0 MCP server (`agent-flow-mcp`)
├── core/                    # Registry, validator, DAG/loop/suspend engine, blackboard, event log, CAS, HandoffCapsule v1, mock-runner
├── transports/              # 6 open-ended protocol-family adapters: cli, mcp, http, agent, module, composite
├── gateway/                 # Scoped Capability Gateway (`LeaseManager` for step-scoped `allowedTools` leases)
├── policies/                # 6 built-in evidence-only policy interceptors
├── schemas/                 # JSON Schemas (`action`, `workflow`, `handoff-capsule`)
├── builtin/                 # Built-in actions (`agent.call`, `mod.anonymize`, etc.) and 3 starter workflow templates
├── skills/agent-flow/       # Agent authoring & handoff skill (`SKILL.md`)
└── tests/                   # 6-suite automated test runner
```

Key design invariants:
- **Out-of-repo durable state**: Event logs, content-addressed CAS receipts, and Artifact Blackboard payloads live strictly outside the target Git repository (`$AGENT_FLOW_STATE_DIR`, defaulting to `%LOCALAPPDATA%/agent-flow/runs` on Windows or `$XDG_STATE_HOME/agent-flow/runs` / `~/.local/state/agent-flow/runs` on POSIX), separate from user action/workflow config (`$AGENT_FLOW_HOME`, defaulting to `~/.config/agent-flow/`).
- **Evidence-only control flow**: Loops, `when` guards, and policy interceptors verify external receipts and `ws-hash/v1` workspace hashes — never trusting model self-reports.
- **Zero third-party npm dependencies**: Runs directly on Node.js >= 20 built-ins.

---

## Quickstart

### Install (`agent-flow` only or alongside other plugins)

```bash
# Install agent-flow MCP server + skill into detected agent hosts
node ~/.agent-plugins/scripts/install.mjs --plugins agent-flow

# Verify local environment and paths
node plugins/agent-flow/cli.mjs doctor
```

### CLI Quickstart

```bash
# List available actions and workflow recipes (builtin < user < project)
node plugins/agent-flow/cli.mjs list-actions --workspace /abs/path/to/repo
node plugins/agent-flow/cli.mjs list-workflows --workspace /abs/path/to/repo

# Static schema, DAG, and input validation
node plugins/agent-flow/cli.mjs validate wf-multi-plan --workspace /abs/path/to/repo

# Zero-token mock test in an isolated temp sandbox (0 external calls, 0 repo writes)
node plugins/agent-flow/cli.mjs test wf-multi-plan --mock \
  --params '{"topic":"cache eviction strategy"}' \
  --signals '[{"decision":"Proposal A"}]'

# Execute a real durable run (built-in templates require --manual), inspect status, and resume after a suspend gate
node plugins/agent-flow/cli.mjs run wf-multi-plan --manual --workspace /abs/path/to/repo --params '{"topic":"cache eviction"}'
node plugins/agent-flow/cli.mjs status --run <runId> --workspace /abs/path/to/repo
node plugins/agent-flow/cli.mjs resume --run <runId> --signal '{"decision":"Proposal A"}' --workspace /abs/path/to/repo
```

### MCP Quickstart (`agent-flow-mcp`)

After installing and starting a new conversation (or refreshing MCP servers), always pass `workspaceDir: "/abs/path/to/repo"` so project overlays (`.agent-flow/`) and workspace hashes target the active repository:

```json
{
  "tool": "flow_test",
  "arguments": {
    "workflowId": "wf-multi-plan",
    "params": { "topic": "cache eviction strategy" },
    "resumeSignals": [{ "decision": "Proposal A" }],
    "workspaceDir": "/abs/path/to/repo"
  }
}
```

---

## 11 MCP Tools (`agent-flow-mcp`)

| MCP Tool | CLI Equivalent | Purpose |
|---|---|---|
| `flow_list_actions` | `list-actions` | List all resolved actions across `builtin < user < project` layers |
| `flow_list_workflows` | `list-workflows` | List all resolved workflow recipes across all 3 layers |
| `flow_save_action` | `save-action` | Validate and persist an Action manifest (~12-line JSON) to `user` (default) or `project` scope |
| `flow_save_workflow` | `save-workflow` | Validate and persist a Workflow recipe to `user` (default) or `project` scope |
| `flow_validate` | `validate` | Static JSON Schema, DAG cycle/topological sort, composite recursion, and `inputSchema` validation |
| `flow_test` | `test --mock` | Zero-token sandbox execution in an isolated temp directory (0 external calls, 0 workspace writes) |
| `flow_run` | `run` | Execute a durable workflow run synchronously (emits MCP `notifications/progress` when `_meta.progressToken` is supplied) |
| `flow_submit` | `submit` | Launch a non-blocking durable workflow run in a detached background worker and return `runId` immediately |
| `flow_resume` | `resume` | Cold-start cross-harness resume with only `runId` + `signal` (100% CAS skip on completed steps) |
| `flow_status` | `status` | Inspect run state, live process liveness (`active`/`stale`/`resumable`), step receipts, blackboard artifact refs/contents, recent events, and `HandoffCapsule v1` |
| `flow_invoke_tool` | *(Scoped Gateway)* | Invoke an allowlisted workflow action using a step-scoped `leaseToken` issued to an `agent` step |

---

## 6 Open-Ended Protocol-Family Transports

Any external tool or model integrates through one of 6 declarative transports — zero engine changes required. Every action declares `sideEffect` (`"read-only"`, `"workspace-write"`, or `"external-write"`) and may declare `compensate: "<cleanup-action-id>"` for automatic rollback/cleanup on failure.

### 1. `cli` — Local Binaries & Scripts (`shell: false`, per-arg `{{var}}` interpolation)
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
By default, `cli` stdout JSON does not merge into `receipt.meta`. Trusted CLI actions can opt in via `"forwardOutputMeta": true` (or a key allowlist such as `["diffHash", "reviewerVendor", "crossVendor", "blockingIssuesFound"]`) in the Action manifest; transport-owned fields (`exitCode`, `durationMs`, `stderr`, etc.) are never overridden. For high-assurance gates, prefer external tamper-evident receipt stores or `transport: "agent"` with `reviewReceipt: true`.

### 2. `mcp` — Any Stdio JSON-RPC 2.0 MCP Server (`serverRef` or inline `server`)
Built-in `serverRef`s include `unity-pool-mcp` and `agent-dispatch-mcp`.
```json
{
  "id": "notify.send",
  "transport": "mcp",
  "sideEffect": "external-write",
  "serverRef": "team-notifier-mcp",
  "tool": "send_message"
}
```

### 3. `http` — REST / Webhook Endpoints (secret-safe `${env.VAR}` binding & receipt redaction)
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

### 4. `agent` — Heterogeneous LLM Calls via `agent-dispatch` (supports `allowedTools`, `reviewReceipt`, `enforceVerdict`)
```json
{
  "id": "agent.call",
  "transport": "agent",
  "sideEffect": "read-only",
  "cacheable": true,
  "description": "Invoke any heterogeneous model via agent-dispatch in read-only mode"
}
```
Pass `reviewReceipt: true` (on the Action or step `with` for `read-only` calls) to record a guard review receipt and populate `receipt.meta.{diffHash, reviewerVendor, crossVendor, blockingIssuesFound}` for `cross-vendor-blind-review`. Structured verdict enforcement (`enforceVerdict`, enabled by default when `reviewReceipt: true`, or opt-in independently) converts `verdict: "FAIL"` / `blockingIssuesFound: true` / P0-P1 findings into `outcome: "fail"` with `output.errors` and `output.files` for `kind: "loop"` self-healing.

### 5. `module` — Local ESM `.mjs` Transform Escape Hatch
```json
{
  "id": "mod.rank-options",
  "transport": "module",
  "sideEffect": "read-only",
  "entry": "./mod.rank-options.mjs"
}
```

### 6. `composite` — Nested Sub-Workflow Composition (with cycle & `maxDepth` protection)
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

## 3-Tier Overlay Registry & Scopes

Actions, workflows, and MCP server references resolve in strict precedence order:

```text
builtin (plugins/agent-flow/builtin/)
  < user (~/.config/agent-flow/ or $AGENT_FLOW_HOME)   [DEFAULT save scope — zero repo pollution]
    < project (<workspaceDir>/.agent-flow/)            [OPT-IN team-shared scope]
```

- Saving to `scope: "user"` keeps personal tools and recipes reusable across every repository without touching Git working trees.
- Saving to `scope: "project"` stores definitions in `<workspaceDir>/.agent-flow/` when a team explicitly wants version-controlled recipes.
- Built-in definitions are immutable; override any built-in `id` by saving the same `id` in `user` or `project` scope.

---

## `HandoffCapsule v1` Cross-Harness Handoff

When a workflow hits a `kind: "suspend"` gate, `FlowEngine` persists all blackboard artifacts and event records outside the repository and emits a compact `HandoffCapsule v1` strictly bounded to **`<= 2048` UTF-8 bytes**:

```json
{
  "schemaVersion": "handoff-capsule/v1",
  "runId": "run_2026_example",
  "workflowId": "wf-multi-plan",
  "pausedAtStep": "human_decision",
  "question": "Select a proposal to finalize:",
  "options": ["Proposal A", "Proposal B", "Proposal C"],
  "artifacts": [
    { "key": "synthesis", "uri": "artifact://run_2026_example/synthesis", "summary": "Comparison matrix" }
  ],
  "verifiedEvidence": [
    { "stepId": "synthesize", "actionId": "agent.call", "outcome": "pass", "receiptId": "rcpt_01" }
  ],
  "nextCommand": "agent-flow resume --run run_2026_example --signal '{\"decision\":\"Proposal A\"}'"
}
```

- **Zero transcript bloat**: Large outputs stay on the Artifact Blackboard and are passed by URI reference.
- **Cold-start cross-harness resume**: Start a run in Claude Code, suspend at a human decision gate, and resume from Antigravity, Codex CLI, or a plain terminal using only `runId` + `signal`.
- **100% CAS skip-on-resume**: Completed pre-suspend steps match their content-addressed receipts and never re-execute.

---

## Scoped Capability Gateway (`allowedTools` -> `flow_invoke_tool`)

To let an `agent` step run tightly bounded tools without exposing arbitrary shell or host privileges:

1. Declare `allowedTools: ["config.validate", "unity.compile"]` on the `agent` step.
2. `FlowEngine` mints an ephemeral step-scoped lease token (`fls.<runId>.<hex>`), persists only its SHA-256 digest, verifies calls with `crypto.timingSafeEqual`, and injects the token and allowlist into the step's `systemPrompt`.
3. The agent calls `flow_invoke_tool({ leaseToken, actionId, input })`. Every invocation is allowlist-checked, call-budget-enforced, logged to the durable event log (`gateway.invoke`), reconciled back into the run's receipts (`gateway.<stepId>.<actionId>`) and step `receipt.meta.gateway` summary (so `require-provenance:<actionId>` recognizes gateway calls while leaving `allowedTools` opt-in by default), and wrapped by `read-only-guard` and `compensate` hooks.
4. The lease is revoked automatically in `finally` as soon as the step exits.

The dispatched CLI must have `agent-flow-mcp` registered (`scripts/install.mjs` does this) and is granted only `flow_invoke_tool`:

| CLI | How the tool is granted |
|---|---|
| Codex CLI | `approval_mode="approve"` for that one tool, plus `env_vars` so the server sees `AGENT_FLOW_HOME` / `AGENT_FLOW_STATE_DIR` |
| Antigravity | a `--settings` permission allow rule for that one tool |
| Gemini CLI | not granted yet: its driver ignores the allowlist, so route steps with `allowedTools` to one of the CLIs above |
| Claude Code | `--allowedTools mcp__agent-flow-mcp__flow_invoke_tool`. Claude Code blocks every MCP call in `plan` mode, so a read-only step that holds a lease runs in `dontAsk` mode instead: read-only tools and the granted tool work, and anything that would need a permission prompt is denied. Because `dontAsk` still honors settings allow rules, `Edit`, `Write` and `NotebookEdit` are also passed as `--disallowedTools`; a shell command runs only if it is read-only or pre-approved by settings, and the built-in read-only workspace check still fails the step if anything changed. MCP servers inherit the environment, so no env forwarding is needed. |

---

## 6 Built-In Evidence-Only Policies & `compensate` Hooks

Attach policies at workflow scope (`workflow.policies[]`), step scope (`step.policies[]`), or—for `kind: "loop"` steps—separately per phase via `step.checkPolicies[]` and `step.fixPolicies[]` (e.g. attach `read-only-guard` or `require-provenance:<id>` to `checkUses` without blocking writes in `fixUses`):

| Policy Spec | Enforcement | Denial Code |
|---|---|---|
| `read-only-guard` | Verifies `ws-hash/v1` pre/post workspace hash is unchanged for `read-only` steps | `READ_ONLY_VIOLATION` |
| `require-pass-receipt` | Requires external step receipt `outcome === "pass"` (rejects unverified self-reports) | `EVIDENCE_MISMATCH` |
| `require-provenance:<id>` | Requires a passing receipt for `<actionId\|stepId\|checkId>` in run receipts or external `AttestationReceipt` store (works with `--mock` via original transport preservation) | `EVIDENCE_MISMATCH` |
| `external-write-gate` | Blocks `external-write` actions unless approved via a prior `suspend` resume signal or `params.allowExternalWrite === true` | `EXTERNAL_WRITE_APPROVAL_REQUIRED` |
| `cross-vendor-blind-review` | Verifies a cross-vendor blind review receipt matches the current workspace `diffHash` (in `--mock`, auto-synthesizes receipts on read-only review steps and accepts `mocks["cross-vendor-blind-review"]`) | `MISSING_CROSS_VENDOR_REVIEW` |
| `docsync-ace` | Runs optional workspace docsync adapter checks when configured (passes cleanly with advisory note otherwise) | `DOCSYNC_VIOLATION` |

When an action with `compensate: "<cleanup-action-id>"` fails, `FlowEngine` automatically executes the compensating action and records the compensation receipt in the event log.

---

## Built-In Starter Templates (`triggerMode: "manual"`)

All 3 built-in starter templates are **experimental and strictly manual-only (`triggerMode: "manual"`)**:
- Running them directly requires explicit manual confirmation (`manualConfirm: true` in `flow_run` or `--manual` in `cli.mjs run`). Unconfirmed calls—including from nested `composite` workflows—are denied at runtime with `MANUAL_TRIGGER_REQUIRED` and zero disk writes.
- Once started manually, subsequent `flow_resume` / `cli.mjs resume` calls resume seamlessly using persisted `meta.json` without needing `manualConfirm` again.
- Zero-token `flow_test` / `cli.mjs test --mock` dry-runs remain available at any time without side effects.

| Workflow ID | Trigger Mode | Summary |
|---|---|---|
| `wf-multi-plan` | `manual` *(experimental)* | 3-perspective parallel divergence (`forEach` over minimal-kernel / adversarial-security / extensibility-ergonomics, all on the `deep-reasoning` tier model, so one model unless you give each item its own target) -> `mod.anonymize` (`Proposal A/B/C`) -> synthesis -> `suspend` (`<= 2KB` capsule) -> finalize |
| `wf-compile-fix-review` | `manual` *(experimental)* | Bounded `unity.compile` + `agent.fix` loop -> provenance-gated read-only blind review -> `suspend` release gate -> summary |
| `wf-config-table` | `manual` *(experimental)* | `config.validate` -> `config.export` (with `config.cleanup` compensation) -> `unity.compile` (`require-pass-receipt`) -> `suspend` sign-off -> summary |

---

## Running Tests

```bash
# Run all 6 agent-flow test suites (core, transports, engine, policies, mcp-server, templates)
npm run test:agent-flow

# Or run the full monorepo test & privacy audit suite
npm test
```
