/**
 * Domain-Agnostic Policy-as-Code Gate Engine & Role/Matrix Evaluators.
 *
 * Strictly zero coupling to any game engine, model vendor, or host harness.
 * Every emitted GateVerdict validates against tools/agent-wf/schemas/gate-verdict.schema.json.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateByName } from "../schemas/schema-validator.mjs";
import { canonicalJson, codepointCmp, normRel, sha256Digest } from "./workspace-hash.mjs";

export function parseYamlFrontmatter(mdText) {
  const m = String(mdText || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) {
    const err = new Error("[SCHEMA_VALIDATION_FAILED] Missing YAML frontmatter delimited by ---.");
    err.code = "SCHEMA_VALIDATION_FAILED";
    throw err;
  }
  const lines = m[1].split(/\r?\n/);
  const body = m[2] || "";
  const root = {};
  const stack = [{ indent: -1, container: root }];

  function parseScalar(raw) {
    const s = raw.trim();
    if (s === "[]") return [];
    if (s === "{}") return {};
    if (s === "true") return true;
    if (s === "false") return false;
    if (s === "null") return null;
    if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
    if (/^-?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.startsWith('"') ? JSON.parse(s) : s.slice(1, -1);
    }
    return s;
  }

  function findNextMeaningful(startIdx) {
    for (let j = startIdx; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t && !t.startsWith("#")) {
        return { indent: lines[j].match(/^ */)[0].length, trimmed: t };
      }
    }
    return null;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.match(/^ */)[0].length;

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];

    if (trimmed.startsWith("- ")) {
      if (!Array.isArray(parent.container)) {
        throw new Error(`Invalid YAML list item at line ${i + 1}: ${line}`);
      }
      const itemRest = trimmed.slice(2).trim();
      const colonIdx = itemRest.indexOf(":");
      if (colonIdx > 0 && !itemRest.startsWith('"') && !itemRest.startsWith("'")) {
        const obj = {};
        const k = itemRest.slice(0, colonIdx).trim();
        const v = itemRest.slice(colonIdx + 1).trim();
        obj[k] = v.length > 0 ? parseScalar(v) : {};
        parent.container.push(obj);
        stack.push({ indent: indent + 1, container: obj });
      } else {
        parent.container.push(parseScalar(itemRest));
      }
      continue;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(`Invalid YAML mapping at line ${i + 1}: ${line}`);
    }
    const key = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();

    if (rest.length > 0) {
      parent.container[key] = parseScalar(rest);
    } else {
      const next = findNextMeaningful(i + 1);
      const nextContainer = next && next.indent > indent && next.trimmed.startsWith("- ") ? [] : {};
      parent.container[key] = nextContainer;
      stack.push({ indent, container: nextContainer });
    }
  }

  return { frontmatter: root, body };
}

export function loadRoleSpec(repoRoot, roleRelPath) {
  const abs = path.join(repoRoot, roleRelPath);
  if (!fs.existsSync(abs)) {
    const err = new Error(`[SCHEMA_VALIDATION_FAILED] Missing role spec at ${roleRelPath}`);
    err.code = "SCHEMA_VALIDATION_FAILED";
    throw err;
  }
  const rawText = fs.readFileSync(abs, "utf8");
  const { frontmatter, body } = parseYamlFrontmatter(rawText);
  const validation = validateByName("role-spec", frontmatter);
  if (!validation.valid) {
    const err = new Error(
      `[SCHEMA_VALIDATION_FAILED] Role spec '${roleRelPath}' failed schema validation: ${JSON.stringify(validation.errors)}`
    );
    err.code = "SCHEMA_VALIDATION_FAILED";
    err.details = { errors: validation.errors };
    throw err;
  }
  return {
    spec: frontmatter,
    body: body.trim(),
    specPath: normRel(roleRelPath),
    specHash: sha256Digest(Buffer.from(rawText, "utf8")),
  };
}

export function parseChecklistItems(specText) {
  const items = [];
  const lines = String(specText || "").split(/\r?\n/);
  const re = /^\s*-\s*\[[ xX]\]\s*(C\d+)\s*[:：]\s*(.+)$/;
  for (const line of lines) {
    const m = line.match(re);
    if (m) {
      items.push({ id: m[1].trim(), description: m[2].trim() });
    }
  }
  return items;
}

export function globToRegExp(globPattern) {
  const norm = normRel(globPattern);
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re, process.platform === "win32" ? "i" : "");
}

export function matchGlob(relPath, globPattern) {
  const norm = normRel(relPath);
  const pat = normRel(globPattern);
  if (pat === "**" || pat === "**/*") return true;
  if (pat.endsWith("/")) return norm.startsWith(pat);
  return globToRegExp(pat).test(norm);
}

export function computeRecipeDigest(recipe) {
  return sha256Digest(Buffer.from(canonicalJson(recipe), "utf8"));
}

export function validateNamedFilterValue(filterName, value, rule) {
  const s = String(value ?? "");
  const maxLen = Number(rule.maxLength ?? 128);
  if (s.length === 0 || s.length > maxLen) {
    return { ok: false, reason: `Filter '${filterName}' length ${s.length} outside [1..${maxLen}].` };
  }
  if (rule.forbidPathChars !== false && (/[\/\\:]/.test(s) || s.includes(".."))) {
    return {
      ok: false,
      reason: `Filter '${filterName}' contains forbidden path characters ('/', '\\\\', '..', or ':').`,
    };
  }
  const re = new RegExp(rule.valuePattern);
  if (!re.test(s)) {
    return {
      ok: false,
      reason: `Filter '${filterName}' value ${JSON.stringify(s)} does not match ${rule.valuePattern}.`,
    };
  }
  return { ok: true, reason: null };
}

export function evaluateVerificationMatrix(
  matrix,
  changedFiles,
  { requestedLevel = null, escalatedChecks = [] } = {}
) {
  const validation = validateByName("verification-matrix", matrix);
  if (!validation.valid) {
    const err = new Error(
      `[SCHEMA_VALIDATION_FAILED] verification-matrix.json invalid: ${JSON.stringify(validation.errors)}`
    );
    err.code = "SCHEMA_VALIDATION_FAILED";
    err.details = { errors: validation.errors };
    throw err;
  }

  const levelById = new Map(matrix.levels.map((l) => [l.id, l]));
  const sortedLevels = [...matrix.levels].sort((a, b) => a.rank - b.rank);
  let floorLevel = sortedLevels[0];
  let reviewRequired = false;
  const requiredMap = new Map(); // checkId -> { checkId, level, source }

  const pathsToCheck =
    changedFiles.length > 0 ? changedFiles.map((f) => normRel(f.path)) : ["__empty__"];

  for (const rel of pathsToCheck) {
    for (const rule of matrix.rules) {
      const hit = rule.matchGlobs.some((g) => matchGlob(rel, g));
      if (!hit) continue;
      const lvl = levelById.get(rule.minLevel);
      if (lvl && lvl.rank > floorLevel.rank) {
        floorLevel = lvl;
      }
      if (rule.reviewRequired) reviewRequired = true;
      for (const cid of rule.requiredChecks || []) {
        if (!requiredMap.has(cid)) {
          requiredMap.set(cid, { checkId: cid, level: rule.minLevel, source: "matrix-floor" });
        }
      }
      break; // first matching rule in priority order applies to this file
    }
  }

  const violations = [];
  let effectiveLevel = floorLevel;

  if (requestedLevel) {
    const reqObj = levelById.get(requestedLevel);
    if (!reqObj) {
      violations.push({
        code: "MATRIX_FLOOR_VIOLATION",
        severity: "blocking",
        ruleId: "matrix.unknown-level",
        layer: "project-profile",
        message: `Requested verification level '${requestedLevel}' is not defined in verification-matrix.json.`,
      });
    } else if (reqObj.rank < floorLevel.rank) {
      violations.push({
        code: "MATRIX_FLOOR_VIOLATION",
        severity: "blocking",
        ruleId: "matrix.monotonic-floor",
        layer: "project-profile",
        message: `Cannot downgrade verification level from matrix floor '${floorLevel.id}' (rank ${floorLevel.rank}) to '${reqObj.id}' (rank ${reqObj.rank}).`,
        details: {
          floorLevel: floorLevel.id,
          floorRank: floorLevel.rank,
          requestedLevel: reqObj.id,
          requestedRank: reqObj.rank,
        },
      });
    } else {
      effectiveLevel = reqObj;
      if (reqObj.rank > 0) reviewRequired = true;
    }
  }

  // Allow agent-requested escalation checks present in recipeCatalog
  for (const extraId of Array.isArray(escalatedChecks) ? escalatedChecks : []) {
    if (!matrix.recipeCatalog?.[extraId]) {
      violations.push({
        code: "MATRIX_FLOOR_VIOLATION",
        severity: "blocking",
        ruleId: "matrix.unknown-escalation-check",
        layer: "project-profile",
        message: `Escalated check '${extraId}' does not exist in recipeCatalog.`,
      });
      continue;
    }
    if (!requiredMap.has(extraId)) {
      requiredMap.set(extraId, {
        checkId: extraId,
        level: effectiveLevel.id,
        source: "agent-escalation",
      });
    }
  }

  // Expand composite-all checks into executable leaf checks while keeping parent check traceability
  const leafChecks = [];
  const leafSeen = new Set();
  const topLevelChecks = [...requiredMap.values()].sort((a, b) => codepointCmp(a.checkId, b.checkId));

  function expandCheck(entry) {
    const recipe = matrix.recipeCatalog?.[entry.checkId];
    if (!recipe) {
      violations.push({
        code: "SCHEMA_VALIDATION_FAILED",
        severity: "fatal",
        ruleId: "matrix.missing-recipe",
        layer: "project-profile",
        message: `Required check '${entry.checkId}' is missing from recipeCatalog.`,
      });
      return;
    }
    if (recipe.kind === "composite-all") {
      for (const subId of recipe.requiredSubChecks) {
        expandCheck({ checkId: subId, level: entry.level, source: entry.source });
      }
      return;
    }
    if (!leafSeen.has(entry.checkId)) {
      leafSeen.add(entry.checkId);
      leafChecks.push({
        checkId: entry.checkId,
        level: entry.level,
        source: entry.source,
        recipe,
        checkDefinitionDigest: computeRecipeDigest(recipe),
      });
    }
  }

  for (const entry of topLevelChecks) {
    expandCheck(entry);
  }

  return {
    floorLevel: floorLevel.id,
    effectiveLevel: effectiveLevel.id,
    reviewRequired,
    topLevelChecks: topLevelChecks.map((c) => c.checkId),
    leafChecks,
    violations,
  };
}

function verifyCliRecipeInvocation(checkId, recipe, receipt) {
  const inv = receipt.invocation || {};
  if (inv.shellWrapped === true) {
    return { ok: false, message: `Check '${checkId}' forbids shellWrapped execution.` };
  }
  if (inv.executable !== recipe.executable) {
    return {
      ok: false,
      message: `Check '${checkId}' executable mismatch (expected '${recipe.executable}', got '${inv.executable}').`,
    };
  }
  if (inv.workingDir !== recipe.workingDir) {
    return {
      ok: false,
      message: `Check '${checkId}' workingDir mismatch (expected '${recipe.workingDir}', got '${inv.workingDir}').`,
    };
  }
  const expectedRecipeDigest = computeRecipeDigest(recipe);
  if (inv.recipeDigest && inv.recipeDigest !== expectedRecipeDigest) {
    return {
      ok: false,
      message: `Check '${checkId}' recipeDigest mismatch (expected '${expectedRecipeDigest}', got '${inv.recipeDigest}').`,
    };
  }
  if (!inv.recipeDigest) {
    return {
      ok: false,
      message: `Check '${checkId}' requires pinned recipe execution (missing invocation.recipeDigest).`,
    };
  }

  const actualArgv = Array.isArray(inv.argv) ? inv.argv : [];
  const baseArgv = Array.isArray(recipe.argv) ? recipe.argv : [];
  if (actualArgv.length < baseArgv.length) {
    return { ok: false, message: `Check '${checkId}' argv shorter than pinned recipe argv.` };
  }
  for (let i = 0; i < baseArgv.length; i++) {
    if (actualArgv[i] !== baseArgv[i]) {
      return {
        ok: false,
        message: `Check '${checkId}' pinned argv mismatch at index ${i} (expected '${baseArgv[i]}', got '${actualArgv[i]}').`,
      };
    }
  }

  const trailing = actualArgv.slice(baseArgv.length);
  if (trailing.length > 0) {
    const allowedFilters = recipe.allowlistedFilters || {};
    const flagMap = new Map();
    for (const [name, rule] of Object.entries(allowedFilters)) {
      if (rule.flag) flagMap.set(rule.flag, { name, rule });
    }
    let idx = 0;
    while (idx < trailing.length) {
      const tok = trailing[idx];
      const flagEntry = flagMap.get(tok);
      if (!flagEntry || idx + 1 >= trailing.length) {
        return {
          ok: false,
          message: `Check '${checkId}' received unallowlisted trailing argument '${tok}'.`,
        };
      }
      const val = trailing[idx + 1];
      const chk = validateNamedFilterValue(flagEntry.name, val, flagEntry.rule);
      if (!chk.ok) {
        return { ok: false, message: `Check '${checkId}' invalid filter: ${chk.reason}` };
      }
      idx += 2;
    }
  }
  return { ok: true, message: null };
}

function verifyDriverOperationInvocation(checkId, recipe, receipt) {
  const inv = receipt.invocation || {};
  if (inv.operation !== recipe.operation) {
    return {
      ok: false,
      message: `Check '${checkId}' operation mismatch (expected '${recipe.operation}', got '${inv.operation}').`,
    };
  }
  if (recipe.requiredMode && recipe.requiredMode !== "any") {
    if (receipt.executor?.mode !== recipe.requiredMode) {
      return {
        ok: false,
        message: `Check '${checkId}' requires mode '${recipe.requiredMode}' (got '${receipt.executor?.mode}').`,
      };
    }
  }
  const actualParams = inv.params && typeof inv.params === "object" ? inv.params : {};
  const reqParams = recipe.requiredParams && typeof recipe.requiredParams === "object" ? recipe.requiredParams : {};
  for (const [k, expectedVal] of Object.entries(reqParams)) {
    if (actualParams[k] !== expectedVal) {
      return {
        ok: false,
        message: `Check '${checkId}' required param '${k}' mismatch (expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(actualParams[k])}).`,
      };
    }
  }
  const allowParams = recipe.allowlistedParams && typeof recipe.allowlistedParams === "object" ? recipe.allowlistedParams : {};
  for (const [k, val] of Object.entries(actualParams)) {
    if (Object.prototype.hasOwnProperty.call(reqParams, k)) continue;
    const rule = allowParams[k];
    if (!rule) {
      return {
        ok: false,
        message: `Check '${checkId}' received unallowlisted param '${k}'.`,
      };
    }
    const chk = validateNamedFilterValue(k, val, rule);
    if (!chk.ok) {
      return { ok: false, message: `Check '${checkId}' invalid param '${k}': ${chk.reason}` };
    }
  }
  return { ok: true, message: null };
}

function verifySemanticAssertions(checkId, assertions, receipt) {
  if (!assertions || typeof assertions !== "object") return { ok: true, reasons: [] };
  const reasons = [];
  const sem = receipt.outcome?.semantic || null;
  const metrics = receipt.outcome?.metrics || null;

  if (assertions.parserId && sem?.parserId !== assertions.parserId) {
    reasons.push(`Expected semantic parserId '${assertions.parserId}', got '${sem?.parserId || "none"}'.`);
  }
  if (assertions.requireAssertionsPassed !== false) {
    if (!sem || sem.assertionsPassed !== true) {
      const extra = Array.isArray(sem?.failureReasons) && sem.failureReasons.length > 0
        ? ` (${sem.failureReasons.join("; ")})`
        : "";
      reasons.push(`Semantic assertions did not pass for '${checkId}'${extra}.`);
    }
  }
  if (assertions.minTestsExecuted !== undefined) {
    const executed = Number(metrics?.executed ?? -1);
    if (!Number.isFinite(executed) || executed < assertions.minTestsExecuted) {
      reasons.push(`Executed tests (${executed}) < minTestsExecuted (${assertions.minTestsExecuted}).`);
    }
  }
  if (assertions.maxFailed !== undefined) {
    const failed = Number(metrics?.failed ?? Infinity);
    if (!Number.isFinite(failed) || failed > assertions.maxFailed) {
      reasons.push(`Failed tests (${failed}) > maxFailed (${assertions.maxFailed}).`);
    }
  }
  if (assertions.minAssembliesCompiled !== undefined) {
    const compiled = Number(metrics?.assembliesCompiled ?? -1);
    if (!Number.isFinite(compiled) || compiled < assertions.minAssembliesCompiled) {
      reasons.push(
        `Compiled assemblies (${compiled}) < minAssembliesCompiled (${assertions.minAssembliesCompiled}).`
      );
    }
  }
  if (assertions.expectedTarget !== undefined) {
    if (sem?.actualTarget !== assertions.expectedTarget) {
      reasons.push(
        `Actual build target '${sem?.actualTarget || "none"}' != expectedTarget '${assertions.expectedTarget}'.`
      );
    }
  }
  if (assertions.maxErrors !== undefined) {
    const errs = Number(metrics?.errors ?? Infinity);
    if (!Number.isFinite(errs) || errs > assertions.maxErrors) {
      reasons.push(`Errors (${errs}) > maxErrors (${assertions.maxErrors}).`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function evaluateReceiptForCheck({
  checkId,
  recipe,
  receipt,
  expectedCodeHash,
  expectedCodeHashPolicyDigest,
  expectedChallengeId,
  enforceChallenge = true,
}) {
  const violations = [];
  if (!recipe.allowedToolIds.includes(receipt.executor?.toolId)) {
    violations.push({
      code: "UNTRUSTED_RECEIPT",
      severity: "blocking",
      ruleId: "attestation.allowed-tool",
      layer: "attestation-store",
      message: `Receipt '${receipt.receiptId}' toolId '${receipt.executor?.toolId}' not allowed for check '${checkId}'.`,
    });
  }

  const actualDriver = receipt.executor?.driverId ?? receipt.executor?.driver ?? null;
  if (Array.isArray(recipe.allowedDrivers) && recipe.allowedDrivers.length > 0) {
    if (!actualDriver || !recipe.allowedDrivers.includes(actualDriver)) {
      violations.push({
        code: "RECEIPT_DRIVER_NOT_ALLOWED",
        severity: "blocking",
        ruleId: "attestation.allowed-driver",
        layer: "attestation-store",
        message: `Receipt '${receipt.receiptId}' driver '${actualDriver || "none"}' is not in allowedDrivers [${recipe.allowedDrivers.join(", ")}] for check '${checkId}'.`,
      });
    }
  }
  if (Array.isArray(recipe.deniedDrivers) && recipe.deniedDrivers.length > 0) {
    if (actualDriver && recipe.deniedDrivers.includes(actualDriver)) {
      violations.push({
        code: "RECEIPT_DRIVER_NOT_ALLOWED",
        severity: "blocking",
        ruleId: "attestation.denied-driver",
        layer: "attestation-store",
        message: `Receipt '${receipt.receiptId}' driver '${actualDriver}' is explicitly denied for check '${checkId}'.`,
      });
    }
  }

  const snap = receipt.workspaceSnapshot || {};
  if (snap.hashPolicyDigest !== expectedCodeHashPolicyDigest) {
    violations.push({
      code: "HASH_POLICY_MISMATCH",
      severity: "blocking",
      ruleId: "attestation.hash-policy-parity",
      layer: "attestation-store",
      message: `Receipt '${receipt.receiptId}' hashPolicyDigest '${snap.hashPolicyDigest}' != expected '${expectedCodeHashPolicyDigest}'.`,
    });
  }
  if (snap.drifted === true) {
    violations.push({
      code: "RECEIPT_DRIFTED_DURING_EXEC",
      severity: "blocking",
      ruleId: "attestation.no-drift",
      layer: "attestation-store",
      message: `Receipt '${receipt.receiptId}' workspace mutated during execution (drifted=true).`,
    });
  }
  if (snap.sourceCodeHash !== expectedCodeHash) {
    violations.push({
      code: "HASH_MISMATCH",
      severity: "blocking",
      ruleId: "attestation.code-hash-parity",
      layer: "attestation-store",
      message: `Receipt '${receipt.receiptId}' sourceCodeHash '${snap.sourceCodeHash}' != expected '${expectedCodeHash}'.`,
    });
  }
  const semCheck = verifySemanticAssertions(checkId, recipe.semanticAssertions, receipt);
  if (recipe.requireExitZero !== false) {
    if (receipt.outcome?.exitCode !== 0 || (receipt.outcome?.status !== "pass" && semCheck.ok)) {
      violations.push({
        code: "RECEIPT_FAILED_EXIT_CODE",
        severity: "blocking",
        ruleId: "attestation.exit-zero",
        layer: "attestation-store",
        message: `Receipt '${receipt.receiptId}' did not pass (status=${receipt.outcome?.status}, exitCode=${receipt.outcome?.exitCode}).`,
      });
    }
  }
  if (enforceChallenge && recipe.requireChallenge !== false) {
    if (!expectedChallengeId || receipt.correlation?.challengeId !== expectedChallengeId) {
      violations.push({
        code: "CHALLENGE_MISMATCH",
        severity: "blocking",
        ruleId: "attestation.challenge-binding",
        layer: "attestation-store",
        message: `Receipt '${receipt.receiptId}' challengeId '${receipt.correlation?.challengeId || "none"}' != expected '${expectedChallengeId || "none"}'.`,
      });
    }
  }

  const invCheck =
    recipe.kind === "cli-recipe"
      ? verifyCliRecipeInvocation(checkId, recipe, receipt)
      : verifyDriverOperationInvocation(checkId, recipe, receipt);
  if (!invCheck.ok) {
    violations.push({
      code: "RECEIPT_COMMAND_MISMATCH",
      severity: "blocking",
      ruleId: "attestation.pinned-recipe",
      layer: "attestation-store",
      message: invCheck.message,
    });
  }

  if (!semCheck.ok) {
    violations.push({
      code: "RECEIPT_SEMANTIC_ASSERTION_FAILED",
      severity: "blocking",
      ruleId: "attestation.semantic-assertions",
      layer: "attestation-store",
      message: `Receipt '${receipt.receiptId}' failed semantic assertions for '${checkId}': ${semCheck.reasons.join(" ")}`,
      details: { reasons: semCheck.reasons },
    });
  }

  return violations;
}

export function buildGateVerdict({
  gate,
  reviewOutcome = null,
  subject,
  policyContext,
  violations = [],
  warnings = [],
  checks = undefined,
  attestationSummary = undefined,
  nextAction = undefined,
  extensions = undefined,
}) {
  const policyValid = violations.length === 0;
  const verdict = {
    schemaVersion: "1.0.0",
    verdictId: `gv_${crypto.randomBytes(6).toString("hex")}`,
    gate,
    decision: policyValid ? "allow" : "deny",
    ok: policyValid,
    policyValid,
    reviewOutcome: reviewOutcome ?? null,
    evaluatedAt: new Date().toISOString(),
    subject,
    policyContext,
    violations,
    warnings,
    ...(checks !== undefined ? { checks } : {}),
    ...(attestationSummary !== undefined ? { attestationSummary } : {}),
    ...(nextAction !== undefined ? { nextAction } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  };

  const validation = validateByName("gate-verdict", verdict);
  if (!validation.valid) {
    const err = new Error(
      `[SCHEMA_VALIDATION_FAILED] Emitted GateVerdict failed schema validation: ${JSON.stringify(validation.errors)}`
    );
    err.code = "SCHEMA_VALIDATION_FAILED";
    err.details = { errors: validation.errors };
    throw err;
  }
  return verdict;
}
