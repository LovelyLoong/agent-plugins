/**
 * Worktree initialization, uncommitted-diff mirroring, hook execution, and truthful slot reset.
 *
 * CRITICAL INVARIANTS:
 *  - Every subprocess uses `stdio: ["ignore", "pipe", "pipe"]` so MCP JSON-RPC stdout is never corrupted.
 *  - `resetBorrowedSlot` NEVER swallows errors: returns `{ ok: true, error: null } | { ok: false, error }` so
 *    the broker can quarantine failing slots in `taintedSlots` (`SLOT_QUARANTINED`).
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { normKey, normSlash } from "./process-scan.mjs";
import { cleanSideEffects, inspectSlotBorrowSafety } from "./slots.mjs";
import { computeWorkspaceHash } from "./workspace-hash.mjs";

function runConfiguredHook(hookCfg, { mainRepoRoot, slotPath }) {
  if (!hookCfg || typeof hookCfg !== "object") return;
  if (process.platform === "win32" && hookCfg.windowsPowershell) {
    const scriptPath = path.isAbsolute(hookCfg.windowsPowershell)
      ? hookCfg.windowsPowershell
      : path.join(mainRepoRoot, hookCfg.windowsPowershell);
    if (!fs.existsSync(scriptPath)) return;
    const expandedArgs = (Array.isArray(hookCfg.args) ? hookCfg.args : []).map((a) =>
      String(a)
        .replace(/\{\{slotPath\}\}/g, slotPath)
        .replace(/\{\{mainRepoRoot\}\}/g, mainRepoRoot)
    );
    spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...expandedArgs], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30000,
    });
  }
}

export function ensurePoolWorktreeInitialized(mainRepoRoot, slotPath, cfg, runningProcs = [], { projectSubdir = "" } = {}) {
  let created = false;
  let headSha = null;
  if (!fs.existsSync(path.join(slotPath, ".git"))) {
    headSha = execFileSync("git", ["--no-optional-locks", "-C", mainRepoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    execFileSync("git", ["-C", mainRepoRoot, "worktree", "add", "--detach", slotPath, headSha], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    created = true;

    // Optional Library warm-copy on Windows when main Unity is idle. Library lives next to the
    // Unity project (which may be a subfolder of the repo), and a running Editor reports that
    // project folder, not the repo root.
    const mainProject = projectSubdir ? path.join(mainRepoRoot, projectSubdir) : mainRepoRoot;
    const slotProject = projectSubdir ? path.join(slotPath, projectSubdir) : slotPath;
    const mainBusy = runningProcs.some((p) => p.projectKey === normKey(mainProject));
    const mainLib = path.join(mainProject, "Library");
    const dstLib = path.join(slotProject, "Library");
    if (!mainBusy && fs.existsSync(mainLib) && !fs.existsSync(dstLib) && process.platform === "win32") {
      spawnSync("robocopy", [mainLib, dstLib, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/MT:8", "/R:1", "/W:1"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    }
  }
  runConfiguredHook(cfg.postInitHook, { mainRepoRoot, slotPath });
  return { created, headSha };
}

export function resetBorrowedSlot(dstSlotPath, mainRepoRoot, cfg) {
  if (normKey(dstSlotPath) === normKey(mainRepoRoot)) {
    const se = cleanSideEffects(dstSlotPath, cfg);
    if (!se.ok) {
      return {
        ok: false,
        error: `side_effect_cleanup_failed: ${se.errors.map((e) => `${e.path}: ${e.error}`).join("; ")}`,
      };
    }
    return { ok: true, error: null };
  }
  try {
    const headSha = execFileSync("git", ["--no-optional-locks", "-C", mainRepoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    execFileSync("git", ["-C", dstSlotPath, "reset", "--hard"], { stdio: ["ignore", "pipe", "pipe"] });
    execFileSync("git", ["-C", dstSlotPath, "clean", "-fd"], { stdio: ["ignore", "pipe", "pipe"] });
    execFileSync("git", ["-C", dstSlotPath, "checkout", "--detach", "--force", headSha], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const se = cleanSideEffects(dstSlotPath, cfg);
    if (!se.ok) {
      return {
        ok: false,
        error: `side_effect_cleanup_failed: ${se.errors.map((e) => `${e.path}: ${e.error}`).join("; ")}`,
      };
    }
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err?.stderr?.toString?.("utf8")?.trim() || err.message || String(err) };
  }
}

export function syncWorkingTreeToSlot(
  srcRoot,
  dstSlotPath,
  { state, runningProcs, cfg, hashPolicy, freshlyCreated = false, freshHeadSha = null, slotKey = null }
) {
  if (normKey(srcRoot) === normKey(dstSlotPath)) {
    const snap = computeWorkspaceHash(dstSlotPath, hashPolicy);
    return {
      synced: false,
      skippedReset: false,
      headCommit: snap.headCommit,
      slotCodeHash: snap.hash,
      hashPolicyDigest: snap.hashPolicyDigest,
    };
  }

  // Slots are keyed by their Unity project folder (what a running Editor reports), which differs
  // from the worktree root when the project lives in a repo subfolder.
  const dstKey = slotKey || normKey(dstSlotPath);
  if (freshlyCreated) {
    if (state?.taintedSlots && state.taintedSlots[dstKey]) {
      const reason = `quarantined_slot (${state.taintedSlots[dstKey].reason})`;
      const err = new Error(`Refusing to overwrite destination worktree '${dstSlotPath}': ${reason}`);
      err.code = "SLOT_QUARANTINED";
      err.details = { dstSlotPath, reason };
      throw err;
    }
    const proc = (runningProcs || []).find((p) => p.projectKey === dstKey);
    const managed = state?.managedUnity?.[dstKey];
    if (proc && (!managed || managed.pid !== proc.pid || proc.external)) {
      const reason = `external_unity_running (PID ${proc.pid})`;
      const err = new Error(`Refusing to overwrite destination worktree '${dstSlotPath}': ${reason}`);
      err.code = "DIRTY_SLOT_PROTECTED";
      err.details = { dstSlotPath, reason };
      throw err;
    }
  } else {
    const safety = inspectSlotBorrowSafety(
      { path: normSlash(dstSlotPath), key: dstKey, exists: fs.existsSync(path.join(dstSlotPath, ".git")) },
      state || { managedUnity: {}, taintedSlots: {} },
      runningProcs || [],
      cfg
    );
    if (!safety.safe) {
      const err = new Error(`Refusing to overwrite destination worktree '${dstSlotPath}': ${safety.reason}`);
      err.code = safety.tainted ? "SLOT_QUARANTINED" : "DIRTY_SLOT_PROTECTED";
      err.details = { dstSlotPath, reason: safety.reason };
      throw err;
    }
  }

  const srcHead = execFileSync("git", ["--no-optional-locks", "-C", srcRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

  const skipReset = Boolean(freshlyCreated && freshHeadSha && freshHeadSha === srcHead);

  try {
    if (!skipReset) {
      execFileSync("git", ["-C", dstSlotPath, "reset", "--hard"], { stdio: ["ignore", "pipe", "pipe"] });
      execFileSync("git", ["-C", dstSlotPath, "clean", "-fd"], { stdio: ["ignore", "pipe", "pipe"] });
      execFileSync("git", ["-C", dstSlotPath, "checkout", "--detach", "--force", srcHead], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    const patchBuf = execFileSync("git", ["--no-optional-locks", "-C", srcRoot, "diff", srcHead, "--binary"], {
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (patchBuf.length > 0) {
      execFileSync("git", ["-C", dstSlotPath, "apply", "--binary", "--whitespace=nowarn"], {
        input: patchBuf,
        maxBuffer: 128 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }

    const untrackedBuf = execFileSync(
      "git",
      ["--no-optional-locks", "-C", srcRoot, "-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "-z"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    const excludes = [
      ...(cfg.syncExcludePaths || []),
      ...(hashPolicy?.ignorePaths || []),
    ].map((p) => String(p).replace(/\\/g, "/"));

    const untrackedFiles = untrackedBuf
      .toString("utf8")
      .split("\0")
      .map((s) => s.replace(/\\/g, "/"))
      .filter((rel) => rel && !excludes.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p)));

    for (const rel of untrackedFiles) {
      const srcFile = path.join(srcRoot, rel);
      const dstFile = path.join(dstSlotPath, rel);
      if (!fs.existsSync(srcFile) || !fs.statSync(srcFile).isFile()) continue;
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
    }

    const se = cleanSideEffects(dstSlotPath, cfg);
    if (!se.ok) {
      throw new Error(`side_effect_cleanup_failed: ${se.errors.map((e) => `${e.path}: ${e.error}`).join("; ")}`);
    }
    // "post sync" means the slot now mirrors the source: committed state, uncommitted diff and
    // untracked files are all in place (e.g. a hook that copies ignored assets sees the final tree).
    runConfiguredHook(cfg.postSyncHook, { mainRepoRoot: srcRoot, slotPath: dstSlotPath });
    const snap = computeWorkspaceHash(dstSlotPath, hashPolicy);
    return {
      synced: true,
      skippedReset: skipReset,
      headCommit: snap.headCommit,
      untrackedCount: untrackedFiles.length,
      patchBytes: patchBuf.length,
      slotCodeHash: snap.hash,
      hashPolicyDigest: snap.hashPolicyDigest,
    };
  } catch (syncErr) {
    const rb = resetBorrowedSlot(dstSlotPath, srcRoot, cfg);
    if (!rb.ok) {
      syncErr.rollbackFailed = true;
      syncErr.rollbackResult = rb;
      syncErr.taintReason = `sync_rollback_failed: ${rb.error}`;
    }
    throw syncErr;
  }
}
