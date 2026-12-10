/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/governance/ruling-critic-hub.mjs
 * Owner: Wave 2C (`governance`)
 * Sole State Sovereignty:
 *   3-stage anti-interruption escalation funnel (routine internal filter ->
 *   heterogeneous read-only refutation probe -> zero-code Master Ruling Card),
 *   zero-compute indefinite suspension & hot-injected amendment resume, and
 *   Spine-first Neutral Critic root-cause attribution.
 * Strict Non-Goals:
 *   - NEVER interrupt the Master for routine tool/compile/subpath errors.
 *   - NEVER route Refutation Probe or Neutral Critic to any write-polluted vendor.
 *   - NEVER emit raw code blocks or raw tool stack dumps into Master-facing cards
 *     or reports.
 *   - NEVER poll or auto-timeout an `awaiting_ruling` zero-compute suspension.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #3 (3-stage anti-interruption funnel, refutation probe penalty,
 *     two-layer Spine-first Critic reading protocol; Redlines #7 & #8)
 * ============================================================================
 */
import {
  deductEntropyBudget,
  injectMasterRulingAmendment,
  loadRunState,
  mutateRunState,
  suspendForMasterRuling,
  transitionRunState,
} from "../core/state-machine.mjs";
import {
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";
import { CausalLedgerService } from "./causal-ledger.mjs";

function notImplemented(fnName) {
  // 防退化因果说明: Wave 1 裁决与批判枢桩严禁在未完成反证探针与零代码校验前放行上呈或伪造归因报告。
  const err = new Error(
    `[NOT_IMPLEMENTED_WAVE2] governance/ruling-critic-hub.mjs:${fnName}() is a Wave 1 contract stub; implement in Wave 2C.`
  );
  err.code = "NOT_IMPLEMENTED_WAVE2";
  throw err;
}

export function validateZeroCodePayload(payloadOrText) {
  void payloadOrText;
  notImplemented("validateZeroCodePayload");
}

export class RulingCriticHub {
  constructor({
    runPaths,
    dispatchAdapter,
    worktreeManager = null,
    causalLedger = null,
    nowFn = Date.now,
  } = {}) {
    this.runPaths = runPaths;
    this.dispatchAdapter = dispatchAdapter;
    this.worktreeManager = worktreeManager;
    this.causalLedger = causalLedger || (runPaths ? new CausalLedgerService({ runPaths }) : null);
    this.nowFn = nowFn;
    void deductEntropyBudget;
    void injectMasterRulingAmendment;
    void loadRunState;
    void mutateRunState;
    void suspendForMasterRuling;
    void transitionRunState;
    void SPINE_EVENT_TYPES;
    void appendSpineEvent;
    void writeEvidenceDrawer;
  }

  async evaluateEscalationRequest(opts = {}) {
    void opts;
    notImplemented("evaluateEscalationRequest");
  }

  async escalateNoCleanVerifier(opts = {}) {
    void opts;
    notImplemented("escalateNoCleanVerifier");
  }

  async applyMasterRuling(opts = {}) {
    void opts;
    notImplemented("applyMasterRuling");
  }

  async generateNeutralCriticReport(opts = {}) {
    void opts;
    notImplemented("generateNeutralCriticReport");
  }
}
