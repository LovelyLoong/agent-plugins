/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/worktree/anchor-manager.mjs
 * Owner: Wave 2B (`scheduler`)
 * Sole State Sovereignty:
 *   Thin on-demand Git worktree lifecycle manager strictly scoped to the 3
 *   high-leverage anchor points (cleanroom milestone freeze, read-only blind
 *   review snapshot, re-brain reset / dual-worktree parallel race) plus
 *   zero-compute ruling suspension freeze, with graceful non-Git fallback.
 * Strict Non-Goals:
 *   - NEVER build custom container virtualization or global heavy resource pools.
 *   - NEVER spawn worktrees outside the designated anchor interventions.
 *   - NEVER fail/block in non-Git directories (degrade smoothly to serialized
 *     single-workspace protection).
 * Linked Pre-Mortem Breakers:
 *   - Redline #3 (Zero disk tearing during concurrent main-workspace heavy tool
 *     & sibling worktree exploration)
 *   - Redline #5 & #6 (Cleanroom rollback reset & zero-residue parallel race cleanup)
 * ============================================================================
 */
import {
  computeSafeWorkspaceHash,
  execGitSync,
  normSlash,
  resolveGitRoots,
} from "../core/dispatch-adapter.mjs";
import {
  loadRunState,
  registerWorktreeAnchor,
  updateWorktreeAnchorStatus,
} from "../core/state-machine.mjs";
import { SPINE_EVENT_TYPES, appendSpineEvent } from "../core/ledger-store.mjs";

function notImplemented(fnName) {
  // 防退化因果说明: Wave 1 副本锚点桩显式拒绝对工作区做任何隐式变更，待 Wave 2B 完整实现净室锚定与无残留回收。
  const err = new Error(
    `[NOT_IMPLEMENTED_WAVE2] worktree/anchor-manager.mjs:${fnName}() is a Wave 1 contract stub; implement in Wave 2B.`
  );
  err.code = "NOT_IMPLEMENTED_WAVE2";
  throw err;
}

export class WorktreeAnchorManager {
  constructor({
    runPaths,
    workspaceDir = null,
    worktreeBaseDir = null,
    nowFn = Date.now,
  } = {}) {
    this.runPaths = runPaths;
    this.workspaceDir = workspaceDir || runPaths?.workspaceDir || process.cwd();
    this.worktreeBaseDir = worktreeBaseDir || runPaths?.worktreeRunDir || null;
    this.nowFn = nowFn;
    void computeSafeWorkspaceHash;
    void execGitSync;
    void normSlash;
    void resolveGitRoots;
    void loadRunState;
    void registerWorktreeAnchor;
    void updateWorktreeAnchorStatus;
    void SPINE_EVENT_TYPES;
    void appendSpineEvent;
  }

  detectMode() {
    notImplemented("detectMode");
  }

  createCleanroomAnchor(opts = {}) {
    void opts;
    notImplemented("createCleanroomAnchor");
  }

  createBlindReviewAnchor(opts = {}) {
    void opts;
    notImplemented("createBlindReviewAnchor");
  }

  resetToCleanroomAnchor(opts = {}) {
    void opts;
    notImplemented("resetToCleanroomAnchor");
  }

  createParallelRaceWorktrees(opts = {}) {
    void opts;
    notImplemented("createParallelRaceWorktrees");
  }

  adoptWinningBranch(opts = {}) {
    void opts;
    notImplemented("adoptWinningBranch");
  }

  freezeRulingAnchor(opts = {}) {
    void opts;
    notImplemented("freezeRulingAnchor");
  }

  disposeAnchor(anchorId) {
    void anchorId;
    notImplemented("disposeAnchor");
  }

  disposeAllDisposableAnchors(opts = {}) {
    void opts;
    notImplemented("disposeAllDisposableAnchors");
  }
}
