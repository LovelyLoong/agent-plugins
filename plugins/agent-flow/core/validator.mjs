/**
 * Static validator for AgentFlow Action manifests and Workflow recipes.
 *
 * Performs JSON Schema conformance, path-traversal ID checks, duplicate step ID
 * detection, dangling `needs` validation, DAG cycle detection + deterministic
 * topological sort, composite recursion & depth validation, and static
 * `inputSchema` literal checking (ignoring dynamic `$...` / `{{...}}` bindings).
 */
import fs from "node:fs";
import path from "node:path";
import { validateAgainstSchema } from "./dispatch-bridge.mjs";
import { resolveSchemasDir } from "./paths.mjs";
import { BUILTIN_POLICIES } from "../policies/index.mjs";

const BUILTIN_POLICY_SET = new Set(BUILTIN_POLICIES);
const ALLOWED_WHEN_KEYS = new Set([
  "all",
  "any",
  "not",
  "receiptOf",
  "outcome",
  "signalEquals",
  "paramTruthy",
]);
const DYNAMIC_EXPR_RE = /^\$(?:params|artifact|artifactRef|receipt|item|index|iter|signal|workspace|runId)(?:\.|\[|$)/;

function validateWhenPredicate(when, stepId, errors, pathLabel = "when") {
  if (when === undefined || when === null) return;
  if (typeof when !== "object" || Array.isArray(when)) {
    errors.push(`Step '${stepId}' ${pathLabel} must be a JSON object.`);
    return;
  }
  const keys = Object.keys(when);
  if (keys.length === 0) {
    errors.push(`Step '${stepId}' ${pathLabel} must not be empty.`);
    return;
  }
  for (const k of keys) {
    if (!ALLOWED_WHEN_KEYS.has(k)) {
      errors.push(`Step '${stepId}' ${pathLabel} contains unknown predicate key '${k}'.`);
    }
  }
  if (keys.every((k) => k === "outcome")) {
    errors.push(`Step '${stepId}' ${pathLabel} specifies 'outcome' without 'receiptOf'.`);
  }
  if (Array.isArray(when.all)) {
    if (when.all.length === 0) errors.push(`Step '${stepId}' ${pathLabel}.all must be non-empty.`);
    when.all.forEach((sub, idx) => validateWhenPredicate(sub, stepId, errors, `${pathLabel}.all[${idx}]`));
  }
  if (Array.isArray(when.any)) {
    if (when.any.length === 0) errors.push(`Step '${stepId}' ${pathLabel}.any must be non-empty.`);
    when.any.forEach((sub, idx) => validateWhenPredicate(sub, stepId, errors, `${pathLabel}.any[${idx}]`));
  }
  if (when.not !== undefined) {
    validateWhenPredicate(when.not, stepId, errors, `${pathLabel}.not`);
  }
}
const TEMPLATE_VAR_RE = /\{\{[^}]+\}\}|\$\{env\.[^}]+\}/;

let cachedSchemas = null;

function loadFlowSchemas() {
  if (cachedSchemas) return cachedSchemas;
  const dir = resolveSchemasDir();
  cachedSchemas = {
    action: JSON.parse(fs.readFileSync(path.join(dir, "action.schema.json"), "utf8")),
    workflow: JSON.parse(fs.readFileSync(path.join(dir, "workflow.schema.json"), "utf8")),
    capsule: JSON.parse(fs.readFileSync(path.join(dir, "handoff-capsule.schema.json"), "utf8")),
  };
  return cachedSchemas;
}

function stripInternalMeta(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const copy = { ...obj };
  delete copy._source;
  delete copy._scope;
  return copy;
}

function formatSchemaErrors(schemaErrors, prefix = "") {
  return schemaErrors.map((e) => `${prefix}${e.path || "/"}: ${e.message}`);
}

function containsDynamicExpression(val) {
  if (typeof val === "string") {
    return DYNAMIC_EXPR_RE.test(val) || TEMPLATE_VAR_RE.test(val);
  }
  if (Array.isArray(val)) {
    return val.some((item) => containsDynamicExpression(item));
  }
  if (val !== null && typeof val === "object") {
    return Object.values(val).some((v) => containsDynamicExpression(v));
  }
  return false;
}

function checkLiteralInputSchema(inputObj, inputSchema, stepId, actionId, errors) {
  if (!inputSchema || typeof inputSchema !== "object") return;
  const provided = inputObj && typeof inputObj === "object" && !Array.isArray(inputObj) ? inputObj : {};

  if (Array.isArray(inputSchema.required)) {
    for (const reqKey of inputSchema.required) {
      if (!Object.prototype.hasOwnProperty.call(provided, reqKey)) {
        errors.push(`Step '${stepId}' missing required input '${reqKey}' for action '${actionId}'.`);
      }
    }
  }

  const props = inputSchema.properties && typeof inputSchema.properties === "object" ? inputSchema.properties : {};
  const patProps =
    inputSchema.patternProperties && typeof inputSchema.patternProperties === "object"
      ? inputSchema.patternProperties
      : {};
  const patRegexes = Object.entries(patProps).map(([pat, sub]) => [new RegExp(pat), sub]);

  for (const [key, val] of Object.entries(provided)) {
    const isDynamic = containsDynamicExpression(val);
    let matched = false;

    if (Object.prototype.hasOwnProperty.call(props, key)) {
      matched = true;
      if (!isDynamic) {
        const res = validateAgainstSchema(props[key], val, { rootSchema: inputSchema });
        if (!res.valid) {
          for (const e of res.errors) {
            errors.push(`Step '${stepId}' input '${key}' for action '${actionId}': ${e.message}`);
          }
        }
      }
    }

    for (const [re, subSchema] of patRegexes) {
      if (re.test(key)) {
        matched = true;
        if (!isDynamic) {
          const res = validateAgainstSchema(subSchema, val, { rootSchema: inputSchema });
          if (!res.valid) {
            for (const e of res.errors) {
              errors.push(`Step '${stepId}' input '${key}' for action '${actionId}': ${e.message}`);
            }
          }
        }
      }
    }

    if (!matched && inputSchema.additionalProperties !== undefined) {
      if (inputSchema.additionalProperties === false) {
        errors.push(`Step '${stepId}' passed unexpected input '${key}' for action '${actionId}'.`);
      } else if (!isDynamic && typeof inputSchema.additionalProperties === "object") {
        const res = validateAgainstSchema(inputSchema.additionalProperties, val, { rootSchema: inputSchema });
        if (!res.valid) {
          for (const e of res.errors) {
            errors.push(`Step '${stepId}' input '${key}' for action '${actionId}': ${e.message}`);
          }
        }
      }
    }
  }
}

export function validateAction(action) {
  const errors = [];
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    return { valid: false, errors: ["Action manifest must be a JSON object."] };
  }

  const clean = stripInternalMeta(action);
  const { action: actionSchema } = loadFlowSchemas();
  const res = validateAgainstSchema(actionSchema, clean);
  if (!res.valid) {
    errors.push(...formatSchemaErrors(res.errors));
  }

  if (typeof clean.id === "string" && clean.id.includes("..")) {
    errors.push(`Action id '${clean.id}' must not contain '..'.`);
  }

  return { valid: errors.length === 0, errors };
}

function validatePolicySpecs(specs, contextLabel, { knownPolicies = null, policyResolver = null } = {}, errors) {
  if (!Array.isArray(specs)) return;
  for (const spec of specs) {
    if (typeof spec !== "string") continue;
    const trimmed = spec.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    const baseName = colon === -1 ? trimmed : trimmed.slice(0, colon).trim();
    if (BUILTIN_POLICY_SET.has(baseName)) continue;
    if (knownPolicies && (knownPolicies.has(trimmed) || knownPolicies.has(baseName))) continue;
    if (typeof policyResolver === "function") {
      try {
        if (policyResolver(trimmed)) continue;
      } catch {}
    }
    errors.push(`Unknown policy '${trimmed}' in ${contextLabel}.`);
  }
}

export function validateWorkflow(
  workflow,
  registry = null,
  { maxCompositeDepth = 5, knownPolicies = null, policyResolver = null, _visited = null, _depth = 0 } = {}
) {
  const errors = [];
  const topoOrder = [];

  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) {
    return { valid: false, errors: ["Workflow recipe must be a JSON object."], topoOrder };
  }

  const clean = stripInternalMeta(workflow);
  const { workflow: workflowSchema } = loadFlowSchemas();
  const schemaRes = validateAgainstSchema(workflowSchema, clean);
  if (!schemaRes.valid) {
    errors.push(...formatSchemaErrors(schemaRes.errors));
  }

  if (typeof clean.id === "string" && clean.id.includes("..")) {
    errors.push(`Workflow id '${clean.id}' must not contain '..'.`);
  }

  const knownPolicySet =
    knownPolicies instanceof Set
      ? knownPolicies
      : Array.isArray(knownPolicies)
        ? new Set(knownPolicies)
        : knownPolicies && typeof knownPolicies === "object"
          ? new Set(Object.keys(knownPolicies))
          : null;
  const policyCheckOpts = { knownPolicies: knownPolicySet, policyResolver };
  validatePolicySpecs(clean.policies, `workflow '${clean.id || "<unnamed>"}'`, policyCheckOpts, errors);

  if (_depth > maxCompositeDepth) {
    errors.push(`Composite workflow nesting depth exceeded maxCompositeDepth (${maxCompositeDepth}) at '${clean.id}'.`);
    return { valid: false, errors, topoOrder };
  }

  const steps = Array.isArray(clean.steps) ? clean.steps : [];
  const stepMap = new Map();
  const declarationOrder = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== "object" || typeof step.id !== "string" || !step.id) continue;
    if (step.id.includes("..")) {
      errors.push(`Step id '${step.id}' must not contain '..'.`);
    }
    if (stepMap.has(step.id)) {
      errors.push(`Duplicate step id '${step.id}' in workflow '${clean.id || "<unnamed>"}'.`);
      continue;
    }
    stepMap.set(step.id, step);
    declarationOrder.push(step.id);
    validatePolicySpecs(step.policies, `step '${step.id}'`, policyCheckOpts, errors);
    validatePolicySpecs(step.checkPolicies, `step '${step.id}' (checkPolicies)`, policyCheckOpts, errors);
    validatePolicySpecs(step.fixPolicies, `step '${step.id}' (fixPolicies)`, policyCheckOpts, errors);
    if (step.when !== undefined) {
      validateWhenPredicate(step.when, step.id, errors);
    }
  }

  // Validate needs & construct DAG edges
  const inDegree = new Map();
  const dependents = new Map();
  for (const id of declarationOrder) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }

  for (const id of declarationOrder) {
    const step = stepMap.get(id);
    const needs = Array.isArray(step.needs) ? step.needs : [];
    const seenDeps = new Set();
    for (const dep of needs) {
      if (dep === id) {
        errors.push(`Step '${id}' cannot depend on itself in 'needs'.`);
        continue;
      }
      if (!stepMap.has(dep)) {
        errors.push(`Step '${id}' references unknown dependency '${dep}' in 'needs'.`);
        continue;
      }
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      dependents.get(dep).push(id);
      inDegree.set(id, inDegree.get(id) + 1);
    }
  }

  // Deterministic Kahn's topological sort (preserving declaration order among ready steps)
  const indexMap = new Map(declarationOrder.map((id, idx) => [id, idx]));
  const queue = declarationOrder.filter((id) => inDegree.get(id) === 0);

  while (queue.length > 0) {
    queue.sort((a, b) => indexMap.get(a) - indexMap.get(b));
    const current = queue.shift();
    topoOrder.push(current);
    for (const next of dependents.get(current)) {
      const nextDeg = inDegree.get(next) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  if (topoOrder.length !== declarationOrder.length) {
    const cyclic = declarationOrder.filter((id) => inDegree.get(id) > 0);
    errors.push(`DAG cycle detected involving step(s): ${cyclic.join(", ")}.`);
  }

  // Action resolution, inputSchema literal validation & composite recursion checks
  if (registry) {
    const branchVisited = new Set(_visited || []);
    if (typeof clean.id === "string" && clean.id) {
      branchVisited.add(clean.id);
    }

    const checkCompositeAction = (action, stepId) => {
      if (!action || action.transport !== "composite") return;
      const subId = action.workflow || action.id;
      if (branchVisited.has(subId)) {
        errors.push(`Composite workflow recursion detected: '${clean.id}' -> '${subId}' (via step '${stepId}').`);
        return;
      }
      const subWf = typeof registry.getWorkflow === "function" ? registry.getWorkflow(subId) : null;
      if (!subWf) {
        errors.push(`Unknown composite sub-workflow '${subId}' referenced by action '${action.id}' in step '${stepId}'.`);
        return;
      }
      const subRes = validateWorkflow(subWf, registry, {
        maxCompositeDepth,
        knownPolicies: knownPolicySet,
        policyResolver,
        _visited: new Set(branchVisited),
        _depth: _depth + 1,
      });
      if (!subRes.valid) {
        for (const subErr of subRes.errors) {
          errors.push(`[composite:${subId}] ${subErr}`);
        }
      }
    };

    const resolveActionChecked = (actionId, stepId, label = "action") => {
      const act = typeof registry.getAction === "function" ? registry.getAction(actionId) : null;
      if (!act) {
        errors.push(`Unknown ${label} '${actionId}' referenced by step '${stepId}'.`);
        return null;
      }
      return act;
    };

    for (const id of declarationOrder) {
      const step = stepMap.get(id);
      const kind = step.kind || "action";

      if (kind === "loop") {
        if (step.checkUses) {
          const checkAct = resolveActionChecked(step.checkUses, id, "checkUses action");
          if (checkAct) {
            checkLiteralInputSchema(step.checkWith, checkAct.inputSchema, id, checkAct.id, errors);
            checkCompositeAction(checkAct, id);
          }
        }
        if (step.fixUses) {
          const fixAct = resolveActionChecked(step.fixUses, id, "fixUses action");
          if (fixAct) {
            checkLiteralInputSchema(step.fixWith, fixAct.inputSchema, id, fixAct.id, errors);
            checkCompositeAction(fixAct, id);
          }
        }
      } else if (kind !== "suspend" && step.uses) {
        const act = resolveActionChecked(step.uses, id, "action");
        if (act) {
          checkLiteralInputSchema(step.with, act.inputSchema, id, act.id, errors);
          checkCompositeAction(act, id);
        }
      }

      if (step.compensate) {
        const compId = typeof step.compensate === "string" ? step.compensate : step.compensate?.uses;
        if (compId) {
          resolveActionChecked(compId, id, "compensate action");
        }
      }

      if (Array.isArray(step.allowedTools)) {
        for (const toolId of step.allowedTools) {
          resolveActionChecked(toolId, id, "allowedTools action");
        }
      }
      if (Array.isArray(step.checkAllowedTools)) {
        for (const toolId of step.checkAllowedTools) {
          resolveActionChecked(toolId, id, "checkAllowedTools action");
        }
      }
      if (Array.isArray(step.fixAllowedTools)) {
        for (const toolId of step.fixAllowedTools) {
          resolveActionChecked(toolId, id, "fixAllowedTools action");
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    topoOrder,
  };
}
