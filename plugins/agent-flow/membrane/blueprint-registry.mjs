/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/membrane/blueprint-registry.mjs
 * Owner: Wave 2A (`membrane`)
 * Sole State Sovereignty:
 *   Out-of-repo persistence, numeric/name/alias indexing, script-integrity
 *   pinning, and one-step run launching of reusable role-free v2 Workflow
 *   Blueprints (`<stateBaseDir>/blueprints/`).
 * Strict Non-Goals:
 *   - NEVER resurrect v1 rigid step-by-step DAG flowcharts or actionwalls.
 *   - NEVER store or inject theatrical subagent role-play personas (`personas`,
 *     `rolePrompts`, `characterCards`); blueprints capture ONLY rigid capability
 *     locks, deterministic verification scripts, and execution/independence
 *     topology.
 *   - NEVER store blueprints inside the agent-writable repository working tree.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1 (Non-weakening blueprint lock compilation & pinned verification
 *     script SHA-256 tamper rejection before launch and invocation)
 *   - External State Isolation (`resolveBlueprintStorePaths` outside repo & worktrees)
 * ============================================================================
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  canonicalJson,
  codepointCmp,
  computeArtifactFingerprints,
  normRel,
  normSlash,
  readJsonSafe,
  sha256Digest,
  withStateLock,
  writeJsonAtomic,
} from "../core/dispatch-adapter.mjs";
import {
  assertSafeId,
  resolveBlueprintStorePaths,
  resolveRunPaths,
} from "../core/paths.mjs";
import {
  CHILD_WORKSPACE_POLICIES,
  INDEPENDENCE_POLICIES,
} from "../core/state-machine.mjs";
import {
  compileAnchorDraft,
  compileMinimumSemanticAssertion,
  sealAnchorContractToRun,
  validateAnchorContract,
} from "./anchor-compiler.mjs";

export const BLUEPRINT_SCHEMA_VERSION = "2.0.0";

const FORBIDDEN_PERSONA_KEYS = Object.freeze([
  "personas",
  "agentPersonas",
  "subagentPersonas",
  "rolePrompts",
  "rolePlayPrompts",
  "characterCards",
  "subagentRoles",
]);

const FORBIDDEN_SCRIPT_SHORTCUTS = Object.freeze([
  "--dry-run",
  "--skip-tests",
  "--skip-build",
  "--no-verify",
  "--noop",
]);

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function slugifyBlueprintId(raw, fallback = "blueprint") {
  const ascii = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 64);
  if (ascii && /^[a-z0-9]/.test(ascii)) return ascii;
  const hashSuffix = crypto
    .createHash("sha256")
    .update(String(raw || fallback))
    .digest("hex")
    .slice(0, 8);
  return `${fallback}-${hashSuffix}`;
}

function normalizeLookupKey(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parseNumericBlueprintRef(ref) {
  if (typeof ref === "number" && Number.isInteger(ref) && ref > 0) {
    return ref;
  }
  if (typeof ref !== "string") return null;
  const s = ref.trim();
  if (!s) return null;
  const m = /^(?:#|no\.?\s*|bp[-_]?|flow[-_]?)?0*([1-9]\d*)$/i.exec(s);
  return m ? Number(m[1]) : null;
}

/**
 * Structural guardrail rejecting theatrical SubAgent persona / cosplay definitions.
 * Workflows encode objective capability locks, deterministic check scripts, and
 * isolation/independence topology rather than fragile role-play prompts.
 */
export function assertZeroPersonaRoleplay(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return;

  const checkObj = (obj, prefix = "") => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    for (const key of FORBIDDEN_PERSONA_KEYS) {
      if (obj[key] !== undefined && obj[key] !== null) {
        const val = obj[key];
        const nonEmpty =
          (Array.isArray(val) && val.length > 0) ||
          (typeof val === "object" && !Array.isArray(val) && Object.keys(val).length > 0) ||
          (typeof val === "string" && val.trim().length > 0);
        if (nonEmpty) {
          // 防退化因果说明: 物理拒绝在工作流蓝图中固化戏剧化子智能体“角色扮演人设”，强制工作流复用收敛于刚性门锁、确定性校验脚本与隔离/独立性拓扑。
          throw createCodedError(
            "PERSONA_ROLEPLAY_FORBIDDEN",
            `Theatrical subagent persona definition '${prefix}${key}' is forbidden in v2 blueprints. Define objective capability locks, toolScripts, and executionTopology instead.`
          );
        }
      }
    }
  };

  checkObj(spec, "");
  checkObj(spec.executionTopology, "executionTopology.");
  checkObj(spec.contract, "contract.");
}

function validateSafeRelativeScriptPath(rawPath, scriptId) {
  const raw = String(rawPath || "").trim();
  if (!raw || path.isAbsolute(raw)) {
    throw createCodedError(
      "INVALID_TOOL_SCRIPT",
      `Tool script '${scriptId}' scriptPath '${raw}' must be a non-empty workspace-relative path.`
    );
  }
  const rel = normRel(raw);
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.includes("/../")) {
    throw createCodedError(
      "INVALID_TOOL_SCRIPT",
      `Tool script '${scriptId}' scriptPath '${raw}' must stay strictly inside workspaceDir.`
    );
  }
  return rel;
}

function assertNoShortcutTokensInScript(spec, scriptId) {
  const tokens = [
    String(spec.command || ""),
    String(spec.exe || ""),
    ...(Array.isArray(spec.argv) ? spec.argv.map((a) => String(a ?? "")) : []),
  ]
    .join(" ")
    .toLowerCase();

  for (const shortcut of FORBIDDEN_SCRIPT_SHORTCUTS) {
    if (tokens.includes(shortcut.toLowerCase())) {
      // 防退化因果说明: 严禁将 --dry-run / --skip-tests 等空载刷锁参数预先固化进工作流蓝图脚本，从源头封堵蓝图级防刷锁旁路（Breaker #1a）。
      throw createCodedError(
        "INVALID_TOOL_SCRIPT",
        `Tool script '${scriptId}' contains forbidden shortcut flag '${shortcut}'.`
      );
    }
  }
}

/**
 * Normalizes deterministic tool/verification scripts bound to a blueprint,
 * optionally pinning workspace script SHA-256 digests to detect mid-run tampering.
 */
export function normalizeToolScripts(rawScripts, { workspaceDir = null } = {}) {
  if (!rawScripts) return {};

  const entries = [];
  if (Array.isArray(rawScripts)) {
    for (const item of rawScripts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw createCodedError("INVALID_TOOL_SCRIPT", "Each toolScript entry must be an object.");
      }
      const key = item.scriptId || item.lockId || item.toolName;
      entries.push([key, item]);
    }
  } else if (typeof rawScripts === "object") {
    for (const [k, item] of Object.entries(rawScripts)) {
      entries.push([item?.scriptId || k, { ...(item || {}), scriptId: item?.scriptId || k }]);
    }
  } else {
    throw createCodedError("INVALID_TOOL_SCRIPT", "toolScripts must be an object map or array.");
  }

  const out = {};
  for (const [rawKey, item] of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw createCodedError("INVALID_TOOL_SCRIPT", `Invalid toolScript definition for '${String(rawKey)}'.`);
    }
    const scriptId = assertSafeId(rawKey || item.lockId || item.toolName, "scriptId");
    const lockId = item.lockId ? assertSafeId(item.lockId, "lockId") : null;
    const toolName = item.toolName ? String(item.toolName).trim() : null;
    const command = typeof item.command === "string" && item.command.trim() ? item.command.trim() : null;
    const exe = typeof item.exe === "string" && item.exe.trim() ? item.exe.trim() : null;
    const argv = Array.isArray(item.argv) ? item.argv.map((a) => String(a ?? "")) : [];
    const scriptPath = item.scriptPath ? validateSafeRelativeScriptPath(item.scriptPath, scriptId) : null;

    if (!command && !exe && !scriptPath) {
      throw createCodedError(
        "INVALID_TOOL_SCRIPT",
        `Tool script '${scriptId}' must specify at least one of: command, exe, or scriptPath.`
      );
    }

    assertNoShortcutTokensInScript({ command, exe, argv }, scriptId);

    const pinScriptSha256 = item.pinScriptSha256 === true || Boolean(item.expectedSha256);
    let expectedSha256 =
      typeof item.expectedSha256 === "string" && item.expectedSha256.trim()
        ? item.expectedSha256.trim()
        : null;

    if (scriptPath && pinScriptSha256 && !expectedSha256 && workspaceDir) {
      const fp = computeArtifactFingerprints(workspaceDir, [scriptPath])[scriptPath];
      if (!fp || !fp.exists || !fp.sha256) {
        throw createCodedError(
          "TOOL_SCRIPT_MISSING",
          `Cannot pin SHA-256 for missing workspace tool script '${scriptPath}' (${scriptId}).`
        );
      }
      expectedSha256 = fp.sha256;
    }

    const targetPaths = Array.isArray(item.targetPaths)
      ? [...new Set(item.targetPaths.map((p) => normRel(String(p || "").trim())).filter(Boolean))]
      : [];
    const timeoutMs =
      Number.isFinite(Number(item.timeoutMs)) && Number(item.timeoutMs) > 0
        ? Math.min(1_800_000, Math.max(500, Math.floor(Number(item.timeoutMs))))
        : null;

    out[scriptId] = {
      scriptId,
      lockId,
      toolName,
      description: typeof item.description === "string" ? item.description.trim() : "",
      command,
      exe,
      argv,
      scriptPath,
      pinScriptSha256,
      expectedSha256,
      targetPaths,
      ...(timeoutMs ? { timeoutMs } : {}),
    };
  }

  return out;
}

/**
 * Verifies workspace script existence and pinned SHA-256 integrity for all bound toolScripts.
 * Fails closed with `TOOL_SCRIPT_MISSING` or `TOOL_SCRIPT_TAMPERED`.
 */
export function verifyPinnedToolScripts(toolScripts = {}, workspaceDir) {
  if (!toolScripts || typeof toolScripts !== "object") return { ok: true, verifiedScripts: [] };
  const absWs = path.resolve(String(workspaceDir || process.cwd()));
  const verifiedScripts = [];

  for (const [scriptId, spec] of Object.entries(toolScripts)) {
    if (!spec || !spec.scriptPath) continue;
    const relPath = validateSafeRelativeScriptPath(spec.scriptPath, scriptId);
    const fp = computeArtifactFingerprints(absWs, [relPath])[relPath];
    if (!fp || !fp.exists || !fp.sha256) {
      throw createCodedError(
        "TOOL_SCRIPT_MISSING",
        `Bound workspace tool script '${relPath}' (${scriptId}) does not exist in '${normSlash(absWs)}'.`,
        { scriptId, scriptPath: relPath }
      );
    }
    if (spec.expectedSha256 && fp.sha256 !== spec.expectedSha256) {
      // 防退化因果说明: 执行期前强制校验受管校验脚本文件 SHA-256 指纹，物理拦截执行体通过“把测试/校验脚本改成空过”实施自欺刷锁。
      throw createCodedError(
        "TOOL_SCRIPT_TAMPERED",
        `Workspace tool script '${relPath}' (${scriptId}) SHA-256 mismatch (expected ${spec.expectedSha256}, actual ${fp.sha256}).`,
        {
          scriptId,
          scriptPath: relPath,
          expectedSha256: spec.expectedSha256,
          actualSha256: fp.sha256,
        }
      );
    }
    verifiedScripts.push({
      scriptId,
      scriptPath: relPath,
      sha256: fp.sha256,
      pinned: Boolean(spec.expectedSha256 || spec.pinScriptSha256),
    });
  }

  return { ok: true, verifiedScripts };
}

/**
 * Normalizes universal host-harness & multi-vendor independence policy.
 */
export function normalizeExecutionTopology(rawTopo = {}) {
  const src = rawTopo && typeof rawTopo === "object" && !Array.isArray(rawTopo) ? rawTopo : {};
  assertZeroPersonaRoleplay(src);

  const validIsolations = new Set(["read-only", "isolated-worktree", "shared-write"]);
  const validPolicies = new Set(Object.values(INDEPENDENCE_POLICIES));

  if (src.independencePolicy !== undefined && !validPolicies.has(src.independencePolicy)) {
    throw createCodedError(
      "INVALID_BLUEPRINT_TOPOLOGY",
      `Unsupported independencePolicy '${String(src.independencePolicy)}'. Expected one of: ${[...validPolicies].join(", ")}.`
    );
  }
  if (src.subtaskIsolationDefault !== undefined && !validIsolations.has(src.subtaskIsolationDefault)) {
    throw createCodedError(
      "INVALID_BLUEPRINT_TOPOLOGY",
      `Unsupported subtaskIsolationDefault '${String(src.subtaskIsolationDefault)}'. Expected one of: ${[...validIsolations].join(", ")}.`
    );
  }

  return {
    harnessMode: "universal",
    childWorkspacePolicy: CHILD_WORKSPACE_POLICIES.MERGE_BEFORE_GATE,
    subtaskIsolationDefault: src.subtaskIsolationDefault || "read-only",
    independencePolicy: src.independencePolicy || INDEPENDENCE_POLICIES.STRICT_HETEROGENEOUS,
    autoRebrain: src.autoRebrain === true,
    rebrainStrategy: src.rebrainStrategy === "parallel_race" ? "parallel_race" : "single",
  };
}

function loadBlueprintIndex(storePaths) {
  const parsed = readJsonSafe(storePaths.indexPath, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      schemaVersion: BLUEPRINT_SCHEMA_VERSION,
      nextBlueprintNo: 1,
      items: [],
    };
  }
  return {
    schemaVersion: BLUEPRINT_SCHEMA_VERSION,
    nextBlueprintNo:
      Number.isInteger(parsed.nextBlueprintNo) && parsed.nextBlueprintNo >= 1
        ? parsed.nextBlueprintNo
        : 1,
    items: Array.isArray(parsed.items) ? parsed.items : [],
  };
}

function buildBlueprintContract({
  intent,
  constraints = [],
  forbiddenZones = [],
  vendorConstraints = {},
  exitCriteria = [],
  contract = null,
  toolScripts = {},
  workspaceDir = null,
}) {
  let resolvedContract;
  if (contract && typeof contract === "object" && Array.isArray(contract.locks)) {
    resolvedContract = structuredClone(contract);
    if (!resolvedContract.intentSummary && typeof intent === "string" && intent.trim()) {
      resolvedContract.intentSummary = intent.trim();
    }
    if (Array.isArray(forbiddenZones) && forbiddenZones.length > 0) {
      resolvedContract.forbiddenZones = [
        ...new Set([
          ...(Array.isArray(resolvedContract.forbiddenZones) ? resolvedContract.forbiddenZones : []),
          ...forbiddenZones,
        ]),
      ];
    }
  } else {
    if (typeof intent !== "string" || !intent.trim()) {
      throw createCodedError(
        "INVALID_BLUEPRINT",
        "Saving a workflow blueprint requires either a valid 2-5 lock 'contract' or a non-empty 'intent'."
      );
    }
    resolvedContract = compileAnchorDraft({
      intent,
      constraints,
      forbiddenZones,
      vendorConstraints,
      exitCriteria,
      workspaceDir,
    });
  }

  // Ensure every lock carries a non-weakening minimum semantic assertion and bind matching toolScripts
  const scriptsList = Object.values(toolScripts || {});
  resolvedContract.locks = (resolvedContract.locks || []).map((rawLock) => {
    const lock = { ...rawLock };
    const matchedScript = scriptsList.find(
      (s) =>
        (s.lockId && s.lockId === lock.lockId) ||
        (s.toolName && lock.toolName && s.toolName === lock.toolName)
    );
    if (matchedScript) {
      if (!lock.toolName) {
        lock.toolName = matchedScript.toolName || `script.${matchedScript.scriptId}`;
      }
      if (!Array.isArray(lock.gatedTools) || lock.gatedTools.length === 0) {
        lock.gatedTools = [lock.toolName];
      }
      if (
        matchedScript.targetPaths.length > 0 &&
        (!Array.isArray(lock.targetScope) || lock.targetScope.length === 0)
      ) {
        lock.targetScope = [...matchedScript.targetPaths];
      }
    }
    lock.semanticAssertion = compileMinimumSemanticAssertion(lock);
    return lock;
  });

  const validation = validateAnchorContract(resolvedContract);
  if (!validation.valid) {
    throw createCodedError(
      "INVALID_ANCHOR_CONTRACT",
      `Blueprint anchor contract failed validation: ${validation.errors.join(" | ")}`,
      { errors: validation.errors, warnings: validation.warnings }
    );
  }

  return {
    intentSummary: String(resolvedContract.intentSummary || intent || "").trim(),
    locks: resolvedContract.locks,
    forbiddenZones: Array.isArray(resolvedContract.forbiddenZones) ? resolvedContract.forbiddenZones : [],
    vendorConstraints:
      resolvedContract.vendorConstraints && typeof resolvedContract.vendorConstraints === "object"
        ? resolvedContract.vendorConstraints
        : {},
    exitCriteria: Array.isArray(resolvedContract.exitCriteria) ? resolvedContract.exitCriteria : [],
  };
}

/**
 * Saves or updates a reusable role-free Workflow Blueprint in the external Blueprint Registry.
 */
export function saveWorkflowBlueprint({
  blueprintId = null,
  name,
  description = "",
  aliases = [],
  tags = [],
  intent = null,
  constraints = [],
  forbiddenZones = [],
  vendorConstraints = {},
  exitCriteria = [],
  contract = null,
  toolScripts = {},
  executionTopology = {},
  overwrite = true,
  workspaceDir = null,
  stateDir = null,
  homeDir = os.homedir(),
  env = process.env,
  nowIso = new Date().toISOString(),
  ...rest
} = {}) {
  assertZeroPersonaRoleplay({ executionTopology, contract, ...rest });

  const displayName = String(name || blueprintId || "").trim();
  if (!displayName) {
    throw createCodedError("INVALID_BLUEPRINT", "Blueprint 'name' (or 'blueprintId') is required.");
  }

  const safeId = assertSafeId(
    blueprintId ? String(blueprintId).trim() : slugifyBlueprintId(displayName),
    "blueprintId"
  );

  const storePaths = resolveBlueprintStorePaths({ stateDir, workspaceDir, homeDir, env });
  const normalizedScripts = normalizeToolScripts(toolScripts, { workspaceDir });
  const normalizedTopology = normalizeExecutionTopology(executionTopology);
  const builtContract = buildBlueprintContract({
    intent: intent || displayName,
    constraints,
    forbiddenZones,
    vendorConstraints,
    exitCriteria,
    contract,
    toolScripts: normalizedScripts,
    workspaceDir,
  });

  const cleanAliases = [
    ...new Set(
      (Array.isArray(aliases) ? aliases : [])
        .map((a) => String(a ?? "").trim())
        .filter((a) => a && normalizeLookupKey(a) !== normalizeLookupKey(displayName))
    ),
  ];
  const cleanTags = [
    ...new Set((Array.isArray(tags) ? tags : []).map((t) => String(t ?? "").trim()).filter(Boolean)),
  ].sort(codepointCmp);

  fs.mkdirSync(storePaths.blueprintsDir, { recursive: true });

  return withStateLock(storePaths.blueprintsDir, () => {
    const index = loadBlueprintIndex(storePaths);
    const existingIdx = index.items.findIndex(
      (it) =>
        it.blueprintId === safeId ||
        normalizeLookupKey(it.name) === normalizeLookupKey(displayName)
    );

    if (existingIdx >= 0 && overwrite === false) {
      throw createCodedError(
        "BLUEPRINT_ALREADY_EXISTS",
        `Blueprint '${safeId}' ('${displayName}') already exists. Pass overwrite: true to update.`
      );
    }

    // Ensure no alias collides with another distinct blueprint's ID, name, or alias
    const candidateKeys = new Set(
      [safeId, displayName, ...cleanAliases].map(normalizeLookupKey).filter(Boolean)
    );
    for (let i = 0; i < index.items.length; i++) {
      if (i === existingIdx) continue;
      const other = index.items[i];
      const otherKeys = [other.blueprintId, other.name, ...(other.aliases || [])]
        .map(normalizeLookupKey)
        .filter(Boolean);
      for (const ok of otherKeys) {
        if (candidateKeys.has(ok)) {
          throw createCodedError(
            "BLUEPRINT_ALIAS_CONFLICT",
            `Blueprint identifier/alias '${ok}' conflicts with existing blueprint #${other.blueprintNo} ('${other.blueprintId}').`
          );
        }
      }
    }

    const prevItem = existingIdx >= 0 ? index.items[existingIdx] : null;
    const finalId = prevItem ? prevItem.blueprintId : safeId;
    const blueprintNo = prevItem ? prevItem.blueprintNo : index.nextBlueprintNo++;
    const prevDoc = prevItem
      ? readJsonSafe(path.join(storePaths.blueprintsDir, `${finalId}.json`), null)
      : null;
    const revision = prevDoc && Number.isInteger(prevDoc.revision) ? prevDoc.revision + 1 : 1;
    const createdAt = prevDoc?.createdAt || prevItem?.createdAt || nowIso;

    const blueprint = {
      schemaVersion: BLUEPRINT_SCHEMA_VERSION,
      blueprintNo,
      blueprintId: finalId,
      name: displayName,
      description: String(description || builtContract.intentSummary || "").trim(),
      aliases: cleanAliases,
      tags: cleanTags,
      revision,
      createdAt,
      updatedAt: nowIso,
      contract: builtContract,
      toolScripts: normalizedScripts,
      executionTopology: normalizedTopology,
    };
    blueprint.blueprintSha256 = sha256Digest(Buffer.from(canonicalJson(blueprint), "utf8"));

    const bpPath = path.join(storePaths.blueprintsDir, `${finalId}.json`);
    writeJsonAtomic(bpPath, blueprint);

    const summaryItem = {
      blueprintNo,
      blueprintId: finalId,
      name: displayName,
      description: blueprint.description,
      aliases: cleanAliases,
      tags: cleanTags,
      revision,
      lockCount: builtContract.locks.length,
      lockIds: builtContract.locks.map((l) => l.lockId),
      toolScriptIds: Object.keys(normalizedScripts).sort(codepointCmp),
      independencePolicy: normalizedTopology.independencePolicy,
      blueprintSha256: blueprint.blueprintSha256,
      createdAt,
      updatedAt: nowIso,
    };

    if (existingIdx >= 0) {
      index.items[existingIdx] = summaryItem;
    } else {
      index.items.push(summaryItem);
    }
    index.items.sort((a, b) => a.blueprintNo - b.blueprintNo);
    if (index.nextBlueprintNo <= blueprintNo) {
      index.nextBlueprintNo = blueprintNo + 1;
    }
    writeJsonAtomic(storePaths.indexPath, index);

    return {
      ok: true,
      created: existingIdx < 0,
      blueprint,
    };
  });
}

/**
 * Lists saved workflow blueprints sorted by numeric `blueprintNo`.
 */
export function listWorkflowBlueprints({
  tag = null,
  query = null,
  workspaceDir = null,
  stateDir = null,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const storePaths = resolveBlueprintStorePaths({ stateDir, workspaceDir, homeDir, env });
  const index = loadBlueprintIndex(storePaths);
  const normTag = tag ? normalizeLookupKey(tag) : null;
  const normQuery = query ? normalizeLookupKey(query) : null;

  const blueprints = index.items.filter((item) => {
    if (normTag && !(item.tags || []).some((t) => normalizeLookupKey(t) === normTag)) {
      return false;
    }
    if (normQuery) {
      const hay = [
        `#${item.blueprintNo}`,
        String(item.blueprintNo),
        item.blueprintId,
        item.name,
        item.description,
        ...(item.aliases || []),
        ...(item.tags || []),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(normQuery)) return false;
    }
    return true;
  });

  return {
    ok: true,
    count: blueprints.length,
    blueprints,
  };
}

/**
 * Resolves a saved Workflow Blueprint by numeric index (`1`, `"1"`, `"#1"`, `"bp-1"`),
 * exact `blueprintId`, or case-insensitive human `name` / `aliases`.
 */
export function resolveWorkflowBlueprint(
  ref,
  { workspaceDir = null, stateDir = null, homeDir = os.homedir(), env = process.env } = {}
) {
  if (ref === undefined || ref === null || String(ref).trim() === "") {
    throw createCodedError(
      "INVALID_BLUEPRINT_REF",
      "Blueprint reference ('ref') is required (accepts blueprint number, blueprintId, or workflow name)."
    );
  }

  const storePaths = resolveBlueprintStorePaths({ stateDir, workspaceDir, homeDir, env });
  const index = loadBlueprintIndex(storePaths);
  const numRef = parseNumericBlueprintRef(ref);
  const keyRef = normalizeLookupKey(ref);

  let matched = null;

  // 1. Exact blueprintId match takes priority if a string happens to match an explicit ID
  const exactId = index.items.find((it) => normalizeLookupKey(it.blueprintId) === keyRef);
  if (exactId) {
    matched = exactId;
  } else if (numRef !== null) {
    matched = index.items.find((it) => it.blueprintNo === numRef) || null;
  }

  // 2. Exact case-insensitive name or alias match
  if (!matched) {
    const nameMatches = index.items.filter(
      (it) =>
        normalizeLookupKey(it.name) === keyRef ||
        (it.aliases || []).some((a) => normalizeLookupKey(a) === keyRef)
    );
    if (nameMatches.length > 1) {
      throw createCodedError(
        "AMBIGUOUS_BLUEPRINT_REF",
        `Blueprint reference '${String(ref)}' matched multiple blueprints: ${nameMatches.map((m) => `#${m.blueprintNo}(${m.blueprintId})`).join(", ")}.`
      );
    }
    matched = nameMatches[0] || null;
  }

  if (!matched) {
    throw createCodedError(
      "BLUEPRINT_NOT_FOUND",
      `Workflow blueprint '${String(ref)}' was not found in the Blueprint Registry.`
    );
  }

  const bpPath = path.join(storePaths.blueprintsDir, `${matched.blueprintId}.json`);
  const doc = readJsonSafe(bpPath, null);
  if (!doc || typeof doc !== "object") {
    throw createCodedError(
      "BLUEPRINT_CORRUPTED",
      `Blueprint file for '#${matched.blueprintNo} (${matched.blueprintId})' is missing or unreadable.`
    );
  }

  const { blueprintSha256, ...withoutHash } = doc;
  if (blueprintSha256) {
    const computed = sha256Digest(Buffer.from(canonicalJson(withoutHash), "utf8"));
    if (computed !== blueprintSha256) {
      // 防退化因果说明: 读取蓝图时核验持久化完整性哈希，防止外部文件损坏或手工非预期篡改静默混入封板链路。
      throw createCodedError(
        "BLUEPRINT_TAMPERED",
        `Blueprint '#${matched.blueprintNo} (${matched.blueprintId})' integrity hash mismatch.`
      );
    }
  }

  return {
    ok: true,
    blueprint: doc,
  };
}

/**
 * Deletes a saved Workflow Blueprint without recycling its historical `blueprintNo`.
 */
export function deleteWorkflowBlueprint(
  ref,
  { workspaceDir = null, stateDir = null, homeDir = os.homedir(), env = process.env } = {}
) {
  const storePaths = resolveBlueprintStorePaths({ stateDir, workspaceDir, homeDir, env });
  if (!fs.existsSync(storePaths.blueprintsDir)) {
    throw createCodedError("BLUEPRINT_NOT_FOUND", `Workflow blueprint '${String(ref)}' was not found.`);
  }

  return withStateLock(storePaths.blueprintsDir, () => {
    const { blueprint } = resolveWorkflowBlueprint(ref, { workspaceDir, stateDir, homeDir, env });
    const index = loadBlueprintIndex(storePaths);
    index.items = index.items.filter((it) => it.blueprintId !== blueprint.blueprintId);
    writeJsonAtomic(storePaths.indexPath, index);

    const bpPath = path.join(storePaths.blueprintsDir, `${blueprint.blueprintId}.json`);
    if (fs.existsSync(bpPath)) {
      fs.rmSync(bpPath, { force: true });
    }

    return {
      ok: true,
      deleted: true,
      blueprintNo: blueprint.blueprintNo,
      blueprintId: blueprint.blueprintId,
      name: blueprint.name,
    };
  });
}

/**
 * Launches a fresh v2 Capability Membrane run directly from a saved Workflow Blueprint
 * referenced by number (`1`, `"#1"`), `blueprintId`, or workflow `name`/`alias`.
 * Verifies pinned workspace toolScripts, applies non-weakening per-run context,
 * and seals the anchor contract into external run state in a single atomic operation.
 */
export function launchWorkflowBlueprint({
  ref,
  runId = null,
  intentOverride = null,
  extraForbiddenZones = [],
  hostVendor = null,
  externalWriteVendors = [],
  workspaceDir = process.cwd(),
  stateDir = null,
  homeDir = os.homedir(),
  env = process.env,
  nowIso = new Date().toISOString(),
} = {}) {
  const absWs = path.resolve(String(workspaceDir || process.cwd()));
  const { blueprint } = resolveWorkflowBlueprint(ref, {
    workspaceDir: absWs,
    stateDir,
    homeDir,
    env,
  });

  // Verify any bound workspace scripts exist and match pinned SHA-256 digests before minting run state
  const runtimeScripts = structuredClone(blueprint.toolScripts || {});
  const scriptCheck = verifyPinnedToolScripts(runtimeScripts, absWs);
  for (const verified of scriptCheck.verifiedScripts) {
    if (runtimeScripts[verified.scriptId]?.pinScriptSha256 && !runtimeScripts[verified.scriptId].expectedSha256) {
      runtimeScripts[verified.scriptId].expectedSha256 = verified.sha256;
    }
  }

  const effectiveRunId =
    runId ||
    `flow_bp${blueprint.blueprintNo}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;

  const runPaths = resolveRunPaths({
    runId: effectiveRunId,
    stateDir,
    workspaceDir: absWs,
    homeDir,
    env,
  });

  // Non-weakening launch contract assembly: preserves 100% of blueprint locks & semantic assertions
  const mergedForbiddenZones = [
    ...new Set([
      ...(Array.isArray(blueprint.contract?.forbiddenZones) ? blueprint.contract.forbiddenZones : []),
      ...(Array.isArray(extraForbiddenZones) ? extraForbiddenZones : []),
    ]),
  ];

  const contractToSeal = {
    ...structuredClone(blueprint.contract),
    intentSummary:
      typeof intentOverride === "string" && intentOverride.trim()
        ? `${blueprint.name}: ${intentOverride.trim()}`
        : blueprint.contract.intentSummary || blueprint.name,
    forbiddenZones: mergedForbiddenZones,
    blueprintRef: {
      blueprintId: blueprint.blueprintId,
      blueprintNo: blueprint.blueprintNo,
      name: blueprint.name,
      revision: blueprint.revision,
    },
    toolScripts: runtimeScripts,
    executionTopology: structuredClone(blueprint.executionTopology || normalizeExecutionTopology({})),
  };

  const sealed = sealAnchorContractToRun(runPaths, contractToSeal, {
    hostVendor,
    externalWriteVendors,
    nowIso,
  });

  return {
    ok: true,
    runId: effectiveRunId,
    blueprint: {
      blueprintNo: blueprint.blueprintNo,
      blueprintId: blueprint.blueprintId,
      name: blueprint.name,
      revision: blueprint.revision,
      executionTopology: contractToSeal.executionTopology,
      toolScriptIds: Object.keys(runtimeScripts).sort(codepointCmp),
    },
    verifiedScripts: scriptCheck.verifiedScripts,
    state: sealed.state,
    spineRecord: sealed.spineRecord,
    contractEvidenceId: sealed.contractEvidenceId,
  };
}
