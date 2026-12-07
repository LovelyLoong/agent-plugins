/**
 * Policy Registry & Resolver for AgentFlow.
 *
 * Supports both bare policy names (e.g. `"read-only-guard"`) and parameterized
 * specs (e.g. `"require-provenance:unity.compile"`). Caches instances per
 * resolver so stateful hooks (`beforeStep` -> `afterStep`) share state cleanly.
 */
import { createCrossVendorReviewPolicy } from "./cross-vendor-review.mjs";
import { createDocSyncAcePolicy } from "./docsync-ace.mjs";
import { createExternalWriteGatePolicy } from "./external-write-gate.mjs";
import {
  createRequirePassReceiptPolicy,
  createRequireProvenancePolicy,
  recordAttestationIfGit,
} from "./provenance-gate.mjs";
import { createReadOnlyGuardPolicy } from "./read-only-guard.mjs";

export const BUILTIN_POLICIES = Object.freeze([
  "read-only-guard",
  "require-pass-receipt",
  "require-provenance",
  "external-write-gate",
  "cross-vendor-blind-review",
  "docsync-ace",
]);

function parsePolicySpec(spec) {
  const trimmed = String(spec || "").trim();
  const idx = trimmed.indexOf(":");
  if (idx === -1) {
    return { name: trimmed, arg: "" };
  }
  return {
    name: trimmed.slice(0, idx).trim(),
    arg: trimmed.slice(idx + 1).trim(),
  };
}

export function resolvePolicy(spec, opts = {}) {
  if (!spec) return null;
  if (typeof spec === "object") return spec;
  if (typeof spec !== "string") return null;

  const { name, arg } = parsePolicySpec(spec);
  switch (name) {
    case "read-only-guard":
      return createReadOnlyGuardPolicy({ ...opts, arg });
    case "require-pass-receipt":
      return createRequirePassReceiptPolicy({ ...opts, arg });
    case "require-provenance":
      return createRequireProvenancePolicy(arg, opts);
    case "external-write-gate":
      return createExternalWriteGatePolicy({ ...opts, arg });
    case "cross-vendor-blind-review":
      return createCrossVendorReviewPolicy({ ...opts, arg });
    case "docsync-ace":
      return createDocSyncAcePolicy({ ...opts, arg });
    default:
      return null;
  }
}

export function createDefaultPolicyResolver(opts = {}) {
  const cache = new Map();
  return (spec) => {
    if (!spec) return null;
    if (typeof spec === "object") return spec;
    const key = String(spec).trim();
    if (!key) return null;
    if (cache.has(key)) return cache.get(key);
    const resolved = resolvePolicy(key, opts);
    if (resolved) cache.set(key, resolved);
    return resolved;
  };
}

export {
  createReadOnlyGuardPolicy,
  createRequirePassReceiptPolicy,
  createRequireProvenancePolicy,
  createExternalWriteGatePolicy,
  createCrossVendorReviewPolicy,
  createDocSyncAcePolicy,
  recordAttestationIfGit,
};
