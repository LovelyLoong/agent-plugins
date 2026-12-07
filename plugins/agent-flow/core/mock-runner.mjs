/**
 * Zero-Token `--mock` Sandbox Workflow Runner.
 *
 * Validates a workflow statically, then executes its full control flow
 * (topological DAG, `forEach`, `loop`, `suspend`, `when`, `composite`) in an
 * isolated temporary directory with deterministic synthetic outputs and optional
 * mock overrides — zero external calls and zero workspace writes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FlowEngine } from "./engine.mjs";
import { validateWorkflow } from "./validator.mjs";
import { createDefaultPolicyResolver } from "../policies/index.mjs";

function buildMockRegistryProxy(baseRegistry, inlineWorkflow = null) {
  const wrapAction = (action) => {
    if (!action) return null;
    if (action.transport === "composite") {
      return { ...action };
    }
    return {
      ...action,
      _originalTransport: action.transport,
      transport: "agent",
      sideEffect: action.sideEffect || "read-only",
      promptTemplate: action.promptTemplate || action.prompt || "mock-step",
      compensate: action.compensate,
    };
  };

  return {
    getAction(id) {
      return wrapAction(baseRegistry.getAction(id));
    },
    getWorkflow(id) {
      if (inlineWorkflow && inlineWorkflow.id === id) {
        return inlineWorkflow;
      }
      return baseRegistry.getWorkflow(id);
    },
    listActions() {
      return baseRegistry.listActions().map(wrapAction);
    },
    listWorkflows() {
      const list = baseRegistry.listWorkflows();
      if (inlineWorkflow && !list.some((w) => w.id === inlineWorkflow.id)) {
        return [...list, inlineWorkflow];
      }
      return list;
    },
    getMcpServerConfig(serverRef) {
      return typeof baseRegistry.getMcpServerConfig === "function"
        ? baseRegistry.getMcpServerConfig(serverRef)
        : null;
    },
  };
}

export async function runMockWorkflow(
  workflowOrId,
  { registry, params = {}, mocks = {}, resumeSignals = [], policies = {}, policyResolver = null } = {}
) {
  if (!registry) {
    throw new Error("runMockWorkflow requires a registry");
  }
  const effectivePolicyResolver =
    typeof policyResolver === "function" ? policyResolver : createDefaultPolicyResolver();

  let wf = null;
  let inlineWf = null;
  if (typeof workflowOrId === "string") {
    wf = registry.getWorkflow(workflowOrId);
    if (!wf) {
      return {
        ok: false,
        valid: false,
        errors: [`Unknown workflow: ${workflowOrId}`],
        status: "invalid",
        trace: [],
        artifacts: {},
        receipts: {},
      };
    }
  } else if (workflowOrId && typeof workflowOrId === "object") {
    wf = workflowOrId;
    inlineWf = workflowOrId;
  } else {
    return {
      ok: false,
      valid: false,
      errors: ["workflowOrId must be a workflow ID string or workflow object"],
      status: "invalid",
      trace: [],
      artifacts: {},
      receipts: {},
    };
  }

  const effectiveRegistry = buildMockRegistryProxy(registry, inlineWf);
  const validation = validateWorkflow(wf, effectiveRegistry, {
    knownPolicies: policies,
    policyResolver: effectivePolicyResolver,
  });
  if (!validation.valid) {
    return {
      ok: false,
      valid: false,
      errors: validation.errors,
      status: "invalid",
      trace: [],
      artifacts: {},
      receipts: {},
    };
  }

  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-flow-mock-"));
  const wsDir = path.join(rootTmp, "workspace");
  const runsDir = path.join(rootTmp, "runs");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const trace = [];
  const callCounts = new Map();

  const resolveMockEntry = (stepId, actionId) => {
    if (Object.prototype.hasOwnProperty.call(mocks, stepId)) {
      return { key: stepId, value: mocks[stepId] };
    }
    if (Object.prototype.hasOwnProperty.call(mocks, actionId)) {
      return { key: actionId, value: mocks[actionId] };
    }
    return null;
  };

  const mockAgentHandler = async ({ action, input, ctx }) => {
    const entry = resolveMockEntry(ctx.stepId, action.id);
    let result;

    if (entry) {
      const n = callCounts.get(entry.key) || 0;
      callCounts.set(entry.key, n + 1);
      if (typeof entry.value === "function") {
        result = await entry.value(input, ctx, action, n);
      } else if (Array.isArray(entry.value)) {
        const idx = Math.min(n, entry.value.length - 1);
        result = entry.value[idx];
      } else {
        result = entry.value;
      }
    } else if (String(ctx.stepId).includes(".check#")) {
      result = {
        mock: true,
        outcome: "pass",
        actionId: action.id,
        stepId: ctx.stepId,
        input,
      };
    } else {
      result = {
        mock: true,
        actionId: action.id,
        originalTransport: action._originalTransport || action.transport,
        stepId: ctx.stepId,
        input,
      };
    }

    trace.push({
      stepId: ctx.stepId,
      actionId: action.id,
      originalTransport: action._originalTransport || action.transport,
      input,
      output: result,
    });

    if (
      result &&
      typeof result === "object" &&
      (result.outcome === "fail" || result.outcome === "error" || result.ok === false)
    ) {
      return {
        ok: false,
        outcome: result.outcome || "fail",
        output: result,
        ...(result.error ? { error: String(result.error) } : {}),
      };
    }

    return result;
  };

  try {
    const engine = new FlowEngine({
      registry: effectiveRegistry,
      runsDir,
      workspaceDir: wsDir,
      policies,
      policyResolver: effectivePolicyResolver,
      agentHandler: mockAgentHandler,
    });

    const runId = "mock_run_01";
    let res = await engine.run(wf.id, { runId, params, harness: "mock", manualConfirm: true });
    let sigIdx = 0;

    while (res.status === "suspended" && sigIdx < resumeSignals.length) {
      const signal = resumeSignals[sigIdx++];
      trace.push({
        stepId: res.pausedAtStep,
        actionId: "builtin.suspend",
        originalTransport: "suspend",
        signal,
      });
      res = await engine.resume(res.runId, { signal, harness: "mock-resume" });
    }

    const ok =
      res.status === "completed" ||
      (res.status === "suspended" && resumeSignals.length === 0);

    return {
      ok,
      valid: true,
      errors: [],
      status: res.status,
      trace,
      artifacts: res.artifacts || {},
      receipts: res.receipts || {},
      ...(res.capsule
        ? {
            capsule: res.capsule,
            capsuleBytes: res.capsuleBytes,
            pausedAtStep: res.pausedAtStep,
          }
        : {}),
      ...(res.failedStep ? { failedStep: res.failedStep } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
    };
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
}
