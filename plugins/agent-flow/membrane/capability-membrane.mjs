/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/membrane/capability-membrane.mjs
 * Owner: Wave 2A (`membrane`)
 * Sole State Sovereignty:
 *   Runtime physical bus gatekeeper enforcing Stateful Capability Token access,
 *   Minimum Effective Semantic Assertions, post-unlock artifact fingerprint
 *   auditing & auto-revocation, and zero-wall open autonomous dispatch tracking.
 * Strict Non-Goals:
 *   - NEVER hijack or split the host agent's internal dynamic sub-task planning.
 *   - NEVER block ungated read-only cross-vendor research/design at t=0.
 *   - NEVER unlock a token without a Layer 2 Raw Evidence Drawer reference.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1a (Anti-empty/narrowed invocation gaming -> refuse unlock + 50% entropy penalty)
 *   - Breaker #1b (Post-unlock out-of-membrane overwrite -> auto-revoke token or verifier red flag)
 * ============================================================================
 */
import {
  computeArtifactFingerprints,
  findReceiptAcrossStores,
  matchesIgnorePath,
  normRel,
  normalizeVendor,
} from "../core/dispatch-adapter.mjs";
import {
  FLOW_STATES,
  TOKEN_STATES,
  deductEntropyBudget,
  loadRunState,
  recordOutOfMembraneRedFlag,
  recordWritePollutedVendor,
  revokeCapabilityToken,
  transitionRunState,
  unlockCapabilityToken,
} from "../core/state-machine.mjs";
import {
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";

function notImplemented(fnName) {
  // 防退化因果说明: Wave 1 法则膜骨架桩必须 fail-closed，绝不在 Wave 2A 实装前默认放行受控工具或完工门。
  const err = new Error(
    `[NOT_IMPLEMENTED_WAVE2] membrane/capability-membrane.mjs:${fnName}() is a Wave 1 contract stub; implement in Wave 2A.`
  );
  err.code = "NOT_IMPLEMENTED_WAVE2";
  throw err;
}

export class CapabilityMembrane {
  constructor({
    runPaths,
    toolExecutor = null,
    dispatchAdapter = null,
    worktreeManager = null,
    nowFn = Date.now,
  } = {}) {
    this.runPaths = runPaths;
    this.toolExecutor = toolExecutor;
    this.dispatchAdapter = dispatchAdapter;
    this.worktreeManager = worktreeManager;
    this.nowFn = nowFn;
    // Reference locked core imports so Wave 1 static/import verification exercises the graph
    void computeArtifactFingerprints;
    void findReceiptAcrossStores;
    void matchesIgnorePath;
    void normRel;
    void normalizeVendor;
    void FLOW_STATES;
    void TOKEN_STATES;
    void deductEntropyBudget;
    void loadRunState;
    void recordOutOfMembraneRedFlag;
    void recordWritePollutedVendor;
    void revokeCapabilityToken;
    void transitionRunState;
    void unlockCapabilityToken;
    void SPINE_EVENT_TYPES;
    void appendSpineEvent;
    void writeEvidenceDrawer;
  }

  getCapabilitySurface() {
    notImplemented("getCapabilitySurface");
  }

  checkToolAccess(opts = {}) {
    void opts;
    notImplemented("checkToolAccess");
  }

  evaluateSemanticAssertion(lock, invocation = {}) {
    void lock;
    void invocation;
    notImplemented("evaluateSemanticAssertion");
  }

  async invokeManagedTool(opts = {}) {
    void opts;
    notImplemented("invokeManagedTool");
  }

  async dispatchAutonomousSubtask(opts = {}) {
    void opts;
    notImplemented("dispatchAutonomousSubtask");
  }

  auditPostUnlockArtifacts(opts = {}) {
    void opts;
    notImplemented("auditPostUnlockArtifacts");
  }

  checkCompletionGateReadiness(opts = {}) {
    void opts;
    notImplemented("checkCompletionGateReadiness");
  }
}
