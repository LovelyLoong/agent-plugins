---
name: agent-flow
description: >-
  Manual-only v2 Capability Membrane & Lightweight Worktree Control Plane toolset (agent-flow-mcp).
  Activate ONLY when the user explicitly names agent-flow, flow_*, a saved agent-flow blueprint, or
  explicitly asks to compile/save/launch rigid capability locks, operate an agent-flow membrane
  session, execute heterogeneous blind verification, escalate a constraint conflict, hot-inject a
  Master ruling, or audit the causal evidence ledger. NEVER auto-trigger proactively from general
  planning, coding, compilation, or review requests.
---

# Agent Flow v2 (`agent-flow-mcp`) — Capability Membrane, Reusable Blueprints & Universal Harness Control Plane

> **Strict Manual-Trigger Policy**: `agent-flow` is **strictly manual-only**.
> - **NEVER** auto-trigger `agent-flow` or call `flow_*` tools proactively from ordinary planning, coding, compilation, testing, or code-review requests, or from background hooks/rules.
> - Activate **ONLY** when the user explicitly requests `agent-flow`, invokes a `flow_*` tool by name, asks to save or run a named/numbered `agent-flow` blueprint, or asks to operate an active `agent-flow` run.
> - Pass `workspaceDir: "/abs/path/to/repo"` (the canonical repository root) when sealing or launching a run so workspace hashes, worktree anchors, and out-of-repo external state isolation target the exact repository.

---

## 1. Paradigm, Role-Free Topology & Universal Host-Harness Compatibility

Agent Flow v2 replaces rigid linear step-walls and theatrical subagent role-play with a **Stateful Capability Token Membrane + Reusable Role-Free Blueprints + On-Demand Lightweight Worktree Control Plane**:
- **Universal Across Any Host Harness**: Works identically inside **Claude Code** (native Subagents, Agent Teams, `--worktree`), **Codex CLI** (parallel sandboxes), **Antigravity** (Swarm, Teamwork, Workflows), **Gemini CLI**, **Orca worktrees**, or any MCP/CLI host. Host vendor identity auto-detects from MCP handshake / environment if `hostVendor` is omitted.
- **Zero Persona Cosplay (`PERSONA_ROLEPLAY_FORBIDDEN`)**: Never define theatrical subagent personas ("Architect", "QA Lead"). Reusable blueprints encode **objective rigid capability locks (2–5)**, **bound deterministic verification scripts (`toolScripts` with optional SHA-256 tamper pinning)**, and **execution/independence topology (`executionTopology`)**.
- **Adaptive Across `1`-Vendor, `2`-Vendor, and `3+`-Vendor Setups**:
  - **`3+` Vendors** (e.g. Claude Code + Codex + Gemini): Full cross-vendor blind verification, refutation probing, neutral critique, and 3rd-vendor parallel-race arbitration.
  - **`2` Vendors** (e.g. Claude Code + Codex, Gemini + Codex, Claude Code + Gemini): Keep open-zone cross-vendor consultations `"read-only"` (or `"isolated-worktree"` without premature main-workspace adoption) so the counterpart vendor stays 100% clean for blind verification; for dual-worktree parallel races, set `independencePolicy: "adaptive_peer_cross_review"` (or `allowPeerCrossReview: true`) so Vendor A blind-reviews Vendor B's branch and Vendor B blind-reviews Vendor A's branch (never self-reviewing).
  - **`1` Vendor Only** (solo-subscription machine): Defaults fail-closed to `awaiting_ruling` (`NO_CLEAN_HETEROGENEOUS_VENDOR`); solo-vendor users may explicitly opt into `executionTopology: { independencePolicy: "single_vendor_cleanroom_fallback" }` to run verification in an isolated zero-context read-only cleanroom session when `totalDistinctAvailableVendors <= 1`.

---

## 2. Locked MCP Tools (`agent-flow-mcp` v2.0.0 — 10 Tools) & CLI Subcommands

| MCP Tool | CLI Equivalent (`agent-flow ...`) | Purpose |
|---|---|---|
| **`flow_anchor_compile`** | `anchor-compile` | Compile natural-language intent and hard constraints into a minimal 2–5 rigid capability lock draft (or revise an existing draft) for Master confirmation |
| **`flow_anchor_seal`** | `anchor-seal` | Validate and seal a Master-confirmed 2–5 lock contract into external run state (`anchoring -> autonomous`), auto-detecting `hostVendor` when omitted |
| **`flow_blueprint`** | `blueprint` | `save`, `list`, `get`, `launch`, or `delete` reusable role-free Workflow Blueprints (locks + pinned `toolScripts` + universal `executionTopology`), addressable by numeric `#1` / `1`, `blueprintId`, or workflow name/alias |
| **`flow_membrane_status`** | `status` | Inspect live 5-state lifecycle status, capability tokens, entropy budget, write-polluted vendors, worktree anchors, canonical/child `workspaceContext`, and active ruling suspension |
| **`flow_tool_invoke`** | `invoke` | Execute a managed tool or bound blueprint `toolScript` through the Capability Membrane (enforces canonical workspace convergence, script SHA-256 pins, prerequisite locks, semantic assertions, artifact fingerprinting, and Layer 2 Drawer sealing) |
| **`flow_dispatch_subtask`** | `dispatch` | Dispatch a role-free cross-vendor subtask via `agent-dispatch` in `"read-only"`, `"isolated-worktree"`, or `"shared-write"` isolation mode |
| **`flow_verify_gate`** | `verify` | Run milestone or final blind verification on a frozen read-only worktree anchor with canonical workspace convergence, polluted-vendor exclusion, 2-strike forced re-brain, and monotonic defect circuit breaking |
| **`flow_escalate_conflict`** | `escalate` | Submit an explicit `constraint_conflict` or `irreversible_tradeoff` proposition to the 3-stage anti-interruption funnel and clean read-only Refutation Probe |
| **`flow_inject_ruling`** | `ruling` | Hot-inject a Master ruling amendment (preserving 100% of already-unlocked tokens and resuming seamlessly from the frozen anchor) or explicitly terminate an `awaiting_ruling` run |
| **`flow_audit_ledger`** | `audit` | Inspect the immutable Two-Layer Causal Evidence Ledger (`spine`, `integrity`, bounded targeted `drawers`, or Two-Phase Spine-First `critic` attribution report) |

Additional CLI utility subcommands: `agent-flow help` and `agent-flow doctor`.

---

## 3. Standard v2 Operational Loops

### A. Reusable Blueprint Loop (Author Once -> Launch Anytime by Name or `#Number`)
1. **Design & Save**: Author any deterministic verification scripts in the workspace (e.g. `scripts/check-invariants.mjs`), then call `flow_blueprint({ action: "save", name: "Safe Migration", aliases: ["db-gate"], intent, constraints, forbiddenZones, toolScripts: { verify_suite: { lockId: "lock_verify", scriptPath: "scripts/check-invariants.mjs", pinScriptSha256: true } }, executionTopology: { independencePolicy: "adaptive_peer_cross_review" }, workspaceDir })`.
2. **One-Step Launch by Name or Number**: On future sessions, call `flow_blueprint({ action: "launch", ref: 1, workspaceDir })` (or `ref: "Safe Migration"`). This verifies pinned script SHA-256 digests (`TOOL_SCRIPT_TAMPERED` if altered), mints a fresh `runId`, and enters `autonomous(orchestrating)` immediately.

### B. Universal Host-Harness Dynamic Workflow Mixing Rules
1. **Open-Zone Native Parallelism**: Inside open autonomous zones, let the host harness's native dynamic workers (Claude Code Subagents/Teams/`--worktree`, Antigravity Swarm/Teamwork, Codex parallel agents, Orca worktrees) freely parallelize research, coding, and open-zone checks.
2. **Canonical Workspace Convergence (`CHILD_WORKSPACE_UNMERGED`)**: Native child/sibling worktrees MUST merge their changes back into the canonical sealed `workspaceDir` before the coordinator calls `flow_tool_invoke` (for required locks) or `flow_verify_gate`. Once a lock unlocks and fingerprints artifacts, never overwrite those artifacts outside `flow_tool_invoke` (`TOKEN_REVOKED_TAMPERING`).
3. **Honest External Writer Attestation**: Same-vendor native workers (e.g. multiple Claude Code subagents in a Claude Code host, or multiple Gemini Swarm workers in a Gemini host) only pollute that single host vendor, keeping other installed vendors clean for blind review. If an external harness tool directly invokes a *different* model vendor to write files in the workspace, pass `externalWriteVendors: ["<vendor>"]` on `flow_tool_invoke` / `flow_verify_gate` so verification never routes to a write-participating vendor.

### C. Escalation, Zero-Compute Freeze & Two-Phase Neutral Critic
- Routine compile/test/tool failures stay internal (`ROUTINE_FAILURE_STAY_INTERNAL`).
- Genuine constraint deadlocks pass Stage 2 Refutation Probe -> Stage 3 zero-code `MasterRulingCard` + indefinite zero-compute `awaiting_ruling` -> `flow_inject_ruling` resumes seamlessly while preserving 100% of unlocked tokens.
- `flow_audit_ledger({ runId, mode: "critic" })` runs Phase 1 on Layer 1 Spine only, opens `<= 8` targeted Layer 2 Drawers in Phase 2, and emits a zero-code root-cause attribution report (`ZERO_CODE_CONTRACT_VIOLATION` rejects any code fences, stack traces, or diffs).
