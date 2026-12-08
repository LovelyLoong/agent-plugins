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

import { computeSafeWorkspaceHash } from "./dispatch-bridge.mjs";
import { FlowEngine, MOCK_ORIGINAL_TRANSPORT } from "./engine.mjs";
import { validateWorkflow } from "./validator.mjs";
import { createDefaultPolicyResolver } from "../policies/index.mjs";
import { evaluateReviewVerdict } from "../transports/agent.mjs";

const REVIEW_NAME_RE = /(?:^|[^a-z])review(?:er|s)?(?:$|[^a-z])/i;

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isCrossVendorPolicySpec(spec) {
  return (
    typeof spec === "string" &&
    (spec === "cross-vendor-blind-review" || spec.startsWith("cross-vendor-blind-review:"))
  );
}

function stepHasCrossVendorPolicy(step) {
  const lists = [step?.policies, step?.checkPolicies, step?.fixPolicies];
  return lists.some((arr) => Array.isArray(arr) && arr.some(isCrossVendorPolicySpec));
}

function inspectWorkflowCrossVendorUsage(wf) {
  let usesCrossVendor = Array.isArray(wf?.policies) && wf.policies.some(isCrossVendorPolicySpec);
  const consumerSteps = new Set();
  for (const step of Array.isArray(wf?.steps) ? wf.steps : []) {
    if (stepHasCrossVendorPolicy(step)) {
      usesCrossVendor = true;
      if (step?.id) consumerSteps.add(step.id);
    }
  }
  return { usesCrossVendor, consumerSteps };
}

function buildMockRegistryProxy(baseRegistry, inlineWorkflow = null) {
  const wrapAction = (action) => {
    if (!action) return null;
    if (action.transport === "composite") {
      return { ...action };
    }
    return {
      ...action,
      _originalTransport: action.transport,
      [MOCK_ORIGINAL_TRANSPORT]: action.transport,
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
  const { usesCrossVendor, consumerSteps } = inspectWorkflowCrossVendorUsage(wf);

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

    const isEnvelope =
      isPlainObject(result) &&
      typeof result.ok === "boolean" &&
      typeof result.outcome === "string";
    const userMeta = isPlainObject(result?.meta) ? result.meta : null;
    const unwrappedOutput = isEnvelope ? (result.output ?? null) : result;
    const baseFailed =
      isPlainObject(result) &&
      (result.outcome === "fail" || result.outcome === "error" || result.ok === false);

    const isReadOnly = (action.sideEffect || "read-only") === "read-only";
    const hasExplicitReviewMeta = Boolean(
      userMeta &&
        ("diffHash" in userMeta ||
          "reviewerVendor" in userMeta ||
          "crossVendor" in userMeta ||
          "reviewReceipt" in userMeta ||
          "blockingIssuesFound" in userMeta)
    );
    const stepBaseId = String(ctx.stepId || "").replace(/(?:\.(?:check|fix)#\d+|\[\d+\])$/, "");
    const isReviewProducer =
      isReadOnly &&
      userMeta?.reviewReceipt !== false &&
      (input?.reviewReceipt === true ||
        action?.reviewReceipt === true ||
        input?.roleId === "reviewer" ||
        action?.roleId === "reviewer" ||
        hasExplicitReviewMeta ||
        (usesCrossVendor &&
          !consumerSteps.has(stepBaseId) &&
          REVIEW_NAME_RE.test(`${ctx.stepId} ${action.id}`)));

    if (isReviewProducer) {
      const mockDiffHash = computeSafeWorkspaceHash(wsDir).hash;
      const verdictInfo = evaluateReviewVerdict({
        outputText: typeof unwrappedOutput?.text === "string" ? unwrappedOutput.text : "",
        parsedOutput: unwrappedOutput,
        guardReceipt: null,
      });
      const isBlocking = Boolean(
        baseFailed || userMeta?.blockingIssuesFound === true || verdictInfo.blockingIssuesFound
      );
      const reviewMeta = {
        ...(userMeta || {}),
        diffHash: userMeta?.diffHash !== undefined ? userMeta.diffHash : mockDiffHash,
        reviewerVendor:
          userMeta?.reviewerVendor !== undefined
            ? userMeta.reviewerVendor
            : "mock-cross-vendor",
        ...(userMeta?.crossVendor !== undefined
          ? { crossVendor: userMeta.crossVendor }
          : userMeta?.reviewerVendor === undefined
            ? { crossVendor: true }
            : {}),
        blockingIssuesFound:
          userMeta?.blockingIssuesFound !== undefined
            ? Boolean(userMeta.blockingIssuesFound)
            : isBlocking,
        reviewReceipt: true,
        mockReviewReceipt: true,
      };
      if (baseFailed) {
        return {
          ok: false,
          outcome: result.outcome || "fail",
          output: unwrappedOutput,
          ...(result.error ? { error: String(result.error) } : {}),
          meta: reviewMeta,
        };
      }
      return {
        ok: true,
        outcome: "pass",
        output: unwrappedOutput,
        meta: reviewMeta,
      };
    }

    if (baseFailed) {
      return {
        ok: false,
        outcome: result.outcome || "fail",
        output: unwrappedOutput,
        ...(result.error ? { error: String(result.error) } : {}),
        ...(userMeta ? { meta: userMeta } : {}),
      };
    }

    if (isEnvelope) {
      return result;
    }

    if (userMeta) {
      return {
        ok: true,
        outcome: "pass",
        output: unwrappedOutput,
        meta: userMeta,
      };
    }

    return result;
  };

  const hasReviewPolicyMock =
    isPlainObject(mocks) && Object.prototype.hasOwnProperty.call(mocks, "cross-vendor-blind-review");
  const mockAwarePolicyResolver = hasReviewPolicyMock
    ? (spec) => {
        const base = effectivePolicyResolver(spec);
        if (!base || !isCrossVendorPolicySpec(spec)) return base;
        const mockSpec = mocks["cross-vendor-blind-review"];
        const explicitlyDenied =
          mockSpec === false ||
          (isPlainObject(mockSpec) && (mockSpec.allow === false || mockSpec.valid === false));

        if (explicitlyDenied) {
          const denyVerdict = {
            allow: false,
            code: "MISSING_CROSS_VENDOR_REVIEW",
            reason:
              (isPlainObject(mockSpec) && typeof mockSpec.reason === "string" && mockSpec.reason) ||
              "MISSING_CROSS_VENDOR_REVIEW: denied by mock override.",
          };
          return {
            ...base,
            beforeStep(ctx) {
              const stepPols = Array.isArray(ctx?.step?.policies) ? ctx.step.policies : [];
              if (!stepPols.some(isCrossVendorPolicySpec)) return { allow: true };
              return denyVerdict;
            },
            afterRun() {
              return denyVerdict;
            },
          };
        }

        const cfg = isPlainObject(mockSpec) ? mockSpec : {};
        const buildSyntheticCtx = (ctx) => {
          const currentHash = computeSafeWorkspaceHash(wsDir).hash;
          const syntheticRec = {
            actionId: "mock.cross-vendor-review",
            stepId: "__mock_cross_vendor_review__",
            transport: "agent",
            outcome: cfg.outcome ?? "pass",
            meta: {
              diffHash: cfg.diffHash !== undefined ? cfg.diffHash : currentHash,
              reviewerVendor:
                cfg.reviewerVendor !== undefined ? cfg.reviewerVendor : "mock-cross-vendor",
              ...(cfg.crossVendor !== undefined
                ? { crossVendor: cfg.crossVendor }
                : cfg.reviewerVendor === undefined
                  ? { crossVendor: true }
                  : {}),
              blockingIssuesFound: Boolean(cfg.blockingIssuesFound),
              mockReviewReceipt: true,
            },
          };
          return {
            ...ctx,
            receipts: {
              ...(ctx?.receipts || {}),
              __mock_cross_vendor_review__: syntheticRec,
            },
          };
        };

        return {
          ...base,
          beforeStep(ctx) {
            return typeof base.beforeStep === "function"
              ? base.beforeStep(buildSyntheticCtx(ctx))
              : { allow: true };
          },
          afterRun(ctx) {
            return typeof base.afterRun === "function"
              ? base.afterRun(buildSyntheticCtx(ctx))
              : { allow: true };
          },
        };
      }
    : effectivePolicyResolver;

  try {
    const engine = new FlowEngine({
      registry: effectiveRegistry,
      runsDir,
      workspaceDir: wsDir,
      policies,
      policyResolver: mockAwarePolicyResolver,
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
      ...(res.deniedStep ? { deniedStep: res.deniedStep } : {}),
      ...(res.policyId ? { policyId: res.policyId } : {}),
      ...(res.code ? { code: res.code } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
    };
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
}
