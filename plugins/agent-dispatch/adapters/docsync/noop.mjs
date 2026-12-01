/**
 * Phase-End DocSync Adapter #3: Noop (for pure libraries/canaries without doc sync gate).
 * Implements the 4-member DocSyncAdapter contract from CONTRACTS.md Section 5.
 */
import { normRel } from "../../core/workspace-hash.mjs";

export const noopDocSyncAdapter = {
  id: "noop",

  docScopeGlobs(config = {}) {
    if (Array.isArray(config?.docScopeGlobs)) {
      return config.docScopeGlobs.map(normRel).filter(Boolean);
    }
    return [];
  },

  record(_ctx, input = {}) {
    return {
      decisionRecord: {
        adapter: "noop",
        mode: "noop",
        reason: input.skipReason || "Noop DocSync adapter active.",
        recordedAt: new Date().toISOString(),
      },
      violations: [],
      warnings: [],
    };
  },

  validate() {
    return { violations: [], warnings: [] };
  },
};
