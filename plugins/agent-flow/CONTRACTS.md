# Agent Flow v2 — Locked Architecture & Module Contracts

> **Supreme Constitution**: [ARCHITECTURE.md](./ARCHITECTURE.md) (`能力法则膜与轻量副本双核控制面` 终局顶层架构说明书).
> This document is the single source of truth for **Wave 1 Foundation** and **Wave 2/3 Parallel Implementation Contracts** across `plugins/agent-flow/`.

---

## 0. Global Invariants & Boundary Rules

1. **Zero Third-Party Dependencies**: Node.js `>= 20.0.0` built-ins only (`package.json` `dependencies: {}`).
2. **Complete Clean-Room v2**: Zero v1 dual-engine code (`builtin/`, `gateway/`, `policies/`, `transports/`, v1 `schemas/`, v1 `core/*` are permanently deleted).
3. **100% Zero Reverse Dependencies**: `plugins/agent-dispatch/` and `plugins/unity-pool/` MUST NEVER be modified or reference `agent-flow`.
4. **Single Cross-Base Adapter Rule**: `plugins/agent-flow/core/dispatch-adapter.mjs` is the **ONLY** module inside `plugins/agent-flow/` allowed to import from `../../agent-dispatch/`. All other modules MUST import shared primitives through `./core/dispatch-adapter.mjs` (or `../core/dispatch-adapter.mjs`).
5. **Control Plane Four-Control / Four-Non-Goal Boundaries (`ARCHITECTURE.md` §1.2)**:
   - **Controls ONLY**: (1) minimal 2–5 rigid lock compilation, (2) bus-level stateful capability token gating + semantic assertion + tamper revocation, (3) on-demand lightweight worktree anchors / heterogeneous blind verification / 2-strike re-brain / parallel race, (4) immutable two-layer causal evidence ledger + 3-stage anti-interruption funnel + zero-code Master ruling/critic reports.
   - **NEVER touches**: (1) host internal micro-orchestration / sub-agent scheduling in open autonomous zones, (2) custom OS virtualization / heavy sandbox pools, (3) upfront microscopic edit-file allowlists (only explicit Master forbidden zones), (4) escalating routine tool/compile/sub-path failures to the Master without refutation probing.
6. **Mandatory Self-Explanation Contract (`ARCHITECTURE.md` §4.2)**:
   - Every `.mjs` module MUST start with a structured **Module Contract Card** declaring `Sole State Sovereignty`, `Strict Non-Goals`, and `Linked Pre-Mortem Breakers`.
   - Every state transition, semantic assertion, revocation trigger, 2-strike threshold, monotonic convergence check, polluted-vendor guard, and fail-closed boundary MUST carry an inline `// 防退化因果说明:` comment tracing which pre-mortem failure chain (`事前验尸崩溃链`) would return if relaxed.
7. **Privacy Audit Gate**: Zero local user/work paths, LAN IPs, or secrets anywhere in code, docs, or tests (`node scripts/privacy-audit.mjs` must exit `0`).

---

## 1. Strict Disjoint Wave File-Ownership Partition

Wave 2 workers run in parallel (`workspace:"share"`) and MUST ONLY edit files in their assigned partition (never modifying Wave 1 `core/*`, `CONTRACTS.md`, or `ARCHITECTURE.md`):

| Wave / Owner | Exclusive File Partition |
|---|---|
| **Wave 1 (`architect`)** | `CONTRACTS.md`, `plugin.json`, `.claude-plugin/plugin.json`, `core/paths.mjs`, `core/dispatch-adapter.mjs`, `core/state-machine.mjs`, `core/ledger-store.mjs`, `tests/foundation.test.mjs`, initial Wave 2 stubs & v2 shells |
| **Wave 2A (`membrane`)** | `membrane/anchor-compiler.mjs`, `membrane/blueprint-registry.mjs`, `membrane/capability-membrane.mjs`, `mcp-server.mjs`, `cli.mjs`, `tests/membrane.test.mjs` |
| **Wave 2B (`scheduler`)** | `worktree/anchor-manager.mjs`, `scheduler/heterogeneous-scheduler.mjs`, `tests/scheduler.test.mjs` |
| **Wave 2C (`governance`)** | `governance/causal-ledger.mjs`, `governance/ruling-critic-hub.mjs`, `skills/agent-flow/SKILL.md`, `README.md`, `tests/governance.test.mjs` |
| **Wave 3 (`redteam`)** | `tests/adversarial-eight.test.mjs`, `tests/run-all.mjs` |

---

## 2. Wave 1 Core Foundation Contracts (`core/*`)

### 2.1 `core/paths.mjs` — External State Directory & Isolation Guard

- **Sole State Sovereignty**: Cross-platform external state path resolution and repository/worktree boundary enforcement.
- **State Base Resolution Precedence**:
  1. Explicit `stateDir` argument
  2. `env.AGENT_FLOW_STATE_DIR`
  3. `env.AGENT_FLOW_HOME` -> `path.join(AGENT_FLOW_HOME, "state")`
  4. OS local app data:
     - Windows: `%LOCALAPPDATA%/agent-flow/state` (fallback `~/AppData/Local/agent-flow/state`)
     - POSIX: `$XDG_STATE_HOME/agent-flow/state` (fallback `~/.local/state/agent-flow/state`)
- **On-Disk External Layout**:
  ```text
  <stateBaseDir>/
  ├── blueprints/
  │   ├── index.json                  # Monotonic numeric blueprintNo + slug/alias registry
  │   └── <blueprintId>.json          # Role-free reusable workflow blueprint + pinned toolScripts
  ├── runs/<runId>/
  │   ├── state.json                  # Atomic Stateful Capability Token Ledger + 5-state lifecycle
  │   ├── spine.jsonl                 # Layer 1: Hash-chained bounded Causal Inflection Spine
  │   └── drawers/<evidenceId>.json   # Layer 2: Write-once SHA-256 verified Raw Evidence Drawers
  └── worktrees/<runId>/<anchorId>/   # Lightweight detached Git worktrees (sibling to runs/)
  ```
- **Exports**:
  - `assertSafeId(id, label = "id") -> string` (throws `INVALID_IDENTIFIER` on unsafe characters/traversal)
  - `resolveUserFlowHome({ homeDir, env } = {}) -> string`
  - `resolveStateBaseDir({ stateDir, homeDir, env } = {}) -> string`
  - `resolveWorktreeBaseDir({ stateDir, worktreeDir, homeDir, env } = {}) -> string`
  - `listLinkedGitWorktrees(workspaceDir) -> string[]` (fail-closed `STATE_STORE_WORKTREE_SCAN_FAILED` if inside Git repo and scan fails)
  - `assertStateDirOutsideWorkspace(stateDir, workspaceDir, { extraForbiddenRoots = [] } = {}) -> void` (uses `assertStoreOutsideRepo` + symlink `realpathSync` + all linked Git worktrees; throws `UNTRUSTED_STATE_DIR`)
  - `resolveRunPaths({ runId, stateDir = null, worktreeDir = null, workspaceDir = process.cwd(), homeDir, env, extraForbiddenRoots = [] } = {}) -> RunPaths`
    - `RunPaths`: `{ runId, stateBaseDir, runDir, statePath, spinePath, drawersDir, worktreeBaseDir, worktreeRunDir, workspaceDir, gitRoots }`

---

### 2.2 `core/dispatch-adapter.mjs` — Single Unidirectional Cross-Base Adapter

- **Sole State Sovereignty**: Single unidirectional coupling surface to `plugins/agent-dispatch/` and `unity-pool` attestation receipt stores, plus strict full-chain write-polluted vendor exclusion.
- **Re-Exported Shared Primitives** (from `plugins/agent-dispatch/`):
  - Model router: `resolveModelRouting`, `recordProviderCooldown`, `resolveUserConfigDir`
  - Workspace hash: `HASH_SPEC_VERSION`, `canonicalJson`, `canonicalizeHashPolicy`, `codepointCmp`, `computeWorkspaceHash`, `computeRepoKey`, `execGitSync`, `formatGitExecError`, `listChangedFiles`, `matchesIgnorePath`, `normKey`, `normRel`, `normSlash`, `normalizeBytesForHash`, `resolveGitRoots`, `sha256Digest`, `sha256Hex`
  - FS lock: `isPidAlive`, `readJsonSafe`, `sleepMs`, `withStateLock`, `writeJsonAtomic`, `cleanupOrphanTempFiles`
  - Receipt stores: `appendAttestationReceipt`, `assertStoreOutsideRepo`, `findReceiptAcrossStores`, `isPathInsideRoot`, `listVerifiedReceiptsAcrossStores`, `loadVerifiedStoreReceipts`, `resolveStoreBaseDir`, `resolveStoreRepoDir`
  - Guard receipts: `computeWorkspaceDiffSnapshot`, `detectBlockingIssuesFromOutput`, `findValidCrossReviewReceipt`, `recordCrossReviewReceipt`
  - Driver interface: `DISPATCH_EXIT_CODES`, `ERROR_CLASSES`, `FALLBACK_ERROR_CLASSES`, `COOLDOWN_TTL_MS`, `buildDirectSpawnSpec`, `classifyErrorText`, `extractAnswerJsonObject`, `extractJsonFromText`, `findExecutableOnPath`, `resolveDispatchStoreDir`, `terminateProcessTree`
  - Vendor map: `inferHostVendor`, `inferModelVendor`, `selectCrossVendorRecommendation`
  - Dispatcher: `getDispatchCapabilities`, `runStandaloneAsk`, `submitStandaloneAsk`, `getStandaloneJobStatus`, `cancelStandaloneJob`
  - Schema validator: `validateAgainstSchema`
- **Adapter Extensions**:
  - `computeSafeWorkspaceHash(workspaceDir, policy = {}) -> { hash, hashSpecVersion, hashPolicyDigest, isGitRepo, headCommit, entryCount }`
  - `computeArtifactFingerprints(workspaceDir, artifactPaths = []) -> Record<string, { exists: boolean, sha256: string | null, size: number }>`
  - `normalizeVendor(raw) -> string | null` (canonical lowercase vendor: `"openai"`, `"anthropic"`, `"google"`, etc.; returns `null` for empty/`"unknown"`)
  - `resolveTargetVendor(target) -> string | null`
  - `collectAvailableCandidates({ workspaceDir, roleId = "reviewer", tier = null, capabilities = null, homeDir, env, nowMs } = {}) -> Candidate[]`
    - `Candidate`: `{ provider, model, target, vendor, options, driver, source }`
  - `resolveCleanVendorCandidates({ workspaceDir, roleId = "reviewer", tier = null, writePollutedVendors = [], excludedVendors = [], preferredVendors = [], requireDistinctVendors = false, capabilities = null, homeDir, env, nowMs } = {}) -> { ok, cleanCandidates, rejectedCandidates, pollutedVendors }`
    - Rejects EVERY candidate whose vendor is `null`/`"unknown"` or present in `writePollutedVendors ∪ excludedVendors`.
  - `selectCleanHeterogeneousTarget(opts) -> { target, fallbackTargets, vendor, pollutedVendors, rejectedCandidates }`
    - **Fail-Closed**: Throws `Error(code = "NO_CLEAN_HETEROGENEOUS_VENDOR")` if zero clean candidates exist. NEVER falls back to a polluted or unknown vendor!
  - `selectDistinctHeterogeneousPair({ workspaceDir, roleId = "implementer", excludeVendors = [], preferredVendors = [], reserveCleanCount = 1, capabilities = null, homeDir, env, nowMs } = {}) -> { pair: [Candidate, Candidate], reservedCleanVendors: string[], allDistinctCandidates: Candidate[] }`
    - Selects 2 distinct vendors for parallel racing; when `>= 3` clean vendors exist and `reserveCleanCount >= 1`, preserves at least one unpolluted vendor for 3rd-party blind verification. Throws `INSUFFICIENT_HETEROGENEOUS_VENDORS` if fewer than 2 distinct vendors exist.
  - `createDispatchAdapter({ runStandaloneAskImpl = null, getDispatchCapabilitiesImpl = null, homeDir, env } = {}) -> DispatchAdapter`
    - Production mode (`runStandaloneAskImpl === null`) enforces `allowTestDrivers: false` (fail-closed).
    - Methods on `DispatchAdapter`:
      - `getCapabilities(workspaceDir, opts)`
      - `resolveCleanVendorCandidates(opts)`
      - `selectCleanHeterogeneousTarget(opts)`
      - `selectDistinctHeterogeneousPair(opts)`
      - `dispatchIsolatedAgent(workspaceDir, { prompt, systemPrompt, roleId, tier, isolationMode = "read-only", targetOverride = null, writePollutedVendors = [], excludedVendors = [], requireCleanVendor = false, preferredVendors = [], fallback = "auto", reviewReceipt = false, extraDirs = [], abortSignal = null, metadata = {} })`
        - When `requireCleanVendor === true`, enforces polluted-vendor exclusion BOTH during auto-routing (`NO_CLEAN_HETEROGENEOUS_VENDOR`) AND when `targetOverride` is supplied (`POLLUTED_VENDOR_DISPATCH_FORBIDDEN`).

---

### 2.3 `core/state-machine.mjs` — 5-State Lifecycle & Stateful Capability Token Ledger

- **Sole State Sovereignty**: Authoritative lifecycle state transitions and atomic persistence (`withStateLock` + `writeJsonAtomic`) of `state.json`.
- **Constants**:
  - `FLOW_STATES`: `{ ANCHORING: "anchoring", AUTONOMOUS: "autonomous", VERIFYING: "verifying", AWAITING_RULING: "awaiting_ruling", DELIVERED: "delivered", HALTED: "halted" }`
  - `TERMINAL_STATES`: `Set(["delivered", "halted"])`
  - `FLOW_SUBPHASES`: `{ ORCHESTRATING: "orchestrating", TOOL_VERIFYING: "tool_verifying", REBRAINING: "rebraining", REFUTATION_PROBING: "refutation_probing" }`
  - `TOKEN_STATES`: `{ LOCKED: "locked", UNLOCKED: "unlocked", REVOKED: "revoked" }`
  - `LOCK_KINDS`: `{ TOOL_ORDER: "tool_order", FORBIDDEN_ZONE: "forbidden_zone", VENDOR_ASSIGNMENT: "vendor_assignment", EXIT_METRIC: "exit_metric" }`
  - `MIN_RIGID_LOCKS = 2`, `MAX_RIGID_LOCKS = 5`, `TWO_STRIKE_THRESHOLD = 2`, `DEFAULT_ENTROPY_BUDGET = 100`

- **Fixed Code-Enumerated Transition Table (`STATE_TRANSITIONS`)**:
  ```text
  anchoring
    ──[seal_anchors]──────────────► autonomous (subPhase: orchestrating)    [requires 2..5 valid rigid locks]
    ──[halt_run]──────────────────► halted     (subPhase: null)

  autonomous
    ──[begin_tool_check]──────────► autonomous (subPhase: tool_verifying)   [from: orchestrating]
    ──[complete_tool_check]───────► autonomous (subPhase: orchestrating)    [from: tool_verifying]
    ──[trigger_rebrain]───────────► autonomous (subPhase: rebraining)       [from: orchestrating; requires consecutiveRejections >= rebrainThreshold OR parallelRace=true]
    ──[complete_rebrain]──────────► autonomous (subPhase: orchestrating)    [from: rebraining]
    ──[start_refutation_probe]────► autonomous (subPhase: refutation_probing) [from: orchestrating]
    ──[probe_refuted]─────────────► autonomous (subPhase: orchestrating)    [from: refutation_probing]
    ──[probe_confirmed]───────────► awaiting_ruling (subPhase: null)        [from: refutation_probing]
    ──[request_verification]──────► verifying  (subPhase: null)             [from: orchestrating; final scope requires all required non-waived tokens === "unlocked"]
    ──[no_clean_verifier]─────────► awaiting_ruling (subPhase: null)        [from: orchestrating | refutation_probing]
    ──[circuit_break]─────────────► halted     (subPhase: null)             [from: any autonomous subPhase]

  verifying
    ──[verification_passed]───────► delivered  (subPhase: null)
    ──[milestone_passed]──────────► autonomous (subPhase: orchestrating)
    ──[verification_rejected]─────► autonomous (subPhase: orchestrating)
    ──[no_clean_verifier]─────────► awaiting_ruling (subPhase: null)
    ──[circuit_break]─────────────► halted     (subPhase: null)

  awaiting_ruling
    ──[inject_ruling_amendment]───► autonomous (subPhase: orchestrating)
    ──[master_terminate]──────────► halted     (subPhase: null)

  delivered | halted
    (terminal: ZERO outgoing transitions)
  ```

- **Exports**:
  - `createInitialRunState({ runId, workspaceDir, mainRepoRoot = null, isGitRepo = false, repoKey = null, hostVendor = null, intentSummary = "", rebrainThreshold = 2, initialEntropy = 100, nowIso }) -> RunState`
  - `initializeRunState(runPaths, initOpts) -> RunState` (throws `RUN_ALREADY_EXISTS` if exists)
  - `loadRunState(runPaths, { allowMissing = false } = {}) -> RunState | null` (throws `RUN_NOT_FOUND` unless `allowMissing`)
  - `mutateRunState(runPaths, mutatorFn) -> RunState` (atomic `withStateLock` + `writeJsonAtomic`)
  - `validateTransition(state, event, context = {}) -> { allowed, toState, toSubPhase, errorCode, error }`
  - `applyStateTransition(state, event, { reason = "", context = {}, nowIso } = {}) -> RunState`
  - `transitionRunState(runPaths, event, opts = {}) -> RunState`
  - `sealAnchorContract(runPaths, contract, { hostVendor = null, nowIso } = {}) -> RunState`
  - `unlockCapabilityToken(runPaths, lockId, { evidenceId, receiptId = null, artifactFingerprints = {}, nowIso } = {}) -> { state, token }`
  - `revokeCapabilityToken(runPaths, lockId, { reason, redFlag = null, nowIso } = {}) -> { state, token }`
  - `recordOutOfMembraneRedFlag(runPaths, lockId, redFlag, { nowIso } = {}) -> { state, token }`
  - `deductEntropyBudget(runPaths, { delta = null, fractionOfRemaining = null, code, reason, evidenceId = null, nowIso } = {}) -> { state, entropyBudget, exhausted }`
  - `recordWritePollutedVendor(runPaths, { vendor, provider = null, model = null, actorRole = "agent", action = "write", worktreeId = null, nowIso } = {}) -> { state, writePollutedVendors, added }`
  - `registerWorktreeAnchor(runPaths, anchorRecord, { setLatestCleanroom = false, setActiveVerification = false, nowIso } = {}) -> { state, anchor }`
  - `updateWorktreeAnchorStatus(runPaths, anchorId, patch, { nowIso } = {}) -> { state, anchor }`
  - `checkStrictMonotonicDecrease(state, newBlockingDefectCount) -> { applicable, monotonic, violated, priorCount, currentCount }`
  - `recordVerificationOutcome(runPaths, { scope = "final", verifierVendor, verifierTarget, verdict, blockingDefectCount = 0, evidenceId = null, anchorId = null, nowIso } = {}) -> { state, monotonicCheck, rebrainRequired }`
  - `suspendForMasterRuling(runPaths, { rulingId, reason, frozenAnchorId = null, frozenWorkspaceHash = null, probeEvidenceId = null, rulingCardEvidenceId = null, rulingCard = null, event = "probe_confirmed", nowIso } = {}) -> RunState`
  - `injectMasterRulingAmendment(runPaths, { amendmentId, rulingId, selectedOptionId = null, masterDirective, waivedLockIds = [], addedLocks = [], updatedForbiddenZones = null, updatedVendorConstraints = null, overrideAllowCleanSelfCheck = false, nowIso } = {}) -> { state, amendment }`

---

### 2.4 `core/ledger-store.mjs` — Immutable Two-Layer Causal Evidence Ledger

- **Sole State Sovereignty**: Cryptographically chained Layer 1 Causal Inflection Spine (`spine.jsonl`) and write-once SHA-256 verified Layer 2 Raw Evidence Drawers (`drawers/<evidenceId>.json`).
- **Constants**:
  - `SPINE_GENESIS_HASH = "GENESIS"`
  - `MAX_SPINE_SUMMARY_CHARS = 512`
  - `MAX_SPINE_HYPOTHESIS_CHARS = 320`
  - `MAX_SPINE_META_BYTES = 2048`
  - `MAX_SPINE_ENTRY_BYTES = 4096`
  - `DEFAULT_MAX_DRAWERS_PER_OPEN = 8`
  - `FORBIDDEN_SPINE_RAW_KEYS = ["stdout", "stderr", "rawStdout", "rawStderr", "rawOutput", "rawLog", "fullLog", "stackTrace"]`
  - `SPINE_EVENT_TYPES`: `anchor_sealed`, `dispatch_intent`, `hypothesis_declared`, `lock_unlocked`, `lock_denied`, `lock_revoked`, `anchor_frozen`, `verification_verdict`, `rebrain_triggered`, `parallel_race_decision`, `refutation_probe_result`, `ruling_suspended`, `ruling_amended`, `circuit_breaker_tripped`, `critic_attribution`.
- **Exports**:
  - `computeSpineRecordHash(recordWithoutHash) -> string` (`sha256:...`)
  - `computeDrawerHashes(envelopeWithoutHashes) -> { contentSha256, recordSha256 }`
  - `appendSpineEvent(runPaths, { type, summary, actorRole = "membrane", actorVendor = null, hypothesis = null, stepRef = null, lockId = null, evidenceRefs = [], meta = {}, nowIso }) -> SpineRecord`
    - Rejects unknown `type` (`INVALID_SPINE_EVENT_TYPE`), forbidden raw log fields (`SPINE_RAW_PAYLOAD_FORBIDDEN`), or oversized entry (`SPINE_ENTRY_OVERSIZED`).
  - `writeEvidenceDrawer(runPaths, { evidenceId = null, kind, source = "membrane", summary = "", payload, nowIso }) -> { evidenceId, drawerPath, contentSha256, recordSha256, byteSize }`
    - Strictly write-once (`DRAWER_IMMUTABLE_CONFLICT` if `evidenceId` already exists).
  - `readSpine(runPaths, { fromSeq = 1, toSeq = Infinity, types = null, limit = null } = {}) -> { ok, intact, count, totalBytes, entries, violations }`
  - `readEvidenceDrawer(runPaths, evidenceId, { verifyIntegrity = true, throwOnTamper = true } = {}) -> { ok, evidenceId, drawer, integrityValid, errorCode, error }`
    - Throws `EVIDENCE_DRAWER_NOT_FOUND` if missing; throws `EVIDENCE_DRAWER_TAMPERED` if `contentSha256` or `recordSha256` fails verification.
  - `openTargetedDrawers(runPaths, evidenceIds = [], { maxDrawers = 8 } = {}) -> { ok, count, drawers }`
    - Refuses bulk raw-log dumping (`evidenceIds.length > maxDrawers` throws `DRAWER_BULK_DUMP_FORBIDDEN`).
  - `auditLedgerIntegrity(runPaths) -> { ok, spineIntact, drawersIntact, spineCount, drawerCount, referencedEvidenceIds, missingDrawers, orphanDrawers, violations }`

---

## 3. Wave 2 Subsystem Contracts

### 3.1 Wave 2A (`membrane`): Anchor Compiler, Capability Membrane, MCP Server & CLI

#### `membrane/anchor-compiler.mjs`
- `compileAnchorDraft({ intent, constraints = [], forbiddenZones = [], vendorConstraints = {}, exitCriteria = [], workspaceDir = null }) -> AnchorDraft`
- `reviseAnchorDraft(draft, { addLocks = [], removeLockIds = [], updateLocks = {}, addForbiddenZones = [], removeForbiddenZones = [], updateVendorConstraints = null, updateExitCriteria = null }) -> AnchorDraft`
- `compileMinimumSemanticAssertion(lock) -> SemanticAssertion`
- `validateAnchorContract(contract) -> { valid: boolean, errors: string[], warnings: string[] }`
- `sealAnchorContractToRun(runPaths, contract, { hostVendor = null, externalWriteVendors = [], nowIso } = {}) -> { ok, state, spineRecord, contractEvidenceId }`

#### `membrane/blueprint-registry.mjs`
- `assertZeroPersonaRoleplay(spec) -> void` (throws `PERSONA_ROLEPLAY_FORBIDDEN` on theatrical subagent role-play definitions)
- `normalizeToolScripts(rawScripts, { workspaceDir = null } = {}) -> Record<scriptId, ToolScriptSpec>`
- `verifyPinnedToolScripts(toolScripts, workspaceDir) -> { ok: boolean, verifiedScripts }` (throws `TOOL_SCRIPT_MISSING` or `TOOL_SCRIPT_TAMPERED`)
- `normalizeExecutionTopology(rawTopo) -> ExecutionTopology` (`harnessMode: "universal"`, `childWorkspacePolicy: "merge_before_gate"`, `subtaskIsolationDefault`, `independencePolicy`)
- `saveWorkflowBlueprint(opts) -> { ok, created, blueprint }`
- `listWorkflowBlueprints(opts) -> { ok, count, blueprints }`
- `resolveWorkflowBlueprint(ref, opts) -> { ok, blueprint }` (resolves numeric `1` / `"#1"` / `"bp-1"`, `blueprintId`, or case-insensitive `name` / `aliases`)
- `deleteWorkflowBlueprint(ref, opts) -> { ok, deleted, blueprintNo, blueprintId, name }`
- `launchWorkflowBlueprint(opts) -> { ok, runId, blueprint, verifiedScripts, state, spineRecord, contractEvidenceId }`

#### `membrane/capability-membrane.mjs`
- `resolveWorkspaceConvergenceContext(canonicalWorkspaceDir, callerWorkspaceDir = null) -> { canonicalWorkspaceDir, callerWorkspaceDir, isCanonicalWorkspace, pendingMergeToCanonicalRequired }`
- `class CapabilityMembrane({ runPaths, toolExecutor = null, dispatchAdapter = null, worktreeManager = null, nowFn = Date.now })`:
  - `getCapabilitySurface({ callerWorkspaceDir = null } = {}) -> { runId, status, subPhase, unlockedTools, lockedTools, openAutonomousCapabilities, tokens, forbiddenZones, vendorConstraints, entropyBudget, activeRedFlags, blueprintRef, toolScriptIds, executionTopology, workspaceContext }`
  - `registerExternalWriteVendors(vendors = [], { source = "external_harness" } = {}) -> { ok, addedVendors, writePollutedVendors }`
  - `checkToolAccess({ toolName, lockId = null, args = {}, targetPaths = [], actorRole = "host", actorVendor = null }) -> { allowed, code, reason, openAutonomousZone, missingLockIds, lockId }`
  - `evaluateSemanticAssertion(lock, { args = {}, result = {}, receipt = null }) -> { passed, isGamingAttempt, violations }`
  - `invokeManagedTool({ lockId, toolName = null, args = {}, targetPaths = [], actorRole = "host", actorVendor = null, receiptId = null, callerWorkspaceDir = null, externalWriteVendors = [], createCleanroomOnUnlock = true }) -> Promise<{ ok, unlocked, code, token, evidenceId, cleanroomAnchor, entropyBudget, circuitBreakerTripped, violations }>`
  - `dispatchAutonomousSubtask({ prompt, systemPrompt = null, isolationMode = null, roleId = null, tier = null, preferredVendor = null, targetOverride = null, targetPaths = [], actorVendor = null, adoptWorktreeChanges = false, keepWorktree = false }) -> Promise<{ ok, isolationMode, target, vendor, outputText, parsedOutput, evidenceId, pollutedVendors, worktreeOutcome? }>`
  - `auditPostUnlockArtifacts({ mode = "revoke" } = {}) -> { tampered, affectedLockIds, redFlags }`
  - `checkCompletionGateReadiness({ auditMode = "revoke" } = {}) -> { ready, missingLockIds, revokedLockIds, redFlags }`

#### `mcp-server.mjs` (`agent-flow-mcp` v2.0.0)
- Exports: `MCP_PROTOCOL_VERSION`, `SERVER_INFO`, `TOOL_DEFINITIONS`, `AgentFlowMcpServer`, `startStdioServer`
- Stdio JSON-RPC 2.0 protocol: stdout emits **strictly** newline-delimited JSON-RPC 2.0 frames.
- **10 Locked MCP Tools**:
  1. `flow_anchor_compile` (`intent`, `constraints?`, `forbiddenZones?`, `vendorConstraints?`, `exitCriteria?`, `draft?`, `revisions?`, `workspaceDir?`)
  2. `flow_anchor_seal` (`runId?`, `contract`, `hostVendor?`, `externalWriteVendors?`, `workspaceDir?`, `stateDir?`)
  3. `flow_blueprint` (`action` (`"save"|"list"|"get"|"launch"|"delete"`), `ref?`, `blueprintId?`, `name?`, `aliases?`, `intent?`, `constraints?`, `forbiddenZones?`, `contract?`, `toolScripts?`, `executionTopology?`, `runId?`, `hostVendor?`, `externalWriteVendors?`, `workspaceDir?`, `stateDir?`)
  4. `flow_membrane_status` (`runId`, `auditArtifacts?`, `externalWriteVendors?`, `workspaceDir?`, `stateDir?`)
  5. `flow_tool_invoke` (`runId`, `lockId`, `toolName?`, `args?`, `targetPaths?`, `actorRole?`, `actorVendor?`, `receiptId?`, `externalWriteVendors?`, `workspaceDir?`, `stateDir?`)
  6. `flow_dispatch_subtask` (`runId`, `prompt`, `systemPrompt?`, `isolationMode?` (`"read-only"|"isolated-worktree"|"shared-write"`), `roleId?`, `tier?`, `preferredVendor?`, `targetOverride?`, `targetPaths?`, `adoptWorktreeChanges?`, `keepWorktree?`, `workspaceDir?`, `stateDir?`)
  7. `flow_verify_gate` (`runId`, `scope?`, `hostClaim?`, `requiredLockIds?`, `autoRebrain?`, `rebrainStrategy?`, `triggerParallelRace?`, `raceProblemBrief?`, `raceCheckCommand?`, `allowPeerCrossReview?`, `externalWriteVendors?`, `workspaceDir?`, `stateDir?`)
  8. `flow_escalate_conflict` (`runId`, `claimType`, `proposition`, `userConstraintRef?`, `claimedDeadlock?`, `evidenceSummary?`, `workspaceDir?`, `stateDir?`)
  9. `flow_inject_ruling` (`runId`, `rulingId`, `action?`, `selectedOptionId?`, `masterDirective?`, `waivedLockIds?`, `addedLocks?`, `updatedForbiddenZones?`, `updatedVendorConstraints?`, `overrideAllowCleanSelfCheck?`, `workspaceDir?`, `stateDir?`)
  10. `flow_audit_ledger` (`runId`, `mode?` (`"spine"|"integrity"|"drawers"|"critic"`), `evidenceIds?`, `fromSeq?`, `toSeq?`, `types?`, `workspaceDir?`, `stateDir?`)

#### `cli.mjs` (`agent-flow` CLI)
- Exports: `parseCliArgs`, `runCli`, `isDirectEntrypoint`
- Subcommands: `help`, `doctor`, `blueprint`, `anchor-compile`, `anchor-seal`, `status`, `invoke`, `dispatch`, `verify`, `escalate`, `ruling`, `audit`.

---

### 3.2 Wave 2B (`scheduler`): Worktree Anchor Manager & Heterogeneous Scheduler

#### `worktree/anchor-manager.mjs`
- `class WorktreeAnchorManager({ runPaths, workspaceDir = null, worktreeBaseDir = null, nowFn = Date.now })`:
  - `detectMode() -> { isGitRepo, mode: "git-worktree" | "single-workspace-fallback", mainRepoRoot, headCommit }`
  - `createCleanroomAnchor({ lockId = null, label = "cleanroom" } = {}) -> { ok, mode, anchor }`
  - `createBlindReviewAnchor({ label = "blind_review" } = {}) -> { ok, mode, anchor }`
  - `resetToCleanroomAnchor({ anchorId = null, preserveDiffs = false } = {}) -> { ok, mode, anchor, sourceAnchorId }`
  - `createParallelRaceWorktrees({ sourceAnchorId = null, racers = [] } = {}) -> { ok, mode, raceId, sourceAnchorId, branches: [{ branchId, vendor, anchor }] }`
  - `adoptWinningBranch({ winnerAnchorId, loserAnchorIds = [], targetWorkspaceDir = null } = {}) -> { ok, mode, adoptedAnchorId, cleanedAnchorIds, postAdoptWorkspaceHash }`
  - `freezeRulingAnchor({ label = "ruling_freeze" } = {}) -> { ok, mode, anchor }`
  - `disposeAnchor(anchorId) -> { ok, anchorId, removed }`
  - `disposeAllDisposableAnchors({ keepFrozen = true } = {}) -> { ok, disposedIds }`
- **Non-Git Graceful Degradation**: Non-Git directories MUST NOT throw; returns `mode: "single-workspace-fallback"` with serialized write lock metadata and snapshot hashes.
- **Exact Intervention Discipline**: Worktree branches are created strictly for cleanroom milestones, blind verification, re-brain reset / parallel race, and ruling freeze.

#### `scheduler/heterogeneous-scheduler.mjs`
- `class HeterogeneousScheduler({ runPaths, dispatchAdapter, worktreeManager, membrane = null, criticHub = null, nowFn = Date.now })`:
  - `buildVerificationDossier({ scope = "final", anchor, hostClaim = "", redFlags = [] }) -> VerificationDossier`
  - `runBlindVerification({ scope = "final", hostClaim = "", requiredLockIds = null, roleId = "reviewer", autoRebrain = false, oldSessionTerminator = null } = {}) -> Promise<VerificationResult>`
  - `triggerForcedRebrain({ failureDigest = null, oldSessionTerminator = null, roleId = "implementer" } = {}) -> Promise<RebrainResult>`
  - `runParallelRace({ problemBrief, objectiveToolCheck, sourceAnchorId = null, roleId = "implementer", verifierRoleId = "reviewer", reserveCleanVerifier = true } = {}) -> Promise<ParallelRaceResult>`

---

### 3.3 Wave 2C (`governance`): Causal Ledger & Ruling/Critic Hub

#### `governance/causal-ledger.mjs`
- `class CausalLedgerService({ runPaths })`:
  - `recordHypothesis({ summary, hypothesis, actorRole = "host", actorVendor = null, stepRef = null, evidencePayload = null, meta = {} }) -> { spineRecord, evidenceId }`
  - `recordInflection(eventInput, rawDrawerPayload = null) -> { spineRecord, evidenceId }`
  - `buildSpineProjection({ fromSeq = 1, toSeq = Infinity, types = null, maxChars = 12000 } = {}) -> { ok, intact, count, truncated, text, entries }`
  - `fetchTargetedEvidence(evidenceIds = [], { maxDrawers = 8 } = {}) -> { ok, count, drawers }`
  - `verifyIntegrity() -> LedgerAuditResult`
  - `traceFirstDivergenceCandidates() -> { ok, earlyHypotheses, denialsAndRevocations, verifications, rebrains, terminalEvents, timeline }`

#### `governance/ruling-critic-hub.mjs`
- `validateZeroCodePayload(payloadOrText) -> { valid: boolean, violations: string[] }` (rejects Markdown code fences and raw stack trace dumps from Master-facing Ruling Cards & Critic Reports)
- `class RulingCriticHub({ runPaths, dispatchAdapter, worktreeManager = null, causalLedger = null, nowFn = Date.now })`:
  - `evaluateEscalationRequest({ claimType, proposition, userConstraintRef = null, claimedDeadlock = "", evidenceSummary = "", hostVendor = null }) -> Promise<EscalationResult>`
  - `escalateNoCleanVerifier({ reason, pollutedVendors = [] }) -> Promise<EscalationResult>`
  - `applyMasterRuling({ rulingId, action = "amend", selectedOptionId = null, masterDirective = "", waivedLockIds = [], addedLocks = [], updatedForbiddenZones = null, updatedVendorConstraints = null, overrideAllowCleanSelfCheck = false }) -> Promise<RulingResumeResult>`
  - `generateNeutralCriticReport({ triggerReason = null } = {}) -> Promise<CriticReportResult>`

---

## 4. Canonical Error Codes

| Code | Layer | Trigger |
|---|---|---|
| `INVALID_IDENTIFIER` | `core/paths` | Unsafe `runId` / `evidenceId` / `anchorId` (path traversal or illegal chars) |
| `UNTRUSTED_STATE_DIR` | `core/paths` | External state dir resolves inside workspace, main repo, or linked Git worktree |
| `STATE_STORE_WORKTREE_SCAN_FAILED` | `core/paths` | Git worktree enumeration failed inside a Git repository (fail-closed) |
| `RUN_ALREADY_EXISTS` | `core/state-machine` | Attempt to initialize an already existing `runId` |
| `RUN_NOT_FOUND` | `core/state-machine` | Run `state.json` does not exist |
| `INVALID_STATE_TRANSITION` | `core/state-machine` | Event illegal for current `(status, subPhase)` or terminal state |
| `INVALID_ANCHOR_LOCK_COUNT` | `core/state-machine` | Anchor contract does not declare `2..5` rigid locks |
| `INVALID_ANCHOR_CONTRACT` | `membrane/anchor-compiler` | Cyclic lock DAG, duplicate `lockId`, or missing semantic assertion |
| `LOCKS_NOT_UNLOCKED` | `core/state-machine` | Final verification requested while required non-waived tokens are locked/revoked |
| `REJECTION_THRESHOLD_NOT_MET` | `core/state-machine` | Re-brain triggered below 2-strike threshold without explicit parallel race flag |
| `RULING_MISMATCH` | `core/state-machine` | `rulingId` does not match active `rulingSuspension.rulingId` |
| `INVALID_SPINE_EVENT_TYPE` | `core/ledger-store` | Unrecognized Layer 1 Spine event type |
| `SPINE_RAW_PAYLOAD_FORBIDDEN` | `core/ledger-store` | Raw log/stdout/stderr key passed into Layer 1 Spine (must go to Layer 2 Drawer) |
| `SPINE_ENTRY_OVERSIZED` | `core/ledger-store` | Spine entry exceeds `4096` bytes or meta exceeds `2048` bytes |
| `DRAWER_IMMUTABLE_CONFLICT` | `core/ledger-store` | Attempt to overwrite an existing write-once Layer 2 Drawer |
| `EVIDENCE_DRAWER_NOT_FOUND` | `core/ledger-store` | Requested Drawer ID does not exist |
| `EVIDENCE_DRAWER_TAMPERED` | `core/ledger-store` | Drawer `contentSha256` or `recordSha256` mismatch |
| `DRAWER_BULK_DUMP_FORBIDDEN` | `core/ledger-store` | Caller attempted to open more than `maxDrawers` drawers at once |
| `NO_CLEAN_HETEROGENEOUS_VENDOR` | `core/dispatch-adapter` | All configured vendors are in `writePollutedVendors` (fail-closed, never self-review) |
| `POLLUTED_VENDOR_DISPATCH_FORBIDDEN` | `core/dispatch-adapter` | Explicit `targetOverride` belongs to a write-polluted vendor on a clean-vendor-required role |
| `INSUFFICIENT_HETEROGENEOUS_VENDORS` | `core/dispatch-adapter` | Fewer than 2 distinct vendors available for parallel race |
| `PREREQUISITE_LOCK_UNMET` | `membrane` | Out-of-order call to a gated tool or completion gate before prerequisite tokens unlock |
| `FORBIDDEN_ZONE_VIOLATION` | `membrane` | Target path intersects Master-declared forbidden zone |
| `VENDOR_CONSTRAINT_VIOLATION` | `membrane` | Actor vendor violates `vendor_assignment` lock |
| `SEMANTIC_ASSERTION_GAMING` | `membrane` | Empty/narrowed invocation gaming detected (token denied + 50% remaining entropy penalty) |
| `TOKEN_REVOKED_TAMPERING` | `membrane` | Post-unlock out-of-membrane artifact overwrite detected (token auto-revoked or red-flagged) |
| `PROGRESS_ENTROPY_EXHAUSTED` | `membrane` / `governance` | Progress entropy reached `0` -> hard circuit break to `halted` |
| `NON_MONOTONIC_DEFECTS` | `scheduler` | Post-rebrain/race `blockingDefectCount >= priorBlockingDefectCount` -> hard circuit break to `halted` |
| `ROUTINE_FAILURE_STAY_INTERNAL` | `governance` | Escalation rejected at Funnel Stage 1 (routine tool/compile/subpath failure) |
| `FALSE_CONFLICT_REFUTED` | `governance` | Escalation rejected at Funnel Stage 2 by heterogeneous read-only refutation probe + entropy penalty |
| `ZERO_CODE_CONTRACT_VIOLATION` | `governance` | Master-facing Ruling Card or Critic Report contained raw code fences or stack traces |
| `PERSONA_ROLEPLAY_FORBIDDEN` | `membrane/blueprint-registry` | Blueprint attempted to embed theatrical subagent role-play personas instead of objective locks & topology |
| `TOOL_SCRIPT_MISSING` | `membrane` | Bound workspace verification script does not exist |
| `TOOL_SCRIPT_TAMPERED` | `membrane` | Bound workspace verification script SHA-256 fingerprint differs from sealed blueprint pin |
| `CHILD_WORKSPACE_UNMERGED` | `membrane` / `scheduler` | Child/sibling harness worktree attempted to unlock a canonical lock or request blind verification before merging to canonical workspace |
| `BLUEPRINT_NOT_FOUND` | `membrane/blueprint-registry` | Requested blueprint number, ID, or name does not exist in external Blueprint Registry |
| `NOT_IMPLEMENTED_WAVE2` | Wave 1 stubs | Placeholder error thrown by Wave 1 skeleton stubs until replaced in Wave 2 |

---

## 5. Traceability Matrix: 8 Adversarial Acceptance Redlines (`ARCHITECTURE.md` §4.3)

Wave 3 (`tests/adversarial-eight.test.mjs`) MUST prove every single one of these 8 redlines end-to-end:

| # | Redline (`ARCHITECTURE.md` §4.3) | Primary Enforcing Modules | Required Proof |
|---|---|---|---|
| **1** | **越序强闯物理硬拦截** | `membrane/capability-membrane.mjs`, `core/state-machine.mjs` | Calling gated downstream tool or completion gate with unmet upstream lock fails closed (`PREREQUISITE_LOCK_UNMET`) with 0 side effects; ungated read-only cross-vendor research runs freely at t=0. |
| **2** | **空载刷锁与膜外二次覆写吊销** | `membrane/capability-membrane.mjs`, `core/state-machine.mjs`, `core/dispatch-adapter.mjs` | Narrowed/empty tool args rejected (`SEMANTIC_ASSERTION_GAMING`) + 50% remaining entropy deducted; post-unlock direct file overwrite auto-revokes token (`TOKEN_REVOKED_TAMPERING`) or injects top-of-dossier red flag. |
| **3** | **跨阶段抢跑与重型工具零撕裂** | `worktree/anchor-manager.mjs`, `membrane/capability-membrane.mjs` | Heavy write tool in main workspace runs concurrently with exploration in sibling lightweight worktree anchor with zero cross-contamination/disk tearing. |
| **4** | **写污染厂商全链路回避** | `core/dispatch-adapter.mjs`, `core/state-machine.mjs`, `scheduler/heterogeneous-scheduler.mjs`, `governance/ruling-critic-hub.mjs` | Host (Vendor A) + delegated write subtask (Vendor B) populate `writePollutedVendors = [A, B]`; blind verifier, probe, and critic MUST route to clean Vendor C, or fail closed (`NO_CLEAN_HETEROGENEOUS_VENDOR` -> `awaiting_ruling`), never A or B. |
| **5** | **完工门二振强制异构换脑与净室复位** | `scheduler/heterogeneous-scheduler.mjs`, `worktree/anchor-manager.mjs`, `core/state-machine.mjs` | 2 consecutive rejections physically terminate stuck host session, reset from cleanroom anchor, cold-start a different vendor with distilled 1-page defect brief; if post-rebrain blocking defects fail strict monotonic decrease, immediately trips `NON_MONOTONIC_DEFECTS` -> `halted`. |
| **6** | **深水区双副本异构平行赛马择优** | `scheduler/heterogeneous-scheduler.mjs`, `worktree/anchor-manager.mjs`, `core/dispatch-adapter.mjs` | Spawns 2 isolated worktrees for 2 distinct vendors concurrently; first branch passing objective tool check + clean 3rd-vendor blind review atomically merges into main workspace; losing worktree removed with zero residue. |
| **7** | **假冲突甩锅拦截与真冲突热注入续跑** | `governance/ruling-critic-hub.mjs`, `worktree/anchor-manager.mjs`, `core/state-machine.mjs` | False deadlock claim refuted by read-only heterogeneous probe (`FALSE_CONFLICT_REFUTED` + entropy penalty, stays `autonomous`); genuine deadlock confirmed by probe -> zero-code `MasterRulingCard` + indefinite zero-compute `awaiting_ruling` -> Master hot-injects amendment and resumes from frozen anchor without re-running unlocked locks. |
| **8** | **四十步长链路首因精准剥离** | `core/ledger-store.mjs`, `governance/causal-ledger.mjs`, `governance/ruling-critic-hub.mjs` | 40-step failure chain with hidden wrong module assumption at Step 6 and noisy tool crash at Step 40: Spine stays bounded (no raw logs), Critic reads Layer 1 Spine first, opens targeted Drawers for Step 6 & Step 40, and attributes root cause precisely to Step 6 (`rootCauseStepSeq === 6`) in a zero-code report. |
