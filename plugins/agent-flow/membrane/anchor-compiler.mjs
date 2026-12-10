/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/membrane/anchor-compiler.mjs
 * Owner: Wave 2A (`membrane`)
 * Sole State Sovereignty:
 *   Pre-flight compilation of natural-language Master intent & hard constraints
 *   into a minimal 2–5 lock Rigid Anchor Draft, Master revision handling,
 *   minimum effective semantic assertion synthesis, and sealing into `state.json`.
 * Strict Non-Goals:
 *   - NEVER force the Master to author multi-step flowchart DAGs.
 *   - NEVER require upfront microscopic file-edit allowlists (only Master
 *     explicit forbidden zones).
 *   - NEVER allow executing agents to weaken sealed semantic assertions.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1 (Auto-generated Minimum Effective Semantic Assertions on every lock)
 * ============================================================================
 */
import {
  LOCK_KINDS,
  MAX_RIGID_LOCKS,
  MIN_RIGID_LOCKS,
  sealAnchorContract,
} from "../core/state-machine.mjs";
import { appendSpineEvent, SPINE_EVENT_TYPES, writeEvidenceDrawer } from "../core/ledger-store.mjs";

function notImplemented(fnName) {
  // 防退化因果说明: Wave 1 骨架桩显式抛出 NOT_IMPLEMENTED_WAVE2，防止在 Wave 2A 实装前静默放行未校验门锁契约。
  const err = new Error(
    `[NOT_IMPLEMENTED_WAVE2] membrane/anchor-compiler.mjs:${fnName}() is a Wave 1 contract stub; implement in Wave 2A.`
  );
  err.code = "NOT_IMPLEMENTED_WAVE2";
  throw err;
}

export function compileMinimumSemanticAssertion(lock) {
  void lock;
  notImplemented("compileMinimumSemanticAssertion");
}

export function compileAnchorDraft({
  intent,
  constraints = [],
  forbiddenZones = [],
  vendorConstraints = {},
  exitCriteria = [],
  workspaceDir = null,
} = {}) {
  void intent;
  void constraints;
  void forbiddenZones;
  void vendorConstraints;
  void exitCriteria;
  void workspaceDir;
  notImplemented("compileAnchorDraft");
}

export function reviseAnchorDraft(draft, revisions = {}) {
  void draft;
  void revisions;
  notImplemented("reviseAnchorDraft");
}

export function validateAnchorContract(contract) {
  void contract;
  void LOCK_KINDS;
  void MIN_RIGID_LOCKS;
  void MAX_RIGID_LOCKS;
  notImplemented("validateAnchorContract");
}

export function sealAnchorContractToRun(runPaths, contract, { hostVendor = null, nowIso } = {}) {
  void runPaths;
  void contract;
  void hostVendor;
  void nowIso;
  void sealAnchorContract;
  void appendSpineEvent;
  void SPINE_EVENT_TYPES;
  void writeEvidenceDrawer;
  notImplemented("sealAnchorContractToRun");
}
