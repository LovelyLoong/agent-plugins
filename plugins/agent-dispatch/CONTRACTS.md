# Agent Workflow v2 & Standalone Unity Pool MCP — Locked Phase 1 Contracts

This document is the single source of truth for **Contract Lock** between `plugins/agent-dispatch/` (Workflow Core + Host/DocSync Adapters + Dispatcher) and `plugins/unity-pool/` (Standalone Unity Parallel Pool MCP Server).

> **Boundary Invariant**: `plugins/agent-dispatch/core/*` and `plugins/agent-dispatch/schemas/*` MUST contain **zero** references to engine-specific or provider-specific identifiers (`Unity`, `unicli`, `codex`, `claude`, `gemini`, `antigravity`, `T3`, or `providerInstanceId`). `plugins/unity-pool/**` MUST contain **zero** imports or references to `agent-wf`, `agent-dispatch`, `docs/wiki`, or `AGENTS.md`. Production code in both packages communicates solely through `ws-hash/v1` and `AttestationReceipt v1.0.0`.

---

## 1. Versioned JSON Schemas (`v1.0.0`, Draft 2020-12)

All runtime payloads emitted by Core, Runners, and Profile configs MUST pass `tools/agent-wf/schemas/schema-validator.mjs` (`validateAgainstSchema` / `validateByName`) with **0 errors**:

| Schema File | Canonical Name | Purpose |
|---|---|---|
| `tools/agent-wf/schemas/role-spec.schema.json` | `role-spec` | YAML frontmatter for hot-editable `.agents/roles/*.md` |
| `tools/agent-wf/schemas/dispatch-action.schema.json` | `dispatch-action` | Non-blocking outbox payload yielded from Core -> HostAdapter (`provider` neutral; `provider -> providerInstanceId` mapping ONLY in `adapters/hosts/t3-mcp.mjs`) |
| `tools/agent-wf/schemas/attestation-receipt.schema.json` | `attestation-receipt` | External execution proof written by `attest-run` or `unity-pool-mcp` (includes `workspaceSnapshot.hashPolicyDigest`, `correlation.challengeId`, `outcome.{metrics,semantic}`, `integrity.{storeId,recordSha256,prevRecordSha256}`) |
| `tools/agent-wf/schemas/gate-verdict.schema.json` | `gate-verdict` | Policy admission decision separating `policyValid` (`decision: "allow"\|"deny"`) from `reviewOutcome` (`PASS\|FAIL\|BLOCKED\|null`) |
| `tools/agent-wf/schemas/verification-matrix.schema.json` | `verification-matrix` | Path-glob floor rules + immutable `recipeCatalog` (`cli-recipe`, `driver-operation`, `composite-all` — NO bypassable `commandRegex`/`argvPrefix`) |

Canonical CLI paths:
- Workflow Core CLI: `node tools/agent-wf/core/cli.mjs <cmd>`
- Generic Attestation Runner: `node tools/agent-wf/core/attest-run.mjs --recipe <checkId> --challenge <chg>`

---

## 2. Fixed Code-Enumerated Transition Table & Atomic Outbox

Phase 1 uses a **fixed 6-state transition table** persisted under `withStateLock` + atomic temp-rename (no JSON workflow DSL; Proto A `wf.parallel` deferred to Phase 1.5).

### States & Legal Transitions

```text
implementing
  ──[plan-dispatch]──► dispatch_pending     (atomic outbox intent written BEFORE host call;
                                             clears stale reviewedCodeHash & lastVerdict!)
dispatch_pending
  ──[confirm-dispatch]─► awaiting_review    (idempotent by actionId; replay NEVER increments round)
  ──[verify-output]───► (implicit confirm ONLY if caller supplies matching --token and valid report/actionId)

awaiting_review
  ──[verify-output, policyValid=false]──► awaiting_review     (REJECT IN-PLACE; does NOT burn round!)
  ──[verify-output, policyValid=true, PASS]──► verified       (stamps reviewedCodeHash, reviewedSpecHash)
  ──[verify-output, policyValid=true, FAIL]──► changes_requested
  ──[verify-output, policyValid=true, BLOCKED*]──► blocked

changes_requested | blocked
  ──[plan-dispatch]──► dispatch_pending     (requires round < maxAutoRounds OR --user-continue)

verified
  ──[record-docsync, policyValid=true]──► phase_end_pending   (or directly verified -> ready on noop)
phase_end_pending | verified
  ──[check-ready, policyValid=true]────► ready
```

### Mandatory State-Machine Invariants
1. **Atomic Outbox Before Dispatch**: `plan-dispatch` writes `{ actionId, attemptId, round, outboxState: "dispatch_pending", resumeToken, resolvedTarget, promptDigest, policyDigest, challenges, preDispatchCodeHash, preDispatchWorktreeHash, preDispatchSpecHash }` atomically inside `withStateLock` BEFORE any HostAdapter call.
2. **Explicit Confirmation & Outbox Preservation**:
   - `confirm-dispatch` MUST require explicit `--action <actionId>` (return error if omitted; never silently confirm the current action).
   - `verify-output` MUST validate `token`, `actionId`, `attemptId`, `round`, and report schema BEFORE transitioning `dispatch_pending -> awaiting_review`. If binding validation fails while in `dispatch_pending`, `state.status` MUST remain `dispatch_pending` with the pending outbox replay intact.
3. **Stale-PASS Prevention**: Opening a new round (`plan-dispatch`) ALWAYS clears `reviewedCodeHash = null`, `reviewedSpecHash = null`, and `lastVerdict = null`.
4. **Policy Admission vs Review Outcome**: `verify-output` emits `GateVerdict` with `policyValid` (`decision === "allow"`) separate from `reviewOutcome` (`PASS | FAIL | BLOCKED*`). Any policy violation (`SPEC_TAMPERED`, `READ_ONLY_VIOLATION`, `UNTRUSTED_RECEIPT`, `RECEIPT_DRIVER_NOT_ALLOWED`, `INVALID_BLOCKING_VERDICT`, `MISSING_ROUND_OR_ATTEMPT`, etc.) returns `decision: "deny"`, keeps the current status, and does **not** burn round budget.
5. **Driver Allowlist Enforcement**: For `driver-operation` recipes declaring `allowedDrivers` / `deniedDrivers`, Core Gate validates `receipt.executor.driverId` and denies with `RECEIPT_DRIVER_NOT_ALLOWED` if disallowed (e.g., blocking `mock` receipts on production profiles).
6. **Mandatory Round/Attempt Binding**: Review reports MUST provide `round` (or `attemptId`) matching the active attempt — omitting both MUST fail with `MISSING_ROUND_OR_ATTEMPT` (never silently skipped!).
7. **Read-Only Gates Never Mutate Repo or `state.json`**:
   - `plan-dispatch`, `verify-output`, `record-docsync`, and `check-ready` NEVER run `git checkout --` or `fs.rmSync` on project files (declared harmless engine side-effects are ignored in-memory via `hashPolicy`).
   - **`check-ready` is strictly read-only**: it performs ZERO disk writes to `state.json` or repository files.
8. **`check-ready` Preconditions**: Requires `status === "verified" || status === "phase_end_pending"` (or L0 non-review tasks not in `dispatch_pending`/`awaiting_review`/`changes_requested`/`blocked`; otherwise `STALE_VERDICT_CONTAMINATION`), non-null matching `reviewedSpecHash === currentSpecHash` (`SPEC_TAMPERED`), non-null matching `reviewedCodeHash === currentCodeHash` (`UNVERIFIED_CHANGES`), and `DocSyncAdapter.validate()` passing with 0 violations.

---

## 3. Canonical Workspace Hash v1 (`ws-hash/v1`) & `hashPolicyDigest`

Both `tools/agent-wf/core/workspace-hash.mjs` and `tools/unity-pool-mcp/broker/workspace-hash.mjs` MUST implement this exact specification and pass ALL vectors in `tools/agent-wf/golden/ws-hash-v1.vectors.json`:

### 3.1 `canonicalizeHashPolicy(policy)` & `hashPolicyDigest`
```js
function normRel(p) {
  return String(p).replace(/\\/g, "/").replace(/^\.\//, "");
}
function canonicalizeHashPolicy(policy = {}) {
  const dedupSort = (arr) =>
    [...new Set((Array.isArray(arr) ? arr : []).map(normRel).filter(Boolean))].sort(codepointCmp);
  const canonical = {
    crlfTolerantPaths: dedupSort(policy.crlfTolerantPaths),
    ignorePaths: dedupSort(policy.ignorePaths),
  };
  const json = JSON.stringify(canonical); // keys in exact alphabetical order: crlfTolerantPaths, ignorePaths
  const digest = `sha256:${sha256Hex(Buffer.from(json, "utf8"))}`;
  return { canonical, json, digest };
}
```

### 3.2 `codepointCmp(a, b)`
```js
// True Unicode scalar code point comparator (U+E000 < U+10000, matching Python str < str).
// NEVER use localeCompare AND NEVER use JS UTF-16 code-unit '<' (which reverses U+E000 vs U+10000)!
export function codepointCmp(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i);
    const cpB = b.codePointAt(j);
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
}
```

### 3.3 `normalizeBytesForHash(buf)`
1. Scan `i = 0 .. Math.min(buf.length, 8192) - 1`. If `buf[i] === 0x00`, return `buf` unchanged (binary exact).
2. Otherwise (text): strip every `0x0D` immediately followed by `0x0A` (`CRLF -> LF` on raw bytes).

### 3.4 `computeWorkspaceHash(repoRoot, policy)`
1. `head = git --no-optional-locks -C <repoRoot> rev-parse HEAD` (40-char lowercase SHA).
2. Read `git --no-optional-locks -C <repoRoot> -c core.quotepath=false status --porcelain=v1 -z -uall` (using `stdio: ["ignore", "pipe", "pipe"]`).
3. Parse NUL-delimited entries:
   - `xy = entry.slice(0, 2)`, `rel = normRel(entry.slice(3))`.
   - If `xy` contains `R` or `C`, consume next entry `origRel` and add `{ kind: "delete", rel: normRel(origRel) }`.
   - Filter out `rel` if it matches any entry `p` in `policy.ignorePaths` (`p.endsWith("/") ? rel.startsWith(p) : rel === p`).
   - If `rel` is in `policy.crlfTolerantPaths`, run `git --no-optional-locks -C <repoRoot> diff HEAD --ignore-cr-at-eol -- <rel>`; if empty (CRLF-only), skip `rel`.
   - If file exists on disk as regular file -> `{ kind: "file", rel }`; else -> `{ kind: "delete", rel }`.
4. Deduplicate by `rel` (file wins if both present) and sort by `codepointCmp(a.rel, b.rel)`.
5. Stream into SHA-256:
   - `HEAD:${head}\n`
   - For each entry:
     - `kind === "file"`: `fh = sha256Hex(normalizeBytesForHash(readFileSync(abs)))`; update `F:${rel}:${fh}\n`.
     - `kind === "delete"`: update `D:${rel}\n`.
6. Return `{ hash: "sha256:" + digestHex, hashPolicyDigest, headCommit: head }`.

### 3.5 Dual-Hash Scopes
- **`codeHash`**: `ignorePaths = [...scratchPrefixes, ...docSyncAdapter.docScopeGlobs(cfg), ...profile.sideEffectIgnorePaths]`, `crlfTolerantPaths = profile.crlfTolerantPaths`. Passed to external runners (`attest-run`, `unity-pool-mcp`), which stamp `workspaceSnapshot.hashPolicyDigest` into every `AttestationReceipt`. Core Gate verifies BOTH `sourceCodeHash === preDispatchCodeHash` AND `hashPolicyDigest === guards.codeHashPolicyDigest` (`HASH_POLICY_MISMATCH`).
- **`worktreeHash`**: `ignorePaths = [...roleAllowedWritePaths, ...profile.sideEffectIgnorePaths]` (NOTE: **includes** `README.md`, `AGENTS.md`, `docs/wiki/`!). Used strictly for `READ_ONLY_VIOLATION` during read-only dispatches.

---

## 4. 3-Tier Global Model Router Contract

- **User config directory resolution**:
  1. `process.env.AGENT_WF_HOME` (direct config dir -> `$AGENT_WF_HOME/models.json` & `$AGENT_WF_HOME/runtime-quota.json`)
  2. `process.env.XDG_CONFIG_HOME` -> `$XDG_CONFIG_HOME/agent-wf/`
  3. Default: `path.join(os.homedir(), ".config", "agent-wf")` (fallback read: `path.join(os.homedir(), ".agent-wf")` if primary absent)
- **Strict file separation**:
  - `models.json` — human-edited subscription routing table (Core reads ONLY, never writes!).
  - `runtime-quota.json` — machine-written ephemeral provider/model cooldowns (`{ cooldowns: { "provider:model": { untilMs, reason } } }`).
- **Project default routing**: `.agent-wf/routing.json`.
- **3-Tier Precedence**:
  1. **Tier 1 (`per-run`)**: CLI `--target <provider:model>` / `--effort <level>` or env `AGENT_WF_MODEL_<ROLE_UPPER>` / `AGENT_WF_EFFORT_<ROLE_UPPER>`.
  2. **Tier 2 (`user-home`)**: `models.json` lookup `projectOverrides[repoSlug][roleId]` -> `roles[roleId]` -> `tierDefaults[roleSpec.modelPreferences.tierHint]`. Skip disabled providers or active cooldowns in `runtime-quota.json`.
  3. **Tier 3 (`project-default` / `role-hint`)**: `.agent-wf/routing.json#roles[roleId]` -> `roleSpec.modelPreferences.fallbackHints[]`.
- If unresolved -> fail with `MODEL_ROUTE_UNRESOLVED` (never silently hardcode a model in Core).
- All targets use neutral `{ provider, model, options, resolvedFrom }`. ONLY `adapters/hosts/t3-mcp.mjs` translates `provider -> providerInstanceId`.

---

## 5. 4-Member `DocSyncAdapter` Contract (Phase-End Only)

```js
export const DocSyncAdapterContract = {
  id: "string",                                       // e.g. "llm-wiki-ace" | "readme-changelog" | "noop"
  docScopeGlobs(config) {},                           // -> string[] (paths excluded from codeHash, kept in worktreeHash)
  record(ctx, input, config) {},                      // -> { decisionRecord, violations[], warnings[] }
  validate(ctx, recordedDecision, config) {},         // -> { violations[], warnings[] }
};
```
- Built-in Phase 1 adapters: `llm-wiki-ace`, `readme-changelog`, `noop`.
- Fires strictly at phase-end (`verified -> phase_end_pending -> ready`), never per sub-agent turn.

---

## 6. 6-Method `UnityDriver` & Standalone `unity-pool-mcp` Contract

### 6.1 Unified Async 6-Method `UnityDriver` Interface
```js
export const UnityDriverContract = {
  capabilities(projectRoot) {},                       // -> { headlessOneShot, persistentEditor, attach, guiInteraction, artifactCapture, requiresPlugin }
  async probe(slot, osProc) {},                       // -> { ready: boolean, details?: object }
  async discoverProcesses() {},                       // -> ProcessInfo[] ; MUST THROW Error(code="PROCESS_SCAN_UNAVAILABLE") on failure (fail CLOSED!)
  async open(slot, snapshot, mode, policy) {},        // -> DriverHandle ({ slotPath, pid, mode, driverId, meta })
  async run(handle, operation, params, { deadlineMs, signal }) {},
                                                      // -> { exitCode, status, executable, argv, command, stdout, stderr, durationMs, metrics?, semantic?, artifactRefs?, extensions? }
  async close(handle, disposition) {},                // disposition: "release" | "stop" | "abort" -> { clean: boolean, error?: string }
};
```
- **Normalized Metric Flattening Rule**: Every driver (`UniCliDriver`, `BatchExecuteMethodDriver`, `MockUnityDriver`) MUST return flat `metrics` (`{ passed, failed, skipped, executed, errors, warnings, assembliesCompiled }`) and `semantic` (`{ parserId, parserVersion, assertionsPassed, actualTarget?, failureReasons? }`) directly on the `run()` result so `receipt-store.mjs` maps them losslessly into `AttestationReceipt.outcome.{metrics, semantic}`.
- **Phase 1 Drivers**: `UniCliDriver` (with optional PATH shim), `BatchExecuteMethodDriver` (zero-plugin fallback), `MockUnityDriver` (CI/tests).

### 6.2 MCP Tools (10 Tools, Stdio JSON-RPC 2.0)
`unity_pool_status`, `unity_pool_run`, `unity_pool_acquire`, `unity_pool_exec`, `unity_pool_release`, `unity_pool_doctor`, `unity_pool_submit`, `unity_pool_job_status`, `unity_pool_cancel`, `unity_pool_get_receipt`.

### 6.3 Pool Concurrency, Lock Order & Windows Hardening Rules
1. **Strict Lock Order**: ALWAYS acquire `global` (`_mq/mutex.lock`) BEFORE `repo` (`<repoDir>/mutex.lock`). NEVER `repo -> global`.
2. **Global Machine Quota (`_mq/`)**: Store `maxConcurrentUnity` in `%LOCALAPPDATA%/UnityPool/_mq/config.json` (or `$UNITY_POOL_STATE_DIR/_mq/config.json`). Track BOTH `leased` AND `warm-idle` Unity editors in `_mq/active.json` until OS process exit; support cross-repo eviction of `warm-idle` editors under the global lock.
3. **True Non-Blocking Async Jobs**: `unity_pool_submit` spawns a detached child worker (`broker/job-worker.mjs`) so slow compilations/tests NEVER block MCP stdio JSON-RPC `job_status`/`cancel` handling; `unity_pool_cancel` terminates the worker/child process (`SIGTERM` / `taskkill /T /F`).
4. **Reset Truthfulness & Slot Quarantine**: `resetBorrowedSlot` NEVER swallows exceptions; reset/cleanup failure marks the slot in `taintedSlots` (`SLOT_QUARANTINED`), blocking both `auto` AND explicit slot requests until inspected/cleared via `unity_pool_doctor`.
5. **Multi-Repo Shutdown Cleanup**: MCP server tracks every `(repo, leaseId)` acquired during its lifetime and releases ALL owned leases on stdin EOF / shutdown.
6. **No Receipt Truncation Cliff**: `receipt-store.mjs` reverse-scans full `receipts.jsonl` without `slice(-300/-500)` cutoff.
7. **Windows `MAX_PATH` & Stdio Hygiene**: Use short external state dir names (`<slug8>-<hash8>`), compact lock rename suffixes (`m.r.<hex6>`), and `stdio: ["ignore", "pipe", "pipe"]` on all child commands so MCP `stdout` remains 100% pure JSON-RPC 2.0.

---

## 7. Generic Multi-Provider Agent Dispatch Middleware Contract

The dispatch middleware (`tools/agent-wf/dispatcher/`) executes `DispatchAction` outbox items directly from any host or terminal CLI without hardcoding any specific model provider, host harness, or domain engine.

### 7.1 CLI Entrypoint & Standardized Exit Codes
- **Canonical CLI**: `node tools/agent-wf/dispatcher/cli.mjs <probe|run|resume|status|cancel> [options]`
  - `probe`: inspect registered drivers and local CLI binary availability (without mutating state).
  - `run`: validate `DispatchAction` against live `state.json`, execute across `target` + `fallbackTargets` with real-time watchdogs, write structured report to `outputContract.outputPath`, and invoke Core Gate `verify-output`.
  - `resume --answer <text>`: resume an interrupted `handoff_required` job with human/parent answer (refused after `gate_denied` or workspace/spec/matrix tamper).
  - `status` / `cancel`: inspect durable job state & recent events (`--tail <n>`), or cancel an active job with 2-phase locking and full process-tree termination.
- **Standardized Exit Codes (`DISPATCH_EXIT_CODES`)**:
  - `0` (`OK`): dispatch completed and Core Gate admitted the output (`decision: "allow"`).
  - `1` (`ERROR`): CLI argument error (`INVALID_OPTION` / `UNKNOWN_COMMAND`), invalid `DispatchAction`, or unrecoverable runtime error.
  - `10` (`ALL_TARGETS_EXHAUSTED`): primary and all `fallbackTargets` failed or were skipped due to cooldown/availability.
  - `20` (`HANDOFF_REQUIRED`): worker requested human/parent input (`needs_input` / `handoffQuestion`) or hit a resumable watchdog boundary; `handoff.json` persisted for `resume --answer`.
  - `30` (`GATE_DENIED`): non-retryable security/integrity denial (`READ_ONLY_VIOLATION`, `SPEC_TAMPERED`, `MATRIX_TAMPERED`, `UNTRUSTED_RECEIPT`, `RECEIPT_DRIVER_NOT_ALLOWED`, `RECEIPT_INTEGRITY_INVALID`, `RECEIPT_DRIFTED_DURING_EXEC`) or exhausted schema self-heal.

### 7.2 External Dispatch Store Invariant
- **Location**: Strictly **outside** the repository root, `cwdRoot`, `mainRepoRoot`, any `extraForbiddenRoots`, and every linked Git worktree enumerated via `git --no-optional-locks worktree list --porcelain`.
- **Precedence**: `--dispatch-dir` > `$AGENT_WF_DISPATCH_DIR` > OS local app data (`%LOCALAPPDATA%/agent-wf/dispatches` on Windows, `$XDG_DATA_HOME/agent-wf/dispatches` or `~/.local/share/agent-wf/dispatches` on POSIX), structured as `<base>/<repoKey>/<slug>/<actionId>`.
- **Fail-Closed Guard**: Any resolved store path or base directory inside the repository or a linked worktree throws `DISPATCH_STORE_INSIDE_REPO`; a failed worktree scan inside a Git repository fails closed with `DISPATCH_STORE_WORKTREE_SCAN_FAILED`.

### 7.3 Unified 5-Method `ProviderDriver` Contract
Every driver registered via `tools/agent-wf/dispatcher/drivers/index.mjs` MUST pass `validateDriverContract()` (`tools/agent-wf/dispatcher/driver-interface.mjs`):
```js
export const ProviderDriverContract = {
  id: "string",                                       // unique driver identifier
  supportsProviders: ["string"],                      // neutral provider aliases handled by this driver
  supportsResume: true,                               // whether native conversation/session resume is supported
  supportsExtraDirs: true,                            // optional; true when buildCommand honors opts.extraDirs (absolute dirs)
  isTestOnly: false,                                  // optional; true drivers are blocked unless allowTestDrivers === true
  probe(env) {},                                      // -> { available: boolean, bin: string | null, errorClass: string | null, reason: string | null }
  buildCommand(opts) {},                              // -> { bin, args, rawArgs?, cwd, env, shell: false, windowsVerbatimArguments?, stdinText?, usesOutputFile? }
  buildResumeCommand(opts) {},                        // -> { bin, args, rawArgs?, cwd, env, shell: false, windowsVerbatimArguments?, stdinText?, usesOutputFile? } | null
  parseStreamLine(line, state) {},                    // -> NormalizedEvent[] (kind: "session" | "progress" | "needs_input" | "warning" | "error" | "final_output")
  extractFinalOutput(opts) {},                        // -> object | null (parsed structured JSON report object, or null)
};
```
- **Final answer text**: drivers report the model's final answer as the `text` of their last `final_output` event (plus `structuredOutput` for schema-constrained JSON). Free-form calls (`dispatch_call` / `dispatch_submit` / CLI `ask`) resolve `outputText` with `resolveFinalAnswerText()`: driver output file > `final_output.text` > `structuredOutput` > `extractFinalOutput()` report. Raw stdout (the provider's event stream) is never returned as the answer, and a clean exit with no answer text is a failed attempt (`errorClass: "empty_output"`) that advances to the next fallback target.
- **Free-form call outcomes** (`runStandaloneAsk` / `submitStandaloneAsk`):
  1. **Truncation**: `detectTruncatedAnswer()` flags an answer cut off by the output limit (a driver-reported max-token `final_output.stopReason`, or an unclosed Markdown code fence). The call fails terminally with `status: "failed"`, `errorCode: "OUTPUT_TRUNCATED"`, the partial `outputText`, and `truncation.evidence`; no fallback, no receipt.
  2. **Fallback**: `fallback: "auto"` (default) advances through `fallbackTargets`; `fallback: "none"` tries only the primary. A `shared-write` attempt that spawned and then failed (watchdog, non-zero exit, empty answer) is terminal (`errorCode: "ATTEMPT_FAILED"`, `fallbackSkipped`), because it may have left edits. Provider refusals (`FALLBACK_ERROR_CLASSES`) still advance.
  3. **`parsedOutput`** is the strict `extractAnswerJsonObject()` result (whole answer or trailing fenced block); cross-review receipts keep the lenient `extractJsonFromText()` so an embedded FAIL verdict still blocks. `reviewReceipt: false` skips the receipt entirely.
  4. **`extraDirs`**: absolute existing directories passed to drivers that declare `supportsExtraDirs: true`; other drivers are skipped with `errorClass: "unsupported_option"`.
  5. **Watchdogs**: any stdout line resets the idle timer (provider heartbeats count as activity). Async jobs default to `idleTimeoutMs` 1,200,000 / `wallTimeoutMs` 5,400,000; synchronous calls keep 90,000 / 600,000.
  6. **Job lifetime**: async workers are detached and are not cancelled when the MCP server exits, unless `AGENT_WF_CANCEL_JOBS_ON_EXIT=1`.
- **Execution Safety & Reliability Rules**:
  1. **Zero `shell: true`**: All CLI drivers use `buildDirectSpawnSpec()` (`shell: false`; unwrapping Windows npm `.cmd` shims directly to `process.execPath` or isolating fallback batch wrappers via `windowsVerbatimArguments: true`).
  2. **Test Driver Fail-Closed**: Test-only drivers (`isTestOnly: true`) are disabled by default and throw `MOCK_DRIVER_FORBIDDEN` / `TEST_DRIVER_FORBIDDEN` unless explicitly enabled via strict boolean `allowTestDrivers === true` (`--allow-mock` / `--allow-test-drivers`).
  3. **Watchdogs & Cooldowns**: Dispatcher enforces `idle_stall`, repeated completed `tool_loop`, and cumulative `wall_timeout` watchdogs; fallback-class errors (`missing_cli`, `auth`, `quota`, `rate_limit`, `model_unavailable`) record ephemeral cooldowns strictly in `runtime-quota.json` (never modifying human-edited `models.json`) and advance to `fallbackTargets`.
  4. **Bounded Self-Heal vs Security Denials**: Format/checklist violations (`SCHEMA_VALIDATION_FAILED`, `MISSING_CHECKLIST_ITEM`, `STALE_ROUND_REPORT`, etc.) allow at most 1 self-heal attempt (`--max-self-heals 0|1`), whereas security violations immediately exit `30` (`GATE_DENIED`) with zero self-heal retries and block both subsequent `run` (`RUN_FORBIDDEN_AFTER_SECURITY_DENIAL`) and `resume` (`RESUME_FORBIDDEN_AFTER_SECURITY_DENIAL`).
