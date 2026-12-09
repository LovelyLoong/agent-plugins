/**
 * Provenance & Evidence-Only Gate (`require-pass-receipt`, `require-provenance:<id>`)
 * + tamper-evident external `AttestationReceipt v1.0.0` recording for Git workspaces.
 *
 * Security invariant: NEVER trusts model self-reports inside `output` (such as
 * `{ passed: true, status: "pass" }`); requires an external execution receipt
 * with `outcome === "pass"` or a verified external `AttestationReceipt`.
 */
import crypto from "node:crypto";
import path from "node:path";
import {
  appendAttestationReceipt,
  canonicalJson,
  canonicalizeHashPolicy,
  computeSafeWorkspaceHash,
  listVerifiedReceiptsAcrossStores,
  resolveGitRoots,
  sha256Digest,
} from "../core/dispatch-bridge.mjs";

const DEFAULT_TRUSTED_STORES = Object.freeze(["agent-flow", "attest-run", "unity-pool"]);

function sanitizeIdentifier(raw, fallback = "flow-action") {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64);
  if (cleaned.length >= 2) return cleaned;
  return fallback;
}

function mapReceiptStatus(outcome) {
  switch (String(outcome || "").toLowerCase()) {
    case "pass":
      return "pass";
    case "timeout":
      return "timeout";
    case "error":
      return "error";
    case "aborted":
    case "suspended":
      return "aborted";
    default:
      return "fail";
  }
}

function formatSnippet(output, error) {
  let raw = "";
  if (typeof error === "string" && error.trim()) {
    raw = error.trim();
  } else if (typeof output === "string") {
    raw = output;
  } else if (output !== null && output !== undefined) {
    try {
      raw = JSON.stringify(output);
    } catch {
      raw = String(output);
    }
  }
  return raw.length > 2000 ? raw.slice(0, 2000) : raw;
}

function isPolicyAttachedToStep(step, specPrefix) {
  const list = Array.isArray(step?.policies) ? step.policies : [];
  return list.some((p) => typeof p === "string" && (p === specPrefix || p.startsWith(specPrefix)));
}

/**
 * Writes a tamper-evident `AttestationReceipt v1.0.0` record into the external
 * receipt store (`storeId: "agent-flow"` by default) when running inside a Git repo.
 * Gracefully skips when `workspaceDir` is not a Git repository.
 */
export function recordAttestationIfGit({
  workspaceDir,
  action = {},
  stepId = null,
  checkId = null,
  input = {},
  receipt = {},
  output = null,
  runId = "agent-flow",
  storeId = "agent-flow",
  storeDirs = {},
  env = process.env,
  extraExtensions = null,
} = {}) {
  const absWs = path.resolve(String(workspaceDir || process.cwd()));
  const roots = resolveGitRoots(absWs);
  if (!roots.isGitRepo || !roots.mainRepoRoot || !roots.headCommit) {
    return { recorded: false, skipped: true, reason: "NOT_GIT_REPO" };
  }

  const nowIso = new Date().toISOString();
  const startedAt = typeof receipt.startedAt === "string" ? receipt.startedAt : nowIso;
  const finishedAt = typeof receipt.finishedAt === "string" ? receipt.finishedAt : nowIso;
  const currentSnap = computeSafeWorkspaceHash(absWs);
  const { digest: defaultPolicyDigest } = canonicalizeHashPolicy({});

  const preHash =
    typeof receipt.workspaceHash === "string" && /^sha256:[0-9a-f]{64}$/.test(receipt.workspaceHash)
      ? receipt.workspaceHash
      : currentSnap.hash;
  const postHash =
    typeof receipt.postWorkspaceHash === "string" && /^sha256:[0-9a-f]{64}$/.test(receipt.postWorkspaceHash)
      ? receipt.postWorkspaceHash
      : currentSnap.hash;
  const drifted = preHash !== postHash;
  const sourceCodeHash = drifted ? `drifted:${preHash}` : preHash;

  const status = mapReceiptStatus(receipt.outcome);
  const exitCode = Number.isInteger(receipt.exitCode) ? receipt.exitCode : status === "pass" ? 0 : 1;
  const durationMs = Math.max(0, Math.floor(Number(receipt.durationMs) || 0));

  const resolvedCheckId = sanitizeIdentifier(checkId || action.id || stepId, "flow-check");
  const operation = String(action.tool || action.id || stepId || "exec");
  const executable = String(
    action.bin || action.command || action.server?.command || action.transport || "agent-flow"
  );
  const argv = Array.isArray(action.argv)
    ? action.argv.map((a) => String(a))
    : Array.isArray(action.args)
      ? action.args.map((a) => String(a))
      : [operation];
  const workingDir = ".";
  const command = [executable, ...argv].join(" ").trim() || executable;
  const commandSha256 = sha256Digest(
    Buffer.from(canonicalJson({ operation, executable, argv, workingDir }), "utf8")
  );
  const receiptId = `rcpt_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;

  const receiptWithoutIntegrity = {
    schemaVersion: "1.0.0",
    receiptId,
    timestamp: finishedAt,
    startedAt,
    finishedAt,
    repo: {
      mainRepoRoot: roots.mainRepoRoot,
      repoKey: roots.repoKey,
      executedPath: roots.cwdRoot,
      syncedFrom: null,
      headCommit: roots.headCommit,
    },
    workspaceSnapshot: {
      hashSpecVersion: "ws-hash/v1",
      hashPolicyDigest: currentSnap.hashPolicyDigest || defaultPolicyDigest,
      preExecCodeHash: preHash,
      postExecCodeHash: postHash,
      sourceCodeHash,
      drifted,
    },
    executor: {
      toolId: "agent-flow",
      toolVersion: "1.0.0",
      driverId: sanitizeIdentifier(action.transport || "cli", "cli"),
      sessionId: String(runId || "agent-flow"),
      mode: "cli",
      hostPid: process.pid,
    },
    invocation: {
      checkId: resolvedCheckId,
      operation,
      params: input && typeof input === "object" && !Array.isArray(input) ? input : {},
      executable,
      argv,
      command,
      commandSha256,
      workingDir,
      shellWrapped: false,
    },
    outcome: {
      status,
      exitCode,
      durationMs,
      outputSnippet: formatSnippet(output, receipt.error),
    },
    extensions: {
      runId: String(runId || "agent-flow"),
      stepId: stepId ? String(stepId) : null,
      actionId: action.id ? String(action.id) : null,
      transport: action.transport ? String(action.transport) : null,
      sideEffect: action.sideEffect ? String(action.sideEffect) : null,
      ...(extraExtensions && typeof extraExtensions === "object" ? extraExtensions : {}),
    },
  };

  const written = appendAttestationReceipt({
    storeId,
    mainRepoRoot: roots.mainRepoRoot,
    cwdRoot: roots.cwdRoot,
    storeDirs,
    env,
    receiptWithoutIntegrity,
  });

  return {
    recorded: true,
    skipped: false,
    ...written,
  };
}

function findPassingInRunReceipt(targetId, receipts, workspaceDir = null) {
  if (!receipts || typeof receipts !== "object") return null;

  let cachedCurrentHash = undefined;
  const getCurrentHash = () => {
    if (cachedCurrentHash !== undefined) return cachedCurrentHash;
    if (!workspaceDir) {
      cachedCurrentHash = null;
      return null;
    }
    try {
      cachedCurrentHash = computeSafeWorkspaceHash(workspaceDir).hash;
    } catch {
      cachedCurrentHash = null;
    }
    return cachedCurrentHash;
  };

  const isValidMatch = (rec) => {
    if (!rec || typeof rec !== "object") return false;
    if (rec.outcome !== "pass") return false;
    const effectiveTransport =
      rec.mock === true && typeof rec.originalTransport === "string"
        ? rec.originalTransport
        : rec.transport;
    if (rec.transport === "suspend" || effectiveTransport === "suspend") return false;
    const idMatch =
      rec.actionId === targetId ||
      rec.checkId === targetId ||
      // Allow matching by stepId (or loopStepId) only for non-agent external/tool steps so
      // an agent cannot spoof external tool provenance merely via its step name.
      ((rec.stepId === targetId || rec.loopStepId === targetId) && effectiveTransport !== "agent");
    if (!idMatch) return false;

    if (workspaceDir) {
      const recHash =
        typeof rec.postWorkspaceHash === "string" && rec.postWorkspaceHash
          ? rec.postWorkspaceHash
          : typeof rec.workspaceHash === "string" && rec.workspaceHash
            ? rec.workspaceHash
            : null;
      const curHash = getCurrentHash();
      if (!recHash || !curHash || recHash !== curHash) {
        return false;
      }
    }
    return true;
  };

  if (Object.prototype.hasOwnProperty.call(receipts, targetId) && isValidMatch(receipts[targetId])) {
    return receipts[targetId];
  }

  for (const rec of Object.values(receipts)) {
    if (isValidMatch(rec)) return rec;
  }
  return null;
}

function findPassingExternalAttestation(targetId, { workspaceDir, storeIds, storeDirs, env, verifyCurrentHash = true }) {
  if (!workspaceDir) return null;
  const roots = resolveGitRoots(workspaceDir);
  if (!roots.isGitRepo || !roots.mainRepoRoot) return null;

  const stores = Array.isArray(storeIds) && storeIds.length > 0 ? storeIds : DEFAULT_TRUSTED_STORES;
  const res = listVerifiedReceiptsAcrossStores(stores, roots.mainRepoRoot, {
    cwdRoot: roots.cwdRoot,
    storeDirs: storeDirs || {},
    env: env || process.env,
  });
  if (!res.ok) return null;

  const sanitizedTarget = sanitizeIdentifier(targetId, "");
  let currentHash = null;
  if (verifyCurrentHash) {
    currentHash = computeSafeWorkspaceHash(workspaceDir).hash;
  }

  for (const entry of res.entries) {
    if (!entry.integrityValid) continue;
    const rec = entry.receipt;
    if (!rec || rec.outcome?.status !== "pass") continue;
    if (rec.workspaceSnapshot?.drifted === true) continue;
    if (verifyCurrentHash && currentHash && rec.workspaceSnapshot?.sourceCodeHash !== currentHash) {
      continue;
    }

    const matchesId =
      rec.invocation?.checkId === targetId ||
      (sanitizedTarget && rec.invocation?.checkId === sanitizedTarget) ||
      rec.invocation?.operation === targetId ||
      rec.executor?.toolId === targetId ||
      rec.extensions?.actionId === targetId ||
      rec.extensions?.stepId === targetId;

    if (matchesId) {
      return entry;
    }
  }
  return null;
}

/**
 * Policy: `require-pass-receipt`
 * Rejects any step whose external receipt does not have `outcome === "pass"`,
 * ignoring any self-reported success fields inside `res.output`.
 */
export function createRequirePassReceiptPolicy(opts = {}) {
  const autoRecord = Boolean(opts.recordAttestation);

  return {
    id: "require-pass-receipt",

    afterStep(ctx) {
      const receipt = ctx?.receipt;
      if (!receipt || receipt.outcome !== "pass") {
        const claimed =
          ctx?.res?.output &&
          typeof ctx.res.output === "object" &&
          (ctx.res.output.passed === true ||
            ctx.res.output.ok === true ||
            ctx.res.output.status === "pass" ||
            ctx.res.output.verdict === "PASS");
        return {
          allow: false,
          code: "EVIDENCE_MISMATCH",
          reason: claimed
            ? `EVIDENCE_MISMATCH: step '${ctx?.step?.id || ctx?.action?.id}' self-reported pass in output, but external receipt outcome is '${receipt?.outcome || "missing"}'`
            : `EVIDENCE_MISMATCH: step '${ctx?.step?.id || ctx?.action?.id}' requires a passing external receipt (got '${receipt?.outcome || "missing"}')`,
        };
      }

      if (autoRecord && ctx?.workspaceDir) {
        try {
          recordAttestationIfGit({
            workspaceDir: ctx.workspaceDir,
            action: ctx.action,
            stepId: ctx.step?.id,
            input: ctx.input,
            receipt,
            output: ctx.res?.output,
            runId: ctx.runId,
            storeId: opts.storeId || "agent-flow",
            storeDirs: opts.storeDirs || {},
            env: ctx.engine?.env || opts.env || process.env,
          });
        } catch {
          // Non-fatal if attestation store unavailable unless explicitly required
        }
      }

      return { allow: true };
    },
  };
}

/**
 * Policy: `require-provenance:<actionId|stepId|checkId>`
 * Verifies a passing external receipt exists (in-run `receipts` or verified external
 * `AttestationReceipt` store) for `targetId`. Denies with `EVIDENCE_MISMATCH`.
 */
export function createRequireProvenancePolicy(targetId, opts = {}) {
  const target = String(targetId || "").trim();
  const fullSpec = target ? `require-provenance:${target}` : "require-provenance";

  const evaluate = (ctx) => {
    if (!target) {
      return {
        allow: false,
        code: "EVIDENCE_MISMATCH",
        reason: "EVIDENCE_MISMATCH: require-provenance policy requires a target actionId/stepId/checkId.",
      };
    }

    const inRun = findPassingInRunReceipt(target, ctx?.receipts, ctx?.workspaceDir || null);
    if (inRun) {
      return { allow: true, source: "in-run-receipt", receipt: inRun };
    }

    const external = findPassingExternalAttestation(target, {
      workspaceDir: ctx?.workspaceDir,
      storeIds: opts.storeIds,
      storeDirs: opts.storeDirs,
      env: ctx?.engine?.env || opts.env || process.env,
      verifyCurrentHash: opts.verifyCurrentHash !== false,
    });
    if (external) {
      return { allow: true, source: "external-attestation", receiptId: external.receipt.receiptId };
    }

    return {
      allow: false,
      code: "EVIDENCE_MISMATCH",
      reason: `EVIDENCE_MISMATCH: missing passing provenance receipt for '${target}' (model self-reports in output are not accepted).`,
    };
  };

  const isProducerStep = (ctx) => {
    if (ctx?.action?.id === target || ctx?.step?.id === target) {
      return true;
    }
    return (
      ctx?.action?.transport === "agent" &&
      Array.isArray(ctx?.step?.allowedTools) &&
      ctx.step.allowedTools.includes(target)
    );
  };

  return {
    id: fullSpec,

    beforeStep(ctx) {
      // If attached directly to this step, gate BEFORE execution (unless this step is the producer itself).
      if (!isPolicyAttachedToStep(ctx?.step, fullSpec)) {
        return { allow: true };
      }
      if (isProducerStep(ctx)) {
        return { allow: true };
      }
      return evaluate(ctx);
    },

    afterStep(ctx) {
      // If attached directly to the producer step itself, verify after execution.
      if (!isPolicyAttachedToStep(ctx?.step, fullSpec)) {
        return { allow: true };
      }
      if (isProducerStep(ctx)) {
        return evaluate(ctx);
      }
      return { allow: true };
    },

    afterRun(ctx) {
      return evaluate(ctx);
    },
  };
}
