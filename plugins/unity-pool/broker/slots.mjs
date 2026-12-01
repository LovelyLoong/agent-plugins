/**
 * Slot discovery, config resolution (global _mq/config.json + repo .unity-pool.json + dataDir/config.json),
 * dirty-slot & taintedSlots borrow safety inspection, and rule-driven side-effect cleanup.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { writeJsonAtomic } from "./fs-lock.mjs";
import { computeRepoKey } from "./receipt-store.mjs";
import { normKey, normSlash, readProjectUnityVersion } from "./process-scan.mjs";

export function getStateBaseDir(override = null) {
  return (
    override ||
    process.env.UNITY_POOL_STATE_DIR ||
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "UnityPool")
  );
}

export function getMachineQuotaDir(stateBaseOverride = null) {
  const dir = path.join(getStateBaseDir(stateBaseOverride), "_mq");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getRepoDataDir(mainRepoRoot, stateBaseOverride = null) {
  const dir = path.join(getStateBaseDir(stateBaseOverride), computeRepoKey(mainRepoRoot));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadGlobalConfig(quotaDir, overrides = {}) {
  const cfgPath = path.join(quotaDir, "config.json");
  const base = { schemaVersion: "1.0.0", maxConcurrentUnity: 3 };
  let persisted = {};
  if (fs.existsSync(cfgPath)) {
    try {
      persisted = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {}
  } else {
    writeJsonAtomic(cfgPath, base);
  }
  const merged = { ...base, ...persisted };
  if (overrides.maxConcurrentUnity !== undefined) {
    merged.maxConcurrentUnity = Math.max(1, Number(overrides.maxConcurrentUnity));
  }
  return merged;
}

export function saveGlobalConfig(quotaDir, cfg) {
  writeJsonAtomic(path.join(quotaDir, "config.json"), cfg);
}

export function loadRepoPoolJson(mainRepoRoot) {
  const p = path.join(mainRepoRoot, ".unity-pool.json");
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

export function defaultRepoConfig(mainRepoRoot) {
  const repoFile = loadRepoPoolJson(mainRepoRoot);
  return {
    schemaVersion: "1.0.0",
    driver: repoFile.driver || "auto",
    mainPolicy: repoFile.mainPolicy || "attach-only",
    maxWorktrees: Number(repoFile.maxWorktrees ?? 2),
    leaseTtlSeconds: Number(repoFile.leaseTtlSeconds ?? 360),
    queueTimeoutSeconds: Number(repoFile.queueTimeoutSeconds ?? 600),
    idleKeepaliveSeconds: Number(repoFile.idleKeepaliveSeconds ?? 240),
    unityVersion: readProjectUnityVersion(mainRepoRoot),
    unityExe: repoFile.unityExe || null,
    unicliExe: repoFile.unicliExe || null,
    projectSubdir: typeof repoFile.projectSubdir === "string" ? repoFile.projectSubdir : null,
    sideEffectRules: Array.isArray(repoFile.sideEffectRules) ? repoFile.sideEffectRules : [],
    syncExcludePaths: Array.isArray(repoFile.syncExcludePaths) ? repoFile.syncExcludePaths : [],
    postInitHook: repoFile.postInitHook || null,
    postSyncHook: repoFile.postSyncHook || null,
  };
}

export function loadRepoConfig(dataDir, mainRepoRoot, overrides = {}) {
  const cfgPath = path.join(dataDir, "config.json");
  const base = defaultRepoConfig(mainRepoRoot);
  let persisted = {};
  if (fs.existsSync(cfgPath)) {
    try {
      persisted = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {}
  } else {
    writeJsonAtomic(cfgPath, base);
  }
  return { ...base, ...persisted, ...overrides };
}

export function saveRepoConfig(dataDir, cfg) {
  writeJsonAtomic(path.join(dataDir, "config.json"), cfg);
}

export function emptyRepoState(mainRepoRoot) {
  return {
    version: 2,
    mainRepoRoot: normSlash(mainRepoRoot),
    leases: {},
    managedUnity: {},
    taintedSlots: {},
    queue: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadRepoState(dataDir, mainRepoRoot) {
  const stPath = path.join(dataDir, "state.json");
  if (!fs.existsSync(stPath)) return emptyRepoState(mainRepoRoot);
  try {
    const parsed = JSON.parse(fs.readFileSync(stPath, "utf8"));
    return { ...emptyRepoState(mainRepoRoot), ...parsed, taintedSlots: parsed.taintedSlots || {} };
  } catch {
    return emptyRepoState(mainRepoRoot);
  }
}

export function saveRepoState(dataDir, state) {
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(path.join(dataDir, "state.json"), state);
}

const PROJECT_SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "Library",
  "Temp",
  "Logs",
  "obj",
  "Build",
  "Builds",
  "UserSettings",
]);

function isUnityProjectDir(dir) {
  return fs.existsSync(path.join(dir, "ProjectSettings", "ProjectVersion.txt"));
}

function normalizeSubdir(rel) {
  // Plain separator swap: normSlash() resolves to an absolute path, which would turn "" into the cwd.
  const s = String(rel || "").replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/^\/+|\/+$/g, "");
  return s === "." ? "" : s;
}

function findUnityProjectDirs(rootDir, maxDepth) {
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".") || PROJECT_SCAN_SKIP_DIRS.has(ent.name)) continue;
      const child = path.join(dir, ent.name);
      if (isUnityProjectDir(child)) {
        hits.push(child);
        continue; // a Unity project never nests another one we should pick
      }
      walk(child, depth + 1);
    }
  };
  walk(rootDir, 1);
  return hits;
}

/**
 * Resolve where the Unity project lives inside the Git worktree, as a POSIX path relative to the
 * worktree root ("" when the worktree root IS the Unity project).
 *
 * Order: explicit `projectSubdir` config -> the directory the caller passed as `repo` (or one of its
 * parents up to the worktree root) when it is a Unity project -> the worktree root itself -> a single
 * Unity project found within two directory levels. Several candidates without a hint is ambiguous and
 * throws, because silently picking one would compile the wrong project.
 *
 * @returns {{ subdir: string, source: "config"|"repo-arg"|"root"|"scan"|"none", candidates?: string[] }}
 */
export function resolveUnityProjectSubdir({ mainRepoRoot, cwdRoot = null, hintDir = null, configured = null }) {
  const root = path.resolve(cwdRoot || mainRepoRoot);
  if (typeof configured === "string") {
    const subdir = normalizeSubdir(configured);
    const dir = path.join(root, subdir);
    if (!isUnityProjectDir(dir)) {
      const err = new Error(
        `Configured projectSubdir '${configured}' is not a Unity project (missing ${normSlash(path.join(dir, "ProjectSettings", "ProjectVersion.txt"))}).`
      );
      err.code = "POLICY_BLOCKED";
      throw err;
    }
    return { subdir, source: "config" };
  }

  if (hintDir) {
    let dir = path.resolve(hintDir);
    const rootKey = normKey(root);
    const inside = (d) => normKey(d) === rootKey || normKey(d).startsWith(`${rootKey}/`);
    while (inside(dir)) {
      if (isUnityProjectDir(dir)) {
        return { subdir: normalizeSubdir(path.relative(root, dir)), source: "repo-arg" };
      }
      if (normKey(dir) === rootKey) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  if (isUnityProjectDir(root)) return { subdir: "", source: "root" };

  const found = findUnityProjectDirs(root, 2);
  if (found.length === 1) {
    return { subdir: normalizeSubdir(path.relative(root, found[0])), source: "scan" };
  }
  if (found.length > 1) {
    const candidates = found.map((d) => normalizeSubdir(path.relative(root, d)));
    const err = new Error(
      `Found ${found.length} Unity projects in ${normSlash(root)} (${candidates.join(", ")}). ` +
        `Pass repo=<path to the Unity project folder> or set "projectSubdir" in .unity-pool.json.`
    );
    err.code = "POLICY_BLOCKED";
    err.details = { candidates };
    throw err;
  }
  return { subdir: "", source: "none" };
}

/**
 * Attach the Unity project location to a slot. `path` stays the Git worktree root (sync, hashing,
 * dirty checks); `projectPath` is what Unity opens; `key` identifies the slot by its Unity project,
 * because that is the path a running Unity process reports via -projectPath.
 */
export function withUnityProject(slot, projectSubdir = "") {
  const projectPath = normSlash(projectSubdir ? path.join(slot.path, projectSubdir) : slot.path);
  return { ...slot, path: normSlash(slot.path), projectPath, key: normKey(projectPath) };
}

export function listKnownWorktrees(mainRepoRoot, cfg) {
  const subdir = normalizeSubdir(cfg?.projectSubdir || "");
  const slots = new Map();
  const mainNorm = normSlash(mainRepoRoot);
  slots.set("main", withUnityProject({ slotId: "main", kind: "main", path: mainNorm, exists: true }, subdir));

  const parentDir = path.dirname(mainRepoRoot);
  const baseName = path.basename(mainRepoRoot);
  for (let i = 1; i <= Math.max(1, Number(cfg.maxWorktrees || 2)); i++) {
    const wtId = `wt${i}`;
    const wtPath = normSlash(path.join(parentDir, `${baseName}_${wtId}`));
    slots.set(
      wtId,
      withUnityProject(
        { slotId: wtId, kind: "pool-wt", path: wtPath, exists: fs.existsSync(path.join(wtPath, ".git")) },
        subdir
      )
    );
  }

  try {
    const raw = execFileSync("git", ["--no-optional-locks", "-C", mainRepoRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue;
      const wtPath = normSlash(line.slice("worktree ".length).trim());
      const wtKey = normKey(wtPath);
      const already = [...slots.values()].find((s) => normKey(s.path) === wtKey);
      if (!already) {
        const dynId = `ext:${path.basename(wtPath)}`;
        slots.set(dynId, withUnityProject({ slotId: dynId, kind: "external-wt", path: wtPath, exists: true }, subdir));
      }
    }
  } catch {}
  return slots;
}

/**
 * Rule-driven harmless engine side-effect cleanup (configured strictly via repo `.unity-pool.json`).
 * NEVER swallows delete/checkout exceptions silently: returns `{ ok, cleaned, errors }`.
 */
export function cleanSideEffects(slotPath, cfg) {
  const cleaned = [];
  const errors = [];
  for (const rule of cfg.sideEffectRules || []) {
    if (!rule || !rule.path) continue;
    const rel = String(rule.path).replace(/\\/g, "/");
    const abs = path.join(slotPath, rel);
    try {
      if (rule.mode === "restore-or-delete") {
        const st = execFileSync("git", ["--no-optional-locks", "-C", slotPath, "status", "--porcelain", "--", rel], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (st.startsWith("??")) {
          fs.rmSync(abs, { force: true });
          if (fs.existsSync(abs)) {
            throw new Error(`Path still exists after delete attempt: ${rel}`);
          }
          cleaned.push(`${rel} (untracked)`);
        } else if (st) {
          execFileSync("git", ["-C", slotPath, "checkout", "--", rel], { stdio: ["ignore", "pipe", "pipe"] });
          cleaned.push(`${rel} (restored)`);
        }
      } else if (rule.mode === "restore-if-crlf-only") {
        if (!fs.existsSync(abs)) continue;
        const rawOut = execFileSync(
          "git",
          ["--no-optional-locks", "-C", slotPath, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--", rel],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }
        );
        const statusEntries = rawOut.split("\0").filter(Boolean);
        if (statusEntries.length !== 1) continue;
        // Require strictly unstaged working-tree modification (" M") with zero staged index change (X === " ").
        const xy = statusEntries[0].slice(0, 2);
        if (xy !== " M") continue;
        const diff = execFileSync(
          "git",
          ["--no-optional-locks", "-C", slotPath, "diff", "HEAD", "--ignore-cr-at-eol", "--", rel],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }
        ).trim();
        if (!diff) {
          execFileSync("git", ["-C", slotPath, "checkout", "--", rel], { stdio: ["ignore", "pipe", "pipe"] });
          cleaned.push(`${rel} (CRLF-only)`);
        }
      }
    } catch (err) {
      const detail = err?.stderr?.toString?.("utf8")?.trim() || err?.message || String(err);
      errors.push({ path: rel, mode: rule.mode, error: detail });
    }
  }
  return { ok: errors.length === 0, cleaned, errors };
}

/**
 * Checks whether a slot is safe to borrow and sync into.
 * Enforces: taintedSlots quarantine, external Unity process protection, named branch protection, dirty-tree protection.
 */
export function inspectSlotBorrowSafety(slot, state, runningProcs, cfg) {
  if (state?.taintedSlots && state.taintedSlots[slot.key]) {
    return {
      safe: false,
      tainted: true,
      reason: `quarantined_slot (${state.taintedSlots[slot.key].reason})`,
    };
  }

  if (!slot.exists || !fs.existsSync(path.join(slot.path, ".git"))) {
    return { safe: true, tainted: false, reason: "not_created_yet" };
  }

  const proc = runningProcs.find((p) => p.projectKey === slot.key);
  const managed = state?.managedUnity?.[slot.key];
  if (proc && (!managed || managed.pid !== proc.pid || proc.external)) {
    return { safe: false, tainted: false, reason: `external_unity_running (PID ${proc.pid})` };
  }

  try {
    const branch = execFileSync("git", ["--no-optional-locks", "-C", slot.path, "symbolic-ref", "-q", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (branch) return { safe: false, tainted: false, reason: `checked_out_branch (${branch})` };
  } catch {}

  try {
    const statusBuf = execFileSync(
      "git",
      ["--no-optional-locks", "-C", slot.path, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    const entries = statusBuf.toString("utf8").split("\0").filter(Boolean);
    const restoreOrDelete = new Set(
      (cfg.sideEffectRules || []).filter((r) => r.mode === "restore-or-delete").map((r) => r.path.replace(/\\/g, "/"))
    );
    const crlfOnly = new Set(
      (cfg.sideEffectRules || []).filter((r) => r.mode === "restore-if-crlf-only").map((r) => r.path.replace(/\\/g, "/"))
    );

    const dirtyFiles = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const xy = entry.slice(0, 2);
      const rel = entry.slice(3).replace(/\\/g, "/");
      if (xy.includes("R") || xy.includes("C")) i++;
      if (restoreOrDelete.has(rel)) continue;
      if (crlfOnly.has(rel) && xy === " M") {
        const realDiff = execFileSync(
          "git",
          ["--no-optional-locks", "-C", slot.path, "diff", "HEAD", "--ignore-cr-at-eol", "--", rel],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }
        ).trim();
        if (!realDiff) continue;
      }
      dirtyFiles.push(rel);
    }

    if (dirtyFiles.length > 0) {
      return {
        safe: false,
        tainted: false,
        reason: `dirty_worktree (${dirtyFiles.length} uncommitted file(s), e.g. ${dirtyFiles.slice(0, 3).join(", ")})`,
      };
    }
    return { safe: true, tainted: false, reason: "clean_detached_worktree" };
  } catch (err) {
    return { safe: false, tainted: false, reason: `git_inspect_failed (${err.message})` };
  }
}

export function deriveDefaultHashPolicy(cfg, callerPolicy = null) {
  if (callerPolicy && typeof callerPolicy === "object") {
    return {
      ignorePaths: Array.isArray(callerPolicy.ignorePaths) ? callerPolicy.ignorePaths : [],
      crlfTolerantPaths: Array.isArray(callerPolicy.crlfTolerantPaths) ? callerPolicy.crlfTolerantPaths : [],
    };
  }
  const ignorePaths = (cfg.sideEffectRules || [])
    .filter((r) => r.mode === "restore-or-delete")
    .map((r) => r.path.replace(/\\/g, "/"));
  const crlfTolerantPaths = (cfg.sideEffectRules || [])
    .filter((r) => r.mode === "restore-if-crlf-only")
    .map((r) => r.path.replace(/\\/g, "/"));
  return { ignorePaths, crlfTolerantPaths };
}
