/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/core/paths.mjs
 * Sole State Sovereignty:
 *   Cross-platform external state directory resolution (`AGENT_FLOW_STATE_DIR`
 *   > `AGENT_FLOW_HOME` > OS local app data), identifier safety validation,
 *   and fail-closed boundary enforcement guaranteeing run state lives strictly
 *   outside the workspace, main Git repository, and every linked Git worktree.
 * Strict Non-Goals:
 *   - NEVER create durable run state, token ledgers, or evidence drawers inside
 *     the target repository working tree.
 *   - NEVER silently skip Git worktree enumeration failures inside a Git repo.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1 & #3 (Tamper-resistant external storage of Capability Token
 *     Ledger & Two-Layer Causal Evidence Ledger outside agent write reach)
 * ============================================================================
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertStoreOutsideRepo,
  execGitSync,
  formatGitExecError,
  isPathInsideRoot,
  normKey,
  normSlash,
  resolveGitRoots,
} from "./dispatch-adapter.mjs";

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function nonEmptyString(val) {
  return typeof val === "string" ? val.trim() : "";
}

function tryRealpathDeepest(targetPath) {
  if (!targetPath) return null;
  let current = path.resolve(String(targetPath));
  const trailing = [];
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(String(targetPath));
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function hasValidDotGit(dir) {
  if (!dir) return false;
  const dotGit = path.join(path.resolve(String(dir)), ".git");
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return fs.existsSync(path.join(dotGit, "HEAD"));
    if (st.isFile()) {
      const head = fs.readFileSync(dotGit, "utf8").slice(0, 256);
      return /^gitdir:\s*\S+/im.test(head);
    }
  } catch {}
  return false;
}

/**
 * Validates identifiers used as filesystem path segments (`runId`, `evidenceId`, `anchorId`).
 */
export function assertSafeId(id, label = "id") {
  const s = nonEmptyString(id);
  // 防退化因果说明: 严格拦截 `..`、斜杠与非法控制字符，防止运行标识或抽屉编号被拼接出外部状态目录边界。
  if (!s || s === "." || s === ".." || s.includes("..") || !SAFE_ID_RE.test(s)) {
    const err = new Error(
      `[INVALID_IDENTIFIER] Invalid ${label} '${String(id ?? "")}': must match ${SAFE_ID_RE}.`
    );
    err.code = "INVALID_IDENTIFIER";
    throw err;
  }
  return s;
}

/**
 * Resolves the user-level agent-flow home directory:
 *   $AGENT_FLOW_HOME > $XDG_CONFIG_HOME/agent-flow > ~/.config/agent-flow
 */
export function resolveUserFlowHome({ homeDir = os.homedir(), env = process.env } = {}) {
  const fromEnv = nonEmptyString(env?.AGENT_FLOW_HOME);
  if (fromEnv) return path.resolve(fromEnv);

  const xdgConfig = nonEmptyString(env?.XDG_CONFIG_HOME);
  if (xdgConfig) return path.resolve(xdgConfig, "agent-flow");

  return path.join(path.resolve(homeDir || os.homedir()), ".config", "agent-flow");
}

/**
 * Resolves the external base directory for durable v2 control-plane state:
 *   explicit stateDir > $AGENT_FLOW_STATE_DIR > $AGENT_FLOW_HOME/state > OS local app data
 */
export function resolveStateBaseDir({
  stateDir = null,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const explicit = nonEmptyString(stateDir);
  if (explicit) return path.resolve(explicit);

  const fromStateEnv = nonEmptyString(env?.AGENT_FLOW_STATE_DIR);
  if (fromStateEnv) return path.resolve(fromStateEnv);

  const fromHomeEnv = nonEmptyString(env?.AGENT_FLOW_HOME);
  if (fromHomeEnv) return path.join(path.resolve(fromHomeEnv), "state");

  const resolvedHome = path.resolve(homeDir || os.homedir());
  if (process.platform === "win32") {
    const localAppData = nonEmptyString(env?.LOCALAPPDATA);
    const base = localAppData
      ? path.resolve(localAppData)
      : path.join(resolvedHome, "AppData", "Local");
    return path.join(base, "agent-flow", "state");
  }

  const xdgState = nonEmptyString(env?.XDG_STATE_HOME);
  if (xdgState) return path.resolve(xdgState, "agent-flow", "state");

  return path.join(resolvedHome, ".local", "state", "agent-flow", "state");
}

/**
 * Resolves the sibling external directory for on-demand lightweight worktree anchors.
 */
export function resolveWorktreeBaseDir({
  stateDir = null,
  worktreeDir = null,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const explicitWt = nonEmptyString(worktreeDir);
  if (explicitWt) return path.resolve(explicitWt);
  const stateBase = resolveStateBaseDir({ stateDir, homeDir, env });
  return path.join(stateBase, "worktrees");
}

/**
 * Enumerates all linked Git worktrees for a workspace.
 * FAIL-CLOSED inside Git repositories: throws `STATE_STORE_WORKTREE_SCAN_FAILED` on scan failure.
 */
export function listLinkedGitWorktrees(workspaceDir, { knownGitRepo = false } = {}) {
  if (!workspaceDir) return [];
  const absDir = path.resolve(String(workspaceDir));
  const inGitRepo = Boolean(knownGitRepo) || hasValidDotGit(absDir);
  if (!fs.existsSync(absDir) && !inGitRepo) return [];

  try {
    const out = execGitSync(
      ["--no-optional-locks", "-C", absDir, "worktree", "list", "--porcelain"],
      { encoding: "utf8" }
    );
    const paths = [];
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        const wtPath = line.slice("worktree ".length).trim();
        if (wtPath) paths.push(path.resolve(wtPath));
      }
    }
    return paths;
  } catch (err) {
    const stderrText = Buffer.isBuffer(err?.stderr)
      ? err.stderr.toString("utf8")
      : String(err?.stderr || err?.message || "");
    const isGenuineNonGitDir =
      Number(err?.status) === 128 &&
      /not a git repository \(or any of the parent directories\): \.git/i.test(stderrText);
    if (!inGitRepo && isGenuineNonGitDir) {
      return [];
    }
    // 防退化因果说明: 处于 Git 仓库中却无法枚举关联 worktree 时必须 fail-closed 报错；若静默放行将允许外部状态目录误落入某个关联工作副本内遭执行智能体篡改。
    const failErr = new Error(
      `[STATE_STORE_WORKTREE_SCAN_FAILED] Failed to enumerate Git worktrees for '${normSlash(absDir)}': ${formatGitExecError(err)}`
    );
    failErr.code = "STATE_STORE_WORKTREE_SCAN_FAILED";
    failErr.cause = err;
    throw failErr;
  }
}

/**
 * Enforces that durable control-plane state lives strictly outside `workspaceDir`,
 * `mainRepoRoot`, `cwdRoot`, any `extraForbiddenRoots`, and EVERY linked Git worktree.
 * Delegates base check to `assertStoreOutsideRepo` and elevates to `UNTRUSTED_STATE_DIR`.
 */
export function assertStateDirOutsideWorkspace(
  stateDir,
  workspaceDir,
  { extraForbiddenRoots = [], knownGitRoots = null } = {}
) {
  if (!stateDir || !workspaceDir) {
    const err = new Error(
      "[UNTRUSTED_STATE_DIR] Both stateDir and workspaceDir are required to verify external state isolation."
    );
    err.code = "UNTRUSTED_STATE_DIR";
    throw err;
  }

  const absState = path.resolve(String(stateDir));
  const realState = tryRealpathDeepest(absState);
  const absWs = path.resolve(String(workspaceDir));
  const roots = knownGitRoots || resolveGitRoots(absWs);

  const forbiddenMap = new Map();
  const addForbidden = (p) => {
    if (!p || typeof p !== "string") return;
    const abs = path.resolve(p);
    forbiddenMap.set(normKey(abs), abs);
    const real = tryRealpathDeepest(abs);
    if (real) forbiddenMap.set(normKey(real), real);
  };

  addForbidden(absWs);
  if (roots?.cwdRoot) addForbidden(roots.cwdRoot);
  if (roots?.mainRepoRoot) addForbidden(roots.mainRepoRoot);
  if (Array.isArray(extraForbiddenRoots)) {
    for (const extra of extraForbiddenRoots) addForbidden(extra);
  }

  for (const wt of listLinkedGitWorktrees(absWs, { knownGitRepo: Boolean(roots?.isGitRepo) })) {
    addForbidden(wt);
  }

  const stateCandidates = [absState, realState].filter(Boolean);

  for (const root of forbiddenMap.values()) {
    for (const cand of stateCandidates) {
      // 防退化因果说明: 委托 agent-dispatch 的 assertStoreOutsideRepo 与双路径 realpath 核验，物理阻断状态目录落入工作区或任何关联 Git worktree（防止执行体直改 state.json / spine.jsonl）。
      let inside = isPathInsideRoot(cand, root);
      if (!inside) {
        try {
          assertStoreOutsideRepo(cand, root, absWs);
        } catch {
          inside = true;
        }
      }
      if (inside) {
        const err = new Error(
          `[UNTRUSTED_STATE_DIR] Control-plane state directory '${normSlash(absState)}' must live strictly outside repository/worktree root '${normSlash(root)}'.`
        );
        err.code = "UNTRUSTED_STATE_DIR";
        err.details = { stateDir: normSlash(absState), forbiddenRoot: normSlash(root) };
        throw err;
      }
    }
  }
}

/**
 * Resolves and validates all durable file paths for a single v2 control-plane run.
 */
export function resolveRunPaths({
  runId,
  stateDir = null,
  worktreeDir = null,
  workspaceDir = process.cwd(),
  homeDir = os.homedir(),
  env = process.env,
  extraForbiddenRoots = [],
} = {}) {
  const safeRunId = assertSafeId(runId, "runId");
  const absWs = path.resolve(String(workspaceDir || process.cwd()));
  const gitRoots = resolveGitRoots(absWs);
  const stateBaseDir = resolveStateBaseDir({ stateDir, homeDir, env });
  const runDir = path.resolve(path.join(stateBaseDir, "runs", safeRunId));

  // Verify both the run directory and the base runs directory are strictly outside repo & all linked worktrees
  assertStateDirOutsideWorkspace(runDir, absWs, {
    extraForbiddenRoots,
    knownGitRoots: gitRoots,
  });

  if (!isPathInsideRoot(runDir, path.join(stateBaseDir, "runs"))) {
    const err = new Error(`[INVALID_IDENTIFIER] Resolved runDir escapes stateBaseDir/runs.`);
    err.code = "INVALID_IDENTIFIER";
    throw err;
  }

  const worktreeBaseDir = resolveWorktreeBaseDir({ stateDir: stateBaseDir, worktreeDir, homeDir, env });
  const worktreeRunDir = path.resolve(path.join(worktreeBaseDir, safeRunId));

  return {
    runId: safeRunId,
    workspaceDir: absWs,
    gitRoots,
    stateBaseDir,
    runDir,
    statePath: path.join(runDir, "state.json"),
    spinePath: path.join(runDir, "spine.jsonl"),
    drawersDir: path.join(runDir, "drawers"),
    worktreeBaseDir,
    worktreeRunDir,
  };
}

/**
 * Resolves and validates the external tamper-safe Blueprint Registry directory
 * (`<stateBaseDir>/blueprints/`), ensuring saved workflow blueprints and pinned
 * verification script digests live strictly outside any agent-writable repo or worktree.
 */
export function resolveBlueprintStorePaths({
  stateDir = null,
  workspaceDir = null,
  homeDir = os.homedir(),
  env = process.env,
  extraForbiddenRoots = [],
} = {}) {
  const stateBaseDir = resolveStateBaseDir({ stateDir, homeDir, env });
  const blueprintsDir = path.resolve(path.join(stateBaseDir, "blueprints"));

  if (workspaceDir) {
    const absWs = path.resolve(String(workspaceDir));
    const gitRoots = resolveGitRoots(absWs);
    // 防退化因果说明: 工作流蓝图目录必须与运行态同样置于代码仓与所有关联 Git worktree 之外，防止执行体私自篡改蓝图门锁或脚本校验指纹。
    assertStateDirOutsideWorkspace(blueprintsDir, absWs, {
      extraForbiddenRoots,
      knownGitRoots: gitRoots,
    });
  }

  return {
    stateBaseDir,
    blueprintsDir,
    indexPath: path.join(blueprintsDir, "index.json"),
  };
}

/**
 * Peeks at an existing run's sealed canonical `workspaceDir` from external `state.json`
 * without mutating state. Returns `null` if the run does not exist yet.
 */
export function peekSealedRunWorkspaceDir({
  runId,
  stateDir = null,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  if (!runId) return null;
  let safeRunId;
  try {
    safeRunId = assertSafeId(runId, "runId");
  } catch {
    return null;
  }
  const stateBaseDir = resolveStateBaseDir({ stateDir, homeDir, env });
  const statePath = path.resolve(path.join(stateBaseDir, "runs", safeRunId, "state.json"));
  if (!isPathInsideRoot(statePath, path.join(stateBaseDir, "runs"))) return null;
  if (!fs.existsSync(statePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^\uFEFF/, ""));
    return typeof raw?.workspaceDir === "string" && raw.workspaceDir.trim()
      ? path.resolve(raw.workspaceDir)
      : null;
  } catch {
    return null;
  }
}
