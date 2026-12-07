/**
 * Path resolution and external state-directory isolation for agent-flow.
 *
 * Enforces cross-platform user/project config paths and guarantees durable run
 * state lives strictly outside the repository working tree (UNTRUSTED_STATE_DIR).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPathInsideRoot, normSlash, resolveGitRoots } from "./dispatch-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function nonEmptyString(val) {
  if (typeof val !== "string") return "";
  return val.trim();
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

export function resolveBuiltinDir() {
  return path.resolve(__dirname, "..", "builtin");
}

export function resolveSchemasDir() {
  return path.resolve(__dirname, "..", "schemas");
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
 * Resolves the project-level agent-flow directory (<workspaceDir>/.agent-flow).
 */
export function resolveProjectFlowDir(workspaceDir) {
  if (!workspaceDir) {
    throw new Error("workspaceDir is required to resolve project flow directory.");
  }
  return path.join(path.resolve(String(workspaceDir)), ".agent-flow");
}

/**
 * Resolves the external base directory for durable run state:
 *   runsDir > $AGENT_FLOW_STATE_DIR >
 *   Win: %LOCALAPPDATA%/agent-flow/runs (or ~/AppData/Local/agent-flow/runs)
 *   POSIX: $XDG_STATE_HOME/agent-flow/runs (or ~/.local/state/agent-flow/runs)
 */
export function resolveRunsBaseDir({ runsDir = null, homeDir = os.homedir(), env = process.env } = {}) {
  const explicit = nonEmptyString(runsDir);
  if (explicit) return path.resolve(explicit);

  const fromEnv = nonEmptyString(env?.AGENT_FLOW_STATE_DIR);
  if (fromEnv) return path.resolve(fromEnv);

  const resolvedHome = path.resolve(homeDir || os.homedir());
  if (process.platform === "win32") {
    const localAppData = nonEmptyString(env?.LOCALAPPDATA);
    const base = localAppData ? path.resolve(localAppData) : path.join(resolvedHome, "AppData", "Local");
    return path.join(base, "agent-flow", "runs");
  }

  const xdgState = nonEmptyString(env?.XDG_STATE_HOME);
  if (xdgState) return path.resolve(xdgState, "agent-flow", "runs");

  return path.join(resolvedHome, ".local", "state", "agent-flow", "runs");
}

/**
 * Rejects any runsBaseDir inside workspaceDir or its Git mainRepoRoot/cwdRoot.
 * Throws Error with err.code = "UNTRUSTED_STATE_DIR".
 */
export function assertRunsDirOutsideWorkspace(runsBaseDir, workspaceDir) {
  if (!runsBaseDir || !workspaceDir) return;

  const absRuns = path.resolve(String(runsBaseDir));
  const realRuns = tryRealpathDeepest(absRuns);
  const absWs = path.resolve(String(workspaceDir));
  const realWs = tryRealpathDeepest(absWs);

  const forbiddenRoots = [absWs];
  if (realWs && realWs !== absWs) forbiddenRoots.push(realWs);

  const roots = resolveGitRoots(absWs);
  if (roots.isGitRepo) {
    if (roots.cwdRoot) {
      forbiddenRoots.push(roots.cwdRoot);
      const realCwd = tryRealpathDeepest(roots.cwdRoot);
      if (realCwd) forbiddenRoots.push(realCwd);
    }
    if (roots.mainRepoRoot) {
      forbiddenRoots.push(roots.mainRepoRoot);
      const realMain = tryRealpathDeepest(roots.mainRepoRoot);
      if (realMain) forbiddenRoots.push(realMain);
    }
  }

  for (const root of forbiddenRoots) {
    if (isPathInsideRoot(absRuns, root) || (realRuns && isPathInsideRoot(realRuns, root))) {
      const err = new Error(
        `[UNTRUSTED_STATE_DIR] Durable runs directory '${normSlash(absRuns)}' must live outside workspace/repository root '${normSlash(root)}'.`
      );
      err.code = "UNTRUSTED_STATE_DIR";
      err.details = { runsBaseDir: normSlash(absRuns), forbiddenRoot: normSlash(root) };
      throw err;
    }
  }
}
