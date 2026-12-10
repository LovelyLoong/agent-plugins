/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/scheduler/heterogeneous-scheduler.mjs
 * Owner: Wave 2B (`scheduler`)
 * Sole State Sovereignty:
 *   Cross-vendor independent blind verification orchestration, 2-strike forced
 *   cold-start heterogeneous re-brain, deep-water dual-worktree parallel race
 *   adoption, and strict monotonic blocking defect decrease circuit breaking.
 * Strict Non-Goals:
 *   - NEVER allow a write-polluted vendor to serve as blind verifier (escalate
 *     to `awaiting_ruling` on `NO_CLEAN_HETEROGENEOUS_VENDOR` instead).
 *   - NEVER let a stuck host patch a 3rd time after 2 consecutive rejections.
 *   - NEVER keep burning compute when post-rebrain blocking defects fail to
 *     strictly decrease.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #2a (2-strike forced cold-start heterogeneous re-brain)
 *   - Breaker #2b (Dual-worktree heterogeneous parallel race & atomic adoption)
 *   - Breaker #2c (Strict monotonic blocking defect decrease hard circuit breaker)
 * ============================================================================
 */
import {
  computeWorkspaceDiffSnapshot,
  detectBlockingIssuesFromOutput,
} from "../core/dispatch-adapter.mjs";
import {
  checkStrictMonotonicDecrease,
  loadRunState,
  mutateRunState,
  recordVerificationOutcome,
  recordWritePollutedVendor,
  suspendForMasterRuling,
  transitionRunState,
} from "../core/state-machine.mjs";
import {
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";

function notImplemented(fnName) {
  // 防退化因果说明: Wave 1 调度器桩严禁在未实现异构盲审与二振熔断逻辑前签发任何 PASS 放行结论。
  const err = new Error(
    `[NOT_IMPLEMENTED_WAVE2] scheduler/heterogeneous-scheduler.mjs:${fnName}() is a Wave 1 contract stub; implement in Wave 2B.`
  );
  err.code = "NOT_IMPLEMENTED_WAVE2";
  throw err;
}

export class HeterogeneousScheduler {
  constructor({
    runPaths,
    dispatchAdapter,
    worktreeManager,
    membrane = null,
    criticHub = null,
    nowFn = Date.now,
  } = {}) {
    this.runPaths = runPaths;
    this.dispatchAdapter = dispatchAdapter;
    this.worktreeManager = worktreeManager;
    this.membrane = membrane;
    this.criticHub = criticHub;
    this.nowFn = nowFn;
    void computeWorkspaceDiffSnapshot;
    void detectBlockingIssuesFromOutput;
    void checkStrictMonotonicDecrease;
    void loadRunState;
    void mutateRunState;
    void recordVerificationOutcome;
    void recordWritePollutedVendor;
    void suspendForMasterRuling;
    void transitionRunState;
    void SPINE_EVENT_TYPES;
    void appendSpineEvent;
    void writeEvidenceDrawer;
  }

  buildVerificationDossier(opts = {}) {
    void opts;
    notImplemented("buildVerificationDossier");
  }

  async runBlindVerification(opts = {}) {
    void opts;
    notImplemented("runBlindVerification");
  }

  async triggerForcedRebrain(opts = {}) {
    void opts;
    notImplemented("triggerForcedRebrain");
  }

  async runParallelRace(opts = {}) {
    void opts;
    notImplemented("runParallelRace");
  }
}
