/**
 * Optional DocSync ACE Policy Hook (`docsync-ace`).
 *
 * Delegates to `agent-dispatch`'s DocSync adapter (`llm-wiki-ace` by default)
 * when docsync configuration is present in the workspace or params. Passes
 * cleanly with an advisory note when no docsync configuration exists.
 */
import fs from "node:fs";
import path from "node:path";
import { createDocSyncAdapter } from "../../agent-dispatch/adapters/docsync/index.mjs";
import { readJsonSafe, resolveGitRoots } from "../core/dispatch-bridge.mjs";

function loadWorkspaceDocSyncConfig(workspaceDir, opts, params) {
  if (opts?.docsyncConfig && typeof opts.docsyncConfig === "object") {
    return opts.docsyncConfig;
  }
  if (params?.docsyncConfig && typeof params.docsyncConfig === "object") {
    return params.docsyncConfig;
  }
  if (!workspaceDir) return null;

  const candidates = [
    path.join(workspaceDir, ".agent-flow", "docsync.json"),
    path.join(workspaceDir, ".agent-wf", "docsync.json"),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      const cfg = readJsonSafe(filePath, null);
      if (cfg && typeof cfg === "object") return cfg;
    }
  }
  return null;
}

function isPolicyAttachedToStep(step) {
  const list = Array.isArray(step?.policies) ? step.policies : [];
  return list.some((p) => typeof p === "string" && (p === "docsync-ace" || p.startsWith("docsync-ace:")));
}

export function createDocSyncAcePolicy(opts = {}) {
  const evaluate = (ctx) => {
    const config = loadWorkspaceDocSyncConfig(ctx?.workspaceDir, opts, ctx?.params);
    const hasExplicitInput = Boolean(ctx?.params?.docsyncInput || ctx?.params?.docsyncDecision);

    if (!config && !hasExplicitInput) {
      return {
        allow: true,
        advisory: "docsync-ace: no docsync configuration present in workspace; skipping check.",
      };
    }

    const effectiveConfig = config || {};
    if (effectiveConfig.enabled === false) {
      return {
        allow: true,
        advisory: "docsync-ace: disabled by workspace configuration.",
      };
    }

    const roots = resolveGitRoots(ctx?.workspaceDir);
    if (!roots.isGitRepo || !roots.cwdRoot) {
      return {
        allow: true,
        advisory: "docsync-ace: non-Git workspace; skipping git-based DocSync check.",
      };
    }

    const adapterId = opts.adapter || effectiveConfig.adapter || "llm-wiki-ace";
    const adapter = createDocSyncAdapter(adapterId);
    const adapterCtx = {
      repoRoot: roots.cwdRoot,
      scratchPrefixes: Array.isArray(effectiveConfig.scratchPrefixes) ? effectiveConfig.scratchPrefixes : [],
    };

    const result = ctx?.params?.docsyncInput
      ? adapter.record(adapterCtx, ctx.params.docsyncInput, effectiveConfig)
      : adapter.validate(adapterCtx, ctx?.params?.docsyncDecision || null, effectiveConfig);

    const violations = Array.isArray(result?.violations) ? result.violations : [];
    if (violations.length > 0) {
      return {
        allow: false,
        code: violations[0].code || "DOCSYNC_VIOLATION",
        reason: violations.map((v) => v.message || v.code).join("; "),
        violations,
      };
    }

    return {
      allow: true,
      warnings: Array.isArray(result?.warnings) ? result.warnings : [],
    };
  };

  return {
    id: "docsync-ace",

    afterStep(ctx) {
      if (!isPolicyAttachedToStep(ctx?.step)) {
        return { allow: true };
      }
      return evaluate(ctx);
    },

    afterRun(ctx) {
      return evaluate(ctx);
    },
  };
}

export const docSyncAcePolicy = createDocSyncAcePolicy();
