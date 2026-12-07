/**
 * Cross-Vendor Blind Review Gate (`cross-vendor-blind-review`).
 *
 * Verifies that a valid cross-vendor review receipt exists for the current
 * workspace `diffHash` (via `computeWorkspaceDiffSnapshot` + workflow receipts,
 * `agent-dispatch`'s tamper-evident guard receipt store, or verified external
 * `AttestationReceipt` stores). Denies with `MISSING_CROSS_VENDOR_REVIEW`.
 */
import {
  computeSafeWorkspaceHash,
  computeWorkspaceDiffSnapshot,
  findValidCrossReviewReceipt,
  listVerifiedReceiptsAcrossStores,
  resolveGitRoots,
} from "../core/dispatch-bridge.mjs";

const DEFAULT_REVIEW_STORES = Object.freeze(["agent-flow", "attest-run", "cross-review"]);

function isPolicyAttachedToStep(step) {
  const list = Array.isArray(step?.policies) ? step.policies : [];
  return list.some(
    (p) => typeof p === "string" && (p === "cross-vendor-blind-review" || p.startsWith("cross-vendor-blind-review:"))
  );
}

function matchesDiffHash(candidateHash, effectiveDiffHash) {
  if (!candidateHash || !effectiveDiffHash) return false;
  return candidateHash === effectiveDiffHash;
}

function hasMatchingInRunReviewReceipt(receipts, effectiveDiffHash, headCommit, hostVendor) {
  if (!receipts || typeof receipts !== "object") return false;
  for (const rec of Object.values(receipts)) {
    if (!rec || typeof rec !== "object") continue;
    if (rec.outcome !== "pass") continue;
    if (rec.blockingIssuesFound === true || rec.meta?.blockingIssuesFound === true) continue;

    const recDiffHash = rec.diffHash || rec.meta?.diffHash || rec.output?.diffHash || null;
    if (!matchesDiffHash(recDiffHash, effectiveDiffHash, headCommit)) continue;

    const reviewerVendor = rec.reviewerVendor || rec.meta?.reviewerVendor || null;
    const isCross =
      rec.crossVendor === true ||
      rec.meta?.crossVendor === true ||
      (Boolean(reviewerVendor) &&
        reviewerVendor !== "unknown" &&
        (!hostVendor || hostVendor === "unknown" || reviewerVendor !== hostVendor));

    if (isCross) {
      return rec;
    }
  }
  return null;
}

function hasMatchingExternalAttestation(workspaceDir, effectiveDiffHash, headCommit, hostVendor, opts, env) {
  const roots = resolveGitRoots(workspaceDir);
  if (!roots.isGitRepo || !roots.mainRepoRoot) return null;

  const stores = Array.isArray(opts.storeIds) && opts.storeIds.length > 0 ? opts.storeIds : DEFAULT_REVIEW_STORES;
  const res = listVerifiedReceiptsAcrossStores(stores, roots.mainRepoRoot, {
    cwdRoot: roots.cwdRoot,
    storeDirs: opts.storeDirs || {},
    env,
  });
  if (!res.ok) return null;

  for (const entry of res.entries) {
    if (!entry.integrityValid) continue;
    const rec = entry.receipt;
    if (!rec || rec.outcome?.status !== "pass") continue;
    const ext = rec.extensions || {};
    if (ext.blockingIssuesFound === true) continue;

    const recHash = ext.diffHash || rec.workspaceSnapshot?.sourceCodeHash || null;
    if (!matchesDiffHash(recHash, effectiveDiffHash, headCommit)) continue;

    const reviewerVendor = ext.reviewerVendor || null;
    const isCross =
      ext.crossVendor === true ||
      (Boolean(reviewerVendor) &&
        reviewerVendor !== "unknown" &&
        (!hostVendor || hostVendor === "unknown" || reviewerVendor !== hostVendor));
    if (isCross) {
      return entry;
    }
  }
  return null;
}

export function createCrossVendorReviewPolicy(opts = {}) {
  const evaluate = (ctx) => {
    const workspaceDir = ctx?.workspaceDir;
    const env = ctx?.engine?.env || opts.env || process.env;
    const hostVendor = opts.hostVendor || ctx?.params?.hostVendor || "unknown";
    const snap = computeWorkspaceDiffSnapshot(workspaceDir, opts.diffOptions || {});

    let effectiveDiffHash = null;
    if (snap.isGitRepo) {
      if (snap.hasChanges && snap.diffHash) {
        effectiveDiffHash = snap.diffHash;
      } else if (snap.headCommit && snap.headCommit !== "UNBORN") {
        effectiveDiffHash = `head:${snap.headCommit}`;
      }
    } else {
      effectiveDiffHash = computeSafeWorkspaceHash(workspaceDir).hash;
    }

    if (!effectiveDiffHash) {
      return {
        allow: false,
        code: "MISSING_CROSS_VENDOR_REVIEW",
        reason: "MISSING_CROSS_VENDOR_REVIEW: unable to determine workspace diffHash for cross-vendor review verification.",
      };
    }

    // 1. Check in-run workflow receipts
    const inRun = hasMatchingInRunReviewReceipt(ctx?.receipts, effectiveDiffHash, snap.headCommit, hostVendor);
    if (inRun) {
      return { allow: true, source: "in-run-review-receipt", diffHash: effectiveDiffHash };
    }

    // 2. Check agent-dispatch tamper-evident cross-review receipt store
    if (snap.isGitRepo) {
      const guardRes = findValidCrossReviewReceipt(workspaceDir, {
        diffHash: effectiveDiffHash,
        headCommit: snap.headCommit,
        policy: opts.guardPolicy,
        hostVendor,
        hasCrossVendorAvailable: opts.hasCrossVendorAvailable ?? true,
        dispatchBaseDir: opts.dispatchBaseDir || ctx?.params?.dispatchBaseDir || null,
        env,
      });
      if (guardRes.valid && !guardRes.blockingIssuesFound) {
        return { allow: true, source: "guard-receipt-store", receiptId: guardRes.receipt?.receiptId, diffHash: effectiveDiffHash };
      }
      if (guardRes.valid && guardRes.blockingIssuesFound) {
        return {
          allow: false,
          code: "MISSING_CROSS_VENDOR_REVIEW",
          reason: `MISSING_CROSS_VENDOR_REVIEW: cross-vendor review receipt '${guardRes.receipt?.receiptId}' reported unresolved blocking issues for diffHash ${effectiveDiffHash}.`,
        };
      }
    }

    // 3. Check external AttestationReceipt stores
    const extHit = hasMatchingExternalAttestation(
      workspaceDir,
      effectiveDiffHash,
      snap.headCommit,
      hostVendor,
      opts,
      env
    );
    if (extHit) {
      return { allow: true, source: "external-attestation", receiptId: extHit.receipt.receiptId, diffHash: effectiveDiffHash };
    }

    return {
      allow: false,
      code: "MISSING_CROSS_VENDOR_REVIEW",
      reason: `MISSING_CROSS_VENDOR_REVIEW: no verified cross-vendor review receipt found for workspace diffHash '${effectiveDiffHash}'.`,
    };
  };

  return {
    id: "cross-vendor-blind-review",

    beforeStep(ctx) {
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

export const crossVendorReviewPolicy = createCrossVendorReviewPolicy();
