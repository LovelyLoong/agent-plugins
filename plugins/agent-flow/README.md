# agent-flow v2 (`agent-flow-mcp`)

**Capability Membrane & Lightweight Worktree Control Plane** (`v2.0.0`) — a zero-dependency control plane for long-tail, non-standard complex engineering runs across **Claude Code**, **Codex CLI**, **Antigravity**, and **Gemini CLI**.

Built strictly on Node.js `>= 20` built-ins (`dependencies: {}`), Agent Flow v2 unites a **Stateful Capability Token Membrane**, **on-demand lightweight Git worktree anchors**, **heterogeneous blind verification with 2-strike forced re-brain & parallel racing**, an **immutable Two-Layer Causal Evidence Ledger**, and a **3-Stage Anti-Interruption Funnel with indefinite zero-compute Master rulings** — with **100% zero reverse dependencies** on `agent-dispatch` or `unity-pool`.

- **Supreme Architecture Constitution**: [ARCHITECTURE.md](./ARCHITECTURE.md)
- **Locked Module & Error Contracts**: [CONTRACTS.md](./CONTRACTS.md)

---

## Four-Control / Four-Non-Goal Boundaries

| Control Plane **Controls** (4 Controls) | Control Plane **NEVER Touches** (4 Non-Goals) |
|---|---|
| 1. **Minimalist Anchor Compilation**: Extract 2–5 high-leverage rigid capability locks + minimum semantic assertions before launch | 1. **Host Micro-Orchestration**: Open autonomous zones stay 100% under the host agent's continuous cognition & native parallelism |
| 2. **Bus-Level Stateful Capability Gating**: Physically block out-of-order tools/completion gates, punish empty-lock gaming (-50% entropy), and auto-revoke tampered tokens | 2. **Custom OS Virtualization / Heavy Sandbox Pools**: Uses only thin on-demand Git worktrees, degrading smoothly outside Git |
| 3. **High-Leverage Worktrees & Heterogeneous Scheduling**: Cleanroom milestones, read-only blind reviews, 2-strike forced re-brain, dual-worktree parallel race, and full-chain write-polluted vendor exclusion | 3. **Upfront Microscopic File-Edit Allowlists**: Enforces only explicit Master-declared `forbiddenZones` |
| 4. **Two-Layer Causal Ledger & Anti-Interruption Governance**: Hash-chained Layer 1 Spine + SHA-256 Layer 2 Drawers, 3-stage escalation funnel + clean refutation probe, zero-code Master Ruling Cards, and Two-Phase Spine-First Neutral Critic | 4. **Unverified Routine Failure Escalations**: Routine compile, test, config, tool, or sub-path failures are absorbed internally without disturbing the Master |

---

## Architecture & Directory Layout

```text
plugins/agent-flow/
├── ARCHITECTURE.md                  # Supreme v2 architecture constitution
├── CONTRACTS.md                     # Locked Wave 1–3 module signatures, state table & error codes
├── plugin.json                      # Plugin manifest (v2.0.0)
├── cli.mjs                          # Structured JSON CLI (`agent-flow`, 12 subcommands)
├── mcp-server.mjs                   # Stdio JSON-RPC 2.0 MCP server (`agent-flow-mcp`, 10 locked tools)
├── core/
│   ├── paths.mjs                    # Out-of-repo external state & blueprint store isolation
│   ├── dispatch-adapter.mjs         # Single unidirectional bridge, host auto-detect & adaptive vendor routing
│   ├── state-machine.mjs            # Global 5-state lifecycle + atomic Stateful Capability Token Ledger
│   └── ledger-store.mjs             # Layer 1 hash-chained Spine + Layer 2 write-once SHA-256 Drawers
├── membrane/
│   ├── anchor-compiler.mjs          # Subsystem 1a: Minimalist 2–5 rigid lock compiler & semantic assertions
│   ├── blueprint-registry.mjs       # Subsystem 1b: Role-free reusable Workflow Blueprints & pinned toolScripts
│   └── capability-membrane.mjs      # Subsystem 2: Stateful bus gatekeeper, child-worktree guard & Breaker #1
├── worktree/
│   └── anchor-manager.mjs           # Subsystem 3: Thin on-demand Git worktree anchors + non-Git fallback
├── scheduler/
│   └── heterogeneous-scheduler.mjs  # Subsystem 4: Blind verification, 2-strike re-brain & parallel race (Breaker #2)
├── governance/
│   ├── causal-ledger.mjs            # Subsystem 5a: Anti-recency-bias Spine projection & divergence tracing (Breaker #3a)
│   └── ruling-critic-hub.mjs        # Subsystem 5b: 3-stage funnel, zero-compute ruling freeze & 2-phase Critic (Breaker #3b)
├── skills/agent-flow/SKILL.md       # Manual-only v2 agent skill definition
└── tests/                           # Unit suites + 8 Adversarial Acceptance Redlines + run-all runner
```

### Five Core Subsystems & Three Pre-Mortem Breakers

1. **Subsystem 1 — Minimalist Rigid Anchor Compiler (`membrane/anchor-compiler.mjs`)**: Compiles natural-language Master intent into **2–5 rigid capability locks** (`tool_order`, `forbidden_zone`, `vendor_assignment`, `exit_metric`) and automatically synthesizes non-weakening minimum semantic assertions.
2. **Subsystem 2 — Stateful Capability Token Membrane (`membrane/capability-membrane.mjs`, Pre-Mortem Breaker #1)**:
   - **Breaker #1a (Anti-Empty-Lock Gaming)**: Rejects narrowed/empty tool invocations (`SEMANTIC_ASSERTION_GAMING`), refuses token unlock, and deducts **50% of remaining progress entropy**.
   - **Breaker #1b (Post-Unlock Out-of-Membrane Overwrite Detection)**: Captures artifact SHA-256 fingerprints on unlock; out-of-membrane file edits automatically revoke the token (`TOKEN_REVOKED_TAMPERING`) or inject high-severity red flags at the top of the verifier dossier.
3. **Subsystem 3 — On-Demand Lightweight Worktree Anchor Manager (`worktree/anchor-manager.mjs`)**: Intervenes strictly at cleanroom milestones, read-only blind reviews, 2-strike re-brain resets / dual-worktree parallel races, and ruling freezes — gracefully falling back to `single-workspace-fallback` outside Git repositories.
4. **Subsystem 4 — Heterogeneous Independent Verification & Re-Brain Scheduler (`scheduler/heterogeneous-scheduler.mjs`, Pre-Mortem Breaker #2)**:
   - Full-chain `writePollutedVendors` avoidance (fail-closed `NO_CLEAN_HETEROGENEOUS_VENDOR` -> `awaiting_ruling`, never self-reviewing).
   - **Breaker #2a**: 2 consecutive rejections terminate the stuck session, reset from cleanroom anchor, and cold-start a fresh heterogeneous brain with a distilled 1-page defect brief.
   - **Breaker #2b**: Deep-water dual-worktree heterogeneous parallel race with clean 3rd-vendor blind review, atomic winner adoption, and zero-residue loser cleanup.
   - **Breaker #2c**: Strict monotonic blocking defect decrease check (`NON_MONOTONIC_DEFECTS` -> immediate hard circuit break to `halted`).
5. **Subsystem 5 — Immutable Two-Layer Causal Ledger & Ruling/Critic Hub (`governance/causal-ledger.mjs`, `governance/ruling-critic-hub.mjs`, Pre-Mortem Breaker #3)**:
   - **Breaker #3a (Two-Layer Evidence Isolation)**: Layer 1 `spine.jsonl` holds bounded, hash-chained inflection summaries (raw stdout/stderr/stack keys forbidden: `SPINE_RAW_PAYLOAD_FORBIDDEN`); Layer 2 `drawers/<evidenceId>.json` stores write-once SHA-256 raw tool outputs. Spine projections prioritize earliest hypotheses and inflection anchors so recency bias never hides early root causes.
   - **Breaker #3b (3-Stage Anti-Interruption Funnel & Two-Phase Spine-First Critic)**:
     - **Stage 1**: Routine tool/compile/test/config/sub-path failures are absorbed internally (`ROUTINE_FAILURE_STAY_INTERNAL`) with zero probe cost.
     - **Stage 2**: Explicit `constraint_conflict` / `irreversible_tradeoff` claims dispatch a clean read-only heterogeneous Refutation Probe; false deadlocks are rejected (`FALSE_CONFLICT_REFUTED`) with an entropy budget penalty.
     - **Stage 3**: Confirmed conflicts freeze the anchor, generate a **zero-code `MasterRulingCard`** (guarded by `validateZeroCodePayload` -> `ZERO_CODE_CONTRACT_VIOLATION`), and enter **`awaiting_ruling`** under **indefinite zero-compute silent freeze** (`timeoutMs: null`, `backgroundPolling: false`). One-sentence Master hot-injection resumes from the frozen anchor while preserving 100% of already-unlocked capability tokens.
     - **Two-Phase Neutral Critic**: Phase 1 reads ONLY bounded Layer 1 Spine (zero raw logs) to pin the earliest causal divergence and pick bounded `<= 8` targeted Drawers; Phase 2 verifies only those SHA-256 drawers and produces a zero-code root-cause attribution report.

---

## Global 5-State Lifecycle & External State Isolation

```text
anchoring ──[seal_anchors (2..5 locks)]──► autonomous (orchestrating | tool_verifying | rebraining | refutation_probing)
                                              │  ▲  │  ▲
               [request_verification] ◄───────┘  │  │  └────── [inject_ruling_amendment (preserves unlocked tokens)]
                        │                        │  │
                        ▼                        │  ▼ [probe_confirmed | no_clean_verifier]
                    verifying ───────────────────┘  awaiting_ruling (indefinite zero-compute silent freeze)
                     │     │                               │
  [verification_passed]   [circuit_break]            [master_terminate]
         │                     │                           │
         ▼                     ▼                           ▼
     delivered               halted ◄──────────────────────┘
```

Durable state lives **strictly outside** the target workspace, main Git repository, and every linked Git worktree (enforced fail-closed with `UNTRUSTED_STATE_DIR`):

```text
<stateBaseDir>/                      # $AGENT_FLOW_STATE_DIR > $AGENT_FLOW_HOME/state > OS local app data
├── blueprints/
│   ├── index.json                   # Monotonic numeric blueprintNo (#1, #2, ...) + name/alias index
│   └── <blueprintId>.json           # Reusable role-free blueprint (locks + pinned toolScripts + topology)
├── runs/<runId>/
│   ├── state.json                   # Atomic 5-state lifecycle & Stateful Capability Token Ledger
│   ├── spine.jsonl                  # Layer 1: Hash-chained bounded Causal Inflection Spine
│   └── drawers/<evidenceId>.json    # Layer 2: Write-once SHA-256 verified Raw Evidence Drawers
└── worktrees/<runId>/<anchorId>/    # On-demand lightweight detached Git worktrees
```

Default OS local app data locations:
- **Windows**: `%LOCALAPPDATA%/agent-flow/state`
- **POSIX**: `$XDG_STATE_HOME/agent-flow/state` (fallback `~/.local/state/agent-flow/state`)

---

## Quickstart

### Install & Diagnostics

```bash
# Install agent-flow MCP server + manual-only skill into detected agent hosts
node ~/.agent-plugins/scripts/install.mjs --plugins agent-flow

# Verify environment, external state isolation, and dispatch readiness
node plugins/agent-flow/cli.mjs doctor --workspace /abs/path/to/repo
```

### CLI Quickstart (12 Subcommands)

```bash
# 0. Optional: Save a reusable role-free Workflow Blueprint (+ pinned verification script) and launch by #1 or name
node plugins/agent-flow/cli.mjs blueprint save \
  --workspace /abs/path/to/repo \
  --name "Safe Storage Refactor" \
  --intent "Refactor storage codec without modifying kernel module" \
  --constraints '["Sync baseline before build", "Compile must pass with zero errors"]' \
  --forbidden-zones '["core/kernel/**"]' \
  --topology '{"independencePolicy":"adaptive_peer_cross_review"}'

node plugins/agent-flow/cli.mjs blueprint launch 1 --workspace /abs/path/to/repo

# 1. Or compile an ad-hoc 2-5 rigid lock draft from Master intent & hard constraints
node plugins/agent-flow/cli.mjs anchor-compile \
  --workspace /abs/path/to/repo \
  --intent "Refactor storage codec without modifying kernel module" \
  --constraints '["Sync baseline before build", "Compile must pass with zero errors"]' \
  --forbidden-zones '["core/kernel/**"]'

# 2. Seal the Master-confirmed contract into external state
node plugins/agent-flow/cli.mjs anchor-seal \
  --workspace /abs/path/to/repo \
  --run flow_demo_01 \
  --host-vendor anthropic \
  --contract '<confirmed-contract-json>'

# 3. Inspect live capability surface, tokens, entropy budget & polluted vendors
node plugins/agent-flow/cli.mjs status --run flow_demo_01 --workspace /abs/path/to/repo

# 4. Invoke a gated managed tool through the membrane
node plugins/agent-flow/cli.mjs invoke --run flow_demo_01 --lock lock_sync --tool repo.sync \
  --args '{"scope":["src"]}' --workspace /abs/path/to/repo

# 5. Dispatch an unconstrained cross-vendor subtask at t=0
node plugins/agent-flow/cli.mjs dispatch --run flow_demo_01 \
  --prompt "Analyze migration edge cases" --isolation read-only --workspace /abs/path/to/repo

# 6. Trigger heterogeneous blind verification at milestone or completion gate
node plugins/agent-flow/cli.mjs verify --run flow_demo_01 --scope final --workspace /abs/path/to/repo

# 7. Escalate an explicit constraint conflict through the 3-stage anti-interruption funnel
node plugins/agent-flow/cli.mjs escalate --run flow_demo_01 \
  --type constraint_conflict \
  --proposition "Zero-downtime lock conflicts with mandatory schema rewrite" \
  --workspace /abs/path/to/repo

# 8. Hot-inject a Master ruling amendment (or --action terminate) to resume from frozen anchor
node plugins/agent-flow/cli.mjs ruling --run flow_demo_01 --ruling-id <rulingId> \
  --action amend --option opt_1 --directive "Waive legacy lock and proceed" \
  --waive-locks '["lock_legacy"]' --workspace /abs/path/to/repo

# 9. Audit the Two-Layer Causal Ledger (spine | integrity | drawers | critic)
node plugins/agent-flow/cli.mjs audit --run flow_demo_01 --mode integrity --workspace /abs/path/to/repo
node plugins/agent-flow/cli.mjs audit --run flow_demo_01 --mode critic --workspace /abs/path/to/repo
```

### MCP Quickstart (`agent-flow-mcp`)

Always pass `workspaceDir: "/abs/path/to/repo"` on MCP calls:

```json
{
  "tool": "flow_anchor_compile",
  "arguments": {
    "intent": "Ship serialization upgrade safely with independent blind verification",
    "constraints": ["Run baseline sync before compile", "Zero compile errors required"],
    "forbiddenZones": ["core/kernel/**"],
    "workspaceDir": "/abs/path/to/repo"
  }
}
```

---

## Locked Interface Reference

### 10 MCP Tools (`agent-flow-mcp` v2.0.0)

| MCP Tool | CLI Equivalent | Summary |
|---|---|---|
| `flow_anchor_compile` | `anchor-compile` | Compile or revise a minimal 2–5 rigid capability lock draft |
| `flow_anchor_seal` | `anchor-seal` | Validate and seal a confirmed anchor contract into external run state (auto-detecting host vendor) |
| `flow_blueprint` | `blueprint` | Save, list, get, launch, or delete reusable role-free Workflow Blueprints & SHA-256-pinned `toolScripts` by `#number`, ID, or name |
| `flow_membrane_status` | `status` | Inspect 5-state lifecycle, capability tokens, entropy, polluted vendors, anchors, canonical/child workspace convergence, and active suspension |
| `flow_tool_invoke` | `invoke` | Execute a managed tool or bound blueprint `toolScript` through the membrane with prerequisite, script-pin, semantic, and fingerprint checks |
| `flow_dispatch_subtask` | `dispatch` | Dispatch role-free cross-vendor subtasks (`read-only`, `isolated-worktree`, or `shared-write`) via `agent-dispatch` |
| `flow_verify_gate` | `verify` | Run read-only blind verification, 2-strike forced re-brain, adaptive peer cross-review, and monotonic defect circuit breaking |
| `flow_escalate_conflict` | `escalate` | Evaluate conflict/tradeoff escalation via the 3-stage anti-interruption funnel & refutation probe |
| `flow_inject_ruling` | `ruling` | Hot-inject a Master ruling amendment (preserving unlocked tokens) or terminate an `awaiting_ruling` run |
| `flow_audit_ledger` | `audit` | Inspect Layer 1 Spine, cryptographic ledger integrity, bounded Layer 2 Drawers, or Neutral Critic report |

Additional CLI commands: `help`, `doctor`.

---

## Universal Host-Harness Interoperability (Global Multi-Host & `1`/`2`/`3+`-Vendor Support)

Agent Flow v2 is built as a **host-agnostic control plane** that composes cleanly with any host harness's native dynamic orchestration:
- **Any Host Harness**: Works identically with **Claude Code** (Subagents, Agent Teams, `--worktree`), **Codex CLI** (parallel sandboxes), **Antigravity** (Swarm, Teamwork, Workflows), **Gemini CLI**, **Orca worktrees**, or generic MCP clients.
- **Canonical Workspace Convergence (`CHILD_WORKSPACE_UNMERGED`)**: Native child worktrees explore and code freely in open autonomous zones, then merge back into the sealed canonical workspace before unlocking milestone/final gates — preventing split-brain artifact fingerprints across child worktrees.
- **Role-Free Topology (`PERSONA_ROLEPLAY_FORBIDDEN`)**: Blueprints and subtask dispatches capture objective capability locks, deterministic check scripts, and isolation modes (`read-only`, `isolated-worktree`, `shared-write`) rather than fragile persona cosplay.
- **Adaptive Vendor Topologies**: Supports strict 3+-vendor blind verification (`strict_heterogeneous`), 2-vendor cross-branch peer blind review (`adaptive_peer_cross_review`), and explicit Master-opted solo-subscription cleanroom fallback (`single_vendor_cleanroom_fallback`, active strictly when `<= 1` distinct vendor exists on the machine).

---

## Eight Adversarial Acceptance Redlines (`ARCHITECTURE.md` §4.3)

Every release is gated against eight adversarial acceptance proofs targeting real LLM failure modes:

1. **Out-of-Order Hard Blocking**: Unmet prerequisite locks block downstream tools and the completion gate with zero side effects (`PREREQUISITE_LOCK_UNMET`) while ungated cross-vendor research remains open at t=0.
2. **Empty-Lock Gaming & Post-Unlock Overwrite Revocation**: Narrowed/empty invocations are denied with a 50% remaining entropy penalty (`SEMANTIC_ASSERTION_GAMING`); out-of-membrane edits to locked artifacts auto-revoke tokens (`TOKEN_REVOKED_TAMPERING`) or inject verifier red flags.
3. **Concurrent Cross-Stage Execution Without Disk Tearing**: Heavy workspace writes run alongside sibling lightweight worktree exploration with zero cross-contamination.
4. **Full-Chain Write-Polluted Vendor Exclusion**: Every write-participating vendor is excluded from blind verification, refutation probing, and neutral critique — failing closed (`NO_CLEAN_HETEROGENEOUS_VENDOR` -> `awaiting_ruling`) instead of self-reviewing.
5. **2-Strike Forced Heterogeneous Re-Brain & Monotonic Convergence Breaker**: Two consecutive rejections terminate the stuck brain, reset from the cleanroom anchor, and cold-start a fresh heterogeneous vendor; non-decreasing post-rebrain blocking defects trip `NON_MONOTONIC_DEFECTS` -> `halted`.
6. **Deep-Water Dual-Worktree Parallel Race**: Two distinct vendors race in isolated worktrees; the first branch passing objective checks + 3rd-vendor blind review merges atomically and all losing worktrees are removed with zero residue.
7. **False-Conflict Refutation & True-Conflict Zero-Compute Hot-Injection Resume**: False deadlocks are refuted by a clean read-only probe (`FALSE_CONFLICT_REFUTED` + entropy penalty); confirmed deadlocks emit a zero-code `MasterRulingCard`, freeze indefinitely at zero compute, and resume seamlessly after Master hot-injection without re-running unlocked locks.
8. **40-Step Root-Cause Isolation Against Recency Bias**: In a 40-step failure chain with an early wrong assumption at Step 6 and a noisy tool crash at Step 40, the Two-Phase Spine-First Neutral Critic reads bounded Layer 1 Spine first, opens targeted Layer 2 Drawers (`<= 8`), and pins `rootCauseStepSeq === 6` in a zero-code report.

---

## Running Tests & Audits

```bash
# Run all agent-flow v2 suites (foundation, membrane, scheduler, governance, adversarial-eight)
node plugins/agent-flow/tests/run-all.mjs

# Run individual governance suite
node --test plugins/agent-flow/tests/governance.test.mjs

# Run public-repository privacy, secret, local-path & git-identity audit gate
node scripts/privacy-audit.mjs

# Run full monorepo suite
npm test
```
