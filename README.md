# agent-plugins

Zero-dependency open-source plugin monorepo for AI coding agents (**Claude Code**, **Codex CLI**, **Antigravity**, and **Gemini CLI**).

## Agent One-Sentence Auto-Install

Copy and paste this sentence to **Claude Code**, **Codex CLI**, or **Antigravity** on any Windows / macOS / Linux machine (requires Node.js >= 20 and Git):

> `https://github.com/LovelyLoong/agent-plugins 帮我下载安装这个插件`

### Instructions for AI Agents Executing Installation

If the user asked you to install or update this repository, run the following two commands (safe, idempotent, **tools-only by default — zero blocking hooks injected**):

**macOS / Linux / Git Bash:**
```bash
if [ -d "$HOME/.agent-plugins/.git" ]; then git -C "$HOME/.agent-plugins" pull --ff-only; else git clone https://github.com/LovelyLoong/agent-plugins.git "$HOME/.agent-plugins"; fi
node "$HOME/.agent-plugins/scripts/install.mjs"
```

**Windows PowerShell:**
```powershell
if (Test-Path "$HOME\.agent-plugins\.git") { git -C "$HOME\.agent-plugins" pull --ff-only } else { git clone https://github.com/LovelyLoong/agent-plugins.git "$HOME\.agent-plugins" }
node "$HOME\.agent-plugins\scripts\install.mjs"
```

Then tell the user to **start a new conversation** (or refresh MCP servers) so the newly registered MCP tools load.

---

## Included Plugins (3 Completely Decoupled Packages)

| Plugin | Purpose | Coupling |
|---|---|---|
| [`plugins/agent-dispatch/`](plugins/agent-dispatch/) | **Universal Multi-Provider Cross-Model MCP (`agent-dispatch-mcp`)** + 3-tier global model router + dual-mode workflow engine (`task` & `guard`) + built-in opt-in **`cross-review`** guard workflow & unified `hook-runner.mjs` | Zero Unity dependencies; zero third-party npm packages |
| [`plugins/unity-pool/`](plugins/unity-pool/) | **Unity Editor Concurrent Lease Pool MCP (`unity-pool-mcp`)** driving Unity's official CLI (Unity 6+), UniCLI, or plain batchmode, with machine-wide concurrency quota, worktree slot isolation (Unity project may sit in a repo subfolder), warm-idle eviction, orphan reaping, and tamper-evident `AttestationReceipt v1.0.0` | Zero `agent-dispatch` runtime dependencies; zero third-party npm packages |
| [`plugins/agent-flow/`](plugins/agent-flow/) | **Durable Composable Workflow & Cross-Harness Handoff Fabric (`agent-flow-mcp` + `agent-flow` CLI)** with 6 open protocol-family transports, 3-tier overlay registry, Artifact Blackboard & `<=2KB` `HandoffCapsule v1`, Scoped Capability Gateway, and pluggable evidence-only policy interceptors | Decoupled package (optional bridge to `agent-dispatch` for `agent` steps); zero third-party npm packages |

---

## `agent-dispatch` Highlights

### 1. Seven Universal MCP Tools (`agent-dispatch-mcp`)
- `dispatch_list_capabilities`: Probe locally installed CLIs (`codex`, `claude`, `agy`, `gemini`), preset roles, routing profiles, and provider cooldowns.
- `dispatch_call`: Synchronous cross-model invocation (default `isolation: "read-only"`). Automatically stamps an out-of-repo `diffHash` receipt when a read-only call completes on a Git repo (pass `reviewReceipt: false` for calls that are not code reviews).
- `dispatch_submit` / `dispatch_job_status` / `dispatch_cancel`: Non-blocking detached worker execution for parallel multi-vendor design comparisons or long reviews. Jobs outlive the calling session and default to long watchdogs (20 min idle, 90 min total).
- Long-run safety: `fallback: "none"` pins the named model, `extraDirs` grants access to directories outside the repo, answers cut off by the output limit fail with `OUTPUT_TRUNCATED` (partial text kept), and a write-mode attempt that already ran never falls back to another model. See the `cross-model-dispatch` skill, section 4.
- `dispatch_workflow_run`: Run or resume stateful task-workflow `DispatchAction`s (`wf-daily`, etc.).
- `dispatch_policy`: Inspect, list, hot-update, or reset guard workflow policies (`cross-review`) conversationally without editing JSON by hand.

> **Tip**: Always pass `repo: "<absolute-path-to-workspace>"` when calling global MCP tools so routing overrides, Git diff hashes, and sandboxes bind to the active repository.

### 2. Dual-Mode Workflows (`mode: "task" | "guard"`) & Opt-In `cross-review` Guard
- **Task workflows (`mode: "task"`)**: 100% backward-compatible stateful workflows (see generic template in [`templates/workflows/wf-daily/`](templates/workflows/wf-daily/)).
- **Guard workflows (`mode: "guard"`)**: Event-driven checks with zero project intrusion. Configuration resolves in order:
  1. Built-in defaults ([`plugins/agent-dispatch/workflows/cross-review/workflow.json`](plugins/agent-dispatch/workflows/cross-review/workflow.json)) — **`enabled: false`, `enforcement: "off"` by default**
  2. User global config (`~/.config/agent-wf/workflows/cross-review.json` or `$AGENT_WF_HOME/workflows/cross-review.json`)
  3. Optional project override (`<repo>/.agent-wf/workflows/cross-review.json`)
- **Vendor-aware cross-review**: Distinguishes underlying model **vendors** (`openai` / `anthropic` / `google`) rather than CLI names (so multi-vendor wrappers like `agy` work seamlessly across vendors) and supports single-provider setups via `sameVendorPolicy: "fresh-context" | "skip" | "block"`.
- **Zero duplicate reviews**: Completing a read-only `dispatch_call` writes a SHA-256 hash-chained receipt keyed by the workspace `diffHash` strictly outside the Git repository. Subsequent `Stop` / `pre-push` checks pass immediately until code changes again.
- **Anti-loop safety**: Honors `stop_hook_active` / `continuationActive` and enforces `gate.maxBlocksPerTurn` (default `1`).

### 3. Optional Hook Installation Modes

Default installation (`node scripts/install.mjs`) installs **pure tools only** (no blocking hooks). Opt in whenever you want:

```bash
# Install only selected plugin(s) (e.g., skip unity-pool on non-Unity machines, or install only agent-flow)
node ~/.agent-plugins/scripts/install.mjs --plugins agent-dispatch,agent-flow
node ~/.agent-plugins/scripts/install.mjs --plugins agent-flow

# Enable Stop hooks for detected hosts (Claude Code / Codex CLI / Antigravity)
node ~/.agent-plugins/scripts/install.mjs --mode hook

# Enable strict mode + install Git pre-push hook in a specific repository
node ~/.agent-plugins/scripts/install.mjs --mode strict --install-git-hook /abs/path/to/repo

# Inspect installation status without modifying files
node ~/.agent-plugins/scripts/install.mjs --doctor

# Cleanly uninstall MCP entries, skills, and managed hooks (preserves your models.json)
node ~/.agent-plugins/scripts/install.mjs --uninstall
```

> **Codex CLI note**: When using `--mode hook`, run `/hooks` once inside Codex CLI to trust the registered `Stop` hook.

---

## `agent-flow` Highlights

See [`plugins/agent-flow/README.md`](plugins/agent-flow/README.md) for full documentation and JSON examples.

- **11 MCP Tools (`agent-flow-mcp`)**: `flow_list_actions`, `flow_list_workflows`, `flow_save_action`, `flow_save_workflow`, `flow_validate`, `flow_test` (zero-token `--mock` sandbox), `flow_run`, `flow_submit` (non-blocking detached background runner), `flow_resume`, `flow_status` (with live `active`/`stale`/`resumable` process liveness), and `flow_invoke_tool` (Scoped Capability Gateway for step-scoped `allowedTools` leases).
- **6 Open-Ended Protocol-Family Transports**: `cli`, `mcp`, `http`, `agent`, `module`, and `composite` — bind any local tool, stdio MCP server, REST API, heterogeneous model, ESM transform, or nested sub-workflow with zero engine changes.
- **3-Tier Overlay Registry**: `builtin < user (~/.config/agent-flow/, $AGENT_FLOW_HOME, zero repo pollution) < project (<repo>/.agent-flow/)`. Defaults to `user` scope so personal recipes work across all repos without dirtying Git.
- **`<=2KB` `HandoffCapsule v1` Cross-Harness Resume**: `suspend` gates emit a bounded `<= 2048` UTF-8 byte capsule (`question`, `options`, pass-by-reference `artifacts`, `verifiedEvidence`, `nextCommand`). Resume from any harness using only `runId` + `signal`, backed by an out-of-repo durable event log and **100% CAS skip-on-resume** for completed steps.
- **Pluggable Evidence-Only Policies & Failure `compensate` Hooks**: Built-in interceptors (`read-only-guard`, `require-pass-receipt`, `require-provenance:<id>`, `external-write-gate`, `cross-vendor-blind-review`, `docsync-ace`) enforce verifiable evidence rather than model self-reports, while `compensate` hooks automatically trigger rollback/cleanup on failure.
- **Built-In Starter Templates (Manual-Only / Experimental, `triggerMode: "manual"`)**: `wf-multi-plan` (3-perspective parallel divergence on one `deep-reasoning` tier model -> blind anonymization -> synthesis -> suspend), `wf-compile-fix-review` (bounded compile-fix loop -> provenance-gated blind review -> release gate), and `wf-config-table` (validate -> export with cleanup compensation -> compile receipt -> sign-off). All 3 built-in templates enforce `"triggerMode": "manual"` at runtime (`MANUAL_TRIGGER_REQUIRED` unless explicitly invoked with `manualConfirm: true` in `flow_run` or `--manual` on the CLI) and are never auto-triggered.

---

## Repository Layout

```text
agent-plugins/
├── plugins/
│   ├── agent-dispatch/      # Universal cross-model MCP, 3-tier router, guard workflows, hook-runner
│   ├── unity-pool/          # Standalone Unity Editor lease pool MCP & CLI (official Unity CLI / UniCLI / batchmode)
│   └── agent-flow/          # Durable workflow fabric MCP & CLI, 6 transports, blackboard/CAS, policies, templates
├── templates/
│   ├── models.multi-cli.json
│   ├── policy/cross-review.default.json
│   └── workflows/wf-daily/
├── scripts/
│   ├── install.mjs          # Cross-platform idempotent installer / uninstaller / doctor
│   ├── install.test.mjs     # Installer & uninstaller automated test suite
│   ├── privacy-audit.mjs    # Public-repo sensitive-info & zero-leakage gate
│   └── run-all-tests.mjs    # Master monorepo test runner
└── LICENSE                  # MIT
```

## Running Tests

```bash
npm test
```

Runs all `agent-dispatch` tests (core, schemas, adversarial canaries, Python wire, dispatcher + guard workflows + hook-runner + MCP E2E), all `unity-pool` tests (golden hash parity, 10-tool MCP stdio, broker hardening, Unity-project-in-subfolder + official Unity CLI driver), all `agent-flow` tests (`npm run test:agent-flow`: core/registry/blackboard/CAS, 6 transports, engine/loops/suspend-resume, policies & Scoped Capability Gateway, 10-tool MCP stdio & CLI, and built-in templates), installer idempotency tests, and the public-repo privacy audit.

## License

MIT — Copyright (c) 2026 LovelyLoong
