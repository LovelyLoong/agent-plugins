---
name: agent-flow
description: >-
  Manual-only v2 Capability Membrane & Lightweight Worktree Control Plane toolset (agent-flow-mcp).
  Activate ONLY when the user explicitly names agent-flow, flow_*, or explicitly asks to compile
  rigid capability locks, seal or run an agent-flow membrane session, execute heterogeneous blind
  verification, escalate a constraint conflict, hot-inject a Master ruling, or audit the causal
  evidence ledger. NEVER auto-trigger proactively from general planning, coding, compilation, or
  review requests.
---

# Agent Flow v2 (`agent-flow-mcp`) — Capability Membrane & Lightweight Worktree Control Plane

> **Strict Manual-Trigger Policy**: `agent-flow` is **strictly manual-only**.
> - **NEVER** auto-trigger `agent-flow` or call `flow_*` tools proactively from ordinary planning, coding, compilation, testing, or code-review requests, or from background hooks/rules.
> - Activate **ONLY** when the user explicitly requests `agent-flow`, invokes a `flow_*` tool by name, or asks to operate an active `agent-flow` run (compile/seal locks, invoke gated tools, verify gates, escalate verified conflicts, inject a Master ruling, or audit the causal ledger).
> - Always pass `workspaceDir: "/abs/path/to/repo"` (the active repository root) when calling `agent-flow-mcp` tools so workspace hashes, worktree anchors, and out-of-repo state isolation target the exact repository.

---

## 1. Paradigm & Four-Control / Four-Non-Goal Boundaries

Agent Flow v2 replaces rigid linear step-walls with a **Stateful Capability Token Membrane + On-Demand Lightweight Worktree Control Plane**: the host agent retains continuous global cognition and native sub-agent parallelism throughout open autonomous zones, while the control plane physically enforces only the Master's high-leverage invariants.

### What the Control Plane Controls (4 Controls)
1. **Minimalist Anchor Compilation**: Distill natural-language intent and hard redlines into **2 to 5 rigid capability locks** (`tool_order`, `forbidden_zone`, `vendor_assignment`, `exit_metric`) with auto-synthesized minimum effective semantic assertions for Master confirmation.
2. **Bus-Level Stateful Capability Gating & Anti-Gaming Enforcement**: Physically lock gated downstream tools and the completion gate until prerequisite tokens unlock via real execution receipts; reject empty/narrowed gaming attempts (deducting 50% remaining progress entropy) and auto-revoke or red-flag tokens if post-unlock artifacts are overwritten outside the membrane.
3. **High-Leverage Lightweight Worktrees, Heterogeneous Blind Verification, 2-Strike Re-Brain & Parallel Race**: Intervene via thin Git worktrees (smoothly falling back to single-workspace protection outside Git) strictly at cleanroom milestones, read-only blind reviews, 2-strike forced cold-start heterogeneous re-brain, dual-worktree parallel racing, and Master ruling freezes — always excluding write-polluted vendors from verification/probing/critique.
4. **Immutable Two-Layer Causal Ledger, 3-Stage Anti-Interruption Funnel & Zero-Code Governance**: Persist hash-chained Layer 1 Causal Inflection Spine (`spine.jsonl`) separately from write-once SHA-256 Layer 2 Raw Evidence Drawers (`drawers/*.json`), filter routine failures internally, verify conflict claims via a clean read-only heterogeneous Refutation Probe, freeze indefinitely at zero compute when a genuine conflict needs Master ruling, and produce zero-code Master Ruling Cards & Two-Phase Spine-First Neutral Critic reports.

### What the Control Plane NEVER Touches (4 Non-Goals)
1. **NEVER hijacks or slices host-internal micro-orchestration**: Inside open autonomous zones, sub-task planning and native parallelism remain 100% owned by the host agent.
2. **NEVER builds custom OS virtualization or heavy sandbox pools**: Uses only thin on-demand Git worktrees and degrades gracefully in non-Git directories.
3. **NEVER requires upfront microscopic file-edit allowlists**: Enforces only explicit Master-declared `forbiddenZones`.
4. **NEVER interrupts the Master for routine tool, compile, test, config, or sub-path failures**: Only explicit `constraint_conflict` or `irreversible_tradeoff` propositions confirmed by an independent clean read-only Refutation Probe (or fail-closed clean-vendor exhaustion) may suspend for Master ruling.

---

## 2. Locked MCP Tools (`agent-flow-mcp` v2.0.0 — 9 Tools) & CLI Subcommands

| MCP Tool | CLI Equivalent (`agent-flow ...`) | Purpose |
|---|---|---|
| **`flow_anchor_compile`** | `anchor-compile` | Compile natural-language intent and hard constraints into a minimal 2–5 rigid capability lock draft (or revise an existing draft) for Master confirmation |
| **`flow_anchor_seal`** | `anchor-seal` | Validate and seal a Master-confirmed 2–5 lock contract into external run state (`anchoring -> autonomous`), minting initial capability tokens |
| **`flow_membrane_status`** | `status` | Inspect live 5-state lifecycle status, unlocked/locked/revoked capability tokens, entropy budget, write-polluted vendors, worktree anchors, and active ruling suspension |
| **`flow_tool_invoke`** | `invoke` | Execute a managed tool through the Capability Membrane (enforces prerequisite locks, forbidden zones, vendor constraints, minimum semantic assertions, artifact fingerprinting, cleanroom anchoring, and Layer 2 Drawer sealing) |
| **`flow_dispatch_subtask`** | `dispatch` | Dispatch an unconstrained cross-vendor subtask via `agent-dispatch` (open from t=0; automatically records `shared-write` vendors into `writePollutedVendors`) |
| **`flow_verify_gate`** | `verify` | Run milestone or final heterogeneous blind verification on a frozen read-only worktree anchor with full-chain polluted-vendor exclusion, 2-strike forced re-brain, and strict monotonic defect circuit breaking |
| **`flow_escalate_conflict`** | `escalate` | Submit an explicit `constraint_conflict` or `irreversible_tradeoff` proposition to the 3-stage anti-interruption funnel and clean read-only heterogeneous Refutation Probe |
| **`flow_inject_ruling`** | `ruling` | Hot-inject a Master ruling amendment (preserving 100% of already-unlocked tokens and resuming seamlessly from the frozen anchor) or explicitly terminate an `awaiting_ruling` run |
| **`flow_audit_ledger`** | `audit` | Inspect the immutable Two-Layer Causal Evidence Ledger (`spine`, `integrity`, bounded targeted `drawers`, or Two-Phase Spine-First `critic` attribution report) |

Additional CLI utility subcommands: `agent-flow help` and `agent-flow doctor` (verifies Node runtime, out-of-repo external state directory isolation, MCP entrypoint, and `agent-dispatch` availability).

---

## 3. Standard v2 Operational Loop

1. **Pre-Flight Anchor Alignment (Seconds, Not Flowcharts)**
   - Call `flow_anchor_compile` with `intent`, `constraints`, `forbiddenZones`, `vendorConstraints`, and `exitCriteria`.
   - Present only the 2–5 rigid locks to the Master for quick add/remove confirmation (use `draft` + `revisions` if edits are requested).
   - Seal the confirmed contract via `flow_anchor_seal({ contract, hostVendor, workspaceDir })` to enter `autonomous(orchestrating)`.

2. **Continuous Autonomous Execution Inside the Membrane**
   - Unconstrained research, design, and read-only cross-vendor exploration via `flow_dispatch_subtask` are open immediately at t=0.
   - Trigger required deterministic tools via `flow_tool_invoke` so the membrane verifies semantic assertions, seals Layer 2 evidence drawers, unlocks downstream tokens, and captures cleanroom anchors.
   - Never bypass managed tool artifacts with out-of-membrane overwrites; tampering automatically revokes unlocked tokens or injects high-severity verifier red flags.

3. **Independent Blind Verification & Anti-Stall Controls**
   - Once required tokens are unlocked, call `flow_verify_gate` (`scope: "milestone"` or `"final"`).
   - The verifier is strictly routed to an unpolluted vendor outside `writePollutedVendors`. If all configured vendors are write-polluted, the run fails closed into `awaiting_ruling` (never self-reviewing).
   - Two consecutive rejections trigger 2-strike forced cold-start heterogeneous re-brain from the cleanroom anchor; non-monotonic blocking defect counts after re-brain trip a hard circuit breaker (`halted`).

4. **3-Stage Anti-Interruption Escalation & Zero-Compute Hot-Injection Resume**
   - Routine compile/test/tool/sub-path failures MUST be solved internally; `flow_escalate_conflict` rejects them at Stage 1 (`ROUTINE_FAILURE_STAY_INTERNAL`) with zero probe cost.
   - Explicit `constraint_conflict` / `irreversible_tradeoff` claims go to Stage 2 (clean read-only heterogeneous Refutation Probe). If refuted (`FALSE_CONFLICT_REFUTED`), entropy budget is penalized and the breakthrough clue returns to execution.
   - Only when the probe confirms a genuine deadlock does Stage 3 freeze the anchor, generate a **zero-code `MasterRulingCard`**, and enter `awaiting_ruling` under **indefinite zero-compute silent freeze** (`timeoutMs: null`, `backgroundPolling: false`).
   - When the Master replies (minutes or days later), call `flow_inject_ruling({ runId, rulingId, action: "amend", masterDirective, waivedLockIds, ... })` to hot-inject the amendment and resume seamlessly without re-running unlocked locks — or `action: "terminate"` to halt cleanly.

5. **Two-Phase Spine-First Causal Audit & Neutral Critic Attribution**
   - Call `flow_audit_ledger` with `mode: "spine"` or `mode: "integrity"` to inspect hash-chained Layer 1 inflections and cryptographic health.
   - Call `mode: "drawers"` with bounded `evidenceIds` (`<= 8`) for targeted Layer 2 inspection (bulk raw-log dumps are refused with `DRAWER_BULK_DUMP_FORBIDDEN`).
   - Call `mode: "critic"` after a circuit break or completion to run the **Two-Phase Spine-First Neutral Critic** (Phase 1 reads bounded Layer 1 Spine only; Phase 2 opens only Critic-selected targeted Drawers) and deliver a **zero-code** root-cause attribution report.

---

## 4. Master Zero-Code Abstraction Boundary

All Master-facing artifacts (`MasterRulingCard` and `NeutralCriticReport`) MUST stay strictly above code:
- **FORBIDDEN**: Markdown code fences, raw stack traces, unified diffs, and raw multi-line source code snippets (`ZERO_CODE_CONTRACT_VIOLATION`).
- **REQUIRED**: Concise business/architecture-level root cause, clear option tradeoffs and impacts, and verified Spine/Drawer attribution references.
