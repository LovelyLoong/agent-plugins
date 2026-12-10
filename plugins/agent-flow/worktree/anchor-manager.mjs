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
 *   - NEVER mutate main repository commit history or silently lose dirty edits.
 *   - NEVER fail/block in non-Git directories (degrade smoothly to serialized
 *     single-workspace protection with external snapshot backup).
 * Linked Pre-Mortem Breakers:
 *   - Redline #3 (Zero disk tearing during concurrent main-workspace heavy tool
 *     & sibling worktree exploration)
 *   - Redline #5 & #6 (Cleanroom rollback reset & zero-residue parallel race cleanup)
 * ============================================================================
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  codepointCmp,
  computeSafeWorkspaceHash,
  execGitSync,
  formatGitExecError,
  isPathInsideRoot,
  normRel,
  normSlash,
  normalizeBytesForHash,
  normalizeVendor,
  readJsonSafe,
  resolveGitRoots,
  sha256Digest,
  sleepMs,
  withStateLock,
  writeJsonAtomic,
} from "../core/dispatch-adapter.mjs";
import { assertSafeId } from "../core/paths.mjs";
import {
  loadRunState,
  registerWorktreeAnchor,
  updateWorktreeAnchorStatus,
} from "../core/state-machine.mjs";
import { SPINE_EVENT_TYPES, appendSpineEvent } from "../core/ledger-store.mjs";

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const SKIP_COPY_DIRS = new Set([".git", "node_modules"]);
const WINDOWS_RETRY_BACKOFF_MS = [25, 60, 120, 220, 350, 500];

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function sanitizeLabel(label, fallback = "anchor") {
  const raw = String(label || "").trim().toLowerCase();
  const slug = raw.replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 28);
  return slug || fallback;
}

function rmSyncWithRetry(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return true;
  let lastErr = null;
  for (let attempt = 0; attempt <= WINDOWS_RETRY_BACKOFF_MS.length; attempt++) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      if (!fs.existsSync(targetPath)) return true;
    } catch (err) {
      lastErr = err;
    }
    if (attempt < WINDOWS_RETRY_BACKOFF_MS.length) {
      sleepMs(WINDOWS_RETRY_BACKOFF_MS[attempt]);
    }
  }
  if (!fs.existsSync(targetPath)) return true;
  if (lastErr) throw lastErr;
  return false;
}

function pruneEmptyParentDirs(startDir, stopRoot) {
  const absStop = path.resolve(stopRoot);
  let cur = path.resolve(startDir);
  while (cur !== absStop && isPathInsideRoot(cur, absStop)) {
    try {
      const entries = fs.readdirSync(cur);
      if (entries.length > 0) break;
      fs.rmdirSync(cur);
    } catch {
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function writeFileAtomically(destAbs, contentBuf) {
  const dir = path.dirname(destAbs);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.af_adopt_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, contentBuf);
  try {
    let lastErr = null;
    for (let attempt = 0; attempt <= 4; attempt++) {
      try {
        fs.renameSync(tmpPath, destAbs);
        return;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
          sleepMs(20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function isSafeRelativeTarget(rel) {
  const n = normRel(rel);
  if (!n || n === "." || n === ".." || n.startsWith("../") || path.isAbsolute(n)) return false;
  if (n === ".git" || n.startsWith(".git/")) return false;
  return true;
}

function listGitDirtyEntries(gitWorktreeDir) {
  const buf = execGitSync([
    "--no-optional-locks",
    "-C",
    gitWorktreeDir,
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
  ]);
  const tokens = buf.toString("utf8").split("\0").filter((t) => t.length > 0);
  const paths = new Map();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.length < 4) continue;
    const xy = tok.slice(0, 2);
    const rel = normRel(tok.slice(3));
    if (xy.includes("R") || xy.includes("C")) {
      const origRel = i + 1 < tokens.length ? normRel(tokens[++i]) : null;
      if (origRel && isSafeRelativeTarget(origRel) && !paths.has(origRel)) {
        paths.set(origRel, { rel: origRel, status: "D", untracked: false });
      }
    }
    if (isSafeRelativeTarget(rel)) {
      paths.set(rel, { rel, status: xy.trim() || "M", untracked: xy === "??" });
    }
  }

  return [...paths.values()].sort((a, b) => codepointCmp(a.rel, b.rel));
}

function captureGitDirtyMap(gitWorktreeDir) {
  const entries = listGitDirtyEntries(gitWorktreeDir);
  const map = {};
  for (const ent of entries) {
    const abs = path.resolve(gitWorktreeDir, ent.rel);
    if (!isPathInsideRoot(abs, gitWorktreeDir)) continue;
    let st = null;
    try {
      st = fs.lstatSync(abs);
    } catch {
      st = null;
    }
    if (st && st.isFile()) {
      const buf = fs.readFileSync(abs);
      map[ent.rel] = {
        exists: true,
        sha256: sha256Digest(normalizeBytesForHash(buf)),
        size: buf.length,
        untracked: ent.untracked,
      };
    } else if (st && st.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(abs);
      map[ent.rel] = {
        exists: true,
        isSymlink: true,
        sha256: sha256Digest(Buffer.from(`SYMLINK:${linkTarget}`, "utf8")),
        size: linkTarget.length,
        untracked: ent.untracked,
      };
    } else {
      map[ent.rel] = {
        exists: false,
        sha256: null,
        size: 0,
        untracked: ent.untracked,
      };
    }
  }
  return map;
}

/**
 * Faithfully materializes the working-tree dirty delta (modified tracked files,
 * deleted tracked files, untracked non-ignored files) from `sourceGitDir` into
 * a freshly checked-out detached Git worktree `destGitDir` at the same HEAD.
 */
function syncGitDirtyDelta(sourceGitDir, destGitDir) {
  // 防退化因果说明: `git worktree add --detach` 仅检出 HEAD 提交，会丢失工作区尚未提交的净室产物或待审改动；必须精确同步脏工作区增量（新增/修改/删除），确保隔离副本与主现场字节等价且绝不污染主仓库提交历史。
  const entries = listGitDirtyEntries(sourceGitDir);
  const synced = { copied: [], deleted: [] };

  for (const ent of entries) {
    const srcAbs = path.resolve(sourceGitDir, ent.rel);
    const dstAbs = path.resolve(destGitDir, ent.rel);
    if (!isPathInsideRoot(srcAbs, sourceGitDir) || !isPathInsideRoot(dstAbs, destGitDir)) {
      continue;
    }

    let st = null;
    try {
      st = fs.lstatSync(srcAbs);
    } catch {
      st = null;
    }

    if (st && st.isFile()) {
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.copyFileSync(srcAbs, dstAbs);
      synced.copied.push(ent.rel);
    } else if (st && st.isSymbolicLink()) {
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      try {
        fs.rmSync(dstAbs, { force: true });
      } catch {}
      try {
        fs.symlinkSync(fs.readlinkSync(srcAbs), dstAbs);
      } catch {
        // Fallback: copy target contents if symlink creation is restricted on Windows
        if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
          fs.copyFileSync(srcAbs, dstAbs);
        }
      }
      synced.copied.push(ent.rel);
    } else {
      if (fs.existsSync(dstAbs)) {
        fs.rmSync(dstAbs, { recursive: true, force: true });
        pruneEmptyParentDirs(path.dirname(dstAbs), destGitDir);
      }
      synced.deleted.push(ent.rel);
    }
  }

  return synced;
}

function walkSnapshotFiles(rootDir, currentDir = rootDir, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.isDirectory() && SKIP_COPY_DIRS.has(ent.name)) continue;
    if (ent.name === ".git") continue;
    const abs = path.join(currentDir, ent.name);
    const rel = normRel(path.relative(rootDir, abs));
    if (!isSafeRelativeTarget(rel)) continue;
    if (ent.isDirectory()) {
      walkSnapshotFiles(rootDir, abs, out);
    } else if (ent.isFile()) {
      out.push({ rel, abs });
    }
  }
  return out;
}

function copyDirectorySnapshot(sourceDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const files = walkSnapshotFiles(sourceDir);
  files.sort((a, b) => codepointCmp(a.rel, b.rel));
  for (const item of files) {
    const dstAbs = path.resolve(destDir, item.rel);
    if (!isPathInsideRoot(dstAbs, destDir)) continue;
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(item.abs, dstAbs);
  }
  return files.length;
}

function buildFileHashMap(rootDir) {
  const files = walkSnapshotFiles(rootDir);
  files.sort((a, b) => codepointCmp(a.rel, b.rel));
  const map = new Map();
  for (const item of files) {
    const buf = fs.readFileSync(item.abs);
    map.set(item.rel, {
      abs: item.abs,
      sha256: sha256Digest(normalizeBytesForHash(buf)),
      size: buf.length,
    });
  }
  return map;
}

function buildNonGitFallbackMetadata(snapshotPath) {
  return {
    fallback: true,
    serializedProtection: true,
    snapshotPath: normSlash(snapshotPath),
    recoveryGuidance:
      "Workspace is not a Git repository (or has an unborn HEAD). Control plane degraded gracefully to single-workspace serialized write protection backed by external snapshot backup; avoid concurrent writers against the live workspace and restore from snapshotPath if rollback is needed.",
  };
}

export class WorktreeAnchorManager {
  constructor({
    runPaths,
    workspaceDir = null,
    worktreeBaseDir = null,
    nowFn = Date.now,
  } = {}) {
    this.runPaths = runPaths || null;
    this.workspaceDir = path.resolve(
      String(workspaceDir || runPaths?.workspaceDir || process.cwd())
    );
    this.worktreeBaseDir = worktreeBaseDir
      ? path.resolve(String(worktreeBaseDir))
      : runPaths?.worktreeRunDir
        ? path.resolve(String(runPaths.worktreeRunDir))
        : null;
    this.nowFn = typeof nowFn === "function" ? nowFn : Date.now;
  }

  _nowIso() {
    return new Date(this.nowFn()).toISOString();
  }

  _requireRunPaths() {
    if (!this.runPaths || !this.runPaths.runDir || !this.runPaths.statePath) {
      throw createCodedError(
        "MISSING_RUN_PATHS",
        "WorktreeAnchorManager requires valid runPaths to persist anchor metadata."
      );
    }
    return this.runPaths;
  }

  _resolveWorktreeRunDir() {
    const dir = this.worktreeBaseDir || this._requireRunPaths().worktreeRunDir;
    if (!dir) {
      throw createCodedError(
        "MISSING_WORKTREE_BASE_DIR",
        "WorktreeAnchorManager requires worktreeBaseDir or runPaths.worktreeRunDir."
      );
    }
    return path.resolve(String(dir));
  }

  _makeAnchorId(prefix, label = "") {
    const cleanPrefix = sanitizeLabel(prefix, "anc");
    const cleanLabel = label ? `_${sanitizeLabel(label, "")}` : "";
    const ts = Math.max(0, Math.floor(Number(this.nowFn()) || Date.now())).toString(36);
    const rand = crypto.randomBytes(4).toString("hex");
    return assertSafeId(`${cleanPrefix}${cleanLabel}_${ts}_${rand}`.slice(0, 96), "anchorId");
  }

  _assertDestOutsideRepo(destPath, modeInfo) {
    const absDest = path.resolve(destPath);
    // 防退化因果说明: 派生轻量副本必须严格位于外部 worktreeRunDir 且处于主仓库/工作区之外，防止副本嵌套进主现场引发磁盘撕裂或递归扫描死循环（Redline #3）。
    if (isPathInsideRoot(absDest, this.workspaceDir)) {
      throw createCodedError(
        "UNTRUSTED_WORKTREE_DEST",
        `Worktree destination '${normSlash(absDest)}' must live strictly outside workspaceDir '${normSlash(this.workspaceDir)}'.`
      );
    }
    if (modeInfo?.mainRepoRoot && isPathInsideRoot(absDest, modeInfo.mainRepoRoot)) {
      throw createCodedError(
        "UNTRUSTED_WORKTREE_DEST",
        `Worktree destination '${normSlash(absDest)}' must live strictly outside mainRepoRoot '${normSlash(modeInfo.mainRepoRoot)}'.`
      );
    }
  }

  /**
   * Detects whether `workspaceDir` supports lightweight Git worktrees or must
   * degrade gracefully to `single-workspace-fallback` (non-Git or unborn HEAD).
   * NEVER throws on non-Git directories.
   */
  detectMode() {
    // 防退化因果说明: 无 Git 版本库或尚无首个提交（unborn HEAD）的工作区必须平滑降级为 single-workspace-fallback，严禁抛错阻断常规研发流程（ARCHITECTURE.md §2.3）。
    try {
      if (!fs.existsSync(this.workspaceDir)) {
        return {
          isGitRepo: false,
          mode: "single-workspace-fallback",
          mainRepoRoot: null,
          headCommit: null,
        };
      }
      const roots = resolveGitRoots(this.workspaceDir);
      const validHead =
        roots.isGitRepo &&
        Boolean(roots.mainRepoRoot) &&
        typeof roots.headCommit === "string" &&
        COMMIT_SHA_RE.test(roots.headCommit.trim());

      if (validHead) {
        return {
          isGitRepo: true,
          mode: "git-worktree",
          mainRepoRoot: normSlash(roots.mainRepoRoot),
          headCommit: roots.headCommit.trim().toLowerCase(),
        };
      }
    } catch {
      // Graceful degradation on any Git detection failure
    }

    return {
      isGitRepo: false,
      mode: "single-workspace-fallback",
      mainRepoRoot: null,
      headCommit: null,
    };
  }

  _materializeSnapshot({
    anchorId,
    sourceDir,
    modeInfo,
    headCommitOverride = null,
    copyDirtyDelta = true,
  }) {
    const worktreeRunDir = this._resolveWorktreeRunDir();
    fs.mkdirSync(worktreeRunDir, { recursive: true });
    const destPath = path.resolve(path.join(worktreeRunDir, assertSafeId(anchorId, "anchorId")));
    if (!isPathInsideRoot(destPath, worktreeRunDir)) {
      throw createCodedError("INVALID_IDENTIFIER", `Anchor path escapes worktreeRunDir for '${anchorId}'.`);
    }
    this._assertDestOutsideRepo(destPath, modeInfo);

    if (modeInfo.mode === "git-worktree") {
      const targetHead = headCommitOverride || modeInfo.headCommit;
      try {
        execGitSync([
          "--no-optional-locks",
          "-C",
          modeInfo.mainRepoRoot,
          "worktree",
          "add",
          "--detach",
          destPath,
          targetHead,
        ]);
      } catch (err) {
        throw createCodedError(
          "WORKTREE_CREATE_FAILED",
          `Failed to create detached Git worktree '${anchorId}': ${formatGitExecError(err)}`
        );
      }

      let dirtySync = { copied: [], deleted: [] };
      if (copyDirtyDelta && sourceDir && fs.existsSync(sourceDir)) {
        const srcRoots = resolveGitRoots(sourceDir);
        const srcGitRoot = srcRoots.isGitRepo && srcRoots.cwdRoot ? srcRoots.cwdRoot : sourceDir;
        dirtySync = syncGitDirtyDelta(srcGitRoot, destPath);
      }
      const wsHash = computeSafeWorkspaceHash(destPath);
      return {
        destPath,
        headCommit: targetHead,
        workspaceHash: wsHash.hash,
        entryCount: wsHash.entryCount,
        dirtySync,
      };
    }

    // Non-Git graceful fallback: external snapshot directory copy
    const copiedCount = copyDirectorySnapshot(sourceDir || this.workspaceDir, destPath);
    const wsHash = computeSafeWorkspaceHash(destPath);
    return {
      destPath,
      headCommit: null,
      workspaceHash: wsHash.hash,
      entryCount: copiedCount,
      dirtySync: { copied: [], deleted: [] },
    };
  }

  _createAnchorSnapshot({
    kind,
    prefix,
    label,
    lockId = null,
    status = "active",
    setLatestCleanroom = false,
    setActiveVerification = false,
    sourceDir = null,
    headCommitOverride = null,
    copyDirtyDelta = true,
    extraMeta = {},
    vendor = null,
  }) {
    const runPaths = this._requireRunPaths();
    const modeInfo = this.detectMode();
    const anchorId = this._makeAnchorId(prefix, label);
    const nowIso = this._nowIso();

    const snap = this._materializeSnapshot({
      anchorId,
      sourceDir: sourceDir || this.workspaceDir,
      modeInfo,
      headCommitOverride,
      copyDirtyDelta,
    });

    const fallbackInfo =
      modeInfo.mode === "single-workspace-fallback"
        ? buildNonGitFallbackMetadata(snap.destPath)
        : null;

    const reg = registerWorktreeAnchor(
      runPaths,
      {
        anchorId,
        kind,
        status,
        mode: modeInfo.mode,
        path: snap.destPath,
        headCommit: snap.headCommit,
        workspaceHash: snap.workspaceHash,
        lockId,
        vendor,
        createdAt: nowIso,
        meta: {
          label: String(label || kind),
          mode: modeInfo.mode,
          sourceWorkspaceDir: normSlash(sourceDir || this.workspaceDir),
          dirtyCopiedCount: snap.dirtySync.copied.length,
          dirtyDeletedCount: snap.dirtySync.deleted.length,
          ...(fallbackInfo ? { fallback: true, serializedProtection: true } : {}),
          ...extraMeta,
        },
      },
      { setLatestCleanroom, setActiveVerification, nowIso }
    );

    appendSpineEvent(runPaths, {
      type: SPINE_EVENT_TYPES.ANCHOR_FROZEN,
      actorRole: "worktree_manager",
      actorVendor: vendor,
      lockId,
      summary: `Anchored ${kind} snapshot '${anchorId}' (${modeInfo.mode})`,
      meta: {
        anchorId,
        kind,
        status,
        mode: modeInfo.mode,
        headCommit: snap.headCommit,
        workspaceHash: snap.workspaceHash,
      },
      nowIso,
    });

    return {
      ok: true,
      mode: modeInfo.mode,
      anchor: reg.anchor,
      ...(fallbackInfo
        ? {
            serializedProtection: true,
            recoveryGuidance: fallbackInfo.recoveryGuidance,
          }
        : {}),
    };
  }

  /**
   * Intervention 1: Cleanroom milestone freeze anchor (after heavy deterministic tool unlocks).
   */
  createCleanroomAnchor({ lockId = null, label = "cleanroom" } = {}) {
    return this._createAnchorSnapshot({
      kind: "cleanroom",
      prefix: "clean",
      label,
      lockId,
      status: "active",
      setLatestCleanroom: true,
      setActiveVerification: false,
    });
  }

  /**
   * Intervention 2: Non-blocking read-only blind-review snapshot anchor.
   */
  createBlindReviewAnchor({ label = "blind_review" } = {}) {
    return this._createAnchorSnapshot({
      kind: "blind_review",
      prefix: "blind",
      label,
      status: "active",
      setLatestCleanroom: false,
      setActiveVerification: true,
      extraMeta: { readOnly: true },
    });
  }

  /**
   * Ruling suspension protection: creates a `frozen` anchor immune to `disposeAllDisposableAnchors({ keepFrozen: true })`.
   */
  freezeRulingAnchor({ label = "ruling_freeze" } = {}) {
    // 防退化因果说明: 挂起待主理人裁决态必须将当前干净现场冻结为 status="frozen" 的 ruling_freeze 锚点，确保无限期零算力等待期间不会被常规清理误删（ARCHITECTURE.md §3.2 链路四）。
    return this._createAnchorSnapshot({
      kind: "ruling_freeze",
      prefix: "ruling",
      label,
      status: "frozen",
      setLatestCleanroom: false,
      setActiveVerification: false,
      extraMeta: { frozenForRuling: true, zeroComputeFreeze: true },
    });
  }

  /**
   * Intervention 3a: Cleanroom rollback / re-brain reset spawning a clean worktree from
   * the designated (or latest) cleanroom anchor without touching main repo commit history.
   */
  resetToCleanroomAnchor({ anchorId = null, preserveDiffs = false } = {}) {
    const runPaths = this._requireRunPaths();
    const state = loadRunState(runPaths);
    const modeInfo = this.detectMode();

    const resolvedSourceId = anchorId || state.worktreeAnchors?.latestCleanroomAnchorId || null;
    let sourceAnchor = null;
    if (resolvedSourceId) {
      sourceAnchor = state.worktreeAnchors?.anchors?.[resolvedSourceId] || null;
      if (!sourceAnchor) {
        throw createCodedError(
          "UNKNOWN_ANCHOR_ID",
          `Cleanroom anchor '${resolvedSourceId}' is not registered in run state.`
        );
      }
      if (sourceAnchor.status === "disposed" || !sourceAnchor.path || !fs.existsSync(sourceAnchor.path)) {
        throw createCodedError(
          "ANCHOR_UNAVAILABLE",
          `Cleanroom anchor '${resolvedSourceId}' has been disposed or is missing on disk.`
        );
      }
    }

    // 防退化因果说明: 二振换脑复位必须从净室锚点拉起独立干净副本，严禁在沾满旧脑试错残骸的主工作区直接打第三层创可贴补丁（Redline #5）。
    const hasCleanroomSource = Boolean(sourceAnchor && sourceAnchor.path);
    const res = this._createAnchorSnapshot({
      kind: "rebrain_reset",
      prefix: "reset",
      label: resolvedSourceId ? "from_cleanroom" : "from_head",
      status: "active",
      setLatestCleanroom: false,
      setActiveVerification: false,
      sourceDir: hasCleanroomSource ? sourceAnchor.path : this.workspaceDir,
      headCommitOverride: sourceAnchor?.headCommit || modeInfo.headCommit,
      // When resetting from cleanroom anchor, materialize the cleanroom snapshot;
      // when no cleanroom anchor exists yet in Git mode, start clean at HEAD unless preserveDiffs=true.
      copyDirtyDelta: hasCleanroomSource || Boolean(preserveDiffs),
      extraMeta: {
        sourceAnchorId: resolvedSourceId,
        preserveDiffs: Boolean(preserveDiffs),
      },
    });

    // If preserveDiffs=true on top of an existing cleanroom anchor, overlay current workspace changes
    if (preserveDiffs && hasCleanroomSource && res.anchor?.path && fs.existsSync(res.anchor.path)) {
      if (modeInfo.mode === "git-worktree") {
        const srcRoots = resolveGitRoots(this.workspaceDir);
        syncGitDirtyDelta(srcRoots.cwdRoot || this.workspaceDir, res.anchor.path);
      } else {
        copyDirectorySnapshot(this.workspaceDir, res.anchor.path);
      }
      const updatedHash = computeSafeWorkspaceHash(res.anchor.path);
      const patched = updateWorktreeAnchorStatus(
        runPaths,
        res.anchor.anchorId,
        { workspaceHash: updatedHash.hash },
        { nowIso: this._nowIso() }
      );
      res.anchor = patched.anchor;
    }

    return {
      ...res,
      sourceAnchorId: resolvedSourceId,
    };
  }

  /**
   * Intervention 3b: Spawns isolated sibling worktrees from the cleanroom anchor
   * snapshot for deep-water heterogeneous parallel racing (Redlines #3 & #6).
   */
  createParallelRaceWorktrees({ sourceAnchorId = null, racers = [] } = {}) {
    const runPaths = this._requireRunPaths();
    const state = loadRunState(runPaths);
    const modeInfo = this.detectMode();

    if (!Array.isArray(racers) || racers.length === 0) {
      throw createCodedError(
        "INVALID_RACE_CONFIG",
        "createParallelRaceWorktrees requires at least one racer specification."
      );
    }

    const resolvedSourceId = sourceAnchorId || state.worktreeAnchors?.latestCleanroomAnchorId || null;
    let sourceAnchor = null;
    if (resolvedSourceId) {
      sourceAnchor = state.worktreeAnchors?.anchors?.[resolvedSourceId] || null;
      if (!sourceAnchor) {
        throw createCodedError(
          "UNKNOWN_ANCHOR_ID",
          `Race source anchor '${resolvedSourceId}' is not registered in run state.`
        );
      }
      if (sourceAnchor.status === "disposed" || !sourceAnchor.path || !fs.existsSync(sourceAnchor.path)) {
        throw createCodedError(
          "ANCHOR_UNAVAILABLE",
          `Race source anchor '${resolvedSourceId}' has been disposed or is missing on disk.`
        );
      }
    }

    const raceId = this._makeAnchorId("race");
    const baseSourceDir = sourceAnchor?.path || this.workspaceDir;
    const baseHead = sourceAnchor?.headCommit || modeInfo.headCommit;
    const worktreeRunDir = this._resolveWorktreeRunDir();
    fs.mkdirSync(worktreeRunDir, { recursive: true });

    // Capture exact race-base metadata so adoptWinningBranch computes the exact net delta
    // even when cleanroom anchor has uncommitted outputs or runs in non-Git fallback mode.
    let baseMetaFile = null;
    let autoBaseSnapshotDir = null;
    if (modeInfo.mode === "git-worktree") {
      const baseRoots = resolveGitRoots(baseSourceDir);
      const baseGitRoot = baseRoots.isGitRepo && baseRoots.cwdRoot ? baseRoots.cwdRoot : baseSourceDir;
      const dirtyMap = captureGitDirtyMap(baseGitRoot);
      baseMetaFile = path.join(worktreeRunDir, `.race_base_${raceId}.json`);
      writeJsonAtomic(baseMetaFile, {
        raceId,
        mode: "git-worktree",
        headCommit: baseHead,
        sourceAnchorId: resolvedSourceId,
        baseSourceDir: normSlash(baseGitRoot),
        dirtyMap,
      });
    } else if (!sourceAnchor) {
      // Non-Git mode with no prior cleanroom anchor: freeze a private base snapshot so exact delta is computable
      autoBaseSnapshotDir = path.join(worktreeRunDir, `.race_base_snap_${raceId}`);
      copyDirectorySnapshot(baseSourceDir, autoBaseSnapshotDir);
    }

    const branches = [];
    const createdAnchorIds = [];

    try {
      for (let i = 0; i < racers.length; i++) {
        const raw = racers[i];
        const racerObj =
          typeof raw === "string"
            ? { vendor: raw, branchId: `racer_${i + 1}_${sanitizeLabel(raw, "v")}` }
            : raw && typeof raw === "object"
              ? raw
              : {};
        const vendor = normalizeVendor(racerObj.vendor || racerObj.provider || null);
        const branchId = assertSafeId(
          racerObj.branchId || `racer_${i + 1}_${sanitizeLabel(vendor || "branch", "b")}`,
          "branchId"
        );

        // 防退化因果说明: 每个平行赛马选手必须独占一个从同一净室基准派生的隔离副本目录，物理消灭双路并发写入的磁盘踩踏撕裂（Redlines #3 & #6）。
        const created = this._createAnchorSnapshot({
          kind: "parallel_race",
          prefix: "race",
          label: `${vendor || "b"}${i + 1}`,
          status: "active",
          setLatestCleanroom: false,
          setActiveVerification: false,
          sourceDir: baseSourceDir,
          headCommitOverride: baseHead,
          copyDirtyDelta: true,
          vendor,
          extraMeta: {
            raceId,
            branchId,
            sourceAnchorId: resolvedSourceId,
            baseMetaFile: baseMetaFile ? normSlash(baseMetaFile) : null,
            autoBaseSnapshotDir: autoBaseSnapshotDir ? normSlash(autoBaseSnapshotDir) : null,
            target: racerObj.target || null,
          },
        });

        createdAnchorIds.push(created.anchor.anchorId);
        branches.push({
          branchId,
          vendor,
          target: racerObj.target || null,
          anchor: created.anchor,
        });
      }
    } catch (err) {
      // Roll back partially spawned worktrees cleanly on any creation failure
      for (const id of createdAnchorIds) {
        try {
          this.disposeAnchor(id);
        } catch {}
      }
      if (baseMetaFile) {
        try {
          rmSyncWithRetry(baseMetaFile);
        } catch {}
      }
      if (autoBaseSnapshotDir) {
        try {
          rmSyncWithRetry(autoBaseSnapshotDir);
        } catch {}
      }
      throw err;
    }

    return {
      ok: true,
      mode: modeInfo.mode,
      raceId,
      sourceAnchorId: resolvedSourceId,
      branches,
      ...(modeInfo.mode === "single-workspace-fallback"
        ? {
            serializedProtection: true,
            recoveryGuidance: buildNonGitFallbackMetadata(worktreeRunDir).recoveryGuidance,
          }
        : {}),
    };
  }

  _computeNetDeltaForAdoption(winnerAnchor, modeInfo) {
    const winnerDir = path.resolve(winnerAnchor.path);
    const upserts = []; // { rel, srcAbs }
    const deletes = []; // rel

    if (modeInfo.mode === "git-worktree") {
      let baseDirtyMap = {};
      const baseMetaPath = winnerAnchor.meta?.baseMetaFile;
      if (baseMetaPath && fs.existsSync(baseMetaPath)) {
        const loaded = readJsonSafe(baseMetaPath, null);
        if (loaded && loaded.dirtyMap && typeof loaded.dirtyMap === "object") {
          baseDirtyMap = loaded.dirtyMap;
        }
      } else if (winnerAnchor.meta?.sourceAnchorId) {
        const state = loadRunState(this.runPaths);
        const srcAnchor = state.worktreeAnchors?.anchors?.[winnerAnchor.meta.sourceAnchorId];
        if (srcAnchor?.path && fs.existsSync(srcAnchor.path)) {
          baseDirtyMap = captureGitDirtyMap(srcAnchor.path);
        }
      }

      const winnerDirtyMap = captureGitDirtyMap(winnerDir);
      const unionRels = [...new Set([...Object.keys(baseDirtyMap), ...Object.keys(winnerDirtyMap)])].sort(
        codepointCmp
      );

      for (const rel of unionRels) {
        if (!isSafeRelativeTarget(rel)) continue;
        const winAbs = path.resolve(winnerDir, rel);
        if (!isPathInsideRoot(winAbs, winnerDir)) continue;

        let winExistsFile = false;
        let winSha = null;
        try {
          const st = fs.lstatSync(winAbs);
          if (st.isFile()) {
            winExistsFile = true;
            winSha = sha256Digest(normalizeBytesForHash(fs.readFileSync(winAbs)));
          }
        } catch {
          winExistsFile = false;
        }

        const inBase = Object.prototype.hasOwnProperty.call(baseDirtyMap, rel);
        if (!inBase) {
          // File was clean at HEAD in race base, and differs from HEAD in winner -> net change by winner
          if (winExistsFile) upserts.push({ rel, srcAbs: winAbs });
          else deletes.push(rel);
        } else {
          const baseEntry = baseDirtyMap[rel];
          if (winExistsFile) {
            if (!baseEntry.exists || winSha !== baseEntry.sha256) {
              upserts.push({ rel, srcAbs: winAbs });
            }
          } else if (baseEntry.exists) {
            deletes.push(rel);
          }
        }
      }

      return { upserts, deletes };
    }

    // Non-Git fallback delta: diff base snapshot directory against winner directory
    let baseDir = null;
    if (winnerAnchor.meta?.sourceAnchorId) {
      const state = loadRunState(this.runPaths);
      const srcAnchor = state.worktreeAnchors?.anchors?.[winnerAnchor.meta.sourceAnchorId];
      if (srcAnchor?.path && fs.existsSync(srcAnchor.path)) {
        baseDir = path.resolve(srcAnchor.path);
      }
    }
    if (!baseDir && winnerAnchor.meta?.autoBaseSnapshotDir && fs.existsSync(winnerAnchor.meta.autoBaseSnapshotDir)) {
      baseDir = path.resolve(winnerAnchor.meta.autoBaseSnapshotDir);
    }

    const baseFiles = baseDir ? buildFileHashMap(baseDir) : new Map();
    const winFiles = buildFileHashMap(winnerDir);
    const unionRels = [...new Set([...baseFiles.keys(), ...winFiles.keys()])].sort(codepointCmp);

    for (const rel of unionRels) {
      if (!isSafeRelativeTarget(rel)) continue;
      const b = baseFiles.get(rel);
      const w = winFiles.get(rel);
      if (w) {
        if (!b || b.sha256 !== w.sha256) {
          upserts.push({ rel, srcAbs: w.abs });
        }
      } else if (b) {
        deletes.push(rel);
      }
    }

    return { upserts, deletes };
  }

  _applyDeltaAtomically(targetDir, { upserts, deletes }) {
    const absTarget = path.resolve(targetDir);
    fs.mkdirSync(absTarget, { recursive: true });

    // Pre-read all winner payloads & capture target backups so failure rolls back atomically
    const stagedWrites = [];
    for (const item of upserts) {
      const dstAbs = path.resolve(absTarget, item.rel);
      if (!isPathInsideRoot(dstAbs, absTarget)) {
        throw createCodedError(
          "INVALID_ADOPT_PATH",
          `Adoption path '${item.rel}' escapes targetWorkspaceDir.`
        );
      }
      const nextBuf = fs.readFileSync(item.srcAbs);
      const hadPrev = fs.existsSync(dstAbs) && fs.statSync(dstAbs).isFile();
      const prevBuf = hadPrev ? fs.readFileSync(dstAbs) : null;
      stagedWrites.push({ rel: item.rel, dstAbs, nextBuf, hadPrev, prevBuf });
    }

    const stagedDeletes = [];
    for (const rel of deletes) {
      const dstAbs = path.resolve(absTarget, rel);
      if (!isPathInsideRoot(dstAbs, absTarget)) {
        throw createCodedError(
          "INVALID_ADOPT_PATH",
          `Deletion path '${rel}' escapes targetWorkspaceDir.`
        );
      }
      const hadPrev = fs.existsSync(dstAbs) && fs.statSync(dstAbs).isFile();
      const prevBuf = hadPrev ? fs.readFileSync(dstAbs) : null;
      stagedDeletes.push({ rel, dstAbs, hadPrev, prevBuf });
    }

    const appliedWrites = [];
    const appliedDeletes = [];
    try {
      for (const w of stagedWrites) {
        writeFileAtomically(w.dstAbs, w.nextBuf);
        appliedWrites.push(w);
      }
      for (const d of stagedDeletes) {
        if (fs.existsSync(d.dstAbs)) {
          fs.rmSync(d.dstAbs, { force: true });
          pruneEmptyParentDirs(path.dirname(d.dstAbs), absTarget);
          appliedDeletes.push(d);
        }
      }
    } catch (err) {
      // Atomic rollback on partial write failure
      for (const d of appliedDeletes.reverse()) {
        if (d.hadPrev && d.prevBuf !== null) {
          try {
            writeFileAtomically(d.dstAbs, d.prevBuf);
          } catch {}
        }
      }
      for (const w of appliedWrites.reverse()) {
        try {
          if (w.hadPrev && w.prevBuf !== null) {
            writeFileAtomically(w.dstAbs, w.prevBuf);
          } else if (fs.existsSync(w.dstAbs)) {
            fs.rmSync(w.dstAbs, { force: true });
          }
        } catch {}
      }
      throw err;
    }

    return {
      upserted: stagedWrites.map((w) => w.rel),
      deleted: stagedDeletes.filter((d) => d.hadPrev).map((d) => d.rel),
    };
  }

  /**
   * Atomically adopts the winning parallel-race branch's net file delta into
   * `targetWorkspaceDir` and tears down ALL loser + winner race worktrees with ZERO residue.
   */
  adoptWinningBranch({ winnerAnchorId, loserAnchorIds = [], targetWorkspaceDir = null } = {}) {
    const runPaths = this._requireRunPaths();
    const state = loadRunState(runPaths);
    const modeInfo = this.detectMode();

    const safeWinnerId = assertSafeId(winnerAnchorId, "winnerAnchorId");
    const winnerAnchor = state.worktreeAnchors?.anchors?.[safeWinnerId];
    if (!winnerAnchor) {
      throw createCodedError(
        "UNKNOWN_ANCHOR_ID",
        `Winning worktree anchor '${safeWinnerId}' is not registered.`
      );
    }
    if (!winnerAnchor.path || !fs.existsSync(winnerAnchor.path)) {
      throw createCodedError(
        "ANCHOR_UNAVAILABLE",
        `Winning worktree anchor '${safeWinnerId}' is missing on disk.`
      );
    }

    const absTarget = path.resolve(String(targetWorkspaceDir || this.workspaceDir));
    const delta = this._computeNetDeltaForAdoption(winnerAnchor, modeInfo);

    // 防退化因果说明: 优胜分支合入必须以净增量原子落盘并在落盘后立即清退全部赛马副本（含胜者与所有落败分支），确保主工作区无半成品污染且磁盘与 git worktree list 零残留（Redline #6）。
    const appliedDelta = withStateLock(runPaths.runDir, () =>
      this._applyDeltaAtomically(absTarget, delta)
    );

    const postAdoptHash = computeSafeWorkspaceHash(absTarget);

    // Collect every loser anchor (explicit + any remaining siblings of the same raceId) plus winner
    const raceId = winnerAnchor.meta?.raceId || null;
    const toClean = new Set(
      (Array.isArray(loserAnchorIds) ? loserAnchorIds : []).filter(Boolean)
    );
    if (raceId) {
      for (const anc of Object.values(state.worktreeAnchors?.anchors || {})) {
        if (anc && anc.meta?.raceId === raceId && anc.status !== "disposed") {
          toClean.add(anc.anchorId);
        }
      }
    }
    toClean.add(safeWinnerId);

    const nowIso = this._nowIso();
    const cleanedAnchorIds = [];

    // Annotate winner outcome metadata before disposal
    updateWorktreeAnchorStatus(
      runPaths,
      safeWinnerId,
      {
        meta: {
          ...(winnerAnchor.meta || {}),
          adopted: true,
          adoptedAt: nowIso,
          adoptedInto: normSlash(absTarget),
          postAdoptWorkspaceHash: postAdoptHash.hash,
        },
      },
      { nowIso }
    );

    // Remove temporary race-base metadata / auto-snapshot files (never removing registered cleanroom anchors)
    const baseMetaFile = winnerAnchor.meta?.baseMetaFile;
    if (baseMetaFile && fs.existsSync(baseMetaFile)) {
      try {
        rmSyncWithRetry(baseMetaFile);
      } catch {}
    }
    const autoBaseSnapshotDir = winnerAnchor.meta?.autoBaseSnapshotDir;
    if (autoBaseSnapshotDir && fs.existsSync(autoBaseSnapshotDir)) {
      try {
        rmSyncWithRetry(autoBaseSnapshotDir);
      } catch {}
    }

    for (const ancId of toClean) {
      const disp = this.disposeAnchor(ancId);
      if (disp.removed || disp.ok) {
        cleanedAnchorIds.push(ancId);
      }
    }

    // Final git worktree prune pass to guarantee zero stale git metadata
    if (modeInfo.mode === "git-worktree" && modeInfo.mainRepoRoot) {
      try {
        execGitSync(["--no-optional-locks", "-C", modeInfo.mainRepoRoot, "worktree", "prune"]);
      } catch {}
    }

    return {
      ok: true,
      mode: modeInfo.mode,
      adoptedAnchorId: safeWinnerId,
      cleanedAnchorIds: cleanedAnchorIds.sort(codepointCmp),
      appliedDelta,
      postAdoptWorkspaceHash: postAdoptHash.hash,
    };
  }

  /**
   * Cleanly removes a single anchor's worktree/snapshot directory and marks it `disposed`.
   * Idempotent if already disposed or missing.
   */
  disposeAnchor(anchorId) {
    const runPaths = this._requireRunPaths();
    const safeId = assertSafeId(anchorId, "anchorId");
    const state = loadRunState(runPaths);
    const anchor = state.worktreeAnchors?.anchors?.[safeId];
    if (!anchor) {
      return { ok: true, anchorId: safeId, removed: false };
    }

    const modeInfo = this.detectMode();
    const worktreeRunDir = this._resolveWorktreeRunDir();
    let removed = false;

    if (anchor.path) {
      const absPath = path.resolve(anchor.path);
      // 防退化因果说明: 回收销毁副本前必须校验路径严格落于 worktreeRunDir 内部且绝非主工作区或主仓库根目录，防止任何路径异常误删用户源代码。
      const safeToDelete =
        isPathInsideRoot(absPath, worktreeRunDir) &&
        !isPathInsideRoot(this.workspaceDir, absPath) &&
        !(modeInfo.mainRepoRoot && isPathInsideRoot(modeInfo.mainRepoRoot, absPath));

      if (safeToDelete) {
        const existed = fs.existsSync(absPath);
        if (modeInfo.mode === "git-worktree" && modeInfo.mainRepoRoot) {
          try {
            execGitSync([
              "--no-optional-locks",
              "-C",
              modeInfo.mainRepoRoot,
              "worktree",
              "remove",
              "--force",
              absPath,
            ]);
          } catch {
            // Retry once on transient Windows file lock, then fall back to rmSyncWithRetry + prune
            sleepMs(50);
            try {
              execGitSync([
                "--no-optional-locks",
                "-C",
                modeInfo.mainRepoRoot,
                "worktree",
                "remove",
                "--force",
                absPath,
              ]);
            } catch {}
          }
          if (fs.existsSync(absPath)) {
            rmSyncWithRetry(absPath);
          }
          try {
            execGitSync(["--no-optional-locks", "-C", modeInfo.mainRepoRoot, "worktree", "prune"]);
          } catch {}
          removed = existed && !fs.existsSync(absPath);
        } else if (existed) {
          rmSyncWithRetry(absPath);
          removed = !fs.existsSync(absPath);
        }
      }
    }

    // Also clean race base sidecar if this was the last active anchor for a failed race
    const baseMetaFile = anchor.meta?.baseMetaFile;
    const autoBaseSnapshotDir = anchor.meta?.autoBaseSnapshotDir;
    const raceId = anchor.meta?.raceId;
    if (raceId && (baseMetaFile || autoBaseSnapshotDir)) {
      const otherActiveSiblings = Object.values(state.worktreeAnchors?.anchors || {}).filter(
        (a) => a && a.anchorId !== safeId && a.meta?.raceId === raceId && a.status !== "disposed"
      );
      if (otherActiveSiblings.length === 0) {
        if (baseMetaFile && fs.existsSync(baseMetaFile)) {
          try {
            rmSyncWithRetry(baseMetaFile);
          } catch {}
        }
        if (autoBaseSnapshotDir && fs.existsSync(autoBaseSnapshotDir)) {
          try {
            rmSyncWithRetry(autoBaseSnapshotDir);
          } catch {}
        }
      }
    }

    if (anchor.status !== "disposed") {
      updateWorktreeAnchorStatus(
        runPaths,
        safeId,
        { status: "disposed" },
        { nowIso: this._nowIso() }
      );
    }

    return { ok: true, anchorId: safeId, removed };
  }

  /**
   * Disposes all non-disposed anchors, strictly protecting `ruling_freeze` / `frozen`
   * anchors when `keepFrozen === true` (default).
   */
  disposeAllDisposableAnchors({ keepFrozen = true } = {}) {
    const runPaths = this._requireRunPaths();
    const state = loadRunState(runPaths);
    const disposedIds = [];

    for (const anchor of Object.values(state.worktreeAnchors?.anchors || {})) {
      if (!anchor || anchor.status === "disposed") continue;
      // 防退化因果说明: 当 keepFrozen=true 时，严禁清理 status="frozen" 或 kind="ruling_freeze" 的主理人裁决冻结锚点，保障跨天热注入续跑现场完好无损。
      if (keepFrozen && (anchor.status === "frozen" || anchor.kind === "ruling_freeze")) {
        continue;
      }
      this.disposeAnchor(anchor.anchorId);
      disposedIds.push(anchor.anchorId);
    }

    disposedIds.sort(codepointCmp);
    return { ok: true, disposedIds };
  }
}
