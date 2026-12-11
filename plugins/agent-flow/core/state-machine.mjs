/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/core/state-machine.mjs
 * Sole State Sovereignty:
 *   Authoritative owner of the global 5-state lifecycle state machine
 *   (`anchoring`, `autonomous`, `verifying`, `awaiting_ruling`, terminal
 *   `delivered` / `halted`), autonomous sub-phases, and atomic persistence of
 *   the Stateful Capability Token Ledger (`state.json`).
 * Strict Non-Goals:
 *   - NEVER execute LLM prompts, external tools, or Git worktree commands.
 *   - NEVER manage host-internal sub-task scheduling inside open autonomous zones.
 *   - NEVER persist mutable state inside the target workspace repository.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1 (Token unlock/revocation, artifact fingerprints, 50% entropy
 *     penalty on gaming, out-of-membrane red-flag persistence)
 *   - Breaker #2 (Full-chain `writePollutedVendors`, 2-strike consecutive
 *     rejection counter, strict monotonic blocking defect decrease check)
 *   - Breaker #3 (Zero-compute indefinite `rulingSuspension` snapshot &
 *     hot-injected `amendments[]` preserving already-unlocked tokens)
 * ============================================================================
 */
import fs from "node:fs";
import path from "node:path";
import {
  canonicalJson,
  codepointCmp,
  normRel,
  normSlash,
  normalizeVendor,
  readJsonSafe,
  sha256Digest,
  withStateLock,
  writeJsonAtomic,
} from "./dispatch-adapter.mjs";
import { assertSafeId } from "./paths.mjs";

export const FLOW_STATES = Object.freeze({
  ANCHORING: "anchoring",
  AUTONOMOUS: "autonomous",
  VERIFYING: "verifying",
  AWAITING_RULING: "awaiting_ruling",
  DELIVERED: "delivered",
  HALTED: "halted",
});

export const TERMINAL_STATES = Object.freeze(
  new Set([FLOW_STATES.DELIVERED, FLOW_STATES.HALTED])
);

export const FLOW_SUBPHASES = Object.freeze({
  ORCHESTRATING: "orchestrating",
  TOOL_VERIFYING: "tool_verifying",
  REBRAINING: "rebraining",
  REFUTATION_PROBING: "refutation_probing",
});

export const TOKEN_STATES = Object.freeze({
  LOCKED: "locked",
  UNLOCKED: "unlocked",
  REVOKED: "revoked",
});

export const LOCK_KINDS = Object.freeze({
  TOOL_ORDER: "tool_order",
  FORBIDDEN_ZONE: "forbidden_zone",
  VENDOR_ASSIGNMENT: "vendor_assignment",
  EXIT_METRIC: "exit_metric",
});

export const INDEPENDENCE_POLICIES = Object.freeze({
  STRICT_HETEROGENEOUS: "strict_heterogeneous",
  ADAPTIVE_PEER_CROSS_REVIEW: "adaptive_peer_cross_review",
  SINGLE_VENDOR_CLEANROOM_FALLBACK: "single_vendor_cleanroom_fallback",
});

export const CHILD_WORKSPACE_POLICIES = Object.freeze({
  MERGE_BEFORE_GATE: "merge_before_gate",
});

export const MIN_RIGID_LOCKS = 2;
export const MAX_RIGID_LOCKS = 5;
export const TWO_STRIKE_THRESHOLD = 2;
export const DEFAULT_ENTROPY_BUDGET = 100;

/**
 * Fixed code-enumerated lifecycle transition table faithfully encoding
 * ARCHITECTURE.md §3.1 and §3.2 Link 3 (`no_clean_verifier`).
 */
export const STATE_TRANSITIONS = Object.freeze({
  [FLOW_STATES.ANCHORING]: Object.freeze({
    seal_anchors: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.ORCHESTRATING,
      allowedFromSubPhases: null,
    }),
    halt_run: Object.freeze({
      toState: FLOW_STATES.HALTED,
      toSubPhase: null,
      allowedFromSubPhases: null,
    }),
  }),
  [FLOW_STATES.AUTONOMOUS]: Object.freeze({
    begin_tool_check: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.TOOL_VERIFYING,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.ORCHESTRATING]),
    }),
    complete_tool_check: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.ORCHESTRATING,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.TOOL_VERIFYING]),
    }),
    trigger_rebrain: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.REBRAINING,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.ORCHESTRATING]),
    }),
    complete_rebrain: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.ORCHESTRATING,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.REBRAINING]),
    }),
    start_refutation_probe: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.REFUTATION_PROBING,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.ORCHESTRATING]),
    }),
    probe_refuted: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.ORCHESTRATING,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.REFUTATION_PROBING]),
    }),
    probe_confirmed: Object.freeze({
      toState: FLOW_STATES.AWAITING_RULING,
      toSubPhase: null,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.REFUTATION_PROBING]),
    }),
    request_verification: Object.freeze({
      toState: FLOW_STATES.VERIFYING,
      toSubPhase: null,
      allowedFromSubPhases: Object.freeze([FLOW_SUBPHASES.ORCHESTRATING]),
    }),
    no_clean_verifier: Object.freeze({
      toState: FLOW_STATES.AWAITING_RULING,
      toSubPhase: null,
      allowedFromSubPhases: Object.freeze([
        FLOW_SUBPHASES.ORCHESTRATING,
        FLOW_SUBPHASES.REFUTATION_PROBING,
      ]),
    }),
    circuit_break: Object.freeze({
      toState: FLOW_STATES.HALTED,
      toSubPhase: null,
      allowedFromSubPhases: Object.freeze([
        FLOW_SUBPHASES.ORCHESTRATING,
        FLOW_SUBPHASES.TOOL_VERIFYING,
        FLOW_SUBPHASES.REBRAINING,
        FLOW_SUBPHASES.REFUTATION_PROBING,
      ]),
    }),
  }),
  [FLOW_STATES.VERIFYING]: Object.freeze({
    verification_passed: Object.freeze({
      toState: FLOW_STATES.DELIVERED,
      toSubPhase: null,
      allowedFromSubPhases: null,
    }),
    milestone_passed: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.ORCHESTRATING,
      allowedFromSubPhases: null,
    }),
    verification_rejected: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.ORCHESTRATING,
      allowedFromSubPhases: null,
    }),
    no_clean_verifier: Object.freeze({
      toState: FLOW_STATES.AWAITING_RULING,
      toSubPhase: null,
      allowedFromSubPhases: null,
    }),
    circuit_break: Object.freeze({
      toState: FLOW_STATES.HALTED,
      toSubPhase: null,
      allowedFromSubPhases: null,
    }),
  }),
  [FLOW_STATES.AWAITING_RULING]: Object.freeze({
    inject_ruling_amendment: Object.freeze({
      toState: FLOW_STATES.AUTONOMOUS,
      toSubPhase: FLOW_SUBPHASES.ORCHESTRATING,
      allowedFromSubPhases: null,
    }),
    master_terminate: Object.freeze({
      toState: FLOW_STATES.HALTED,
      toSubPhase: null,
      allowedFromSubPhases: null,
    }),
  }),
  [FLOW_STATES.DELIVERED]: Object.freeze({}),
  [FLOW_STATES.HALTED]: Object.freeze({}),
});

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function normalizeLockSpec(rawLock) {
  if (!rawLock || typeof rawLock !== "object") {
    throw createCodedError("INVALID_ANCHOR_CONTRACT", "Each rigid lock must be a non-null object.");
  }
  const lockId = assertSafeId(rawLock.lockId, "lockId");
  const kind = String(rawLock.kind || LOCK_KINDS.TOOL_ORDER);
  if (!Object.values(LOCK_KINDS).includes(kind)) {
    throw createCodedError(
      "INVALID_ANCHOR_CONTRACT",
      `Lock '${lockId}' has unsupported kind '${kind}'.`
    );
  }
  const requiresUnlock =
    typeof rawLock.requiresUnlock === "boolean"
      ? rawLock.requiresUnlock
      : kind === LOCK_KINDS.TOOL_ORDER || kind === LOCK_KINDS.EXIT_METRIC;

  const sa = rawLock.semanticAssertion && typeof rawLock.semanticAssertion === "object"
    ? rawLock.semanticAssertion
    : {};

  return {
    lockId,
    kind,
    label: String(rawLock.label || lockId).trim(),
    required: rawLock.required !== false,
    requiresUnlock,
    dependsOn: [...new Set((Array.isArray(rawLock.dependsOn) ? rawLock.dependsOn : []).map((d) => assertSafeId(d, "dependsOn")))],
    gatedTools: [...new Set((Array.isArray(rawLock.gatedTools) ? rawLock.gatedTools : []).map((t) => String(t).trim()).filter(Boolean))],
    toolName: rawLock.toolName ? String(rawLock.toolName).trim() : null,
    forbiddenGlobs: [...new Set((Array.isArray(rawLock.forbiddenGlobs) ? rawLock.forbiddenGlobs : []).map((g) => normRel(g)).filter(Boolean))],
    assignedVendor: rawLock.assignedVendor ? normalizeVendor(rawLock.assignedVendor) : null,
    exitMetric: rawLock.exitMetric && typeof rawLock.exitMetric === "object" ? { ...rawLock.exitMetric } : null,
    semanticAssertion: {
      minTargetScope: Array.isArray(sa.minTargetScope) ? [...sa.minTargetScope] : [],
      requiredArgs: sa.requiredArgs && typeof sa.requiredArgs === "object" ? { ...sa.requiredArgs } : {},
      forbiddenArgs: Array.isArray(sa.forbiddenArgs) ? [...sa.forbiddenArgs] : [],
      minAffectedCount: Number.isFinite(Number(sa.minAffectedCount)) ? Math.max(0, Number(sa.minAffectedCount)) : 0,
      artifactPaths: Array.isArray(sa.artifactPaths) ? sa.artifactPaths.map((p) => normRel(p)).filter(Boolean) : [],
      receiptStoreIds: Array.isArray(sa.receiptStoreIds) ? [...sa.receiptStoreIds] : [],
      customCheckId: sa.customCheckId ? String(sa.customCheckId) : null,
    },
    waivedByAmendmentId: rawLock.waivedByAmendmentId || null,
  };
}

function makeInitialToken(lock) {
  return {
    lockId: lock.lockId,
    kind: lock.kind,
    requiresUnlock: lock.requiresUnlock,
    // 防退化因果说明: tool_order 与 exit_metric 锁初始态物理锁死为 locked；仅连续守卫锁（forbidden_zone / vendor_assignment）初始合规为 unlocked，一旦违背即吊销为 revoked。
    state: lock.requiresUnlock ? TOKEN_STATES.LOCKED : TOKEN_STATES.UNLOCKED,
    unlockedAt: null,
    revokedAt: null,
    revocationReason: null,
    evidenceId: null,
    receiptId: null,
    unlockCount: 0,
    artifactFingerprints: {},
    outOfMembraneRedFlags: [],
  };
}

/**
 * Creates a fresh v2 RunState in `anchoring` state.
 */
export function createInitialRunState({
  runId,
  workspaceDir,
  mainRepoRoot = null,
  isGitRepo = false,
  repoKey = null,
  hostVendor = null,
  intentSummary = "",
  rebrainThreshold = TWO_STRIKE_THRESHOLD,
  initialEntropy = DEFAULT_ENTROPY_BUDGET,
  nowIso = new Date().toISOString(),
} = {}) {
  const safeRunId = assertSafeId(runId, "runId");
  const normHostVendor = normalizeVendor(hostVendor);
  const initialPolluted = normHostVendor ? [normHostVendor] : [];
  const initialLedger = normHostVendor
    ? [
        {
          at: nowIso,
          vendor: normHostVendor,
          provider: null,
          model: null,
          actorRole: "host",
          action: "run_initialized_primary_author",
          worktreeId: null,
        },
      ]
    : [];

  const entropyStart = Math.max(1, Number(initialEntropy) || DEFAULT_ENTROPY_BUDGET);

  return {
    schemaVersion: "2.0.0",
    runId: safeRunId,
    workspaceDir: normSlash(workspaceDir || process.cwd()),
    mainRepoRoot: mainRepoRoot ? normSlash(mainRepoRoot) : null,
    isGitRepo: Boolean(isGitRepo),
    repoKey: repoKey || null,
    hostVendor: normHostVendor,
    status: FLOW_STATES.ANCHORING,
    subPhase: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    terminalAt: null,
    haltReason: null,
    anchorContract: {
      sealed: false,
      sealedAt: null,
      contractSha256: null,
      intentSummary: String(intentSummary || "").trim(),
      locks: [],
      forbiddenZones: [],
      vendorConstraints: {},
      exitCriteria: [],
    },
    tokens: {},
    entropyBudget: {
      initial: entropyStart,
      remaining: entropyStart,
      exhausted: false,
      penalties: [],
    },
    // 防退化因果说明: 主控宿主厂商自运行起点即计入写污染厂商集（writePollutedVendors），防止终态盲审、反证探针或批判官退化为同宗自审。
    writePollutedVendors: initialPolluted,
    vendorWriteLedger: initialLedger,
    verification: {
      totalRounds: 0,
      consecutiveRejections: 0,
      rebrainThreshold: Math.max(1, Math.floor(Number(rebrainThreshold) || TWO_STRIKE_THRESHOLD)),
      rebrainCount: 0,
      parallelRaceCount: 0,
      activeBrainVendor: normHostVendor,
      activeBrainSessionId: null,
      priorBlockingDefectCount: null,
      lastBlockingDefectCount: null,
      postRebrainReviewed: false,
      history: [],
    },
    worktreeAnchors: {
      mode: isGitRepo ? "git-worktree" : "single-workspace-fallback",
      latestCleanroomAnchorId: null,
      activeVerificationAnchorId: null,
      anchors: {},
    },
    rulingSuspension: {
      active: false,
      suspendedAt: null,
      rulingId: null,
      reason: null,
      frozenAnchorId: null,
      frozenWorkspaceHash: null,
      probeEvidenceId: null,
      rulingCardEvidenceId: null,
      rulingCard: null,
      zeroComputeMode: true,
    },
    amendments: [],
    criticReport: {
      evidenceId: null,
      generatedAt: null,
      criticVendor: null,
      rootCauseStepSeq: null,
      summary: null,
    },
    transitions: [],
  };
}

/**
 * Atomically initializes a brand-new `state.json` outside the repository.
 */
export function initializeRunState(runPaths, initOpts = {}) {
  fs.mkdirSync(runPaths.runDir, { recursive: true });
  return withStateLock(runPaths.runDir, () => {
    if (fs.existsSync(runPaths.statePath)) {
      throw createCodedError(
        "RUN_ALREADY_EXISTS",
        `Run '${runPaths.runId}' already exists at ${normSlash(runPaths.statePath)}.`
      );
    }
    const state = createInitialRunState({
      runId: runPaths.runId,
      workspaceDir: runPaths.workspaceDir,
      mainRepoRoot: runPaths.gitRoots?.mainRepoRoot || null,
      isGitRepo: Boolean(runPaths.gitRoots?.isGitRepo),
      repoKey: runPaths.gitRoots?.repoKey || null,
      ...initOpts,
    });
    writeJsonAtomic(runPaths.statePath, state);
    return state;
  });
}

/**
 * Safely reads `state.json` from the external run directory.
 */
export function loadRunState(runPaths, { allowMissing = false } = {}) {
  if (!runPaths?.statePath || !fs.existsSync(runPaths.statePath)) {
    if (allowMissing) return null;
    throw createCodedError(
      "RUN_NOT_FOUND",
      `Run state not found for '${runPaths?.runId || "unknown"}'.`
    );
  }
  return readJsonSafe(runPaths.statePath, null);
}

/**
 * Runs an atomic read-modify-write mutation on `state.json` under `withStateLock`.
 */
export function mutateRunState(runPaths, mutatorFn) {
  fs.mkdirSync(runPaths.runDir, { recursive: true });
  return withStateLock(runPaths.runDir, () => {
    const current = readJsonSafe(runPaths.statePath, null);
    if (!current) {
      throw createCodedError(
        "RUN_NOT_FOUND",
        `Run state not found for '${runPaths.runId}'.`
      );
    }
    const result = mutatorFn(current);
    const nextState = result && result.state ? result.state : result || current;
    nextState.updatedAt = nextState.updatedAt || new Date().toISOString();
    writeJsonAtomic(runPaths.statePath, nextState);
    return result && result.state ? result : nextState;
  });
}

function getUnmetRequiredLockIds(state, requiredLockIds = null) {
  const filterSet = Array.isArray(requiredLockIds) ? new Set(requiredLockIds) : null;
  const unmet = [];
  for (const lock of state.anchorContract?.locks || []) {
    if (filterSet && !filterSet.has(lock.lockId)) continue;
    if (lock.required === false || lock.waivedByAmendmentId) continue;
    const tok = state.tokens?.[lock.lockId];
    if (!tok || tok.state !== TOKEN_STATES.UNLOCKED) {
      unmet.push({
        lockId: lock.lockId,
        state: tok?.state || "missing",
      });
    }
  }
  return unmet;
}

/**
 * Validates a lifecycle transition against `STATE_TRANSITIONS` and structural guards.
 */
export function validateTransition(state, event, context = {}) {
  if (!state || typeof state !== "object") {
    return {
      allowed: false,
      toState: null,
      toSubPhase: null,
      errorCode: "INVALID_STATE_TRANSITION",
      error: "Run state is missing.",
    };
  }
  if (TERMINAL_STATES.has(state.status)) {
    // 防退化因果说明: delivered 与 halted 为不可逆终态；若允许从终态回退将破坏审计闭环与硬熔断止损语义。
    return {
      allowed: false,
      toState: null,
      toSubPhase: null,
      errorCode: "INVALID_STATE_TRANSITION",
      error: `Cannot apply event '${event}' from terminal state '${state.status}'.`,
    };
  }

  const fromTable = STATE_TRANSITIONS[state.status];
  const spec = fromTable ? fromTable[event] : null;
  if (!spec) {
    return {
      allowed: false,
      toState: null,
      toSubPhase: null,
      errorCode: "INVALID_STATE_TRANSITION",
      error: `Event '${event}' is not legal from state '${state.status}'.`,
    };
  }

  if (
    Array.isArray(spec.allowedFromSubPhases) &&
    !spec.allowedFromSubPhases.includes(state.subPhase)
  ) {
    return {
      allowed: false,
      toState: null,
      toSubPhase: null,
      errorCode: "INVALID_STATE_TRANSITION",
      error: `Event '${event}' is not legal from subPhase '${String(state.subPhase)}' (allowed: ${spec.allowedFromSubPhases.join(", ")}).`,
    };
  }

  // Event-specific structural guards
  if (event === "seal_anchors") {
    const locks = context.locks ?? state.anchorContract?.locks ?? [];
    // 防退化因果说明: 刚性门锁数量严格锚定在 2..5 把之间（ARCHITECTURE.md §2.1），防止退化为零约束裸奔或繁琐微操流程墙。
    if (!Array.isArray(locks) || locks.length < MIN_RIGID_LOCKS || locks.length > MAX_RIGID_LOCKS) {
      return {
        allowed: false,
        toState: null,
        toSubPhase: null,
        errorCode: "INVALID_ANCHOR_LOCK_COUNT",
        error: `Anchor contract must declare between ${MIN_RIGID_LOCKS} and ${MAX_RIGID_LOCKS} rigid locks (got ${Array.isArray(locks) ? locks.length : 0}).`,
      };
    }
  }

  if (event === "request_verification") {
    const scope = context.scope || "final";
    if (scope === "final" || Array.isArray(context.requiredLockIds)) {
      const unmet = getUnmetRequiredLockIds(
        state,
        scope === "final" ? null : context.requiredLockIds
      );
      if (unmet.length > 0) {
        // 防退化因果说明: 凡必需能力令牌仍为 locked 或因膜外覆写被 revoked，物理封死完工交割门（Redline #1 & #2），严禁跳过必经工序或带伤交卷。
        return {
          allowed: false,
          toState: null,
          toSubPhase: null,
          errorCode: "LOCKS_NOT_UNLOCKED",
          error: `Cannot enter '${scope}' verification while required capability locks are not unlocked: ${unmet.map((u) => `${u.lockId}(${u.state})`).join(", ")}.`,
          details: { unmetLocks: unmet, scope },
        };
      }
    }
  }

  if (event === "trigger_rebrain") {
    const isParallelRace = context.parallelRace === true;
    const strikes = Number(state.verification?.consecutiveRejections || 0);
    const threshold = Number(state.verification?.rebrainThreshold || TWO_STRIKE_THRESHOLD);
    if (!isParallelRace && strikes < threshold) {
      // 防退化因果说明: 普通一次驳回保护宿主连续心智允许内部折返；仅满二振（consecutiveRejections >= 2）或显式进入高难卡点平行赛马时才触发换脑复位（ARCHITECTURE.md §2.4）。
      return {
        allowed: false,
        toState: null,
        toSubPhase: null,
        errorCode: "REJECTION_THRESHOLD_NOT_MET",
        error: `2-strike re-brain requires at least ${threshold} consecutive rejection(s) (currently ${strikes}).`,
      };
    }
  }

  return {
    allowed: true,
    toState: spec.toState,
    toSubPhase: spec.toSubPhase,
    errorCode: null,
    error: null,
  };
}

/**
 * Pure state transition mutating/returning next RunState. Throws on illegal transition.
 */
export function applyStateTransition(
  state,
  event,
  { reason = "", context = {}, nowIso = new Date().toISOString() } = {}
) {
  const check = validateTransition(state, event, context);
  if (!check.allowed) {
    throw createCodedError(check.errorCode, check.error, check.details || null);
  }

  const from = state.status;
  const fromSubPhase = state.subPhase;
  state.status = check.toState;
  state.subPhase = check.toSubPhase;
  state.updatedAt = nowIso;

  if (TERMINAL_STATES.has(check.toState)) {
    state.terminalAt = nowIso;
    if (check.toState === FLOW_STATES.HALTED && reason) {
      state.haltReason = String(reason);
    }
  }

  state.transitions.push({
    at: nowIso,
    from,
    fromSubPhase,
    event,
    to: check.toState,
    toSubPhase: check.toSubPhase,
    reason: String(reason || ""),
  });

  return state;
}

/**
 * Atomically validates and persists a lifecycle transition on `state.json`.
 */
export function transitionRunState(runPaths, event, opts = {}) {
  return mutateRunState(runPaths, (state) => applyStateTransition(state, event, opts));
}

/**
 * Seals the Master-confirmed anchor contract (2–5 rigid locks) and transitions
 * `anchoring -> autonomous(orchestrating)`.
 */
export function sealAnchorContract(
  runPaths,
  contract,
  { hostVendor = null, externalWriteVendors = [], nowIso = new Date().toISOString() } = {}
) {
  if (!contract || typeof contract !== "object") {
    throw createCodedError("INVALID_ANCHOR_CONTRACT", "Anchor contract must be a non-null object.");
  }

  const rawLocks = Array.isArray(contract.locks) ? contract.locks : [];
  if (rawLocks.length < MIN_RIGID_LOCKS || rawLocks.length > MAX_RIGID_LOCKS) {
    throw createCodedError(
      "INVALID_ANCHOR_LOCK_COUNT",
      `Anchor contract must declare between ${MIN_RIGID_LOCKS} and ${MAX_RIGID_LOCKS} rigid locks (got ${rawLocks.length}).`
    );
  }

  const normalizedLocks = rawLocks.map(normalizeLockSpec);
  const lockIds = new Set();
  for (const lock of normalizedLocks) {
    if (lockIds.has(lock.lockId)) {
      throw createCodedError("INVALID_ANCHOR_CONTRACT", `Duplicate lockId '${lock.lockId}'.`);
    }
    lockIds.add(lock.lockId);
  }

  // Verify dependsOn references exist and contain no cycles
  const lockMap = new Map(normalizedLocks.map((l) => [l.lockId, l]));
  for (const lock of normalizedLocks) {
    for (const dep of lock.dependsOn) {
      if (!lockMap.has(dep)) {
        throw createCodedError(
          "INVALID_ANCHOR_CONTRACT",
          `Lock '${lock.lockId}' depends on unknown lock '${dep}'.`
        );
      }
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const dfsCycle = (id) => {
    if (visiting.has(id)) {
      throw createCodedError("INVALID_ANCHOR_CONTRACT", `Cyclic lock dependency detected at '${id}'.`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of lockMap.get(id).dependsOn) dfsCycle(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const lock of normalizedLocks) dfsCycle(lock.lockId);

  const forbiddenZones = [
    ...new Set([
      ...(Array.isArray(contract.forbiddenZones) ? contract.forbiddenZones : []),
      ...normalizedLocks.flatMap((l) => l.forbiddenGlobs),
    ].map((z) => normRel(z)).filter(Boolean)),
  ].sort(codepointCmp);

  const vendorConstraints = {
    ...(contract.vendorConstraints && typeof contract.vendorConstraints === "object"
      ? contract.vendorConstraints
      : {}),
  };
  for (const lock of normalizedLocks) {
    if (lock.kind === LOCK_KINDS.VENDOR_ASSIGNMENT && lock.assignedVendor) {
      vendorConstraints[lock.lockId] = lock.assignedVendor;
    }
  }

  const exitCriteria = Array.isArray(contract.exitCriteria) ? [...contract.exitCriteria] : [];

  const blueprintRef =
    contract.blueprintRef && typeof contract.blueprintRef === "object" && !Array.isArray(contract.blueprintRef)
      ? {
          blueprintId: String(contract.blueprintRef.blueprintId || "").trim() || null,
          blueprintNo:
            Number.isInteger(Number(contract.blueprintRef.blueprintNo)) && Number(contract.blueprintRef.blueprintNo) > 0
              ? Number(contract.blueprintRef.blueprintNo)
              : null,
          name: String(contract.blueprintRef.name || "").trim() || null,
          revision:
            Number.isInteger(Number(contract.blueprintRef.revision)) && Number(contract.blueprintRef.revision) > 0
              ? Number(contract.blueprintRef.revision)
              : 1,
        }
      : null;

  const toolScripts =
    contract.toolScripts && typeof contract.toolScripts === "object" && !Array.isArray(contract.toolScripts)
      ? structuredClone(contract.toolScripts)
      : {};

  const rawTopo =
    contract.executionTopology && typeof contract.executionTopology === "object" && !Array.isArray(contract.executionTopology)
      ? contract.executionTopology
      : null;
  const executionTopology = rawTopo
    ? {
        harnessMode: "universal",
        childWorkspacePolicy: CHILD_WORKSPACE_POLICIES.MERGE_BEFORE_GATE,
        subtaskIsolationDefault: ["read-only", "isolated-worktree", "shared-write"].includes(
          rawTopo.subtaskIsolationDefault
        )
          ? rawTopo.subtaskIsolationDefault
          : "read-only",
        independencePolicy: Object.values(INDEPENDENCE_POLICIES).includes(rawTopo.independencePolicy)
          ? rawTopo.independencePolicy
          : INDEPENDENCE_POLICIES.STRICT_HETEROGENEOUS,
        autoRebrain: rawTopo.autoRebrain === true,
        rebrainStrategy: rawTopo.rebrainStrategy === "parallel_race" ? "parallel_race" : "single",
      }
    : null;

  return mutateRunState(runPaths, (state) => {
    const sealedContract = {
      sealed: true,
      sealedAt: nowIso,
      intentSummary: String(contract.intentSummary || state.anchorContract.intentSummary || "").trim(),
      locks: normalizedLocks,
      forbiddenZones,
      vendorConstraints,
      exitCriteria,
      ...(blueprintRef ? { blueprintRef } : {}),
      ...(Object.keys(toolScripts).length > 0 ? { toolScripts } : {}),
      ...(executionTopology ? { executionTopology } : {}),
    };
    sealedContract.contractSha256 = sha256Digest(Buffer.from(canonicalJson(sealedContract), "utf8"));

    state.anchorContract = sealedContract;
    state.tokens = {};
    for (const lock of normalizedLocks) {
      state.tokens[lock.lockId] = makeInitialToken(lock);
    }

    const normHost = normalizeVendor(hostVendor);
    if (normHost && !state.writePollutedVendors.includes(normHost)) {
      state.hostVendor = state.hostVendor || normHost;
      state.verification.activeBrainVendor = state.verification.activeBrainVendor || normHost;
      state.writePollutedVendors.push(normHost);
      state.writePollutedVendors.sort(codepointCmp);
      state.vendorWriteLedger.push({
        at: nowIso,
        vendor: normHost,
        provider: null,
        model: null,
        actorRole: "host",
        action: "seal_anchors_host_vendor",
        worktreeId: null,
      });
    } else if (normHost) {
      state.hostVendor = state.hostVendor || normHost;
      state.verification.activeBrainVendor = state.verification.activeBrainVendor || normHost;
    }

    for (const rawExt of Array.isArray(externalWriteVendors) ? externalWriteVendors : []) {
      const extVendor = normalizeVendor(rawExt);
      if (extVendor && !state.writePollutedVendors.includes(extVendor)) {
        state.writePollutedVendors.push(extVendor);
        state.writePollutedVendors.sort(codepointCmp);
        state.vendorWriteLedger.push({
          at: nowIso,
          vendor: extVendor,
          provider: null,
          model: null,
          actorRole: "external_harness_worker",
          action: "seal_anchors_external_write_vendor",
          worktreeId: null,
        });
      }
    }

    applyStateTransition(state, "seal_anchors", {
      reason: `Sealed ${normalizedLocks.length} rigid capability locks`,
      context: { locks: normalizedLocks },
      nowIso,
    });
    return state;
  });
}

/**
 * Unlocks a capability token atomically after real tool execution & semantic assertion pass.
 */
export function unlockCapabilityToken(
  runPaths,
  lockId,
  { evidenceId, receiptId = null, artifactFingerprints = {}, nowIso = new Date().toISOString() } = {}
) {
  if (!evidenceId || typeof evidenceId !== "string") {
    // 防退化因果说明: 令牌点亮必须绑定 Layer 2 原始物证抽屉编号（evidenceId），严禁无客观执行回执凭空解锁。
    throw createCodedError(
      "MISSING_EVIDENCE_REF",
      `Unlocking capability token '${lockId}' requires a verified evidenceId.`
    );
  }
  return mutateRunState(runPaths, (state) => {
    const token = state.tokens?.[lockId];
    if (!token) {
      throw createCodedError("UNKNOWN_LOCK_ID", `Capability lock '${lockId}' not found in sealed contract.`);
    }
    token.state = TOKEN_STATES.UNLOCKED;
    token.unlockedAt = nowIso;
    token.revokedAt = null;
    token.revocationReason = null;
    token.evidenceId = evidenceId;
    token.receiptId = receiptId || null;
    token.unlockCount = Number(token.unlockCount || 0) + 1;
    token.artifactFingerprints =
      artifactFingerprints && typeof artifactFingerprints === "object"
        ? structuredClone(artifactFingerprints)
        : {};
    state.updatedAt = nowIso;
    return { state, token: structuredClone(token) };
  });
}

/**
 * Automatically revokes an unlocked capability token when out-of-membrane tampering
 * or invariant violation is detected (Breaker #1b).
 */
export function revokeCapabilityToken(
  runPaths,
  lockId,
  { reason = "OUT_OF_MEMBRANE_OVERWRITE", redFlag = null, redFlags = null, nowIso = new Date().toISOString() } = {}
) {
  return mutateRunState(runPaths, (state) => {
    const token = state.tokens?.[lockId];
    if (!token) {
      throw createCodedError("UNKNOWN_LOCK_ID", `Capability lock '${lockId}' not found in sealed contract.`);
    }
    // 防退化因果说明: 受管工具核心产物在膜外遭原生写操作二次覆写洗白时，必须立即吊销令牌并压入高危红牌（Redline #2），迫使其重过真实受管工具或触发终验硬拦截。
    token.state = TOKEN_STATES.REVOKED;
    token.revokedAt = nowIso;
    token.revocationReason = String(reason || "OUT_OF_MEMBRANE_OVERWRITE");
    const items = Array.isArray(redFlags)
      ? redFlags
      : Array.isArray(redFlag)
        ? redFlag
        : redFlag && typeof redFlag === "object"
          ? [redFlag]
          : [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      token.outOfMembraneRedFlags.push({
        detectedAt: nowIso,
        action: "revoked",
        ...item,
      });
    }
    state.updatedAt = nowIso;
    return { state, token: structuredClone(token) };
  });
}

/**
 * Records an out-of-membrane overwrite red flag for top-of-dossier verifier alerting
 * (when configured in red_flag mode instead of immediate revocation).
 */
export function recordOutOfMembraneRedFlag(
  runPaths,
  lockId,
  redFlag,
  { nowIso = new Date().toISOString() } = {}
) {
  return mutateRunState(runPaths, (state) => {
    const token = state.tokens?.[lockId];
    if (!token) {
      throw createCodedError("UNKNOWN_LOCK_ID", `Capability lock '${lockId}' not found in sealed contract.`);
    }
    const items = Array.isArray(redFlag) ? redFlag : [redFlag];
    for (const item of items) {
      token.outOfMembraneRedFlags.push({
        detectedAt: nowIso,
        action: "red_flag",
        ...(item && typeof item === "object" ? item : { detail: String(item || "") }),
      });
    }
    state.updatedAt = nowIso;
    return { state, token: structuredClone(token) };
  });
}

/**
 * Deducts progress entropy credit atomically (supports fixed `delta` OR `fractionOfRemaining`,
 * e.g. `fractionOfRemaining: 0.5` for Breaker #1 empty-invocation gaming penalty).
 */
export function deductEntropyBudget(
  runPaths,
  {
    delta = null,
    fractionOfRemaining = null,
    code = "ENTROPY_PENALTY",
    reason = "",
    evidenceId = null,
    nowIso = new Date().toISOString(),
  } = {}
) {
  return mutateRunState(runPaths, (state) => {
    const current = Number(state.entropyBudget.remaining || 0);
    let deduct = 0;
    if (Number.isFinite(Number(fractionOfRemaining)) && Number(fractionOfRemaining) > 0) {
      // 防退化因果说明: 命中窄化刷锁特征时直接扣减一半剩余进展信用（ARCHITECTURE.md §2.2），向下取整保留 0 底线确保连续欺骗必触发硬熔断。
      deduct = Math.max(1, Math.ceil(current * Math.min(1, Number(fractionOfRemaining))));
    } else if (Number.isFinite(Number(delta)) && Number(delta) > 0) {
      deduct = Math.ceil(Number(delta));
    }
    const nextRemaining = Math.max(0, current - deduct);
    state.entropyBudget.remaining = nextRemaining;
    state.entropyBudget.exhausted = nextRemaining <= 0;
    state.entropyBudget.penalties.push({
      at: nowIso,
      code: String(code || "ENTROPY_PENALTY"),
      delta: deduct,
      remainingBefore: current,
      remainingAfter: nextRemaining,
      reason: String(reason || ""),
      evidenceId: evidenceId || null,
    });
    state.updatedAt = nowIso;
    return {
      state,
      entropyBudget: structuredClone(state.entropyBudget),
      exhausted: state.entropyBudget.exhausted,
    };
  });
}

/**
 * Records any write-participating model vendor into the full-chain `writePollutedVendors` set.
 */
export function recordWritePollutedVendor(
  runPaths,
  {
    vendor,
    provider = null,
    model = null,
    actorRole = "agent",
    action = "write",
    worktreeId = null,
    nowIso = new Date().toISOString(),
  } = {}
) {
  const norm = normalizeVendor(vendor);
  if (!norm) {
    throw createCodedError(
      "INVALID_VENDOR",
      `Cannot record empty or unknown vendor '${String(vendor ?? "")}' in writePollutedVendors.`
    );
  }
  return mutateRunState(runPaths, (state) => {
    const added = !state.writePollutedVendors.includes(norm);
    if (added) {
      state.writePollutedVendors.push(norm);
      state.writePollutedVendors.sort(codepointCmp);
    }
    state.vendorWriteLedger.push({
      at: nowIso,
      vendor: norm,
      provider: provider ? String(provider) : null,
      model: model ? String(model) : null,
      actorRole: String(actorRole || "agent"),
      action: String(action || "write"),
      worktreeId: worktreeId || null,
    });
    state.updatedAt = nowIso;
    return {
      state,
      writePollutedVendors: [...state.writePollutedVendors],
      added,
    };
  });
}

/**
 * Registers an on-demand lightweight worktree anchor (or non-Git snapshot anchor) in `state.json`.
 */
export function registerWorktreeAnchor(
  runPaths,
  anchorRecord,
  { setLatestCleanroom = false, setActiveVerification = false, nowIso = new Date().toISOString() } = {}
) {
  const anchorId = assertSafeId(anchorRecord?.anchorId, "anchorId");
  return mutateRunState(runPaths, (state) => {
    const entry = {
      anchorId,
      kind: String(anchorRecord.kind || "cleanroom"),
      status: String(anchorRecord.status || "active"),
      path: anchorRecord.path ? normSlash(anchorRecord.path) : null,
      headCommit: anchorRecord.headCommit || null,
      workspaceHash: anchorRecord.workspaceHash || null,
      lockId: anchorRecord.lockId || null,
      vendor: anchorRecord.vendor ? normalizeVendor(anchorRecord.vendor) : null,
      createdAt: anchorRecord.createdAt || nowIso,
      disposedAt: null,
      meta: anchorRecord.meta && typeof anchorRecord.meta === "object" ? { ...anchorRecord.meta } : {},
    };
    state.worktreeAnchors.anchors[anchorId] = entry;
    if (anchorRecord.mode) {
      state.worktreeAnchors.mode = String(anchorRecord.mode);
    }
    if (setLatestCleanroom || entry.kind === "cleanroom") {
      state.worktreeAnchors.latestCleanroomAnchorId = anchorId;
    }
    if (setActiveVerification || entry.kind === "blind_review") {
      state.worktreeAnchors.activeVerificationAnchorId = anchorId;
    }
    state.updatedAt = nowIso;
    return { state, anchor: structuredClone(entry) };
  });
}

/**
 * Updates status or metadata of an existing worktree anchor.
 */
export function updateWorktreeAnchorStatus(
  runPaths,
  anchorId,
  patch = {},
  { nowIso = new Date().toISOString() } = {}
) {
  return mutateRunState(runPaths, (state) => {
    const existing = state.worktreeAnchors.anchors?.[anchorId];
    if (!existing) {
      throw createCodedError("UNKNOWN_ANCHOR_ID", `Worktree anchor '${anchorId}' not found.`);
    }
    Object.assign(existing, patch);
    if (patch.status === "disposed" && !existing.disposedAt) {
      existing.disposedAt = nowIso;
    }
    if (state.worktreeAnchors.activeVerificationAnchorId === anchorId && patch.status === "disposed") {
      state.worktreeAnchors.activeVerificationAnchorId = null;
    }
    state.updatedAt = nowIso;
    return { state, anchor: structuredClone(existing) };
  });
}

/**
 * Checks Breaker #2c: after a forced re-brain or parallel race, blocking defect count
 * MUST strictly decrease (`newBlockingDefectCount < priorBlockingDefectCount`).
 */
export function checkStrictMonotonicDecrease(state, newBlockingDefectCount) {
  const currentCount = Math.max(0, Math.floor(Number(newBlockingDefectCount) || 0));
  const v = state?.verification || {};
  const hasResetCycle = Number(v.rebrainCount || 0) > 0 || Number(v.parallelRaceCount || 0) > 0;
  const priorCount = Number.isInteger(v.priorBlockingDefectCount) ? v.priorBlockingDefectCount : null;

  if (!hasResetCycle || priorCount === null) {
    return {
      applicable: false,
      monotonic: true,
      violated: false,
      priorCount,
      currentCount,
    };
  }

  // 防退化因果说明: 换脑或平行赛马重整后的复审中，致命阻塞缺陷数必须严格单调递减（currentCount < priorCount）；若持平或反弹则判定无效拉锯，立即硬熔断止损（Redline #5）。
  const monotonic = currentCount < priorCount;
  return {
    applicable: true,
    monotonic,
    violated: !monotonic,
    priorCount,
    currentCount,
  };
}

/**
 * Records a heterogeneous verifier verdict and updates strike / convergence counters.
 */
export function recordVerificationOutcome(
  runPaths,
  {
    scope = "final",
    verifierVendor,
    verifierTarget,
    verdict,
    blockingDefectCount = 0,
    evidenceId = null,
    anchorId = null,
    nowIso = new Date().toISOString(),
  } = {}
) {
  const normVerdict = String(verdict || "FAIL").toUpperCase();
  const count = normVerdict === "PASS" ? 0 : Math.max(0, Math.floor(Number(blockingDefectCount) || 0));
  const normVendor = normalizeVendor(verifierVendor);

  return mutateRunState(runPaths, (state) => {
    const monotonicCheck =
      normVerdict === "PASS"
        ? {
            applicable: false,
            monotonic: true,
            violated: false,
            priorCount: state.verification.priorBlockingDefectCount,
            currentCount: 0,
          }
        : checkStrictMonotonicDecrease(state, count);

    state.verification.totalRounds = Number(state.verification.totalRounds || 0) + 1;
    if (normVerdict === "PASS") {
      state.verification.consecutiveRejections = 0;
      state.verification.lastBlockingDefectCount = 0;
    } else {
      state.verification.consecutiveRejections =
        Number(state.verification.consecutiveRejections || 0) + 1;
      state.verification.lastBlockingDefectCount = count;
    }

    if (Number(state.verification.rebrainCount || 0) > 0 || Number(state.verification.parallelRaceCount || 0) > 0) {
      state.verification.postRebrainReviewed = true;
    }

    state.verification.history.push({
      round: state.verification.totalRounds,
      at: nowIso,
      scope: String(scope || "final"),
      verifierVendor: normVendor,
      verifierTarget: verifierTarget ? String(verifierTarget) : null,
      verdict: normVerdict,
      blockingDefectCount: count,
      evidenceId: evidenceId || null,
      anchorId: anchorId || null,
    });

    const rebrainRequired =
      normVerdict !== "PASS" &&
      !monotonicCheck.violated &&
      state.verification.consecutiveRejections >= state.verification.rebrainThreshold;

    state.updatedAt = nowIso;
    return {
      state,
      monotonicCheck,
      rebrainRequired,
    };
  });
}

/**
 * Freezes zero-compute indefinite Master ruling suspension and transitions to `awaiting_ruling`.
 */
export function suspendForMasterRuling(
  runPaths,
  {
    rulingId,
    reason = "GENUINE_CONSTRAINT_CONFLICT",
    frozenAnchorId = null,
    frozenWorkspaceHash = null,
    probeEvidenceId = null,
    rulingCardEvidenceId = null,
    rulingCard = null,
    event = "probe_confirmed",
    nowIso = new Date().toISOString(),
  } = {}
) {
  const safeRulingId = assertSafeId(rulingId, "rulingId");
  return mutateRunState(runPaths, (state) => {
    // 防退化因果说明: 挂起待裁决态采用无限期零算力静默定格（zeroComputeMode: true），完整冻结当前副本锚点与全部已点亮令牌，绝不设置自动超时封账或后台轮询（ARCHITECTURE.md §3.2 链路四）。
    state.rulingSuspension = {
      active: true,
      suspendedAt: nowIso,
      rulingId: safeRulingId,
      reason: String(reason || "GENUINE_CONSTRAINT_CONFLICT"),
      frozenAnchorId: frozenAnchorId || null,
      frozenWorkspaceHash: frozenWorkspaceHash || null,
      probeEvidenceId: probeEvidenceId || null,
      rulingCardEvidenceId: rulingCardEvidenceId || null,
      rulingCard: rulingCard ? structuredClone(rulingCard) : null,
      zeroComputeMode: true,
    };
    applyStateTransition(state, event, {
      reason: `Suspended for Master ruling '${safeRulingId}' (${reason})`,
      nowIso,
    });
    return state;
  });
}

/**
 * Hot-injects a Master ruling amendment into the sealed membrane WITHOUT re-running
 * already-unlocked capability tokens, resuming seamlessly from `awaiting_ruling -> autonomous`.
 */
export function injectMasterRulingAmendment(
  runPaths,
  {
    amendmentId,
    rulingId,
    selectedOptionId = null,
    masterDirective = "",
    waivedLockIds = [],
    addedLocks = [],
    updatedForbiddenZones = null,
    updatedVendorConstraints = null,
    overrideAllowCleanSelfCheck = false,
    nowIso = new Date().toISOString(),
  } = {}
) {
  const safeAmendmentId = assertSafeId(amendmentId, "amendmentId");
  const safeRulingId = assertSafeId(rulingId, "rulingId");

  return mutateRunState(runPaths, (state) => {
    if (state.status !== FLOW_STATES.AWAITING_RULING || !state.rulingSuspension?.active) {
      throw createCodedError(
        "INVALID_STATE_TRANSITION",
        `Cannot inject Master ruling amendment when run is in state '${state.status}'.`
      );
    }
    if (state.rulingSuspension.rulingId !== safeRulingId) {
      // 防退化因果说明: 裁决条款必须与当前定格挂起的 rulingId 精确绑定，防止陈旧或串台的裁决误解锁当前现场。
      throw createCodedError(
        "RULING_MISMATCH",
        `Amendment rulingId '${safeRulingId}' does not match active suspension '${state.rulingSuspension.rulingId}'.`
      );
    }

    const cleanWaived = [];
    for (const rawId of Array.isArray(waivedLockIds) ? waivedLockIds : []) {
      const lock = state.anchorContract.locks.find((l) => l.lockId === rawId);
      if (lock) {
        lock.waivedByAmendmentId = safeAmendmentId;
        lock.required = false;
        cleanWaived.push(rawId);
      }
    }

    const cleanAdded = [];
    for (const rawLock of Array.isArray(addedLocks) ? addedLocks : []) {
      const norm = normalizeLockSpec(rawLock);
      if (!state.anchorContract.locks.some((l) => l.lockId === norm.lockId)) {
        state.anchorContract.locks.push(norm);
        state.tokens[norm.lockId] = makeInitialToken(norm);
        cleanAdded.push(norm.lockId);
      }
    }

    if (cleanAdded.length > 0 && !Array.isArray(updatedForbiddenZones)) {
      const addedGlobs = state.anchorContract.locks
        .filter((l) => cleanAdded.includes(l.lockId))
        .flatMap((l) => l.forbiddenGlobs || []);
      if (addedGlobs.length > 0) {
        state.anchorContract.forbiddenZones = [
          ...new Set(
            [...(state.anchorContract.forbiddenZones || []), ...addedGlobs]
              .map((z) => normRel(z))
              .filter(Boolean)
          ),
        ].sort(codepointCmp);
      }
    }

    if (cleanAdded.length > 0) {
      for (const lock of state.anchorContract.locks) {
        if (cleanAdded.includes(lock.lockId) && lock.assignedVendor) {
          state.anchorContract.vendorConstraints = state.anchorContract.vendorConstraints || {};
          if (!Object.prototype.hasOwnProperty.call(state.anchorContract.vendorConstraints, lock.lockId)) {
            state.anchorContract.vendorConstraints[lock.lockId] = lock.assignedVendor;
          }
        }
      }
    }

    if (Array.isArray(updatedForbiddenZones)) {
      const nextForbiddenZones = [
        ...new Set(updatedForbiddenZones.map((z) => normRel(z)).filter(Boolean)),
      ].sort(codepointCmp);
      state.anchorContract.forbiddenZones = nextForbiddenZones;
      const authoritativeZoneSet = new Set(nextForbiddenZones);
      // 防退化因果说明: 主理人通过热注入裁决更新 forbiddenZones 时，必须以主理人最新禁区清单为权威源同步更新/清空门锁上的陈旧 forbiddenGlobs，严禁陈旧锁字段私自复活已被解除的禁区（Redline #7）。
      for (const lock of state.anchorContract.locks) {
        if (lock.kind === LOCK_KINDS.FORBIDDEN_ZONE) {
          lock.forbiddenGlobs = lock.waivedByAmendmentId ? [] : [...nextForbiddenZones];
        } else if (Array.isArray(lock.forbiddenGlobs) && lock.forbiddenGlobs.length > 0) {
          lock.forbiddenGlobs = lock.forbiddenGlobs.filter((g) => authoritativeZoneSet.has(normRel(g)));
        }
      }
    }

    let normalizedVendorAmendment = null;
    if (
      updatedVendorConstraints &&
      typeof updatedVendorConstraints === "object" &&
      !Array.isArray(updatedVendorConstraints)
    ) {
      const nextVendorConstraints = {
        ...(state.anchorContract.vendorConstraints &&
        typeof state.anchorContract.vendorConstraints === "object"
          ? state.anchorContract.vendorConstraints
          : {}),
      };
      normalizedVendorAmendment = {};
      const slugifyVendorKey = (raw) =>
        String(raw || "")
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 48) || "role";

      // 防退化因果说明: 主理人通过热注入裁决更新或解除（null/""）vendorConstraints 时，必须归一化厂商并同步更新对应门锁的 assignedVendor 与关联键，严禁陈旧锁字段覆盖主理人最新厂商指派（Redline #7）。
      for (const [rawKey, rawVal] of Object.entries(updatedVendorConstraints)) {
        const key = String(rawKey || "").trim();
        if (!key) continue;
        const isCleared =
          rawVal === null || rawVal === "" || (typeof rawVal === "string" && rawVal.trim() === "");
        const normVendor = isCleared ? null : normalizeVendor(rawVal);

        const syntheticVendorLockId = key.startsWith("lock_")
          ? key
          : `lock_vendor_${slugifyVendorKey(key)}`;
        const matchingLocks = state.anchorContract.locks.filter((lock) => {
          if (lock.lockId === key) return true;
          if (lock.toolName && lock.toolName === key) return true;
          if (Array.isArray(lock.gatedTools) && lock.gatedTools.includes(key)) return true;
          if (lock.kind === LOCK_KINDS.VENDOR_ASSIGNMENT && lock.lockId === syntheticVendorLockId) {
            return true;
          }
          return false;
        });

        if (isCleared || !normVendor) {
          delete nextVendorConstraints[key];
          normalizedVendorAmendment[key] = null;
          for (const lock of matchingLocks) {
            lock.assignedVendor = null;
            delete nextVendorConstraints[lock.lockId];
            if (lock.toolName && Object.prototype.hasOwnProperty.call(nextVendorConstraints, lock.toolName)) {
              delete nextVendorConstraints[lock.toolName];
            }
            for (const gt of Array.isArray(lock.gatedTools) ? lock.gatedTools : []) {
              if (Object.prototype.hasOwnProperty.call(nextVendorConstraints, gt)) {
                delete nextVendorConstraints[gt];
              }
            }
          }
        } else {
          nextVendorConstraints[key] = normVendor;
          normalizedVendorAmendment[key] = normVendor;
          for (const lock of matchingLocks) {
            lock.assignedVendor = normVendor;
            nextVendorConstraints[lock.lockId] = normVendor;
            if (lock.toolName && Object.prototype.hasOwnProperty.call(nextVendorConstraints, lock.toolName)) {
              nextVendorConstraints[lock.toolName] = normVendor;
            }
            for (const gt of Array.isArray(lock.gatedTools) ? lock.gatedTools : []) {
              if (Object.prototype.hasOwnProperty.call(nextVendorConstraints, gt)) {
                nextVendorConstraints[gt] = normVendor;
              }
            }
          }
        }
      }
      state.anchorContract.vendorConstraints = nextVendorConstraints;
    }

    const amendment = {
      amendmentId: safeAmendmentId,
      rulingId: safeRulingId,
      injectedAt: nowIso,
      selectedOptionId: selectedOptionId ? String(selectedOptionId) : null,
      masterDirective: String(masterDirective || "").trim(),
      waivedLockIds: cleanWaived,
      addedLockIds: cleanAdded,
      updatedForbiddenZones: Array.isArray(updatedForbiddenZones)
        ? [...state.anchorContract.forbiddenZones]
        : null,
      updatedVendorConstraints:
        normalizedVendorAmendment !== null
          ? { ...normalizedVendorAmendment }
          : null,
      overrideAllowCleanSelfCheck: overrideAllowCleanSelfCheck === true,
    };

    state.amendments.push(amendment);
    state.rulingSuspension.active = false;
    state.rulingSuspension.resolvedAt = nowIso;
    state.rulingSuspension.resolvedByAmendmentId = safeAmendmentId;

    applyStateTransition(state, "inject_ruling_amendment", {
      reason: `Hot-injected Master ruling '${safeAmendmentId}' for '${safeRulingId}'`,
      nowIso,
    });

    return { state, amendment };
  });
}
