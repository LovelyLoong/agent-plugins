/**
 * Domain-Agnostic Declarative Workflow Registry & Policy Evaluator.
 *
 * Supports dual workflow modes without hardcoding any vendor, model, engine, or host in Core:
 *   - mode: "task"  (default, 100% backward compatible) — stateful task workflows loaded from
 *     `<profile.workflowsDir>/<id>/workflow.json`.
 *   - mode: "guard" — event-driven guard workflows (e.g. Stop hook / pre-push) loaded from built-in
 *     plugin manifests and configured via user-home `~/.config/agent-wf/workflows/<id>.json` with
 *     optional zero-intrusion project override `<repo>/.agent-wf/workflows/<id>.json`.
 *
 * Supported reviewPolicy modes (for task workflows):
 *   - "required":    Follows verification-matrix.json `reviewRequired` rules as-is.
 *   - "conditional": Requires independent review iff any changed file matches `conditionalReviewGlobs`;
 *                    otherwise allows deterministic attested completion in `check-ready` provided
 *                    every required check has a valid passing receipt on the current `codeHash`.
 *   - "none":        Deterministic attested pipeline (no independent review required); still enforces
 *                    spec completeness, required check receipts on current `codeHash`, and DocSync.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonSafe, withStateLock, writeJsonAtomic } from "./fs-lock.mjs";
import { matchGlob } from "./gate.mjs";
import { resolveUserConfigDir } from "./model-router.mjs";
import { normRel, normSlash } from "./workspace-hash.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_WORKFLOWS_DIR = path.resolve(__dirname, "../workflows");

export const VALID_WORKFLOW_MODES = Object.freeze(["task", "guard"]);
export const VALID_REVIEW_POLICIES = Object.freeze(["required", "conditional", "none"]);
export const VALID_GUARD_ENFORCEMENTS = Object.freeze(["off", "remind", "hook", "strict"]);
export const VALID_GUARD_SCOPE_MODES = Object.freeze(["all", "opt-in"]);
export const VALID_SAME_VENDOR_POLICIES = Object.freeze(["fresh-context", "skip", "block"]);
export const VALID_GUARD_BLOCK_ON = Object.freeze(["unreviewed", "blocking-issues"]);

function makeWorkflowError(code, message, details = {}) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  err.details = details;
  return err;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function deepMergePlain(base, override) {
  if (!isPlainObject(base)) return isPlainObject(override) ? deepMergePlain({}, override) : override;
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    out[k] = isPlainObject(v) ? deepMergePlain(v, {}) : Array.isArray(v) ? [...v] : v;
  }
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMergePlain(out[k], v);
    } else if (Array.isArray(v)) {
      out[k] = [...v];
    } else if (isPlainObject(v)) {
      out[k] = deepMergePlain({}, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function validateWorkflowManifest(raw, sourceRel) {
  if (!isPlainObject(raw)) {
    throw makeWorkflowError("SCHEMA_VALIDATION_FAILED", `Workflow manifest '${sourceRel}' must be a JSON object.`);
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) {
    throw makeWorkflowError(
      "SCHEMA_VALIDATION_FAILED",
      `Workflow manifest '${sourceRel}' has invalid id '${id}' (expected /^[a-z0-9][a-z0-9_-]{1,63}$/).`
    );
  }
  const mode = typeof raw.mode === "string" && raw.mode.trim().length > 0 ? raw.mode.trim() : "task";
  if (!VALID_WORKFLOW_MODES.includes(mode)) {
    throw makeWorkflowError(
      "SCHEMA_VALIDATION_FAILED",
      `Workflow '${id}' has invalid mode '${mode}' (expected one of: ${VALID_WORKFLOW_MODES.join(", ")}).`
    );
  }
  const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : id;
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const status = typeof raw.status === "string" ? raw.status.trim() : "active";
  const reviewPolicy = typeof raw.reviewPolicy === "string" ? raw.reviewPolicy.trim() : "required";
  if (!VALID_REVIEW_POLICIES.includes(reviewPolicy)) {
    throw makeWorkflowError(
      "SCHEMA_VALIDATION_FAILED",
      `Workflow '${id}' has invalid reviewPolicy '${reviewPolicy}' (expected one of: ${VALID_REVIEW_POLICIES.join(", ")}).`
    );
  }
  const events = Array.isArray(raw.events)
    ? [...new Set(raw.events.map((e) => String(e).trim()).filter(Boolean))]
    : [];
  const defaultConfig = isPlainObject(raw.defaultConfig) ? deepMergePlain({}, raw.defaultConfig) : {};

  return {
    schemaVersion: raw.schemaVersion || "1.0.0",
    id,
    mode,
    name,
    summary,
    status,
    manifestPath: normRel(sourceRel),
    guidePath: raw.guidePath ? normRel(raw.guidePath) : null,
    triggers: Array.isArray(raw.triggers) ? raw.triggers.map(String) : [],
    events,
    configName: typeof raw.configName === "string" && raw.configName.trim() ? raw.configName.trim() : id,
    defaultConfig,
    defaultRole: typeof raw.defaultRole === "string" && raw.defaultRole.trim() ? raw.defaultRole.trim() : "reviewer",
    defaultLevel: typeof raw.defaultLevel === "string" && raw.defaultLevel.trim() ? raw.defaultLevel.trim() : null,
    defaultProfile:
      typeof raw.defaultProfile === "string" && raw.defaultProfile.trim() ? raw.defaultProfile.trim() : null,
    reviewPolicy,
    conditionalReviewGlobs: Array.isArray(raw.conditionalReviewGlobs)
      ? raw.conditionalReviewGlobs.map((g) => normRel(String(g)))
      : [],
    requiredChecks: Array.isArray(raw.requiredChecks)
      ? [...new Set(raw.requiredChecks.map((c) => String(c).trim()).filter(Boolean))]
      : [],
    specTemplatePath: raw.specTemplatePath ? normRel(raw.specTemplatePath) : null,
    docSyncRequired: raw.docSyncRequired !== false,
  };
}

export function listBuiltInWorkflows({ mode = null, includeInactive = false, builtInDir = BUILTIN_WORKFLOWS_DIR } = {}) {
  if (!builtInDir || !fs.existsSync(builtInDir)) return [];
  const entries = fs
    .readdirSync(builtInDir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const abs = path.join(builtInDir, ent.name, "workflow.json");
    if (!fs.existsSync(abs)) continue;
    const raw = readJsonSafe(abs, null);
    const wf = validateWorkflowManifest(raw, `workflows/${ent.name}/workflow.json`);
    if (!includeInactive && wf.status !== "active") continue;
    if (mode && wf.mode !== mode) continue;
    out.push({ ...wf, builtIn: true });
  }
  return out;
}

export function loadBuiltInWorkflowManifest(workflowId, { builtInDir = BUILTIN_WORKFLOWS_DIR } = {}) {
  const id = typeof workflowId === "string" ? workflowId.trim() : "";
  if (!id || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) return null;
  const abs = path.join(builtInDir, id, "workflow.json");
  if (!fs.existsSync(abs)) return null;
  const raw = readJsonSafe(abs, null);
  return { ...validateWorkflowManifest(raw, `workflows/${id}/workflow.json`), builtIn: true };
}

export function listWorkflowDefinitions(
  repoRoot,
  workflowsDirRel = ".agent-wf/workflows",
  { includeInactive = false, includeBuiltInGuards = false, mode = null } = {}
) {
  const out = [];
  const seenIds = new Set();
  const dirAbs = path.join(repoRoot, workflowsDirRel);
  if (fs.existsSync(dirAbs)) {
    const entries = fs
      .readdirSync(dirAbs, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const rel = normRel(path.join(workflowsDirRel, ent.name, "workflow.json"));
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      const raw = readJsonSafe(abs, null);
      const wf = validateWorkflowManifest(raw, rel);
      if (!includeInactive && wf.status !== "active") continue;
      if (mode && wf.mode !== mode) continue;
      seenIds.add(wf.id);
      out.push(wf);
    }
  }
  if (includeBuiltInGuards) {
    for (const gw of listBuiltInWorkflows({ mode: mode || "guard", includeInactive })) {
      if (seenIds.has(gw.id)) continue;
      seenIds.add(gw.id);
      out.push(gw);
    }
  }
  return out;
}

export function loadWorkflowDefinition(repoRoot, workflowsDirRel, workflowId, { required = true } = {}) {
  const id = typeof workflowId === "string" ? workflowId.trim() : "";
  if (!id) return null;
  const rel = normRel(path.join(workflowsDirRel || ".agent-wf/workflows", id, "workflow.json"));
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) {
    const builtIn = loadBuiltInWorkflowManifest(id);
    if (builtIn) {
      if (required && builtIn.status !== "active") {
        throw makeWorkflowError(
          "WORKFLOW_INACTIVE",
          `Workflow '${id}' has status '${builtIn.status}' and cannot be started.`,
          { workflowId: id, status: builtIn.status }
        );
      }
      return builtIn;
    }
    if (!required) return null;
    const avail = listWorkflowDefinitions(repoRoot, workflowsDirRel).map((w) => w.id);
    throw makeWorkflowError(
      "UNKNOWN_WORKFLOW",
      `Unknown workflow '${id}'.` +
        (avail.length > 0 ? ` Available active workflows: ${avail.join(", ")}.` : " No workflows are registered."),
      { workflowId: id, availableWorkflows: avail }
    );
  }
  const raw = readJsonSafe(abs, null);
  const wf = validateWorkflowManifest(raw, rel);
  if (required && wf.status !== "active") {
    throw makeWorkflowError("WORKFLOW_INACTIVE", `Workflow '${id}' has status '${wf.status}' and cannot be started.`, {
      workflowId: id,
      status: wf.status,
    });
  }
  return wf;
}

export function validateGuardPolicyObject(policy, { partial = false } = {}) {
  if (!isPlainObject(policy)) {
    throw makeWorkflowError("INVALID_POLICY", "Guard workflow policy must be a JSON object.");
  }
  if (policy.enabled !== undefined && typeof policy.enabled !== "boolean") {
    throw makeWorkflowError("INVALID_POLICY", "Policy field 'enabled' must be a boolean.");
  }
  if (policy.enforcement !== undefined && !VALID_GUARD_ENFORCEMENTS.includes(policy.enforcement)) {
    throw makeWorkflowError(
      "INVALID_POLICY",
      `Policy field 'enforcement' must be one of: ${VALID_GUARD_ENFORCEMENTS.join(", ")}.`
    );
  }
  if (policy.scope !== undefined) {
    if (!isPlainObject(policy.scope)) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'scope' must be an object.");
    }
    if (policy.scope.mode !== undefined && !VALID_GUARD_SCOPE_MODES.includes(policy.scope.mode)) {
      throw makeWorkflowError(
        "INVALID_POLICY",
        `Policy field 'scope.mode' must be one of: ${VALID_GUARD_SCOPE_MODES.join(", ")}.`
      );
    }
    if (policy.scope.includeRepos !== undefined && !Array.isArray(policy.scope.includeRepos)) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'scope.includeRepos' must be an array of strings.");
    }
    if (policy.scope.excludeRepos !== undefined && !Array.isArray(policy.scope.excludeRepos)) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'scope.excludeRepos' must be an array of strings.");
    }
  }
  if (policy.vendor !== undefined) {
    if (!isPlainObject(policy.vendor)) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'vendor' must be an object.");
    }
    if (policy.vendor.requireCrossVendor !== undefined && typeof policy.vendor.requireCrossVendor !== "boolean") {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'vendor.requireCrossVendor' must be a boolean.");
    }
    if (
      policy.vendor.sameVendorPolicy !== undefined &&
      !VALID_SAME_VENDOR_POLICIES.includes(policy.vendor.sameVendorPolicy)
    ) {
      throw makeWorkflowError(
        "INVALID_POLICY",
        `Policy field 'vendor.sameVendorPolicy' must be one of: ${VALID_SAME_VENDOR_POLICIES.join(", ")}.`
      );
    }
    if (policy.vendor.preferredReviewersByHostVendor !== undefined) {
      if (!isPlainObject(policy.vendor.preferredReviewersByHostVendor)) {
        throw makeWorkflowError(
          "INVALID_POLICY",
          "Policy field 'vendor.preferredReviewersByHostVendor' must be an object mapping vendor -> vendor[]."
        );
      }
      for (const [k, v] of Object.entries(policy.vendor.preferredReviewersByHostVendor)) {
        if (!Array.isArray(v) || !v.every((item) => typeof item === "string" && item.trim().length > 0)) {
          throw makeWorkflowError(
            "INVALID_POLICY",
            `Policy field 'vendor.preferredReviewersByHostVendor.${k}' must be an array of non-empty strings.`
          );
        }
      }
    }
  }
  if (policy.trigger !== undefined) {
    if (!isPlainObject(policy.trigger)) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'trigger' must be an object.");
    }
    if (
      policy.trigger.minChangedLines !== undefined &&
      (!Number.isFinite(Number(policy.trigger.minChangedLines)) || Number(policy.trigger.minChangedLines) < 0)
    ) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'trigger.minChangedLines' must be a non-negative integer.");
    }
    if (policy.trigger.ignoreGlobs !== undefined && !Array.isArray(policy.trigger.ignoreGlobs)) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'trigger.ignoreGlobs' must be an array of glob strings.");
    }
    if (policy.trigger.adaptiveEffort !== undefined) {
      const ae = policy.trigger.adaptiveEffort;
      if (!isPlainObject(ae)) {
        throw makeWorkflowError("INVALID_POLICY", "Policy field 'trigger.adaptiveEffort' must be an object.");
      }
      if (ae.smallMaxLines !== undefined && (!Number.isFinite(Number(ae.smallMaxLines)) || Number(ae.smallMaxLines) < 0)) {
        throw makeWorkflowError("INVALID_POLICY", "Policy field 'trigger.adaptiveEffort.smallMaxLines' must be >= 0.");
      }
      if (ae.mediumMaxLines !== undefined && (!Number.isFinite(Number(ae.mediumMaxLines)) || Number(ae.mediumMaxLines) < 0)) {
        throw makeWorkflowError("INVALID_POLICY", "Policy field 'trigger.adaptiveEffort.mediumMaxLines' must be >= 0.");
      }
      if (ae.criticalGlobs !== undefined && !Array.isArray(ae.criticalGlobs)) {
        throw makeWorkflowError("INVALID_POLICY", "Policy field 'trigger.adaptiveEffort.criticalGlobs' must be an array.");
      }
    }
  }
  if (policy.gate !== undefined) {
    if (!isPlainObject(policy.gate)) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'gate' must be an object.");
    }
    if (policy.gate.blockOn !== undefined && !VALID_GUARD_BLOCK_ON.includes(policy.gate.blockOn)) {
      throw makeWorkflowError(
        "INVALID_POLICY",
        `Policy field 'gate.blockOn' must be one of: ${VALID_GUARD_BLOCK_ON.join(", ")}.`
      );
    }
    if (
      policy.gate.maxBlocksPerTurn !== undefined &&
      (!Number.isFinite(Number(policy.gate.maxBlocksPerTurn)) || Number(policy.gate.maxBlocksPerTurn) < 0)
    ) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'gate.maxBlocksPerTurn' must be >= 0.");
    }
    if (
      policy.gate.receiptTtlMinutes !== undefined &&
      (!Number.isFinite(Number(policy.gate.receiptTtlMinutes)) || Number(policy.gate.receiptTtlMinutes) <= 0)
    ) {
      throw makeWorkflowError("INVALID_POLICY", "Policy field 'gate.receiptTtlMinutes' must be > 0.");
    }
  }
  if (!partial && typeof policy.enabled !== "boolean") {
    throw makeWorkflowError("INVALID_POLICY", "Complete guard workflow policy must define boolean 'enabled'.");
  }
  return true;
}

export function resolveGuardWorkflowPaths(workflowId, { repoRoot = null, homeDir = os.homedir(), env = process.env } = {}) {
  const id = typeof workflowId === "string" ? workflowId.trim() : "";
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) {
    throw makeWorkflowError("UNKNOWN_WORKFLOW", `Invalid guard workflow id '${id}'.`);
  }
  const userConfigDir = resolveUserConfigDir({ homeDir, env });
  const userPath = path.join(userConfigDir, "workflows", `${id}.json`);
  const projectPath = repoRoot ? path.join(path.resolve(repoRoot), ".agent-wf", "workflows", `${id}.json`) : null;
  return { id, userConfigDir, userPath, projectPath };
}

export function loadGuardWorkflowConfig(
  workflowId,
  { repoRoot = null, homeDir = os.homedir(), env = process.env, builtInDir = BUILTIN_WORKFLOWS_DIR } = {}
) {
  const { id, userPath, projectPath } = resolveGuardWorkflowPaths(workflowId, { repoRoot, homeDir, env });
  const manifest = loadBuiltInWorkflowManifest(id, { builtInDir });
  const builtInDefaults = manifest?.defaultConfig ? deepMergePlain({}, manifest.defaultConfig) : { enabled: false, enforcement: "off" };

  const userExists = fs.existsSync(userPath);
  const userRaw = userExists ? readJsonSafe(userPath, null) : null;
  const projectExists = Boolean(projectPath && fs.existsSync(projectPath));
  const projectRaw = projectExists ? readJsonSafe(projectPath, null) : null;

  let effective = deepMergePlain({}, builtInDefaults);
  if (isPlainObject(userRaw)) {
    effective = deepMergePlain(effective, userRaw);
  }
  if (isPlainObject(projectRaw)) {
    effective = deepMergePlain(effective, projectRaw);
  }

  // Coherent shorthand: if enabled is explicitly false, enforcement stays recorded but runtime treats guard as disabled.
  return {
    workflowId: id,
    manifest,
    config: effective,
    sources: {
      builtIn: Boolean(manifest),
      userPath: normSlash(userPath),
      userExists,
      projectPath: projectPath ? normSlash(projectPath) : null,
      projectExists,
    },
  };
}

export function saveGuardWorkflowConfig(
  workflowId,
  patch = {},
  { scope = "user", repoRoot = null, homeDir = os.homedir(), env = process.env, reset = false, builtInDir = BUILTIN_WORKFLOWS_DIR } = {}
) {
  const targetScope = scope === "project" ? "project" : "user";
  if (targetScope === "project" && !repoRoot) {
    throw makeWorkflowError("INVALID_OPTION", "Saving project-scoped guard policy requires 'repoRoot'.");
  }
  const { id, userPath, projectPath } = resolveGuardWorkflowPaths(workflowId, { repoRoot, homeDir, env });
  const manifest = loadBuiltInWorkflowManifest(id, { builtInDir });
  const builtInDefaults = manifest?.defaultConfig ? deepMergePlain({}, manifest.defaultConfig) : { enabled: false, enforcement: "off" };

  const targetPath = targetScope === "project" ? projectPath : userPath;
  const targetDir = path.dirname(targetPath);
  fs.mkdirSync(targetDir, { recursive: true });

  if (!reset) {
    validateGuardPolicyObject(patch, { partial: true });
  }

  withStateLock(targetDir, () => {
    let next;
    if (reset) {
      next = targetScope === "project" ? {} : deepMergePlain({}, builtInDefaults);
    } else {
      const existing = readJsonSafe(targetPath, null);
      const base =
        targetScope === "project"
          ? isPlainObject(existing)
            ? existing
            : {}
          : deepMergePlain(builtInDefaults, isPlainObject(existing) ? existing : {});
      next = deepMergePlain(base, patch);
      // Convenience: if user explicitly enables guard while enforcement is still "off", default to "hook"
      if (patch.enabled === true && patch.enforcement === undefined && next.enforcement === "off") {
        next.enforcement = "hook";
      }
      // Convenience: if user explicitly sets enforcement to hook/remind/strict without specifying enabled, turn enabled on
      if (
        patch.enabled === undefined &&
        typeof patch.enforcement === "string" &&
        patch.enforcement !== "off" &&
        next.enabled === false
      ) {
        next.enabled = true;
      }
      // Convenience: if user sets enforcement to "off" without specifying enabled, turn enabled off
      if (patch.enabled === undefined && patch.enforcement === "off") {
        next.enabled = false;
      }
    }
    if (targetScope === "user") {
      validateGuardPolicyObject(next, { partial: false });
    } else {
      validateGuardPolicyObject(next, { partial: true });
    }
    writeJsonAtomic(targetPath, next);
  });

  const loaded = loadGuardWorkflowConfig(id, { repoRoot, homeDir, env, builtInDir });
  return {
    ok: true,
    scope: targetScope,
    writtenPath: normSlash(targetPath),
    ...loaded,
  };
}

function expandCheckIds(checkIds, recipeCatalog) {
  const out = [];
  const seen = new Set();
  const visit = (cid) => {
    if (!cid || seen.has(cid)) return;
    const rec = recipeCatalog?.[cid];
    if (rec && rec.kind === "composite-all" && Array.isArray(rec.requiredSubChecks)) {
      for (const sub of rec.requiredSubChecks) visit(sub);
      return;
    }
    seen.add(cid);
    out.push(cid);
  };
  for (const cid of checkIds || []) visit(cid);
  return out;
}

export function evaluateWorkflowPolicy(workflowDef, matrix, matrixEval, changedFiles = []) {
  const matrixLeafIds = (matrixEval?.leafChecks || []).map((c) => c.checkId);
  if (!workflowDef) {
    return {
      workflowId: null,
      reviewPolicy: "required",
      reviewRequired: Boolean(matrixEval?.reviewRequired),
      matchedReviewFiles: [],
      requiredCheckIds: matrixLeafIds,
      docSyncRequired: true,
    };
  }

  const combinedCheckIds = expandCheckIds(
    [...matrixLeafIds, ...(workflowDef.requiredChecks || [])],
    matrix?.recipeCatalog || {}
  );

  let reviewRequired = Boolean(matrixEval?.reviewRequired);
  const matchedReviewFiles = [];

  if (workflowDef.reviewPolicy === "none") {
    reviewRequired = false;
  } else if (workflowDef.reviewPolicy === "conditional") {
    const globs = workflowDef.conditionalReviewGlobs || [];
    for (const f of changedFiles || []) {
      const rel = normRel(typeof f === "string" ? f : f.path);
      if (globs.some((g) => matchGlob(rel, g))) {
        matchedReviewFiles.push(rel);
      }
    }
    reviewRequired = matchedReviewFiles.length > 0;
  }

  return {
    workflowId: workflowDef.id,
    reviewPolicy: workflowDef.reviewPolicy,
    reviewRequired,
    matchedReviewFiles,
    requiredCheckIds: combinedCheckIds,
    docSyncRequired: workflowDef.docSyncRequired !== false,
  };
}
