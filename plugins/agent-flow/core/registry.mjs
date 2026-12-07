/**
 * 3-Tier Overlay Registry (`builtin < user < project`) for Actions, Workflows,
 * and MCP server configurations, with atomic save + validation + traversal guards.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  codepointCmp,
  isPathInsideRoot,
  normSlash,
  readJsonSafe,
  writeJsonAtomic,
} from "./dispatch-bridge.mjs";
import { resolveBuiltinDir, resolveProjectFlowDir, resolveUserFlowHome } from "./paths.mjs";
import { validateAction, validateWorkflow } from "./validator.mjs";

export const SAFE_ID_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/;

export function assertSafeId(id, kind = "id") {
  if (typeof id !== "string" || !SAFE_ID_RE.test(id) || id.includes("..")) {
    const err = new Error(
      `[INVALID_ID] Invalid ${kind} '${String(id)}': must match ^[a-zA-Z0-9_][a-zA-Z0-9._-]*$ and contain no '..'.`
    );
    err.code = "INVALID_ID";
    throw err;
  }
}

function tryRealpathDeepest(targetPath) {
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

function assertNoSymlinkEscape(targetPath, layerDir) {
  const realRoot = tryRealpathDeepest(layerDir);
  const realTarget = tryRealpathDeepest(targetPath);
  if (!isPathInsideRoot(realTarget, realRoot)) {
    const err = new Error(
      `[SYMLINK_ESCAPE] Target path escapes layer root '${normSlash(layerDir)}' via symlink or junction.`
    );
    err.code = "SYMLINK_ESCAPE";
    throw err;
  }
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      const err = new Error(
        `[SYMLINK_ESCAPE] Refusing to write through symbolic link '${normSlash(targetPath)}'.`
      );
      err.code = "SYMLINK_ESCAPE";
      throw err;
    }
  } catch (err) {
    if (err?.code === "SYMLINK_ESCAPE") throw err;
  }
}

function stripInternalMeta(obj) {
  const copy = { ...obj };
  delete copy._source;
  delete copy._scope;
  return copy;
}

function isCanonicalPathInsideRoot(targetPath, anchorRoot) {
  try {
    const realRoot = tryRealpathDeepest(anchorRoot);
    const realTarget = fs.realpathSync(targetPath);
    return isPathInsideRoot(realTarget, realRoot);
  } catch {
    return false;
  }
}

function scanJsonDir(dirPath, scope, targetMap, anchorRoot = dirPath) {
  if (!fs.existsSync(dirPath)) return;
  if (!isCanonicalPathInsideRoot(dirPath, anchorRoot)) return;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => codepointCmp(a.name, b.name));
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const fullPath = path.join(dirPath, ent.name);
    if (!isCanonicalPathInsideRoot(fullPath, anchorRoot)) continue;
    let parsed;
    try {
      parsed = readJsonSafe(fullPath, null);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const id = typeof parsed.id === "string" && parsed.id ? parsed.id : ent.name.slice(0, -5);
    targetMap.set(id, {
      ...parsed,
      id,
      _source: normSlash(fullPath),
      _scope: scope,
    });
  }
}

function formatServerConfig(entry, sourceFile, scope) {
  if (!entry || typeof entry !== "object" || typeof entry.command !== "string" || !entry.command.trim()) {
    return null;
  }
  const out = {
    command: entry.command,
    args: Array.isArray(entry.args) ? entry.args.map((a) => String(a)) : [],
    _source: normSlash(sourceFile),
    _scope: scope,
  };
  if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
    out.env = { ...entry.env };
  }
  if (typeof entry.cwd === "string" && entry.cwd.trim()) {
    out.cwd = entry.cwd;
  }
  return out;
}

export class LayeredRegistry {
  /**
   * @param {Array<{ scope: "builtin"|"user"|"project"|string, dir: string }>} layers
   *   Ordered from lowest precedence (`builtin`) to highest precedence (`project`).
   */
  constructor(layers = []) {
    this.layers = (Array.isArray(layers) ? layers : [])
      .filter((l) => l && typeof l.dir === "string" && l.dir.trim())
      .map((l) => ({
        scope: String(l.scope || "custom"),
        dir: path.resolve(l.dir),
        anchorDir:
          typeof l.anchorDir === "string" && l.anchorDir.trim()
            ? path.resolve(l.anchorDir)
            : null,
      }));
  }

  _loadMap(subdir) {
    const map = new Map();
    for (const layer of this.layers) {
      scanJsonDir(path.join(layer.dir, subdir), layer.scope, map, layer.anchorDir || layer.dir);
    }
    return map;
  }

  getAction(id) {
    if (typeof id !== "string" || !id) return null;
    const map = this._loadMap("actions");
    const found = map.get(id);
    return found ? { ...found } : null;
  }

  getWorkflow(id) {
    if (typeof id !== "string" || !id) return null;
    const map = this._loadMap("workflows");
    const found = map.get(id);
    return found ? { ...found } : null;
  }

  listActions() {
    const map = this._loadMap("actions");
    return [...map.values()].sort((a, b) => codepointCmp(a.id, b.id));
  }

  listWorkflows() {
    const map = this._loadMap("workflows");
    return [...map.values()].sort((a, b) => codepointCmp(a.id, b.id));
  }

  /**
   * Resolves MCP server configuration by `serverRef` with `project > user > builtin`
   * precedence, checking `<layer>/servers/<serverRef>.json` and `<layer>/mcp-servers.json`.
   */
  getMcpServerConfig(serverRef) {
    if (typeof serverRef !== "string" || !serverRef.trim()) return null;
    const ref = serverRef.trim();
    const isSafeRef = SAFE_ID_RE.test(ref) && !ref.includes("..");

    // Iterate from highest precedence (last layer) to lowest (first layer)
    for (let i = this.layers.length - 1; i >= 0; i--) {
      const layer = this.layers[i];
      const anchorRoot = layer.anchorDir || layer.dir;

      if (isSafeRef) {
        const singleFile = path.join(layer.dir, "servers", `${ref}.json`);
        if (
          isPathInsideRoot(singleFile, path.join(layer.dir, "servers")) &&
          fs.existsSync(singleFile) &&
          isCanonicalPathInsideRoot(singleFile, anchorRoot)
        ) {
          try {
            const parsed = readJsonSafe(singleFile, null);
            const cfg = formatServerConfig(parsed, singleFile, layer.scope);
            if (cfg) return cfg;
          } catch {}
        }
      }

      const mapFile = path.join(layer.dir, "mcp-servers.json");
      if (fs.existsSync(mapFile) && isCanonicalPathInsideRoot(mapFile, anchorRoot)) {
        try {
          const parsed = readJsonSafe(mapFile, null);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            let entry = null;
            if (Object.prototype.hasOwnProperty.call(parsed, ref)) {
              entry = parsed[ref];
            } else if (
              parsed.mcpServers &&
              typeof parsed.mcpServers === "object" &&
              Object.prototype.hasOwnProperty.call(parsed.mcpServers, ref)
            ) {
              entry = parsed.mcpServers[ref];
            }
            const cfg = formatServerConfig(entry, mapFile, layer.scope);
            if (cfg) return cfg;
          }
        } catch {}
      }
    }

    return null;
  }

  _resolveWritableLayer(scope) {
    if (scope === "builtin") {
      const err = new Error("[READ_ONLY_SCOPE] Cannot save into 'builtin' scope; use 'user' or 'project'.");
      err.code = "READ_ONLY_SCOPE";
      throw err;
    }
    if (scope !== "user" && scope !== "project") {
      const err = new Error(`[INVALID_SCOPE] Unsupported save scope '${String(scope)}'; expected 'user' or 'project'.`);
      err.code = "INVALID_SCOPE";
      throw err;
    }
    const matches = this.layers.filter((l) => l.scope === scope);
    if (matches.length === 0) {
      const err = new Error(
        `[SCOPE_NOT_CONFIGURED] Registry has no configured '${scope}' layer (e.g. pass workspaceDir for 'project' scope).`
      );
      err.code = "SCOPE_NOT_CONFIGURED";
      throw err;
    }
    return matches[matches.length - 1];
  }

  saveAction(action, { scope = "user", overwrite = false } = {}) {
    const layer = this._resolveWritableLayer(scope);
    if (!action || typeof action !== "object" || Array.isArray(action)) {
      const err = new Error("[VALIDATION_FAILED] Action must be a JSON object.");
      err.code = "VALIDATION_FAILED";
      throw err;
    }
    assertSafeId(action.id, "action id");

    const clean = stripInternalMeta(action);
    const validation = validateAction(clean);
    if (!validation.valid) {
      const err = new Error(`[VALIDATION_FAILED] Invalid action '${clean.id}': ${validation.errors.join("; ")}`);
      err.code = "VALIDATION_FAILED";
      err.errors = validation.errors;
      throw err;
    }

    const actionsDir = path.join(layer.dir, "actions");
    const targetPath = path.join(actionsDir, `${clean.id}.json`);
    if (!isPathInsideRoot(targetPath, actionsDir)) {
      const err = new Error(`[INVALID_ID] Action path escapes target directory: '${clean.id}'.`);
      err.code = "INVALID_ID";
      throw err;
    }
    assertNoSymlinkEscape(targetPath, layer.anchorDir || layer.dir);
    if (!overwrite && fs.existsSync(targetPath)) {
      const err = new Error(`[ALREADY_EXISTS] Action '${clean.id}' already exists in '${scope}' scope.`);
      err.code = "ALREADY_EXISTS";
      throw err;
    }

    writeJsonAtomic(targetPath, clean);
    return {
      path: normSlash(targetPath),
      scope,
      id: clean.id,
    };
  }

  saveWorkflow(workflow, { scope = "user", overwrite = false } = {}) {
    const layer = this._resolveWritableLayer(scope);
    if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) {
      const err = new Error("[VALIDATION_FAILED] Workflow must be a JSON object.");
      err.code = "VALIDATION_FAILED";
      throw err;
    }
    assertSafeId(workflow.id, "workflow id");

    const clean = stripInternalMeta(workflow);
    const validation = validateWorkflow(clean, this);
    if (!validation.valid) {
      const err = new Error(`[VALIDATION_FAILED] Invalid workflow '${clean.id}': ${validation.errors.join("; ")}`);
      err.code = "VALIDATION_FAILED";
      err.errors = validation.errors;
      throw err;
    }

    const workflowsDir = path.join(layer.dir, "workflows");
    const targetPath = path.join(workflowsDir, `${clean.id}.json`);
    if (!isPathInsideRoot(targetPath, workflowsDir)) {
      const err = new Error(`[INVALID_ID] Workflow path escapes target directory: '${clean.id}'.`);
      err.code = "INVALID_ID";
      throw err;
    }
    assertNoSymlinkEscape(targetPath, layer.anchorDir || layer.dir);
    if (!overwrite && fs.existsSync(targetPath)) {
      const err = new Error(`[ALREADY_EXISTS] Workflow '${clean.id}' already exists in '${scope}' scope.`);
      err.code = "ALREADY_EXISTS";
      throw err;
    }

    writeJsonAtomic(targetPath, clean);
    return {
      path: normSlash(targetPath),
      scope,
      id: clean.id,
    };
  }
}

export function createDefaultRegistry({
  workspaceDir = null,
  homeDir = os.homedir(),
  env = process.env,
  extraLayers = [],
} = {}) {
  const layers = [
    { scope: "builtin", dir: resolveBuiltinDir() },
    { scope: "user", dir: resolveUserFlowHome({ homeDir, env }) },
  ];
  if (workspaceDir) {
    const absWs = path.resolve(workspaceDir);
    layers.push({ scope: "project", dir: resolveProjectFlowDir(absWs), anchorDir: absWs });
  }
  if (Array.isArray(extraLayers)) {
    for (const extra of extraLayers) {
      if (extra && typeof extra.dir === "string" && extra.dir.trim()) {
        layers.push({ scope: String(extra.scope || "custom"), dir: path.resolve(extra.dir) });
      }
    }
  }
  return new LayeredRegistry(layers);
}
