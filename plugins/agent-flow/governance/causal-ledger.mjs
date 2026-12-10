/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/governance/causal-ledger.mjs
 * Owner: Wave 2C (`governance`)
 * Sole State Sovereignty:
 *   High-level Spine-first causal projection, architectural hypothesis
 *   recording, chronological divergence candidate extraction, and bounded
 *   targeted Layer 2 Drawer retrieval atop `core/ledger-store.mjs`.
 * Strict Non-Goals:
 *   - NEVER bypass Layer 1 Spine size bounds or dump unfiltered raw logs to Critic.
 *   - NEVER mutate or delete historical Spine entries or Drawer files.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #3 (Spine-first divergence pinning preventing recency-bias flooding;
 *     Redline #8 40-step root-cause isolation)
 * ============================================================================
 */
import {
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  auditLedgerIntegrity,
  openTargetedDrawers,
  readSpine,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";

function notImplemented(fnName) {
  // 防退化因果说明: Wave 1 因果账本服务桩保持显式未实现状态，防止跳过分层投影直接倾倒原始日志。
  const err = new Error(
    `[NOT_IMPLEMENTED_WAVE2] governance/causal-ledger.mjs:${fnName}() is a Wave 1 contract stub; implement in Wave 2C.`
  );
  err.code = "NOT_IMPLEMENTED_WAVE2";
  throw err;
}

export class CausalLedgerService {
  constructor({ runPaths } = {}) {
    this.runPaths = runPaths;
    void SPINE_EVENT_TYPES;
    void appendSpineEvent;
    void auditLedgerIntegrity;
    void openTargetedDrawers;
    void readSpine;
    void writeEvidenceDrawer;
  }

  recordHypothesis(opts = {}) {
    void opts;
    notImplemented("recordHypothesis");
  }

  recordInflection(eventInput, rawDrawerPayload = null) {
    void eventInput;
    void rawDrawerPayload;
    notImplemented("recordInflection");
  }

  buildSpineProjection(opts = {}) {
    void opts;
    notImplemented("buildSpineProjection");
  }

  fetchTargetedEvidence(evidenceIds = [], opts = {}) {
    void evidenceIds;
    void opts;
    notImplemented("fetchTargetedEvidence");
  }

  verifyIntegrity() {
    notImplemented("verifyIntegrity");
  }

  traceFirstDivergenceCandidates() {
    notImplemented("traceFirstDivergenceCandidates");
  }
}
