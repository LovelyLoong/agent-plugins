/**
 * Single thin bridge importing shared primitives from ../../agent-dispatch/.
 *
 * Centralizes cross-plugin imports so agent-flow modules stay decoupled from
 * internal agent-dispatch directory layout, and adds computeSafeWorkspaceHash()
 * with deterministic non-Git directory hashing fallback.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  HASH_SPEC_VERSION,
  canonicalJson,
  canonicalizeHashPolicy,
  codepointCmp,
  computeWorkspaceHash,
  matchesIgnorePath,
  normKey,
  normRel,
  normSlash,
  normalizeBytesForHash,
  resolveGitRoots,
  sha256Digest,
  sha256Hex,
} from "../../agent-dispatch/core/workspace-hash.mjs";
import {
  isPidAlive,
  readJsonSafe,
  withStateLock,
  writeJsonAtomic,
} from "../../agent-dispatch/core/fs-lock.mjs";
import { validateAgainstSchema } from "../../agent-dispatch/schemas/schema-validator.mjs";
import {
  buildDirectSpawnSpec,
  extractJsonFromText,
  findExecutableOnPath,
  terminateProcessTree,
} from "../../agent-dispatch/dispatcher/driver-interface.mjs";
import {
  appendAttestationReceipt,
  assertStoreOutsideRepo,
  findReceiptAcrossStores,
  isPathInsideRoot,
  listVerifiedReceiptsAcrossStores,
} from "../../agent-dispatch/core/receipt-store.mjs";
import {
  computeWorkspaceDiffSnapshot,
  detectBlockingIssuesFromOutput,
  findValidCrossReviewReceipt,
} from "../../agent-dispatch/dispatcher/guard-receipts.mjs";
import {
  inferHostVendor,
  inferModelVendor,
} from "../../agent-dispatch/dispatcher/drivers/vendor-map.mjs";
import {
  getDispatchCapabilities,
  runStandaloneAsk,
} from "../../agent-dispatch/dispatcher/dispatcher.mjs";

export {
  HASH_SPEC_VERSION,
  canonicalJson,
  canonicalizeHashPolicy,
  codepointCmp,
  computeWorkspaceHash,
  matchesIgnorePath,
  normKey,
  normRel,
  normSlash,
  normalizeBytesForHash,
  resolveGitRoots,
  sha256Digest,
  sha256Hex,
  isPidAlive,
  readJsonSafe,
  withStateLock,
  writeJsonAtomic,
  validateAgainstSchema,
  buildDirectSpawnSpec,
  extractJsonFromText,
  findExecutableOnPath,
  terminateProcessTree,
  appendAttestationReceipt,
  assertStoreOutsideRepo,
  findReceiptAcrossStores,
  isPathInsideRoot,
  listVerifiedReceiptsAcrossStores,
  computeWorkspaceDiffSnapshot,
  detectBlockingIssuesFromOutput,
  findValidCrossReviewReceipt,
  inferHostVendor,
  inferModelVendor,
  getDispatchCapabilities,
  runStandaloneAsk,
};

const DEFAULT_NON_GIT_SKIP_DIRS = new Set([".git", "node_modules", ".flow-runs"]);

function walkNonGitFiles(rootDir, currentDir, ignorePaths, out) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isDirectory() && DEFAULT_NON_GIT_SKIP_DIRS.has(ent.name)) continue;
    const abs = path.join(currentDir, ent.name);
    const rel = normRel(path.relative(rootDir, abs));
    if (!rel) continue;
    if (matchesIgnorePath(rel, ignorePaths)) continue;
    if (ent.isDirectory()) {
      if (matchesIgnorePath(`${rel}/`, ignorePaths)) continue;
      walkNonGitFiles(rootDir, abs, ignorePaths, out);
    } else if (ent.isFile()) {
      out.push({ rel, abs });
    }
  }
}

/**
 * Computes a deterministic workspace hash for both Git repos (via ws-hash/v1)
 * and non-Git directories (deterministic codepoint-sorted file walk skipping
 * .git, node_modules, .flow-runs, and policy.ignorePaths).
 */
export function computeSafeWorkspaceHash(workspaceDir, policy = {}) {
  const absDir = path.resolve(String(workspaceDir || process.cwd()));
  const roots = resolveGitRoots(absDir);

  if (roots.isGitRepo && roots.cwdRoot) {
    try {
      const res = computeWorkspaceHash(roots.cwdRoot, policy);
      return {
        hash: res.hash,
        hashSpecVersion: res.hashSpecVersion,
        hashPolicyDigest: res.hashPolicyDigest,
        isGitRepo: true,
        headCommit: res.headCommit,
        entryCount: res.entryCount,
      };
    } catch {
      // Fall through to deterministic non-Git walk if Git state is unborn/unreadable
    }
  }

  const { canonical, digest: hashPolicyDigest } = canonicalizeHashPolicy(policy);
  const files = [];
  if (fs.existsSync(absDir)) {
    walkNonGitFiles(absDir, absDir, canonical.ignorePaths, files);
  }
  files.sort((a, b) => codepointCmp(a.rel, b.rel));

  const h = crypto.createHash("sha256");
  h.update("HEAD:NON_GIT\n");
  for (const item of files) {
    const buf = fs.readFileSync(item.abs);
    const fh = sha256Hex(normalizeBytesForHash(buf));
    h.update(`F:${item.rel}:${fh}\n`);
  }

  return {
    hash: `sha256:${h.digest("hex")}`,
    hashSpecVersion: HASH_SPEC_VERSION,
    hashPolicyDigest,
    isGitRepo: false,
    headCommit: null,
    entryCount: files.length,
  };
}
