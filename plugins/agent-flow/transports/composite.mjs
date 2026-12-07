/**
 * Composite Transport (`transport: "composite"`).
 *
 * Invokes a nested workflow via `ctx.runSubWorkflow(workflowId, input, { depth, maxDepth })`,
 * enforcing `maxDepth` (default 5) and propagating suspended sub-workflow results cleanly.
 */

const DEFAULT_MAX_DEPTH = 5;

export async function execute(action, input = {}, ctx = {}) {
  const startedAt = Date.now();
  const workflowId = action?.workflow || action?.workflowId || action?.id;

  if (typeof workflowId !== "string" || !workflowId.trim()) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "Composite action requires a non-empty 'workflow' (or 'id').",
      meta: { durationMs: Math.max(1, Date.now() - startedAt) },
    };
  }

  const maxDepthRaw = Number(action?.maxDepth ?? ctx.maxCompositeDepth ?? DEFAULT_MAX_DEPTH);
  const maxDepth =
    Number.isFinite(maxDepthRaw) && maxDepthRaw > 0
      ? Math.floor(maxDepthRaw)
      : DEFAULT_MAX_DEPTH;

  const currentDepth = Number.isFinite(Number(ctx._depth)) ? Math.floor(Number(ctx._depth)) : 0;
  const nextDepth = currentDepth + 1;

  if (nextDepth > maxDepth) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: `Composite workflow maxDepth (${maxDepth}) exceeded at depth ${nextDepth} while invoking '${workflowId}'.`,
      meta: {
        code: "COMPOSITE_MAX_DEPTH",
        workflowId,
        depth: nextDepth,
        maxDepth,
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }

  if (typeof ctx.runSubWorkflow !== "function") {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "Composite transport requires ctx.runSubWorkflow to be provided by the engine.",
      meta: {
        code: "MISSING_SUBWORKFLOW_RUNNER",
        workflowId,
        depth: nextDepth,
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }

  try {
    const subResult = await ctx.runSubWorkflow(workflowId, input ?? {}, {
      depth: nextDepth,
      maxDepth,
    });
    const durationMs = Math.max(1, Date.now() - startedAt);

    if (subResult?.status === "suspended" || subResult?.suspended === true) {
      return {
        ok: true,
        suspended: true,
        outcome: "pass",
        output: {
          suspended: true,
          status: "suspended",
          workflowId,
          runId: subResult.runId ?? null,
          pausedAtStep: subResult.pausedAtStep ?? null,
          capsule: subResult.capsule ?? null,
          capsuleBytes: subResult.capsuleBytes ?? null,
          subResult,
        },
        meta: {
          workflowId,
          depth: nextDepth,
          maxDepth,
          suspended: true,
          subRunId: subResult.runId ?? null,
          pausedAtStep: subResult.pausedAtStep ?? null,
          durationMs,
        },
      };
    }

    const succeeded =
      subResult?.status === "completed" ||
      (subResult?.status === undefined && subResult?.ok !== false);

    if (succeeded) {
      return {
        ok: true,
        output: subResult,
        outcome: "pass",
        meta: {
          workflowId,
          depth: nextDepth,
          maxDepth,
          subRunId: subResult?.runId ?? null,
          status: subResult?.status ?? "completed",
          durationMs,
        },
      };
    }

    return {
      ok: false,
      output: subResult ?? null,
      outcome: subResult?.status === "denied" ? "denied" : "fail",
      error:
        subResult?.error ||
        subResult?.reason ||
        `Sub-workflow '${workflowId}' ended with status '${subResult?.status || "failed"}'.`,
      meta: {
        code: subResult?.code ?? null,
        workflowId,
        depth: nextDepth,
        maxDepth,
        subRunId: subResult?.runId ?? null,
        status: subResult?.status ?? "failed",
        durationMs,
      },
    };
  } catch (err) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: err?.message || String(err),
      meta: {
        code: err?.code ?? null,
        workflowId,
        depth: nextDepth,
        maxDepth,
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }
}
