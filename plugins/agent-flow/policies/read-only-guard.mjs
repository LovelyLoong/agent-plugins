/**
 * Pluggable Read-Only Workspace Guard (`read-only-guard`).
 *
 * Measures workspace hash before and after step execution via `computeSafeWorkspaceHash`
 * (ws-hash/v1 on Git repos, deterministic codepoint-sorted walk on non-Git workspaces)
 * and denies with `READ_ONLY_VIOLATION` on any mutation.
 */
import { computeSafeWorkspaceHash } from "../core/dispatch-bridge.mjs";

function makeStepInstanceKey(ctx) {
  const runId = ctx?.runId || "adhoc";
  const stepId = ctx?.step?.id || ctx?.receipt?.stepId || "step";
  const actionId = ctx?.action?.id || ctx?.receipt?.actionId || "action";
  return `${runId}::${stepId}::${actionId}`;
}

function shouldEnforceStep(ctx, strict) {
  if (strict) return true;
  if (ctx?.action?.sideEffect === "read-only") return true;
  const stepPolicies = Array.isArray(ctx?.step?.policies) ? ctx.step.policies : [];
  if (stepPolicies.some((p) => typeof p === "string" && (p === "read-only-guard" || p.startsWith("read-only-guard:")))) {
    return true;
  }
  return false;
}

export function createReadOnlyGuardPolicy(opts = {}) {
  const strict = Boolean(opts.strict || opts.arg === "strict");
  const hashPolicy = opts.hashPolicy || {};
  const preHashes = new Map();

  return {
    id: opts.arg ? `read-only-guard:${opts.arg}` : "read-only-guard",

    beforeStep(ctx) {
      if (!shouldEnforceStep(ctx, strict)) {
        return { allow: true };
      }
      const key = makeStepInstanceKey(ctx);
      const snap = computeSafeWorkspaceHash(ctx.workspaceDir, hashPolicy);
      const stack = preHashes.get(key) || [];
      stack.push(snap.hash);
      preHashes.set(key, stack);
      return { allow: true };
    },

    afterStep(ctx) {
      if (ctx?.receipt?.violation === "READ_ONLY_VIOLATION") {
        return {
          allow: false,
          code: "READ_ONLY_VIOLATION",
          reason:
            ctx.receipt.error ||
            `READ_ONLY_VIOLATION: workspace mutated during read-only step '${ctx?.step?.id || ctx?.action?.id || "unknown"}'`,
        };
      }

      if (!shouldEnforceStep(ctx, strict)) {
        return { allow: true };
      }

      const key = makeStepInstanceKey(ctx);
      const stack = preHashes.get(key);
      const preHash = stack && stack.length > 0 ? stack.pop() : ctx?.receipt?.workspaceHash || null;
      if (stack && stack.length === 0) preHashes.delete(key);

      const postSnap = computeSafeWorkspaceHash(ctx.workspaceDir, hashPolicy);
      const postHash = postSnap.hash;

      if (preHash && postHash && preHash !== postHash) {
        return {
          allow: false,
          code: "READ_ONLY_VIOLATION",
          reason: `READ_ONLY_VIOLATION: workspace hash drifted (${preHash.slice(0, 19)} -> ${postHash.slice(0, 19)}) during step '${ctx?.step?.id || ctx?.action?.id || "unknown"}'`,
        };
      }
      return { allow: true };
    },
  };
}

export const readOnlyGuardPolicy = createReadOnlyGuardPolicy();
