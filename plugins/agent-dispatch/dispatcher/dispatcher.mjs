/**
 * Generic Multi-Provider Agent Dispatch Middleware.
 *
 * Strictly zero coupling to any specific model provider, CLI binary, test driver name,
 * game engine, or host harness. All provider-specific CLI invocations, stream parsing,
 * and output extraction live behind ./driver-interface.mjs and ./drivers/index.mjs.
 *
 * Guarantees:
 *   - Durable job/event/schema/prompt/log/handoff store strictly OUTSIDE the repository tree
 *     (zero repo pollution, immune to READ_ONLY_VIOLATION).
 *   - Pre-execution DispatchAction validation against live state.json activeAttempt & allowedWritePaths.
 *   - Nonce-scoped run isolation (runNonce) & 2-phase cancelling lock ownership under withStateLock.
 *   - Real-time watchdogs (idle stall, repeated completed tool-error loop, cumulative wall-clock deadline)
 *     and mid-flight needs_input interception with full process-tree termination & resumable handoff.json.
 *   - Pre-flight runtime-quota.json cooldown skipping + immediate fallback on fallback-class errors
 *     (including during self-heal or resume) with cooldown recording to runtime-quota.json only.
 *   - Security pre-check before missing-output self-heal & strict resume refusal after gate_denied.
 */
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPidAlive, readJsonSafe, withStateLock, writeJsonAtomic } from "../core/fs-lock.mjs";
import { loadRoleSpec, matchGlob } from "../core/gate.mjs";
import { recordProviderCooldown, resolveModelRouting, resolveUserConfigDir } from "../core/model-router.mjs";
import { loadProjectContext, verifyOutput } from "../core/state-machine.mjs";
import {
  buildWorktreeHashPolicy,
  canonicalJson,
  computeWorkspaceHash,
  normKey,
  normRel,
  normSlash,
  resolveGitRoots,
  sha256Digest,
} from "../core/workspace-hash.mjs";
import {
  COOLDOWN_TTL_MS,
  DISPATCH_EXIT_CODES,
  ERROR_CLASSES,
  FALLBACK_ERROR_CLASSES,
  buildReviewReportOutputSchema,
  classifyErrorText,
  detectTruncatedAnswer,
  extractAnswerJsonObject,
  extractJsonFromText,
  resolveDispatchStoreDir,
  resolveFinalAnswerText,
  terminateProcessTree,
  validateDriverContract,
} from "./driver-interface.mjs";
import { loadGuardWorkflowConfig } from "../core/workflows.mjs";
import { createDriverRegistry } from "./drivers/index.mjs";
import { computeWorkspaceDiffSnapshot, recordCrossReviewReceipt } from "./guard-receipts.mjs";

const NON_RETRYABLE_VIOLATION_CODES = new Set([
  "READ_ONLY_VIOLATION",
  "SPEC_TAMPERED",
  "MATRIX_TAMPERED",
  "UNTRUSTED_RECEIPT",
  "RECEIPT_DRIVER_NOT_ALLOWED",
  "RECEIPT_INTEGRITY_INVALID",
  "RECEIPT_DRIFTED_DURING_EXEC",
]);

const RETRYABLE_SELF_HEAL_CODES = new Set([
  "SCHEMA_VALIDATION_FAILED",
  "MISSING_CHECKLIST_ITEM",
  "INVALID_CHECKLIST_STATUS",
  "INSUFFICIENT_EVIDENCE",
  "STALE_ROUND_REPORT",
  "MISSING_ROUND_OR_ATTEMPT",
  "INCONSISTENT_PASS_VERDICT",
  "INVALID_BLOCKING_VERDICT",
]);

const MAX_CAPTURED_CHARS = 65536;
const MAX_SELF_HEALS_CAP = 1;
const HANDOFF_SENTINEL_RE = /^(?:|null|none|n\/a|na|nil|无|没有|无需)$/i;

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function appendBounded(current, chunk) {
  const next = current + chunk;
  if (next.length <= MAX_CAPTURED_CHARS) return next;
  return next.slice(next.length - MAX_CAPTURED_CHARS);
}

function generateRunNonce() {
  return `run_${crypto.randomBytes(6).toString("hex")}`;
}

function clampMaxSelfHeals(raw) {
  if (raw === undefined || raw === null) return MAX_SELF_HEALS_CAP;
  const n = Number(raw);
  if (!Number.isFinite(n)) return MAX_SELF_HEALS_CAP;
  return Math.max(0, Math.min(MAX_SELF_HEALS_CAP, Math.floor(n)));
}

function normalizeHandoffQuestion(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || HANDOFF_SENTINEL_RE.test(trimmed)) return null;
  return trimmed;
}

function isDriverForbiddenError(err) {
  const code = String(err?.code || "");
  return code === "TEST_DRIVER_FORBIDDEN" || code.endsWith("_DRIVER_FORBIDDEN");
}

function createTestDriverForbiddenError(driverId) {
  const err = new Error(
    `[TEST_DRIVER_FORBIDDEN] Test-only driver '${driverId}' is disabled unless allowTestDrivers === true.`
  );
  err.code = "TEST_DRIVER_FORBIDDEN";
  return err;
}

function createActionInvalidError(message) {
  const err = new Error(`[DISPATCH_ACTION_INVALID] ${message}`);
  err.code = "DISPATCH_ACTION_INVALID";
  return err;
}

function resolveTaskWorkspace(ctx, explicitSlug = null) {
  const baseDir = path.join(ctx.roots.cwdRoot, ctx.profile.workspaceDir);
  let slug = explicitSlug ? String(explicitSlug).trim() : null;
  if (!slug) {
    const ptr = readJsonSafe(path.join(baseDir, "current.json"), null);
    if (ptr?.activeSlug) slug = String(ptr.activeSlug).trim();
  }
  if (!slug) {
    const err = new Error("[INVALID_STATE_TRANSITION] No active task slug. Pass --slug <slug> or run init first.");
    err.code = "INVALID_STATE_TRANSITION";
    throw err;
  }
  const taskDir = path.join(baseDir, slug);
  return {
    slug,
    baseDir,
    taskDir,
    statePath: path.join(taskDir, "state.json"),
    specPath: path.join(taskDir, "spec.md"),
  };
}

function validateDispatchActionAgainstState(ctx, dispatchAction, state, { verifyOutboxIntegrity = false } = {}) {
  if (!state || typeof state !== "object") {
    throw createActionInvalidError(`Task state.json is missing for slug '${dispatchAction?.slug || "unknown"}'.`);
  }
  if (state.status !== "dispatch_pending" && state.status !== "awaiting_review") {
    throw createActionInvalidError(
      `Task '${state.slug}' is in state '${state.status}'; dispatch requires 'dispatch_pending' or 'awaiting_review'.`
    );
  }
  const attempt = state.activeAttempt;
  if (!attempt || typeof attempt !== "object") {
    throw createActionInvalidError(`Task '${state.slug}' has no activeAttempt in state.json.`);
  }
  if (dispatchAction.actionId !== attempt.actionId) {
    throw createActionInvalidError(
      `DispatchAction actionId '${dispatchAction.actionId}' does not match activeAttempt '${attempt.actionId}'.`
    );
  }
  if (dispatchAction.attemptId !== attempt.attemptId) {
    throw createActionInvalidError(
      `DispatchAction attemptId '${dispatchAction.attemptId}' does not match activeAttempt '${attempt.attemptId}'.`
    );
  }
  if (Number(dispatchAction.round) !== Number(attempt.round)) {
    throw createActionInvalidError(
      `DispatchAction round (${dispatchAction.round}) does not match activeAttempt round (${attempt.round}).`
    );
  }
  if (dispatchAction.resumeToken !== attempt.resumeToken) {
    throw createActionInvalidError("DispatchAction resumeToken does not match activeAttempt resumeToken.");
  }

  const rawOutPath = dispatchAction.outputContract?.outputPath;
  if (!rawOutPath || typeof rawOutPath !== "string" || path.isAbsolute(rawOutPath)) {
    throw createActionInvalidError(`DispatchAction outputPath '${rawOutPath}' must be a non-empty relative path.`);
  }
  const actionOutRel = normRel(rawOutPath);
  const attemptOutRel = normRel(attempt.outputPath || "");
  if (!attemptOutRel || actionOutRel !== attemptOutRel) {
    throw createActionInvalidError(
      `DispatchAction outputPath '${actionOutRel}' does not match activeAttempt outputPath '${attemptOutRel}'.`
    );
  }

  const absOut = path.resolve(ctx.roots.cwdRoot, actionOutRel);
  const rootKey = normKey(ctx.roots.cwdRoot);
  const outKey = normKey(absOut);
  if (!outKey.startsWith(`${rootKey}/`)) {
    throw createActionInvalidError(`DispatchAction outputPath '${actionOutRel}' escapes repository root.`);
  }

  const allowedWrites = Array.isArray(attempt.allowedWritePaths) ? attempt.allowedWritePaths : [];
  if (allowedWrites.length === 0 || !allowedWrites.some((pat) => matchGlob(actionOutRel, pat))) {
    throw createActionInvalidError(
      `DispatchAction outputPath '${actionOutRel}' is outside activeAttempt.allowedWritePaths.`
    );
  }

  if (verifyOutboxIntegrity) {
    const outboxAction = state.outbox?.[attempt.actionId]?.dispatchAction || null;
    if (!outboxAction || typeof outboxAction !== "object") {
      throw createActionInvalidError(
        `Canonical outbox action '${attempt.actionId}' is missing from state.json.`
      );
    }
    const checks = [
      ["isolation", dispatchAction.isolation ?? null, outboxAction.isolation ?? null],
      ["routing", dispatchAction.routing ?? null, outboxAction.routing ?? null],
      ["outputContract", dispatchAction.outputContract ?? null, outboxAction.outputContract ?? null],
      ["role", dispatchAction.role ?? null, outboxAction.role ?? null],
      ["policyDigest", dispatchAction.policyDigest ?? null, outboxAction.policyDigest ?? null],
      [
        "contextSlice.promptDigest",
        dispatchAction.contextSlice?.promptDigest ?? null,
        outboxAction.contextSlice?.promptDigest ?? null,
      ],
    ];
    for (const [field, provided, canonical] of checks) {
      if (canonicalJson(provided) !== canonicalJson(canonical)) {
        throw createActionInvalidError(
          `DispatchAction file '${field}' does not match canonical outbox action '${attempt.actionId}'.`
        );
      }
    }
  }
}

export function loadActiveDispatchAction(
  repoRoot,
  { slug = null, actionId = null, actionFile = null, requireActiveState = false } = {}
) {
  const ctx = loadProjectContext(repoRoot);

  if (actionFile) {
    const absActionFile = path.resolve(actionFile);
    const raw = readJsonSafe(absActionFile, null);
    const action = raw?.dispatchAction && typeof raw.dispatchAction === "object" ? raw.dispatchAction : raw;
    if (
      !action ||
      typeof action !== "object" ||
      !action.actionId ||
      !action.routing?.target ||
      !action.outputContract?.outputPath
    ) {
      throw createActionInvalidError(`Invalid DispatchAction file at ${normSlash(absActionFile)}.`);
    }
    if (slug && action.slug && action.slug !== slug) {
      throw createActionInvalidError(
        `Action file slug '${action.slug}' does not match requested slug '${slug}'.`
      );
    }
    if (actionId && action.actionId !== actionId) {
      throw createActionInvalidError(
        `Action file actionId '${action.actionId}' does not match requested actionId '${actionId}'.`
      );
    }
    const resolvedSlug = action.slug || slug;
    let state = null;
    if (resolvedSlug) {
      const ws = resolveTaskWorkspace(ctx, resolvedSlug);
      state = readJsonSafe(ws.statePath, null);
    }
    if (requireActiveState) {
      validateDispatchActionAgainstState(ctx, action, state, { verifyOutboxIntegrity: true });
    }
    return {
      ctx,
      slug: resolvedSlug,
      state,
      dispatchAction: action,
      source: "action-file",
    };
  }

  const ws = resolveTaskWorkspace(ctx, slug);
  const state = readJsonSafe(ws.statePath, null);
  if (!state) {
    const msg = `Task state not found at ${normRel(path.relative(ctx.roots.cwdRoot, ws.statePath))}.`;
    if (requireActiveState) throw createActionInvalidError(msg);
    const err = new Error(`[INVALID_STATE_TRANSITION] ${msg}`);
    err.code = "INVALID_STATE_TRANSITION";
    throw err;
  }

  const targetActionId = actionId || state.activeAttempt?.actionId || null;
  if (!targetActionId) {
    const msg = `Task '${ws.slug}' has no active dispatch action. Run plan-dispatch first.`;
    if (requireActiveState) throw createActionInvalidError(msg);
    const err = new Error(`[INVALID_STATE_TRANSITION] ${msg}`);
    err.code = "INVALID_STATE_TRANSITION";
    throw err;
  }

  const outEntry = state.outbox?.[targetActionId];
  const dispatchAction = outEntry?.dispatchAction || null;
  if (!dispatchAction) {
    const msg = `Outbox action '${targetActionId}' not found in task '${ws.slug}' state.json.`;
    if (requireActiveState) throw createActionInvalidError(msg);
    const err = new Error(`[INVALID_STATE_TRANSITION] ${msg}`);
    err.code = "INVALID_STATE_TRANSITION";
    throw err;
  }

  if (requireActiveState) {
    validateDispatchActionAgainstState(ctx, dispatchAction, state);
  }

  return {
    ctx,
    slug: ws.slug,
    state,
    dispatchAction,
    source: "state-outbox",
  };
}

function getJobPaths(jobDir, runNonce = null) {
  return {
    jobDir,
    jobPath: path.join(jobDir, "job.json"),
    eventsPath: path.join(jobDir, "events.ndjson"),
    schemaPath: path.join(jobDir, "output-schema.json"),
    promptPath: path.join(jobDir, "prompt.md"),
    rawStdoutPath: path.join(jobDir, "raw-stdout.log"),
    rawStderrPath: path.join(jobDir, "raw-stderr.log"),
    handoffPath: path.join(jobDir, "handoff.json"),
    agentOutputPath: path.join(jobDir, runNonce ? `agent-output-${runNonce}.json` : "agent-output.json"),
  };
}

function appendEvent(eventsPath, event, onEvent = null) {
  const record = {
    at: new Date().toISOString(),
    ...event,
  };
  try {
    fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {}
  if (typeof onEvent === "function") {
    try {
      onEvent(record);
    } catch {}
  }
  return record;
}

function readTailEvents(eventsPath, limit = 20) {
  if (!fs.existsSync(eventsPath)) return [];
  const lines = fs
    .readFileSync(eventsPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const sliced = limit > 0 ? lines.slice(-limit) : lines;
  const parsed = [];
  for (const line of sliced) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      parsed.push({ kind: "raw", line });
    }
  }
  return parsed;
}

function mutateJob(jobDir, jobPath, mutator) {
  return withStateLock(jobDir, () => {
    const current = readJsonSafe(jobPath, null);
    const updated = mutator(current);
    if (updated) {
      writeJsonAtomic(jobPath, updated);
    }
    return updated;
  });
}

function mutateJobForNonce(jobDir, jobPath, runNonce, mutator) {
  return withStateLock(jobDir, () => {
    const current = readJsonSafe(jobPath, null);
    if (!current) return null;
    if (runNonce && current.runNonce && current.runNonce !== runNonce) return null;
    const updated = mutator(current);
    if (updated) {
      writeJsonAtomic(jobPath, updated);
    }
    return updated;
  });
}

function isJobCancellingOrCancelled(jobPath, runNonce = null) {
  try {
    const j = readJsonSafe(jobPath, null);
    if (!j) return false;
    if (runNonce && j.runNonce && j.runNonce !== runNonce) return true;
    return j.status === "cancelled" || j.status === "cancelling";
  } catch {
    return false;
  }
}

function isRunningJobAlive(job) {
  if (!job) return false;
  if (job.status === "cancelling") {
    if (job.cancellerPid && isPidAlive(job.cancellerPid)) return true;
    if (job.childPid && isPidAlive(job.childPid)) return true;
    if (job.dispatcherPid && isPidAlive(job.dispatcherPid)) return true;
    if (job.pid && isPidAlive(job.pid)) return true;
    return false;
  }
  if (job.status !== "running") return false;
  if (job.childPid && isPidAlive(job.childPid)) return true;
  if (job.dispatcherPid && isPidAlive(job.dispatcherPid)) return true;
  if (job.pid && isPidAlive(job.pid)) return true;
  return false;
}

function targetKey(target) {
  if (!target || typeof target !== "object") return "";
  return `${String(target.provider || "").trim()}::${String(target.model || "").trim()}`;
}

function findActiveCooldown(target, { homeDir, env, nowMs = Date.now() } = {}) {
  if (!target || typeof target !== "object") return null;
  try {
    const cfgDir = resolveUserConfigDir({ homeDir, env });
    const quota = readJsonSafe(path.join(cfgDir, "runtime-quota.json"), null);
    const cooldowns = quota?.cooldowns;
    if (!cooldowns || typeof cooldowns !== "object") return null;
    const fullKey = `${target.provider}:${target.model}`;
    const entry = cooldowns[fullKey] || cooldowns[target.provider] || null;
    if (entry && Number(entry.untilMs || 0) > nowMs) {
      return {
        key: cooldowns[fullKey] ? fullKey : target.provider,
        untilMs: Number(entry.untilMs),
        reason: entry.reason || ERROR_CLASSES.QUOTA,
      };
    }
  } catch {}
  return null;
}

function getRemainingWallMs(overallDeadlineMs) {
  if (!overallDeadlineMs || overallDeadlineMs <= 0) return 0;
  return Math.max(1, overallDeadlineMs - Date.now());
}

function isWallDeadlineExpired(overallDeadlineMs) {
  return Boolean(overallDeadlineMs && overallDeadlineMs > 0 && Date.now() >= overallDeadlineMs);
}

function isProbeAvailable(probeRes) {
  if (!probeRes || typeof probeRes !== "object") return false;
  if (typeof probeRes.available === "boolean") return probeRes.available;
  if (typeof probeRes.found === "boolean") return probeRes.found;
  if (typeof probeRes.ok === "boolean") return probeRes.ok;
  return Boolean(probeRes.path || probeRes.bin);
}

function normalizeCommandSpec(cmd, fallbackCwd, fallbackEnv) {
  const bin = cmd?.bin || cmd?.executable;
  if (!bin || typeof bin !== "string") {
    const err = new Error("[DRIVER_CONTRACT_ERROR] Driver buildCommand returned missing executable/bin.");
    err.code = "DRIVER_CONTRACT_ERROR";
    throw err;
  }
  const args = Array.isArray(cmd?.args) ? cmd.args : Array.isArray(cmd?.argv) ? cmd.argv : [];
  const cwd = cmd?.cwd || fallbackCwd;
  const mergedEnv = cmd?.env ? { ...fallbackEnv, ...cmd.env } : fallbackEnv;
  const shell = Boolean(cmd?.shell);
  const windowsVerbatimArguments = Boolean(cmd?.windowsVerbatimArguments);
  const stdinText =
    typeof cmd?.stdinText === "string"
      ? cmd.stdinText
      : typeof cmd?.stdin === "string"
      ? cmd.stdin
      : "";
  const usesOutputFile = Boolean(cmd?.usesOutputFile);
  return { bin, args, cwd, env: mergedEnv, shell, windowsVerbatimArguments, stdinText, usesOutputFile };
}

function buildDispatchPrompt(dispatchAction, extraPromptSuffix = null) {
  const brief = String(dispatchAction.contextSlice?.inlineBrief || "").trim();
  const isReadOnly = (dispatchAction.isolation?.mode || "read-only") === "read-only";
  const metadataBlock = [
    "---",
    "EXECUTION MODE (AUTOMATED DISPATCH MIDDLEWARE):",
    "- DO NOT write the report file to disk yourself and DO NOT run verify-output yourself.",
    "- The middleware atomically writes your returned JSON object to outputPath and invokes verify-output automatically.",
    isReadOnly
      ? "- Perform read-only inspection only, do not mutate any repository files, and return ONLY the final JSON object."
      : "- Return ONLY the final JSON object conforming to the required output schema.",
    "",
    "Dispatch Output Contract (REQUIRED in final JSON response):",
    `- actionId: ${dispatchAction.actionId}`,
    `- attemptId: ${dispatchAction.attemptId}`,
    `- round: ${dispatchAction.round}`,
    "- Emit ONLY a JSON object matching the required output schema (no markdown commentary outside JSON).",
    '- Set "handoffQuestion" to null whenever you can issue a verdict ("PASS" or "FAIL"); ONLY set it to a non-null question string when a genuine unresolved ambiguity blocks you from producing a verdict.',
  ].join("\n");
  const parts = [brief, metadataBlock];
  if (extraPromptSuffix && String(extraPromptSuffix).trim().length > 0) {
    parts.push(String(extraPromptSuffix).trim());
  }
  return `${parts.join("\n\n")}\n`;
}

function buildMissingOutputSelfHealPrompt(dispatchAction) {
  return [
    "Your previous turn did not produce a parseable JSON report object.",
    "DO NOT write the report file to disk yourself and DO NOT run verify-output yourself.",
    "Return ONLY a single valid JSON object conforming strictly to the required output schema.",
    `Required correlation bindings: round=${dispatchAction.round}, attemptId="${dispatchAction.attemptId}", actionId="${dispatchAction.actionId}".`,
    'Ensure "checklist" covers all required checklist IDs, "attestations" is an array of receipt ID strings, and "handoffQuestion" is null unless a genuine ambiguity blocks issuing a verdict.',
  ].join("\n");
}

function buildGateDeniedSelfHealPrompt(dispatchAction, violations) {
  const lines = [
    "Core Gate rejected your previous report with the following policy/format violations:",
    ...violations.map((v, i) => `${i + 1}. [${v.code}] (${v.ruleId}): ${v.message}`),
    "",
    "DO NOT write the report file to disk yourself and DO NOT mutate repository files.",
    "Fix EVERY listed violation and return ONLY the corrected JSON report object matching the output schema.",
    `Required correlation bindings: round=${dispatchAction.round}, attemptId="${dispatchAction.attemptId}", actionId="${dispatchAction.actionId}".`,
    'Set "handoffQuestion" to null when issuing a verdict.',
  ];
  return lines.join("\n");
}

function buildResumeAnswerPrompt(dispatchAction, handoff, answer) {
  const isReadOnly = (dispatchAction.isolation?.mode || "read-only") === "read-only";
  const lines = [
    "Continuation after previous handoff:",
    ...(handoff?.reason ? [`- Previous handoff reason: ${handoff.reason}`] : []),
    ...(handoff?.pendingQuestion ? [`- Previous question: ${handoff.pendingQuestion}`] : []),
    `- User/parent response: ${String(answer || "").trim() || "(no additional text; proceed with best judgment)"}`,
    "",
    "EXECUTION MODE: DO NOT write the report file to disk yourself and DO NOT run verify-output yourself.",
    isReadOnly
      ? "Complete the read-only task and return ONLY a single valid JSON report object matching the required output schema."
      : "Complete the task and return ONLY a single valid JSON report object matching the required output schema.",
    `Required correlation bindings: round=${dispatchAction.round}, attemptId="${dispatchAction.attemptId}", actionId="${dispatchAction.actionId}".`,
    'Set "handoffQuestion" to null when issuing a verdict.',
  ];
  return lines.join("\n");
}

function checkPreSelfHealSecurityIntegrity(ctx, dispatchAction, state) {
  const attempt = state?.activeAttempt || null;
  const violations = [];
  const slug = dispatchAction.slug;
  const stateRelPath = normRel(path.join(ctx.profile.workspaceDir, slug, "state.json"));
  const internalStateIgnores = [
    stateRelPath,
    normRel(path.join(ctx.profile.workspaceDir, "current.json")),
    normRel(path.join(ctx.profile.workspaceDir, slug, "m.lk/")),
  ];
  const allowedWrites = attempt?.allowedWritePaths || dispatchAction.isolation?.allowedWritePaths || [];
  const forbidMutation =
    attempt?.isolation?.forbidBusinessFileMutation ??
    dispatchAction.isolation?.mode === "read-only";
  const expectedWorktreeHash =
    attempt?.preDispatchWorktreeHash || dispatchAction.isolation?.guards?.preDispatchWorktreeHash || null;

  if (forbidMutation && expectedWorktreeHash) {
    const worktreeHashPolicy = buildWorktreeHashPolicy({
      profile: ctx.profile,
      allowedWritePaths: [...allowedWrites, ...internalStateIgnores],
    });
    const curWtSnap = computeWorkspaceHash(ctx.roots.cwdRoot, worktreeHashPolicy);
    if (curWtSnap.hash !== expectedWorktreeHash) {
      violations.push({
        code: "READ_ONLY_VIOLATION",
        severity: "blocking",
        ruleId: "isolation.read-only-worktree",
        layer: "core",
        message: `Workspace files changed outside allowedWritePaths before self-heal (${expectedWorktreeHash.slice(0, 19)} -> ${curWtSnap.hash.slice(0, 19)}).`,
      });
    }
  }

  const forbidSpecMutation = attempt?.isolation?.forbidSpecMutation ?? true;
  const expectedSpecHash =
    attempt?.preDispatchSpecHash || dispatchAction.isolation?.guards?.preDispatchSpecHash || null;
  const specAbsPath = path.join(ctx.roots.cwdRoot, ctx.profile.workspaceDir, slug, "spec.md");
  if (forbidSpecMutation && expectedSpecHash) {
    if (!fs.existsSync(specAbsPath)) {
      violations.push({
        code: "SPEC_TAMPERED",
        severity: "blocking",
        ruleId: "spec.immutable-during-review",
        layer: "core",
        message: "spec.md was deleted during execution.",
      });
    } else {
      const curSpecHash = sha256Digest(Buffer.from(fs.readFileSync(specAbsPath, "utf8"), "utf8"));
      if (curSpecHash !== expectedSpecHash) {
        violations.push({
          code: "SPEC_TAMPERED",
          severity: "blocking",
          ruleId: "spec.immutable-during-review",
          layer: "core",
          message: `spec.md changed during execution (${expectedSpecHash.slice(0, 19)} -> ${curSpecHash.slice(0, 19)}).`,
        });
      }
    }
  }

  if (attempt?.matrixDigest) {
    let liveMatrixDigest = null;
    try {
      liveMatrixDigest = loadProjectContext(ctx.roots.cwdRoot).matrixDigest;
    } catch {
      liveMatrixDigest = "__LOAD_FAILED__";
    }
    if (liveMatrixDigest !== attempt.matrixDigest) {
      violations.push({
        code: "MATRIX_TAMPERED",
        severity: "fatal",
        ruleId: "matrix.immutable-during-review",
        layer: "project-profile",
        message: `verification-matrix.json changed during execution (${attempt.matrixDigest.slice(0, 19)} -> ${String(liveMatrixDigest).slice(0, 19)}).`,
      });
    }
  }

  return violations;
}

function enforceSecurityIntegrityBeforeContinue({
  ctx,
  state,
  dispatchAction,
  jobPaths,
  runNonce,
  target,
  driver,
  sessionId = null,
  fallbackTrace = [],
  selfHealCount = 0,
  storeDirs = {},
  env = process.env,
  contextLabel = "next turn",
}) {
  const secViolations = checkPreSelfHealSecurityIntegrity(ctx, dispatchAction, state);
  if (secViolations.length === 0) return null;

  let secVerdict = null;
  try {
    secVerdict = verifyOutput(ctx.roots.cwdRoot, {
      slug: dispatchAction.slug,
      resumeToken: dispatchAction.resumeToken,
      storeDirs,
      env,
    });
  } catch {}

  return recordTerminalHandoff({
    jobPaths,
    runNonce,
    dispatchAction,
    status: "gate_denied",
    exitCode: DISPATCH_EXIT_CODES.GATE_DENIED,
    reason: "gate_denied",
    detail: `Security violation detected before ${contextLabel} (${secViolations.map((v) => v.code).join(", ")}).`,
    target,
    driver,
    sessionId,
    fallbackTrace,
    selfHealCount,
    verdict: secVerdict || {
      verdictId: null,
      decision: "deny",
      reviewOutcome: null,
      violations: secViolations,
    },
  });
}

function unwrapExtractedReport(extracted, execRes, agentOutputPath) {
  let candidate = null;
  if (extracted !== null && extracted !== undefined) {
    if (typeof extracted === "string") {
      candidate = extractJsonFromText(extracted);
    } else if (typeof extracted === "object" && !Array.isArray(extracted)) {
      if (
        Object.prototype.hasOwnProperty.call(extracted, "report") ||
        Object.prototype.hasOwnProperty.call(extracted, "structuredOutput") ||
        Object.prototype.hasOwnProperty.call(extracted, "data")
      ) {
        const inner = extracted.report ?? extracted.structuredOutput ?? extracted.data ?? null;
        if (inner && typeof inner === "object" && !Array.isArray(inner)) {
          candidate = inner;
        } else if (typeof inner === "string") {
          candidate = extractJsonFromText(inner);
        }
      } else if (
        Object.prototype.hasOwnProperty.call(extracted, "verdict") ||
        Object.prototype.hasOwnProperty.call(extracted, "checklist") ||
        Object.prototype.hasOwnProperty.call(extracted, "round") ||
        Object.prototype.hasOwnProperty.call(extracted, "attemptId") ||
        Object.prototype.hasOwnProperty.call(extracted, "actionId") ||
        Object.prototype.hasOwnProperty.call(extracted, "handoffQuestion")
      ) {
        candidate = extracted;
      } else if (typeof extracted.text === "string") {
        candidate = extractJsonFromText(extracted.text);
      } else if (typeof extracted.rawText === "string") {
        candidate = extractJsonFromText(extracted.rawText);
      } else {
        candidate = extracted;
      }
    }
  }

  if (!candidate && execRes?.lastFinalOutput) {
    const fo = execRes.lastFinalOutput;
    if (fo.structuredOutput && typeof fo.structuredOutput === "object" && !Array.isArray(fo.structuredOutput)) {
      candidate = fo.structuredOutput;
    } else if (typeof fo.text === "string" && fo.text.trim().length > 0) {
      candidate = extractJsonFromText(fo.text);
    }
  }

  if (!candidate && agentOutputPath && fs.existsSync(agentOutputPath)) {
    try {
      const raw = fs.readFileSync(agentOutputPath, "utf8").replace(/^\uFEFF/, "");
      candidate = extractJsonFromText(raw);
    } catch {}
  }

  return candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate : null;
}

async function runCallbackCommand(callbackCmd, { slug, actionId, attemptId, round, jobPath, verdict, env }) {
  if (!callbackCmd || typeof callbackCmd !== "string" || callbackCmd.trim().length === 0) {
    return null;
  }
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(callbackCmd, [], {
      shell: true,
      env: {
        ...env,
        AGENT_WF_SLUG: String(slug || ""),
        AGENT_WF_ACTION_ID: String(actionId || ""),
        AGENT_WF_ATTEMPT_ID: String(attemptId || ""),
        AGENT_WF_ROUND: String(round ?? ""),
        AGENT_WF_JOB_PATH: String(jobPath || ""),
        AGENT_WF_VERDICT_DECISION: String(verdict?.decision || ""),
        AGENT_WF_REVIEW_OUTCOME: String(verdict?.reviewOutcome || ""),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout = appendBounded(stdout, d.toString("utf8"));
    });
    child.stderr?.on("data", (d) => {
      stderr = appendBounded(stderr, d.toString("utf8"));
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (child.pid) terminateProcessTree(child.pid).catch(() => {});
        resolve({ ok: false, exitCode: null, timedOut: true, stdout, stderr });
      }
    }, 10_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ ok: false, exitCode: null, error: err.message, stdout, stderr });
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ ok: code === 0, exitCode: code, stdout, stderr });
      }
    });
  });
}

function redactSecretText(text, secretList) {
  let out = String(text ?? "");
  if (!out || !Array.isArray(secretList) || secretList.length === 0) return out;
  for (const secret of secretList) {
    if (typeof secret === "string" && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function redactSecretValue(val, secretList) {
  if (!Array.isArray(secretList) || secretList.length === 0) return val;
  if (typeof val === "string") return redactSecretText(val, secretList);
  if (Array.isArray(val)) return val.map((item) => redactSecretValue(item, secretList));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = redactSecretValue(v, secretList);
    }
    return out;
  }
  return val;
}

async function executeDriverInvocation({
  driver,
  cmdSpec,
  target,
  jobPaths,
  runNonce,
  idleTimeoutMs,
  wallTimeoutMs,
  overallDeadlineMs = 0,
  maxRepeatedToolErrors,
  onEvent,
  phase = "executing",
  redactSecrets = [],
  abortSignal = null,
}) {
  const { jobDir, jobPath, eventsPath, rawStdoutPath, rawStderrPath } = jobPaths;
  const streamState = {};
  const allEvents = [];
  let sessionId = null;
  let lastFinalOutput = null;
  let lastErrorEvent = null;
  let rawStdout = "";
  let rawStderr = "";
  let stdoutBuf = "";
  let stderrBuf = "";
  let lastToolErrSig = null;
  let repeatedToolErrCount = 0;

  return new Promise((resolve) => {
    let settled = false;
    let abortReason = null;
    let terminatePromise = null;
    let idleTimer = null;
    let wallTimer = null;
    let forceCloseTimer = null;
    let child = null;

    const secretList = Array.isArray(redactSecrets)
      ? redactSecrets.filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length)
      : [];
    const safeAppendEvent = (evtObj) => {
      const sanitized = secretList.length > 0 ? redactSecretValue(evtObj, secretList) : evtObj;
      appendEvent(eventsPath, sanitized, onEvent);
    };

    const onExternalAbort = () => {
      triggerAbort({
        stopReason: "cancelled",
        message: "Dispatch aborted by caller signal.",
      });
    };

    const clearTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      if (forceCloseTimer) {
        clearTimeout(forceCloseTimer);
        forceCloseTimer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener("abort", onExternalAbort);
        } catch {}
      }
    };

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();

      const cancelled = isJobCancellingOrCancelled(jobPath, runNonce);
      if (!cancelled) {
        const finishedAt = new Date().toISOString();
        mutateJobForNonce(jobDir, jobPath, runNonce, (cur) => {
          if (cur.status !== "running") return null;
          return {
            ...cur,
            spawning: false,
            childPid: null,
            pid: cur.dispatcherPid || process.pid,
            updatedAt: finishedAt,
          };
        });
      }
      const stopReason = cancelled
        ? "cancelled"
        : abortReason
        ? abortReason.stopReason
        : code === 0
        ? "completed"
        : "non_zero_exit";

      resolve({
        stopReason,
        abortReason,
        exitCode: code,
        signal,
        sessionId,
        lastFinalOutput,
        lastErrorEvent,
        allEvents,
        streamState,
        rawStdout,
        rawStderr,
      });
    };

    const triggerAbort = (reason) => {
      if (abortReason) return;
      abortReason = reason;
      clearTimers();
      safeAppendEvent({
        kind: "dispatcher_abort",
        driverId: driver.id,
        stopReason: reason.stopReason,
        detail: reason.message || reason.question || reason.toolSig || reason.stopReason,
      });
      if (child?.pid) {
        terminatePromise = terminateProcessTree(child.pid).catch(() => {});
        forceCloseTimer = setTimeout(() => {
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {}
          finish(null, "SIGKILL");
        }, 5500);
      } else {
        finish(null, null);
      }
    };

    const resetIdleTimer = () => {
      if (abortReason || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          triggerAbort({
            stopReason: "idle_stall",
            message: `No stream activity for ${idleTimeoutMs}ms.`,
          });
        }, idleTimeoutMs);
      }
    };

    const handleParsedEvent = (evt) => {
      if (!evt || typeof evt !== "object") return;
      const safeEvt = secretList.length > 0 ? redactSecretValue(evt, secretList) : evt;
      allEvents.push(safeEvt);
      safeAppendEvent({ driverId: driver.id, ...safeEvt });

      if (
        safeEvt.kind === "session" ||
        safeEvt.kind === "progress" ||
        safeEvt.kind === "warning" ||
        safeEvt.kind === "final_output"
      ) {
        resetIdleTimer();
        const now = new Date().toISOString();
        if (safeEvt.kind === "session" && safeEvt.sessionId) {
          sessionId = String(safeEvt.sessionId);
          mutateJobForNonce(jobDir, jobPath, runNonce, (cur) => {
            if (cur.status !== "running") return null;
            return {
              ...cur,
              providerSessionId: sessionId,
              lastActivityAt: now,
              updatedAt: now,
            };
          });
        }
      }

      if (safeEvt.kind === "final_output") {
        lastFinalOutput = safeEvt;
      } else if (safeEvt.kind === "progress") {
        if (safeEvt.toolError === true) {
          const sig = String(safeEvt.toolSig || safeEvt.toolName || safeEvt.summary || "tool_error");
          if (sig === lastToolErrSig) {
            repeatedToolErrCount++;
          } else {
            lastToolErrSig = sig;
            repeatedToolErrCount = 1;
          }
          if (maxRepeatedToolErrors > 0 && repeatedToolErrCount >= maxRepeatedToolErrors) {
            triggerAbort({
              stopReason: "tool_loop",
              toolSig: sig,
              repeatedCount: repeatedToolErrCount,
              message: `Detected ${repeatedToolErrCount} consecutive identical tool errors (${sig}).`,
            });
          }
        } else if (safeEvt.toolError === false && safeEvt.toolSig) {
          // Only reset streak on an explicit completed non-error tool result (never tool-start/thinking!)
          lastToolErrSig = null;
          repeatedToolErrCount = 0;
        }
      } else if (safeEvt.kind === "needs_input") {
        triggerAbort({
          stopReason: "needs_input",
          question: String(safeEvt.question || "Agent requested additional input."),
          source: safeEvt.source || driver.id,
        });
      } else if (safeEvt.kind === "error") {
        lastErrorEvent = safeEvt;
        if (FALLBACK_ERROR_CLASSES.has(safeEvt.errorClass)) {
          triggerAbort({
            stopReason: "fallback_error",
            errorClass: safeEvt.errorClass,
            retryAfterMs: safeEvt.retryAfterMs || null,
            message: safeEvt.message || safeEvt.errorClass,
          });
        } else if (safeEvt.errorClass === ERROR_CLASSES.TRANSIENT) {
          triggerAbort({
            stopReason: "transient_error",
            errorClass: safeEvt.errorClass,
            retryAfterMs: safeEvt.retryAfterMs || null,
            message: safeEvt.message || "Transient provider error.",
          });
        }
      }
    };

    const processLine = (line, source) => {
      if (line.length === 0) return;
      try {
        const persistedLine = secretList.length > 0 ? redactSecretText(line, secretList) : line;
        fs.appendFileSync(source === "stderr" ? rawStderrPath : rawStdoutPath, `${persistedLine}\n`, "utf8");
      } catch {}
      // Any stdout line proves the CLI is alive, including provider heartbeats (for example
      // "still thinking" progress records) that drivers deliberately do not normalize into events.
      // A long silent reasoning phase must not be mistaken for a hung process.
      if (source !== "stderr") resetIdleTimer();
      let parsed = [];
      try {
        const res = driver.parseStreamLine(line, streamState);
        parsed = Array.isArray(res) ? res : res ? [res] : [];
      } catch {}
      for (const evt of parsed) {
        if (abortReason || settled) break;
        handleParsedEvent(evt);
      }
    };

    const feedChunk = (chunkStr, source) => {
      if (source === "stderr") {
        rawStderr = appendBounded(rawStderr, chunkStr);
        stderrBuf += chunkStr;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? "";
        for (const l of lines) processLine(l, "stderr");
      } else {
        rawStdout = appendBounded(rawStdout, chunkStr);
        stdoutBuf += chunkStr;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const l of lines) processLine(l, "stdout");
      }
    };

    if (abortSignal?.aborted) {
      abortReason = {
        stopReason: "cancelled",
        message: "Dispatch aborted by caller signal before spawn.",
      };
      finish(null, null);
      return;
    }

    if (overallDeadlineMs > 0 && Date.now() >= overallDeadlineMs) {
      abortReason = {
        stopReason: "wall_timeout",
        message: "Cumulative wall-clock deadline exhausted before spawn.",
      };
      finish(null, null);
      return;
    }

    const preSpawn = withStateLock(jobDir, () => {
      if (abortSignal?.aborted) {
      abortReason = {
        stopReason: "cancelled",
        message: "Dispatch aborted by caller signal before spawn.",
      };
      finish(null, null);
      return;
    }

    if (overallDeadlineMs > 0 && Date.now() >= overallDeadlineMs) {
        return { ok: false, reason: "wall_timeout" };
      }
      const cur = readJsonSafe(jobPath, null);
      if (!cur || cur.runNonce !== runNonce || cur.status !== "running") {
        return { ok: false, reason: "cancelled" };
      }
      const nowPre = new Date().toISOString();
      writeJsonAtomic(jobPath, {
        ...cur,
        spawning: true,
        phase,
        childPid: null,
        pid: cur.dispatcherPid || process.pid,
        activeTarget: target,
        driverId: driver.id,
        updatedAt: nowPre,
      });
      return { ok: true };
    });

    if (!preSpawn.ok) {
      if (preSpawn.reason === "wall_timeout") {
        abortReason = {
          stopReason: "wall_timeout",
          message: "Cumulative wall-clock deadline exhausted before spawn.",
        };
      } else {
        abortReason = { stopReason: "cancelled", message: "Dispatch cancelled before spawn." };
      }
      finish(null, null);
      return;
    }

    try {
      child = spawn(cmdSpec.bin, cmdSpec.args, {
        cwd: cmdSpec.cwd,
        env: cmdSpec.env,
        shell: cmdSpec.shell,
        windowsVerbatimArguments: cmdSpec.windowsVerbatimArguments,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      mutateJobForNonce(jobDir, jobPath, runNonce, (cur) => ({
        ...cur,
        spawning: false,
        updatedAt: new Date().toISOString(),
      }));
      finish(1, null);
      return;
    }

    // Bind lifecycle listeners immediately after spawn() so async spawn errors
    // can never surface as unhandled EventEmitter errors even on early cancel/timeout.
    child.on("error", (err) => {
      const errorClass = err?.code === "ENOENT" ? ERROR_CLASSES.MISSING_CLI : ERROR_CLASSES.FATAL;
      lastErrorEvent = {
        kind: "error",
        errorClass,
        retryAfterMs: null,
        message: err.message,
      };
      safeAppendEvent({ driverId: driver.id, ...lastErrorEvent });
      if (FALLBACK_ERROR_CLASSES.has(errorClass) && !abortReason) {
        abortReason = { stopReason: "fallback_error", errorClass, message: err.message };
      }
      finish(1, null);
    });

    child.on("close", async (code, signal) => {
      if (stdoutBuf.length > 0) {
        const rem = stdoutBuf;
        stdoutBuf = "";
        processLine(rem, "stdout");
      }
      if (stderrBuf.length > 0) {
        const rem = stderrBuf;
        stderrBuf = "";
        processLine(rem, "stderr");
      }
      if (terminatePromise) {
        await terminatePromise;
      }
      finish(code, signal);
    });

    const postSpawn = withStateLock(jobDir, () => {
      const cur = readJsonSafe(jobPath, null);
      const nowPost = new Date().toISOString();
      if (!cur || cur.runNonce !== runNonce) {
        return { cancelled: true };
      }
      if (cur.status === "cancelling" || cur.status === "cancelled") {
        writeJsonAtomic(jobPath, {
          ...cur,
          spawning: false,
          childPid: child.pid || cur.childPid || null,
          updatedAt: nowPost,
        });
        return { cancelled: true };
      }
      if (cur.status !== "running") {
        writeJsonAtomic(jobPath, {
          ...cur,
          spawning: false,
          updatedAt: nowPost,
        });
        return { cancelled: true };
      }
      writeJsonAtomic(jobPath, {
        ...cur,
        spawning: false,
        status: "running",
        phase,
        pid: child.pid || cur.dispatcherPid || process.pid,
        dispatcherPid: cur.dispatcherPid || process.pid,
        childPid: child.pid || null,
        activeTarget: target,
        driverId: driver.id,
        lastActivityAt: nowPost,
        updatedAt: nowPost,
      });
      return { cancelled: false };
    });

    if (postSpawn.cancelled) {
      triggerAbort({ stopReason: "cancelled", message: "Dispatch cancelled during spawn." });
      return;
    }

    if (abortSignal) {
      if (abortSignal.aborted) {
        onExternalAbort();
        return;
      }
      abortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    resetIdleTimer();
    if (overallDeadlineMs > 0) {
      const remainAtSpawn = overallDeadlineMs - Date.now();
      if (remainAtSpawn <= 0) {
        triggerAbort({
          stopReason: "wall_timeout",
          message: "Cumulative wall-clock deadline exhausted at spawn.",
        });
        return;
      }
      wallTimer = setTimeout(() => {
        triggerAbort({
          stopReason: "wall_timeout",
          message: `Dispatch exceeded wall-clock timeout (${remainAtSpawn}ms remaining).`,
        });
      }, remainAtSpawn);
    } else if (wallTimeoutMs > 0) {
      wallTimer = setTimeout(() => {
        triggerAbort({
          stopReason: "wall_timeout",
          message: `Dispatch exceeded wall-clock timeout (${wallTimeoutMs}ms).`,
        });
      }, wallTimeoutMs);
    }

    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (cmdSpec.stdinText.length > 0) {
        child.stdin.write(cmdSpec.stdinText, "utf8");
      }
      child.stdin.end();
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => feedChunk(chunk, "stdout"));
    child.stderr?.on("data", (chunk) => feedChunk(chunk, "stderr"));
  });
}

function writeHandoffRecord(jobPaths, handoff) {
  const doc = {
    schemaVersion: "1.0.0",
    createdAt: new Date().toISOString(),
    ...handoff,
  };
  writeJsonAtomic(jobPaths.handoffPath, doc);
  return doc;
}

function recordTerminalHandoff({
  jobPaths,
  runNonce,
  dispatchAction,
  status = "handoff_required",
  exitCode = DISPATCH_EXIT_CODES.HANDOFF_REQUIRED,
  reason,
  detail = null,
  pendingQuestion = null,
  target = null,
  driver = null,
  sessionId = null,
  fallbackTrace = [],
  selfHealCount = 0,
  verdict = null,
  extraHandoff = {},
}) {
  const canResume = status !== "gate_denied" && Boolean(driver?.supportsResume && sessionId);
  const handoff = writeHandoffRecord(jobPaths, {
    actionId: dispatchAction.actionId,
    attemptId: dispatchAction.attemptId,
    slug: dispatchAction.slug,
    round: dispatchAction.round,
    reason,
    ...(detail ? { detail } : {}),
    ...(pendingQuestion ? { pendingQuestion } : {}),
    activeTarget: target,
    driverId: driver?.id || null,
    providerSessionId: sessionId || null,
    canResume,
    fallbackTrace,
    selfHealCount,
    ...(verdict?.violations ? { violations: verdict.violations } : {}),
    ...extraHandoff,
  });

  const now = new Date().toISOString();
  mutateJobForNonce(jobPaths.jobDir, jobPaths.jobPath, runNonce, (cur) => {
    if (cur.status === "cancelled" || cur.status === "cancelling") return null;
    return {
      ...cur,
      status,
      phase: reason,
      spawning: false,
      pid: null,
      childPid: null,
      dispatcherPid: null,
      cancellerPid: null,
      activeTarget: target || cur.activeTarget,
      driverId: driver?.id || cur.driverId,
      providerSessionId: sessionId || cur.providerSessionId,
      fallbackTrace,
      selfHealCount,
      handoffPath: normSlash(jobPaths.handoffPath),
      verdictSummary: verdict
        ? {
            verdictId: verdict.verdictId,
            decision: verdict.decision,
            reviewOutcome: verdict.reviewOutcome,
            violationsCount: (verdict.violations || []).length,
          }
        : cur.verdictSummary,
      updatedAt: now,
    };
  });

  return {
    ok: false,
    exitCode,
    status,
    reason,
    ...(pendingQuestion ? { pendingQuestion } : {}),
    ...(verdict ? { verdict } : {}),
    activeTarget: target,
    driverId: driver?.id || null,
    providerSessionId: sessionId || null,
    canResume,
    fallbackTrace,
    selfHealCount,
    handoff,
    handoffPath: normSlash(jobPaths.handoffPath),
    jobPath: normSlash(jobPaths.jobPath),
  };
}

function handleAbortOrStop({
  execRes,
  jobPaths,
  runNonce,
  dispatchAction,
  target,
  driver,
  fallbackTrace,
  selfHealCount,
}) {
  if (execRes.stopReason === "cancelled" || isJobCancellingOrCancelled(jobPaths.jobPath, runNonce)) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      status: "cancelled",
      reason: "cancelled",
      activeTarget: target,
      driverId: driver.id,
      providerSessionId: execRes.sessionId || null,
      fallbackTrace,
      selfHealCount,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }
  if (
    execRes.stopReason === "idle_stall" ||
    execRes.stopReason === "tool_loop" ||
    execRes.stopReason === "wall_timeout"
  ) {
    return recordTerminalHandoff({
      jobPaths,
      runNonce,
      dispatchAction,
      reason: execRes.stopReason,
      detail: execRes.abortReason?.message || execRes.stopReason,
      target,
      driver,
      sessionId: execRes.sessionId,
      fallbackTrace,
      selfHealCount,
      extraHandoff:
        execRes.stopReason === "tool_loop"
          ? {
              toolSig: execRes.abortReason?.toolSig || null,
              repeatedCount: execRes.abortReason?.repeatedCount || 0,
            }
          : {},
    });
  }
  if (execRes.stopReason === "needs_input") {
    return recordTerminalHandoff({
      jobPaths,
      runNonce,
      dispatchAction,
      reason: "needs_input",
      pendingQuestion: execRes.abortReason?.question || "Agent requested additional input.",
      detail: execRes.abortReason?.source || driver.id,
      target,
      driver,
      sessionId: execRes.sessionId,
      fallbackTrace,
      selfHealCount,
    });
  }
  return null;
}

const WATCHDOG_ERROR_CLASSES = Object.freeze({
  idle_stall: ERROR_CLASSES.IDLE_STALL,
  wall_timeout: ERROR_CLASSES.WALL_TIMEOUT,
  tool_loop: ERROR_CLASSES.TOOL_LOOP,
});

const MAX_ATTEMPT_ERROR_CHARS = 2_000;

function boundErrorText(text) {
  const s = String(text ?? "");
  return s.length <= MAX_ATTEMPT_ERROR_CHARS ? s : `${s.slice(0, MAX_ATTEMPT_ERROR_CHARS)} [truncated]`;
}

function classifyFailureFromExec(execRes) {
  // Watchdog aborts carry their own reason; never classify them from the raw event stream
  // (that produced multi-kilobyte "errors" made of heartbeat records).
  const watchdogClass = WATCHDOG_ERROR_CLASSES[execRes.abortReason?.stopReason];
  if (watchdogClass) {
    return {
      errorClass: watchdogClass,
      retryAfterMs: null,
      message: execRes.abortReason.message || execRes.abortReason.stopReason,
    };
  }
  if (execRes.abortReason?.stopReason === "fallback_error" || execRes.abortReason?.stopReason === "transient_error") {
    return {
      errorClass: execRes.abortReason.errorClass,
      retryAfterMs: execRes.abortReason.retryAfterMs || null,
      message: execRes.abortReason.message || execRes.abortReason.errorClass,
    };
  }
  if (execRes.lastErrorEvent) {
    return {
      errorClass: execRes.lastErrorEvent.errorClass || ERROR_CLASSES.FATAL,
      retryAfterMs: execRes.lastErrorEvent.retryAfterMs || null,
      message: execRes.lastErrorEvent.message || execRes.lastErrorEvent.errorClass || "error",
    };
  }
  if (execRes.exitCode !== 0) {
    const combined = `${execRes.rawStderr || ""}\n${execRes.rawStdout || ""}`.trim();
    if (combined.length > 0) {
      return classifyErrorText(combined);
    }
    return { errorClass: ERROR_CLASSES.FATAL, retryAfterMs: null, message: `Process exited with code ${execRes.exitCode}` };
  }
  return null;
}

async function finalizeAndVerifyOutput({
  ctx,
  state,
  dispatchAction,
  target,
  driver,
  initialExecRes,
  jobPaths,
  runNonce,
  fallbackTrace,
  maxSelfHeals,
  idleTimeoutMs,
  overallDeadlineMs,
  maxRepeatedToolErrors,
  storeDirs,
  onEvent,
  callbackCmd,
  homeDir,
  env,
}) {
  let currentExec = initialExecRes;
  let sessionId = initialExecRes.sessionId || readJsonSafe(jobPaths.jobPath, null)?.providerSessionId || null;
  let selfHealCount = Number(readJsonSafe(jobPaths.jobPath, null)?.selfHealCount || 0);
  const cappedMaxSelfHeals = clampMaxSelfHeals(maxSelfHeals);

  const runSelfHealTurn = async ({ reason, phase, prompt, violationCodes = null }) => {
    if (isWallDeadlineExpired(overallDeadlineMs)) {
      return {
        terminal: recordTerminalHandoff({
          jobPaths,
          runNonce,
          dispatchAction,
          reason: "wall_timeout",
          detail: "Cumulative wallTimeoutMs exhausted before self-heal.",
          target,
          driver,
          sessionId,
          fallbackTrace,
          selfHealCount,
        }),
      };
    }

    selfHealCount++;
    const now = new Date().toISOString();
    mutateJobForNonce(jobPaths.jobDir, jobPaths.jobPath, runNonce, (cur) =>
      cur.status === "running" ? { ...cur, selfHealCount, phase, updatedAt: now } : null
    );
    appendEvent(
      jobPaths.eventsPath,
      {
        kind: "self_heal",
        reason,
        selfHealCount,
        sessionId,
        ...(violationCodes ? { violationCodes } : {}),
      },
      onEvent
    );
    try {
      fs.rmSync(jobPaths.agentOutputPath, { force: true });
    } catch {}

    const remainingWallMs = getRemainingWallMs(overallDeadlineMs);
    const rawHealCmd = driver.buildResumeCommand({
      target,
      dispatchAction,
      sessionId,
      followUpPrompt: prompt,
      outputSchemaPath: jobPaths.schemaPath,
      outputFilePath: jobPaths.agentOutputPath,
      promptFilePath: jobPaths.promptPath,
      workspaceRoot: ctx.roots.cwdRoot,
      wallTimeoutMs: remainingWallMs,
      env,
    });
    const healCmd = normalizeCommandSpec(rawHealCmd, ctx.roots.cwdRoot, env);
    const nextExec = await executeDriverInvocation({
      driver,
      cmdSpec: healCmd,
      target,
      jobPaths,
      runNonce,
      idleTimeoutMs,
      wallTimeoutMs: remainingWallMs,
      overallDeadlineMs,
      maxRepeatedToolErrors,
      onEvent,
      phase: "self_heal",
    });

    if (!nextExec.sessionId) nextExec.sessionId = sessionId;
    const healAbort = handleAbortOrStop({
      execRes: nextExec,
      jobPaths,
      runNonce,
      dispatchAction,
      target,
      driver,
      fallbackTrace,
      selfHealCount,
    });
    if (healAbort) {
      return { terminal: healAbort };
    }

    const healFailure = classifyFailureFromExec(nextExec);
    if (healFailure && FALLBACK_ERROR_CLASSES.has(healFailure.errorClass)) {
      const secDenial = enforceSecurityIntegrityBeforeContinue({
        ctx,
        state,
        dispatchAction,
        jobPaths,
        runNonce,
        target,
        driver,
        sessionId: nextExec.sessionId,
        fallbackTrace,
        selfHealCount,
        storeDirs,
        env,
        contextLabel: "self-heal fallback",
      });
      if (secDenial) return { terminal: secDenial };

      const ttlMs = healFailure.retryAfterMs || COOLDOWN_TTL_MS[healFailure.errorClass] || 300_000;
      if (healFailure.errorClass !== ERROR_CLASSES.MISSING_CLI) {
        try {
          recordProviderCooldown({
            provider: target.provider,
            model: target.model,
            ttlMs,
            reason: healFailure.errorClass,
            homeDir,
            env,
          });
        } catch {}
      }
      const entry = {
        target,
        driverId: driver.id,
        outcome: "fallback",
        phase: "self_heal",
        errorClass: healFailure.errorClass,
        reason: healFailure.message,
        cooldownTtlMs: ttlMs,
      };
      fallbackTrace.push(entry);
      appendEvent(jobPaths.eventsPath, { kind: "candidate_fallback", ...entry }, onEvent);
      return {
        fallbackCandidate: {
          __fallbackCandidate: true,
          errorClass: healFailure.errorClass,
          message: healFailure.message,
        },
      };
    }

    return { nextExec };
  };

  while (true) {
    const abortResult = handleAbortOrStop({
      execRes: currentExec,
      jobPaths,
      runNonce,
      dispatchAction,
      target,
      driver,
      fallbackTrace,
      selfHealCount,
    });
    if (abortResult) return abortResult;

    let extracted = null;
    try {
      extracted = driver.extractFinalOutput({
        outputFilePath: jobPaths.agentOutputPath,
        events: currentExec.allEvents,
        lastFinalOutput: currentExec.lastFinalOutput,
        finalEvent: currentExec.lastFinalOutput,
        rawStdout: currentExec.rawStdout,
        rawStderr: currentExec.rawStderr,
        streamState: currentExec.streamState,
      });
    } catch {}
    const report = unwrapExtractedReport(extracted, currentExec, jobPaths.agentOutputPath);

    if (!report) {
      // Security integrity pre-check BEFORE missing-output self-heal:
      // a rogue agent that tampered with repo files or spec.md must NEVER get another turn!
      const secDenial = enforceSecurityIntegrityBeforeContinue({
        ctx,
        state,
        dispatchAction,
        jobPaths,
        runNonce,
        target,
        driver,
        sessionId,
        fallbackTrace,
        selfHealCount,
        storeDirs,
        env,
        contextLabel: "self-heal",
      });
      if (secDenial) return secDenial;

      if (selfHealCount < cappedMaxSelfHeals && driver.supportsResume && sessionId) {
        const healPrompt = buildMissingOutputSelfHealPrompt(dispatchAction);
        const healStep = await runSelfHealTurn({
          reason: "missing_output",
          phase: "self_heal_missing_output",
          prompt: healPrompt,
        });
        if (healStep.terminal) return healStep.terminal;
        if (healStep.fallbackCandidate) return healStep.fallbackCandidate;
        currentExec = healStep.nextExec;
        if (currentExec.sessionId) sessionId = currentExec.sessionId;
        continue;
      }

      return recordTerminalHandoff({
        jobPaths,
        runNonce,
        dispatchAction,
        reason: "missing_output",
        detail:
          currentExec.lastErrorEvent?.message ||
          `Driver '${driver.id}' finished (exit=${currentExec.exitCode}) without a valid JSON report.`,
        target,
        driver,
        sessionId,
        fallbackTrace,
        selfHealCount,
      });
    }

    // Normalize sentinel handoffQuestion strings ("", "null", "none", "n/a", "无") to null
    const handoffQ = normalizeHandoffQuestion(report.handoffQuestion);
    if (handoffQ !== null) {
      return recordTerminalHandoff({
        jobPaths,
        runNonce,
        dispatchAction,
        reason: "agent_handoff",
        pendingQuestion: handoffQ,
        target,
        driver,
        sessionId,
        fallbackTrace,
        selfHealCount,
        extraHandoff: { partialReport: report },
      });
    }
    if (typeof report.handoffQuestion === "string") {
      report.handoffQuestion = null;
    }

    // Write structured report atomically to the validated allowed outputPath
    const reportAbsPath = path.join(ctx.roots.cwdRoot, dispatchAction.outputContract.outputPath);
    writeJsonAtomic(reportAbsPath, report);

    const verdict = verifyOutput(ctx.roots.cwdRoot, {
      slug: dispatchAction.slug,
      resumeToken: dispatchAction.resumeToken,
      storeDirs,
      env,
    });

    appendEvent(
      jobPaths.eventsPath,
      {
        kind: "gate_verdict",
        decision: verdict.decision,
        reviewOutcome: verdict.reviewOutcome,
        violationCodes: (verdict.violations || []).map((v) => v.code),
      },
      onEvent
    );

    if (verdict.decision === "allow") {
      const callbackResult = await runCallbackCommand(callbackCmd, {
        slug: dispatchAction.slug,
        actionId: dispatchAction.actionId,
        attemptId: dispatchAction.attemptId,
        round: dispatchAction.round,
        jobPath: normSlash(jobPaths.jobPath),
        verdict,
        env,
      });
      const now = new Date().toISOString();
      mutateJobForNonce(jobPaths.jobDir, jobPaths.jobPath, runNonce, (cur) => {
        if (cur.status === "cancelled" || cur.status === "cancelling") return null;
        return {
          ...cur,
          status: "completed",
          phase: "completed",
          spawning: false,
          pid: null,
          childPid: null,
          dispatcherPid: null,
          cancellerPid: null,
          activeTarget: target,
          driverId: driver.id,
          providerSessionId: sessionId,
          fallbackTrace,
          selfHealCount,
          handoffPath: null,
          verdictSummary: {
            verdictId: verdict.verdictId,
            decision: verdict.decision,
            reviewOutcome: verdict.reviewOutcome,
            violationsCount: 0,
          },
          ...(callbackResult ? { callbackResult } : {}),
          updatedAt: now,
        };
      });
      return {
        ok: true,
        exitCode: DISPATCH_EXIT_CODES.OK,
        status: "completed",
        verdict,
        activeTarget: target,
        driverId: driver.id,
        providerSessionId: sessionId,
        fallbackTrace,
        selfHealCount,
        ...(callbackResult ? { callbackResult } : {}),
        jobPath: normSlash(jobPaths.jobPath),
      };
    }

    // Gate denied: decide between 1-shot targeted self-heal vs immediate non-retryable alarm
    const violationCodes = (verdict.violations || []).map((v) => v.code);
    const hasNonRetryable = violationCodes.some((c) => NON_RETRYABLE_VIOLATION_CODES.has(c));
    const allRetryable =
      violationCodes.length > 0 && violationCodes.every((c) => RETRYABLE_SELF_HEAL_CODES.has(c));

    if (!hasNonRetryable && allRetryable && selfHealCount < cappedMaxSelfHeals && driver.supportsResume && sessionId) {
      const healPrompt = buildGateDeniedSelfHealPrompt(dispatchAction, verdict.violations || []);
      const healStep = await runSelfHealTurn({
        reason: "gate_denied",
        phase: "self_heal_gate_denied",
        prompt: healPrompt,
        violationCodes,
      });
      if (healStep.terminal) return healStep.terminal;
      if (healStep.fallbackCandidate) return healStep.fallbackCandidate;
      currentExec = healStep.nextExec;
      if (currentExec.sessionId) sessionId = currentExec.sessionId;
      continue;
    }

    return recordTerminalHandoff({
      jobPaths,
      runNonce,
      dispatchAction,
      status: "gate_denied",
      exitCode: DISPATCH_EXIT_CODES.GATE_DENIED,
      reason: "gate_denied",
      detail: `Gate denied (${violationCodes.join(", ")}).`,
      target,
      driver,
      sessionId,
      fallbackTrace,
      selfHealCount,
      verdict,
    });
  }
}

export async function runDispatch(
  repoRoot,
  {
    slug = null,
    actionId = null,
    actionFile = null,
    dispatchBaseDir = null,
    storeDirs = {},
    providerDriverMap = {},
    allowTestDrivers = false,
    extraDrivers = [],
    idleTimeoutMs = 90_000,
    wallTimeoutMs = 600_000,
    overallDeadlineMs: externalDeadlineMs = 0,
    maxRepeatedToolErrors = 4,
    maxSelfHeals = 1,
    maxTransientRetries = 1,
    transientBackoffMs = 300,
    persistSession = true,
    onEvent = null,
    callbackCmd = null,
    homeDir = os.homedir(),
    env = process.env,
    extraPromptSuffix = null,
    skipTargets = [],
    initialFallbackTrace = [],
    initialSelfHealCount = 0,
  } = {}
) {
  let loaded;
  try {
    loaded = loadActiveDispatchAction(repoRoot, {
      slug,
      actionId,
      actionFile,
      requireActiveState: true,
    });
  } catch (err) {
    if (err?.code === "DISPATCH_ACTION_INVALID") {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: "DISPATCH_ACTION_INVALID",
        error: err.message,
      };
    }
    throw err;
  }

  const { ctx, slug: resolvedSlug, state, dispatchAction } = loaded;
  const testDriversAllowed = allowTestDrivers === true;
  const cappedMaxSelfHeals = clampMaxSelfHeals(maxSelfHeals);
  const startingSelfHealCount = Math.max(0, Number(initialSelfHealCount) || 0);
  const overallDeadlineMs =
    externalDeadlineMs > 0 ? externalDeadlineMs : wallTimeoutMs > 0 ? Date.now() + wallTimeoutMs : 0;

  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: ctx.roots.mainRepoRoot,
      cwdRoot: ctx.roots.cwdRoot,
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      dispatchBaseDir,
      knownGitRoots: ctx.roots,
      env,
    });
  } catch (err) {
    if (
      err?.code === "DISPATCH_STORE_INSIDE_REPO" ||
      err?.code === "DISPATCH_STORE_WORKTREE_SCAN_FAILED"
    ) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: err.code,
        error: err.message,
      };
    }
    throw err;
  }

  const registry = createDriverRegistry({
    allowTestDrivers: testDriversAllowed,
    providerDriverMap,
    extraDrivers,
  });

  fs.mkdirSync(jobDir, { recursive: true });
  const runNonce = generateRunNonce();
  const jobPaths = getJobPaths(jobDir, runNonce);
  const fallbackTrace = Array.isArray(initialFallbackTrace) ? [...initialFallbackTrace] : [];

  // Duplicate-dispatch & security-denial guard under OS-level mutex
  const lockCheck = withStateLock(jobDir, () => {
    const existing = readJsonSafe(jobPaths.jobPath, null);
    const existingHandoff = readJsonSafe(jobPaths.handoffPath, null);
    if (existing?.status === "gate_denied" || existingHandoff?.reason === "gate_denied") {
      return { forbidden: true, existing, existingHandoff };
    }
    if (isRunningJobAlive(existing)) {
      return { alreadyRunning: true, existing };
    }
    const now = new Date().toISOString();
    const initialJob = {
      schemaVersion: "1.0.0",
      actionId: dispatchAction.actionId,
      attemptId: dispatchAction.attemptId,
      slug: resolvedSlug,
      round: dispatchAction.round,
      runNonce,
      spawning: false,
      status: "running",
      phase: "initializing",
      pid: process.pid,
      dispatcherPid: process.pid,
      childPid: null,
      cancellerPid: null,
      activeTarget: null,
      driverId: null,
      providerSessionId: null,
      startedAt: now,
      lastActivityAt: now,
      updatedAt: now,
      attemptHistory: Array.isArray(existing?.attemptHistory) ? existing.attemptHistory : [],
      fallbackTrace,
      selfHealCount: startingSelfHealCount,
      handoffPath: null,
      outputPath: dispatchAction.outputContract.outputPath,
      verdictSummary: null,
    };
    writeJsonAtomic(jobPaths.jobPath, initialJob);
    return { alreadyRunning: false, job: initialJob };
  });

  if (lockCheck.forbidden) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.GATE_DENIED,
      errorCode: "RUN_FORBIDDEN_AFTER_SECURITY_DENIAL",
      status: "gate_denied",
      reason: "gate_denied",
      error: "Cannot start a fresh dispatch after this action terminated with gate_denied.",
      handoff: lockCheck.existingHandoff || null,
      handoffPath: fs.existsSync(jobPaths.handoffPath) ? normSlash(jobPaths.handoffPath) : null,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  if (lockCheck.alreadyRunning) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "DISPATCH_ALREADY_RUNNING",
      status: lockCheck.existing?.status || "running",
      job: lockCheck.existing,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  // Write BOM-free output-schema.json & prompt.md strictly OUTSIDE the repo
  const outputSchema = buildReviewReportOutputSchema(dispatchAction);
  fs.writeFileSync(jobPaths.schemaPath, `${JSON.stringify(outputSchema, null, 2)}\n`, "utf8");
  const promptText = buildDispatchPrompt(dispatchAction, extraPromptSuffix);
  fs.writeFileSync(jobPaths.promptPath, promptText, "utf8");

  const skipSet = new Set(
    (Array.isArray(skipTargets) ? skipTargets : [])
      .map((item) => (typeof item === "string" ? item.trim() : targetKey(item)))
      .filter(Boolean)
  );
  const candidates = [
    dispatchAction.routing.target,
    ...(Array.isArray(dispatchAction.routing.fallbackTargets) ? dispatchAction.routing.fallbackTargets : []),
  ]
    .filter(Boolean)
    .filter((t) => !skipSet.has(targetKey(t)));

  for (const target of candidates) {
    if (isJobCancellingOrCancelled(jobPaths.jobPath, runNonce)) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        status: "cancelled",
        reason: "cancelled",
        fallbackTrace,
        jobPath: normSlash(jobPaths.jobPath),
      };
    }

    if (isWallDeadlineExpired(overallDeadlineMs)) {
      return recordTerminalHandoff({
        jobPaths,
        runNonce,
        dispatchAction,
        reason: "wall_timeout",
        detail: "Cumulative wallTimeoutMs exhausted across dispatch attempts.",
        target,
        fallbackTrace,
        selfHealCount: Number(readJsonSafe(jobPaths.jobPath, null)?.selfHealCount ?? startingSelfHealCount),
      });
    }

    // Replay cooldown guard: skip targets currently in active runtime-quota.json cooldown
    const activeCooldown = findActiveCooldown(target, { homeDir, env });
    if (activeCooldown) {
      const entry = {
        target,
        driverId: target.options?.driver || null,
        outcome: "skipped_cooldown",
        errorClass: activeCooldown.reason || ERROR_CLASSES.QUOTA,
        reason: `Active cooldown on '${activeCooldown.key}' until ${new Date(activeCooldown.untilMs).toISOString()}.`,
        untilMs: activeCooldown.untilMs,
      };
      fallbackTrace.push(entry);
      appendEvent(jobPaths.eventsPath, { kind: "candidate_skipped_cooldown", ...entry }, onEvent);
      continue;
    }

    let driver;
    try {
      driver = registry.resolve(target.provider, target.options?.driver || null);
      validateDriverContract(driver);
      if (driver.isTestOnly === true && !testDriversAllowed) {
        throw createTestDriverForbiddenError(driver.id);
      }
    } catch (err) {
      if (isDriverForbiddenError(err)) {
        const now = new Date().toISOString();
        mutateJobForNonce(jobDir, jobPaths.jobPath, runNonce, (cur) => ({
          ...cur,
          status: "failed",
          phase: "driver_forbidden",
          pid: null,
          childPid: null,
          dispatcherPid: null,
          cancellerPid: null,
          updatedAt: now,
        }));
        throw err;
      }
      const entry = {
        target,
        driverId: target.options?.driver || null,
        outcome: "skipped",
        errorClass: ERROR_CLASSES.MISSING_CLI,
        reason: err.message,
      };
      fallbackTrace.push(entry);
      appendEvent(jobPaths.eventsPath, { kind: "candidate_skipped", ...entry }, onEvent);
      continue;
    }

    const probeRes = driver.probe(env);
    if (!isProbeAvailable(probeRes)) {
      const entry = {
        target,
        driverId: driver.id,
        outcome: "skipped",
        errorClass: probeRes?.errorClass || ERROR_CLASSES.MISSING_CLI,
        reason: probeRes?.reason || `Driver '${driver.id}' is not available on PATH.`,
      };
      fallbackTrace.push(entry);
      appendEvent(jobPaths.eventsPath, { kind: "candidate_skipped", ...entry }, onEvent);
      continue;
    }

    let movedToNextCandidate = false;
    for (let attempt = 0; attempt <= maxTransientRetries; attempt++) {
      if (isJobCancellingOrCancelled(jobPaths.jobPath, runNonce)) {
        return {
          ok: false,
          exitCode: DISPATCH_EXIT_CODES.ERROR,
          status: "cancelled",
          reason: "cancelled",
          fallbackTrace,
          jobPath: normSlash(jobPaths.jobPath),
        };
      }

      if (isWallDeadlineExpired(overallDeadlineMs)) {
        return recordTerminalHandoff({
          jobPaths,
          runNonce,
          dispatchAction,
          reason: "wall_timeout",
          detail: "Cumulative wallTimeoutMs exhausted before starting attempt.",
          target,
          driver,
          fallbackTrace,
          selfHealCount: Number(readJsonSafe(jobPaths.jobPath, null)?.selfHealCount ?? startingSelfHealCount),
        });
      }

      try {
        fs.rmSync(jobPaths.agentOutputPath, { force: true });
      } catch {}

      const remainingWallMs = getRemainingWallMs(overallDeadlineMs);
      let rawCmd;
      try {
        rawCmd = driver.buildCommand({
          target,
          dispatchAction,
          promptText,
          outputSchemaPath: jobPaths.schemaPath,
          outputFilePath: jobPaths.agentOutputPath,
          promptFilePath: jobPaths.promptPath,
          workspaceRoot: ctx.roots.cwdRoot,
          persistSession,
          wallTimeoutMs: remainingWallMs,
          env,
        });
      } catch (err) {
        if (isDriverForbiddenError(err)) {
          const now = new Date().toISOString();
          mutateJobForNonce(jobDir, jobPaths.jobPath, runNonce, (cur) => ({
            ...cur,
            status: "failed",
            phase: "driver_forbidden",
            pid: null,
            childPid: null,
            dispatcherPid: null,
            cancellerPid: null,
            updatedAt: now,
          }));
          throw err;
        }
        const entry = {
          target,
          driverId: driver.id,
          outcome: "fallback",
          errorClass: ERROR_CLASSES.FATAL,
          reason: err.message,
        };
        fallbackTrace.push(entry);
        movedToNextCandidate = true;
        break;
      }

      const cmdSpec = normalizeCommandSpec(rawCmd, ctx.roots.cwdRoot, env);
      const attemptStartedAt = new Date().toISOString();
      appendEvent(
        jobPaths.eventsPath,
        {
          kind: "attempt_started",
          driverId: driver.id,
          provider: target.provider,
          model: target.model,
          attempt: attempt + 1,
        },
        onEvent
      );

      const execRes = await executeDriverInvocation({
        driver,
        cmdSpec,
        target,
        jobPaths,
        runNonce,
        idleTimeoutMs,
        wallTimeoutMs: remainingWallMs,
        overallDeadlineMs,
        maxRepeatedToolErrors,
        onEvent,
        phase: "executing",
      });

      const attemptFinishedAt = new Date().toISOString();
      mutateJobForNonce(jobDir, jobPaths.jobPath, runNonce, (cur) => {
        const history = Array.isArray(cur.attemptHistory) ? [...cur.attemptHistory] : [];
        history.push({
          provider: target.provider,
          model: target.model,
          driverId: driver.id,
          attempt: attempt + 1,
          stopReason: execRes.stopReason,
          exitCode: execRes.exitCode,
          sessionId: execRes.sessionId || null,
          startedAt: attemptStartedAt,
          finishedAt: attemptFinishedAt,
        });
        return {
          ...cur,
          attemptHistory: history,
          fallbackTrace,
          updatedAt: attemptFinishedAt,
        };
      });

      const liveSelfHealCount = Number(readJsonSafe(jobPaths.jobPath, null)?.selfHealCount ?? startingSelfHealCount);
      const immediateStop = handleAbortOrStop({
        execRes,
        jobPaths,
        runNonce,
        dispatchAction,
        target,
        driver,
        fallbackTrace,
        selfHealCount: liveSelfHealCount,
      });
      if (immediateStop) return immediateStop;

      const failure = classifyFailureFromExec(execRes);
      if (failure && FALLBACK_ERROR_CLASSES.has(failure.errorClass)) {
        const secDenial = enforceSecurityIntegrityBeforeContinue({
          ctx,
          state,
          dispatchAction,
          jobPaths,
          runNonce,
          target,
          driver,
          sessionId: execRes.sessionId,
          fallbackTrace,
          selfHealCount: liveSelfHealCount,
          storeDirs,
          env,
          contextLabel: "candidate fallback",
        });
        if (secDenial) return secDenial;

        const ttlMs = failure.retryAfterMs || COOLDOWN_TTL_MS[failure.errorClass] || 300_000;
        if (failure.errorClass !== ERROR_CLASSES.MISSING_CLI) {
          try {
            recordProviderCooldown({
              provider: target.provider,
              model: target.model,
              ttlMs,
              reason: failure.errorClass,
              homeDir,
              env,
            });
          } catch {}
        }
        const entry = {
          target,
          driverId: driver.id,
          outcome: "fallback",
          errorClass: failure.errorClass,
          reason: failure.message,
          cooldownTtlMs: ttlMs,
        };
        fallbackTrace.push(entry);
        appendEvent(jobPaths.eventsPath, { kind: "candidate_fallback", ...entry }, onEvent);
        movedToNextCandidate = true;
        break;
      }

      if (failure && failure.errorClass === ERROR_CLASSES.TRANSIENT) {
        const secDenial = enforceSecurityIntegrityBeforeContinue({
          ctx,
          state,
          dispatchAction,
          jobPaths,
          runNonce,
          target,
          driver,
          sessionId: execRes.sessionId,
          fallbackTrace,
          selfHealCount: liveSelfHealCount,
          storeDirs,
          env,
          contextLabel: attempt < maxTransientRetries ? "transient retry" : "candidate fallback",
        });
        if (secDenial) return secDenial;

        if (attempt < maxTransientRetries) {
          const sleepRemain = getRemainingWallMs(overallDeadlineMs);
          if (isWallDeadlineExpired(overallDeadlineMs)) {
            return recordTerminalHandoff({
              jobPaths,
              runNonce,
              dispatchAction,
              reason: "wall_timeout",
              detail: "Cumulative wallTimeoutMs exhausted before transient retry.",
              target,
              driver,
              sessionId: execRes.sessionId,
              fallbackTrace,
              selfHealCount: liveSelfHealCount,
            });
          }
          const actualBackoff =
            overallDeadlineMs > 0 ? Math.min(transientBackoffMs, sleepRemain) : transientBackoffMs;
          appendEvent(
            jobPaths.eventsPath,
            {
              kind: "transient_retry",
              driverId: driver.id,
              provider: target.provider,
              model: target.model,
              attempt: attempt + 1,
              backoffMs: actualBackoff,
              reason: failure.message,
            },
            onEvent
          );
          await sleepAsync(actualBackoff);
          continue;
        }
        const entry = {
          target,
          driverId: driver.id,
          outcome: "fallback",
          errorClass: ERROR_CLASSES.TRANSIENT,
          reason: failure.message,
        };
        fallbackTrace.push(entry);
        appendEvent(jobPaths.eventsPath, { kind: "candidate_fallback", ...entry }, onEvent);
        movedToNextCandidate = true;
        break;
      }

      const finalizeRes = await finalizeAndVerifyOutput({
        ctx,
        state,
        dispatchAction,
        target,
        driver,
        initialExecRes: execRes,
        jobPaths,
        runNonce,
        fallbackTrace,
        maxSelfHeals: cappedMaxSelfHeals,
        idleTimeoutMs,
        overallDeadlineMs,
        maxRepeatedToolErrors,
        storeDirs,
        onEvent,
        callbackCmd,
        homeDir,
        env,
      });

      if (finalizeRes?.__fallbackCandidate === true) {
        movedToNextCandidate = true;
        break;
      }
      return finalizeRes;
    }

    if (movedToNextCandidate) continue;
  }

  return recordTerminalHandoff({
    jobPaths,
    runNonce,
    dispatchAction,
    status: "all_targets_exhausted",
    exitCode: DISPATCH_EXIT_CODES.ALL_TARGETS_EXHAUSTED,
    reason: "all_targets_exhausted",
    detail: `All ${candidates.length} candidate target(s) failed or were unavailable.`,
    fallbackTrace,
    selfHealCount: Number(readJsonSafe(jobPaths.jobPath, null)?.selfHealCount ?? startingSelfHealCount),
  });
}

export async function resumeDispatch(
  repoRoot,
  {
    slug = null,
    actionId = null,
    actionFile = null,
    answer = "",
    dispatchBaseDir = null,
    storeDirs = {},
    providerDriverMap = {},
    allowTestDrivers = false,
    extraDrivers = [],
    idleTimeoutMs = 90_000,
    wallTimeoutMs = 600_000,
    maxRepeatedToolErrors = 4,
    maxSelfHeals = 1,
    maxTransientRetries = 1,
    transientBackoffMs = 300,
    persistSession = true,
    onEvent = null,
    callbackCmd = null,
    homeDir = os.homedir(),
    env = process.env,
  } = {}
) {
  let loaded;
  try {
    loaded = loadActiveDispatchAction(repoRoot, {
      slug,
      actionId,
      actionFile,
      requireActiveState: true,
    });
  } catch (err) {
    if (err?.code === "DISPATCH_ACTION_INVALID") {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: "DISPATCH_ACTION_INVALID",
        error: err.message,
      };
    }
    throw err;
  }

  const { ctx, slug: resolvedSlug, state, dispatchAction } = loaded;
  const testDriversAllowed = allowTestDrivers === true;
  const cappedMaxSelfHeals = clampMaxSelfHeals(maxSelfHeals);
  const overallDeadlineMs = wallTimeoutMs > 0 ? Date.now() + wallTimeoutMs : 0;

  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: ctx.roots.mainRepoRoot,
      cwdRoot: ctx.roots.cwdRoot,
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      dispatchBaseDir,
      knownGitRoots: ctx.roots,
      env,
    });
  } catch (err) {
    if (
      err?.code === "DISPATCH_STORE_INSIDE_REPO" ||
      err?.code === "DISPATCH_STORE_WORKTREE_SCAN_FAILED"
    ) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: err.code,
        error: err.message,
      };
    }
    throw err;
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const runNonce = generateRunNonce();
  const jobPaths = getJobPaths(jobDir, runNonce);

  const existingJob = readJsonSafe(jobPaths.jobPath, null);
  const handoff = readJsonSafe(jobPaths.handoffPath, null);

  // Strictly forbid resuming any job that terminated with gate_denied (security alarm)
  if (existingJob?.status === "gate_denied" || handoff?.reason === "gate_denied") {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.GATE_DENIED,
      errorCode: "RESUME_FORBIDDEN_AFTER_SECURITY_DENIAL",
      status: "gate_denied",
      reason: "gate_denied",
      error: "Cannot resume a dispatch that terminated with gate_denied.",
      handoff,
      handoffPath: fs.existsSync(jobPaths.handoffPath) ? normSlash(jobPaths.handoffPath) : null,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  if (isRunningJobAlive(existingJob)) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "DISPATCH_ALREADY_RUNNING",
      status: existingJob?.status || "running",
      job: existingJob,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  const sessionId = existingJob?.providerSessionId || handoff?.providerSessionId || null;
  const activeTarget = existingJob?.activeTarget || handoff?.activeTarget || dispatchAction.routing.target;
  const driverIdHint = existingJob?.driverId || handoff?.driverId || activeTarget?.options?.driver || null;
  const fallbackTrace = Array.isArray(existingJob?.fallbackTrace) ? [...existingJob.fallbackTrace] : [];
  const carriedSelfHealCount = Math.max(0, Number(existingJob?.selfHealCount ?? handoff?.selfHealCount ?? 0) || 0);

  const registry = createDriverRegistry({
    allowTestDrivers: testDriversAllowed,
    providerDriverMap,
    extraDrivers,
  });
  let driver = null;
  if (activeTarget?.provider) {
    try {
      driver = registry.resolve(activeTarget.provider, driverIdHint);
      validateDriverContract(driver);
      if (driver.isTestOnly === true && !testDriversAllowed) {
        throw createTestDriverForbiddenError(driver.id);
      }
    } catch (err) {
      if (isDriverForbiddenError(err)) throw err;
      driver = null;
    }
  }

  const activeResumeCooldown = activeTarget ? findActiveCooldown(activeTarget, { homeDir, env }) : null;
  if (activeResumeCooldown) {
    const entry = {
      target: activeTarget,
      driverId: driver?.id || driverIdHint || null,
      outcome: "skipped_cooldown",
      phase: "resume",
      errorClass: activeResumeCooldown.reason || ERROR_CLASSES.QUOTA,
      reason: `Active cooldown on '${activeResumeCooldown.key}' until ${new Date(activeResumeCooldown.untilMs).toISOString()}.`,
      untilMs: activeResumeCooldown.untilMs,
    };
    fallbackTrace.push(entry);
    appendEvent(jobPaths.eventsPath, { kind: "candidate_skipped_cooldown", ...entry }, onEvent);
  }

  const canDirectResume = Boolean(
    !activeResumeCooldown &&
      sessionId &&
      driver &&
      driver.supportsResume &&
      isProbeAvailable(driver.probe(env))
  );

  const preResumeSecDenial = enforceSecurityIntegrityBeforeContinue({
    ctx,
    state,
    dispatchAction,
    jobPaths,
    runNonce: existingJob?.runNonce || runNonce,
    target: activeTarget,
    driver,
    sessionId,
    fallbackTrace,
    selfHealCount: carriedSelfHealCount,
    storeDirs,
    env,
    contextLabel: "resume",
  });
  if (preResumeSecDenial) return preResumeSecDenial;

  if (!canDirectResume) {
    const suffix = buildResumeAnswerPrompt(dispatchAction, handoff, answer);
    return runDispatch(repoRoot, {
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      actionFile,
      dispatchBaseDir,
      storeDirs,
      providerDriverMap,
      allowTestDrivers: testDriversAllowed,
      extraDrivers,
      idleTimeoutMs,
      wallTimeoutMs,
      overallDeadlineMs,
      maxRepeatedToolErrors,
      maxSelfHeals: cappedMaxSelfHeals,
      maxTransientRetries,
      transientBackoffMs,
      persistSession,
      onEvent,
      callbackCmd,
      homeDir,
      env,
      extraPromptSuffix: suffix,
      ...(activeResumeCooldown && activeTarget ? { skipTargets: [targetKey(activeTarget)] } : {}),
      initialFallbackTrace: fallbackTrace,
      initialSelfHealCount: carriedSelfHealCount,
    });
  }

  // Acquire running state under lock with new runNonce
  const lockCheck = withStateLock(jobDir, () => {
    const cur = readJsonSafe(jobPaths.jobPath, null);
    if (cur?.status === "gate_denied") {
      return { forbidden: true, existing: cur };
    }
    if (isRunningJobAlive(cur)) {
      return { alreadyRunning: true, existing: cur };
    }
    const now = new Date().toISOString();
    const updated = {
      ...(cur || {
        schemaVersion: "1.0.0",
        actionId: dispatchAction.actionId,
        attemptId: dispatchAction.attemptId,
        slug: resolvedSlug,
        round: dispatchAction.round,
        startedAt: now,
        attemptHistory: [],
        fallbackTrace,
        selfHealCount: carriedSelfHealCount,
        outputPath: dispatchAction.outputContract.outputPath,
        verdictSummary: null,
      }),
      runNonce,
      spawning: false,
      status: "running",
      phase: "resuming",
      pid: process.pid,
      dispatcherPid: process.pid,
      childPid: null,
      cancellerPid: null,
      activeTarget,
      driverId: driver.id,
      providerSessionId: sessionId,
      handoffPath: null,
      lastActivityAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(jobPaths.jobPath, updated);
    return { alreadyRunning: false };
  });

  if (lockCheck.forbidden) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.GATE_DENIED,
      errorCode: "RESUME_FORBIDDEN_AFTER_SECURITY_DENIAL",
      status: "gate_denied",
      reason: "gate_denied",
      error: "Cannot resume a dispatch that terminated with gate_denied.",
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  if (lockCheck.alreadyRunning) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "DISPATCH_ALREADY_RUNNING",
      status: lockCheck.existing?.status || "running",
      job: lockCheck.existing,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  const outputSchema = buildReviewReportOutputSchema(dispatchAction);
  fs.writeFileSync(jobPaths.schemaPath, `${JSON.stringify(outputSchema, null, 2)}\n`, "utf8");
  const followUpPrompt = buildResumeAnswerPrompt(dispatchAction, handoff, answer);
  fs.writeFileSync(jobPaths.promptPath, `${followUpPrompt}\n`, "utf8");

  try {
    fs.rmSync(jobPaths.agentOutputPath, { force: true });
  } catch {}

  appendEvent(
    jobPaths.eventsPath,
    {
      kind: "resume_started",
      driverId: driver.id,
      sessionId,
      hasAnswer: Boolean(String(answer || "").trim()),
    },
    onEvent
  );

  if (isWallDeadlineExpired(overallDeadlineMs)) {
    return recordTerminalHandoff({
      jobPaths,
      runNonce,
      dispatchAction,
      reason: "wall_timeout",
      detail: "Cumulative wallTimeoutMs exhausted before resume execution.",
      target: activeTarget,
      driver,
      sessionId,
      fallbackTrace,
      selfHealCount: Number(readJsonSafe(jobPaths.jobPath, null)?.selfHealCount || 0),
    });
  }

  const remainingWallMs = getRemainingWallMs(overallDeadlineMs);
  const rawResumeCmd = driver.buildResumeCommand({
    target: activeTarget,
    dispatchAction,
    sessionId,
    followUpPrompt,
    outputSchemaPath: jobPaths.schemaPath,
    outputFilePath: jobPaths.agentOutputPath,
    promptFilePath: jobPaths.promptPath,
    workspaceRoot: ctx.roots.cwdRoot,
    wallTimeoutMs: remainingWallMs,
    env,
  });
  const resumeCmd = normalizeCommandSpec(rawResumeCmd, ctx.roots.cwdRoot, env);

  const execRes = await executeDriverInvocation({
    driver,
    cmdSpec: resumeCmd,
    target: activeTarget,
    jobPaths,
    runNonce,
    idleTimeoutMs,
    wallTimeoutMs: remainingWallMs,
    overallDeadlineMs,
    maxRepeatedToolErrors,
    onEvent,
    phase: "resuming",
  });

  if (!execRes.sessionId) execRes.sessionId = sessionId;

  const liveResumeSelfHealCount = Number(
    readJsonSafe(jobPaths.jobPath, null)?.selfHealCount ?? carriedSelfHealCount
  );
  const immediateStop = handleAbortOrStop({
    execRes,
    jobPaths,
    runNonce,
    dispatchAction,
    target: activeTarget,
    driver,
    fallbackTrace,
    selfHealCount: liveResumeSelfHealCount,
  });
  if (immediateStop) return immediateStop;

  const delegateFallbackToRunDispatch = () => {
    let latestSelfHealCount = liveResumeSelfHealCount;
    const transition = withStateLock(jobDir, () => {
      const cur = readJsonSafe(jobPaths.jobPath, null);
      if (!cur || cur.runNonce !== runNonce || cur.status !== "running") {
        return { cancelled: true };
      }
      latestSelfHealCount = Number(cur.selfHealCount ?? liveResumeSelfHealCount);
      const now = new Date().toISOString();
      writeJsonAtomic(jobPaths.jobPath, {
        ...cur,
        spawning: false,
        status: "handoff_required",
        pid: null,
        childPid: null,
        dispatcherPid: null,
        cancellerPid: null,
        fallbackTrace,
        selfHealCount: latestSelfHealCount,
        updatedAt: now,
      });
      return { cancelled: false };
    });
    if (transition.cancelled) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        status: "cancelled",
        reason: "cancelled",
        activeTarget,
        driverId: driver.id,
        providerSessionId: execRes.sessionId || sessionId || null,
        fallbackTrace,
        selfHealCount: latestSelfHealCount,
        jobPath: normSlash(jobPaths.jobPath),
      };
    }
    return runDispatch(repoRoot, {
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      actionFile,
      dispatchBaseDir,
      storeDirs,
      providerDriverMap,
      allowTestDrivers: testDriversAllowed,
      extraDrivers,
      idleTimeoutMs,
      wallTimeoutMs,
      overallDeadlineMs,
      maxRepeatedToolErrors,
      maxSelfHeals: cappedMaxSelfHeals,
      maxTransientRetries,
      transientBackoffMs,
      persistSession,
      onEvent,
      callbackCmd,
      homeDir,
      env,
      extraPromptSuffix: followUpPrompt,
      skipTargets: [targetKey(activeTarget)],
      initialFallbackTrace: fallbackTrace,
      initialSelfHealCount: latestSelfHealCount,
    });
  };

  const failure = classifyFailureFromExec(execRes);
  if (failure && FALLBACK_ERROR_CLASSES.has(failure.errorClass)) {
    const secDenial = enforceSecurityIntegrityBeforeContinue({
      ctx,
      state,
      dispatchAction,
      jobPaths,
      runNonce,
      target: activeTarget,
      driver,
      sessionId: execRes.sessionId,
      fallbackTrace,
      selfHealCount: liveResumeSelfHealCount,
      storeDirs,
      env,
      contextLabel: "resume fallback",
    });
    if (secDenial) return secDenial;

    const ttlMs = failure.retryAfterMs || COOLDOWN_TTL_MS[failure.errorClass] || 300_000;
    if (failure.errorClass !== ERROR_CLASSES.MISSING_CLI) {
      try {
        recordProviderCooldown({
          provider: activeTarget.provider,
          model: activeTarget.model,
          ttlMs,
          reason: failure.errorClass,
          homeDir,
          env,
        });
      } catch {}
    }
    const resumeFallbackEntry = {
      target: activeTarget,
      driverId: driver.id,
      outcome: "fallback",
      phase: "resume",
      errorClass: failure.errorClass,
      reason: failure.message,
      cooldownTtlMs: ttlMs,
    };
    fallbackTrace.push(resumeFallbackEntry);
    appendEvent(jobPaths.eventsPath, { kind: "candidate_fallback", ...resumeFallbackEntry }, onEvent);
    return delegateFallbackToRunDispatch();
  }

  const finalizeRes = await finalizeAndVerifyOutput({
    ctx,
    state,
    dispatchAction,
    target: activeTarget,
    driver,
    initialExecRes: execRes,
    jobPaths,
    runNonce,
    fallbackTrace,
    maxSelfHeals: cappedMaxSelfHeals,
    idleTimeoutMs,
    overallDeadlineMs,
    maxRepeatedToolErrors,
    storeDirs,
    onEvent,
    callbackCmd,
    homeDir,
    env,
  });

  if (finalizeRes?.__fallbackCandidate === true) {
    return delegateFallbackToRunDispatch();
  }
  return finalizeRes;
}

export function getDispatchStatus(
  repoRoot,
  { slug = null, actionId = null, actionFile = null, dispatchBaseDir = null, tailEvents = 20, env = process.env } = {}
) {
  const { ctx, slug: resolvedSlug, dispatchAction } = loadActiveDispatchAction(repoRoot, {
    slug,
    actionId,
    actionFile,
    requireActiveState: false,
  });
  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: ctx.roots.mainRepoRoot,
      cwdRoot: ctx.roots.cwdRoot,
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      dispatchBaseDir,
      knownGitRoots: ctx.roots,
      env,
    });
  } catch (err) {
    if (
      err?.code === "DISPATCH_STORE_INSIDE_REPO" ||
      err?.code === "DISPATCH_STORE_WORKTREE_SCAN_FAILED"
    ) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: err.code,
        error: err.message,
      };
    }
    throw err;
  }
  const jobPaths = getJobPaths(jobDir);

  if (!fs.existsSync(jobPaths.jobPath)) {
    return {
      ok: true,
      exitCode: DISPATCH_EXIT_CODES.OK,
      exists: false,
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      jobPath: normSlash(jobPaths.jobPath),
      job: null,
      recentEvents: [],
      handoff: null,
    };
  }

  let job = readJsonSafe(jobPaths.jobPath, null);
  if (job && (job.status === "running" || job.status === "cancelling") && !isRunningJobAlive(job)) {
    job = mutateJob(jobDir, jobPaths.jobPath, (cur) => {
      if (!cur || (cur.status !== "running" && cur.status !== "cancelling") || isRunningJobAlive(cur)) {
        return cur;
      }
      const now = new Date().toISOString();
      return {
        ...cur,
        spawning: false,
        status: cur.status === "cancelling" ? "cancelled" : "crashed_orphaned",
        phase: cur.status === "cancelling" ? "cancelled" : "crashed_orphaned",
        pid: null,
        childPid: null,
        dispatcherPid: null,
        cancellerPid: null,
        updatedAt: now,
      };
    });
  }

  const recentEvents = readTailEvents(jobPaths.eventsPath, tailEvents);
  const handoff = readJsonSafe(jobPaths.handoffPath, null);

  return {
    ok: true,
    exitCode: DISPATCH_EXIT_CODES.OK,
    exists: true,
    slug: resolvedSlug,
    actionId: dispatchAction.actionId,
    jobPath: normSlash(jobPaths.jobPath),
    job,
    recentEvents,
    handoff,
  };
}

export async function cancelDispatch(
  repoRoot,
  { slug = null, actionId = null, actionFile = null, dispatchBaseDir = null, env = process.env } = {}
) {
  const { ctx, slug: resolvedSlug, dispatchAction } = loadActiveDispatchAction(repoRoot, {
    slug,
    actionId,
    actionFile,
    requireActiveState: false,
  });
  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: ctx.roots.mainRepoRoot,
      cwdRoot: ctx.roots.cwdRoot,
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      dispatchBaseDir,
      knownGitRoots: ctx.roots,
      env,
    });
  } catch (err) {
    if (
      err?.code === "DISPATCH_STORE_INSIDE_REPO" ||
      err?.code === "DISPATCH_STORE_WORKTREE_SCAN_FAILED"
    ) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: err.code,
        error: err.message,
      };
    }
    throw err;
  }
  const jobPaths = getJobPaths(jobDir);

  if (!fs.existsSync(jobPaths.jobPath)) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "JOB_NOT_FOUND",
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  // Phase 1: mark status="cancelling" while KEEPING live PIDs & spawning flag intact to block concurrent claims
  let targetPid = null;
  let cancelledRunNonce = null;
  let wasSpawning = false;
  let refusedGateDenied = null;
  withStateLock(jobDir, () => {
    const cur = readJsonSafe(jobPaths.jobPath, null);
    if (!cur) return null;
    if (cur.status === "gate_denied") {
      refusedGateDenied = cur;
      return cur;
    }
    cancelledRunNonce = cur.runNonce || null;
    wasSpawning = Boolean(cur.spawning);
    if (cur.childPid && cur.childPid !== process.pid && isPidAlive(cur.childPid)) {
      targetPid = cur.childPid;
    } else if (
      cur.pid &&
      cur.pid !== process.pid &&
      cur.pid !== cur.dispatcherPid &&
      isPidAlive(cur.pid)
    ) {
      targetPid = cur.pid;
    }
    const now = new Date().toISOString();
    writeJsonAtomic(jobPaths.jobPath, {
      ...cur,
      status: "cancelling",
      phase: "cancelling",
      cancellerPid: process.pid,
      updatedAt: now,
    });
    return cur;
  });

  if (refusedGateDenied) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.GATE_DENIED,
      errorCode: "JOB_ALREADY_GATE_DENIED",
      status: "gate_denied",
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      job: refusedGateDenied,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  // Phase 2: if a spawn was in flight, wait up to 2s for postSpawn publication, then kill & verify dead
  const spawnWaitDeadline = Date.now() + 2000;
  while (wasSpawning && Date.now() < spawnWaitDeadline) {
    const cur = readJsonSafe(jobPaths.jobPath, null);
    if (!cur || (cancelledRunNonce && cur.runNonce && cur.runNonce !== cancelledRunNonce)) {
      wasSpawning = false;
      break;
    }
    if (!targetPid && cur.childPid && cur.childPid !== process.pid && isPidAlive(cur.childPid)) {
      targetPid = cur.childPid;
    }
    if (!cur.spawning || (cur.dispatcherPid && !isPidAlive(cur.dispatcherPid))) {
      wasSpawning = false;
      break;
    }
    await sleepAsync(25);
  }

  const terminateAndAwait = async (pid) => {
    if (!pid || pid === process.pid) return false;
    await terminateProcessTree(pid);
    const waitDeadline = Date.now() + 2000;
    while (Date.now() < waitDeadline && isPidAlive(pid)) {
      await sleepAsync(25);
    }
    return isPidAlive(pid);
  };

  let stillAlive = false;
  if (targetPid) {
    stillAlive = await terminateAndAwait(targetPid);
  }

  // Re-check once in case a childPid was published right as spawning flipped false
  const postKillJob = readJsonSafe(jobPaths.jobPath, null);
  if (
    postKillJob &&
    (!cancelledRunNonce || !postKillJob.runNonce || postKillJob.runNonce === cancelledRunNonce)
  ) {
    if (
      postKillJob.childPid &&
      postKillJob.childPid !== process.pid &&
      postKillJob.childPid !== targetPid &&
      isPidAlive(postKillJob.childPid)
    ) {
      targetPid = postKillJob.childPid;
      stillAlive = await terminateAndAwait(targetPid);
    }
    if (postKillJob.spawning === true && postKillJob.dispatcherPid && isPidAlive(postKillJob.dispatcherPid)) {
      stillAlive = true;
    }
  }

  // Phase 3: under lock, finalize status="cancelled" & clear PIDs only if target died & not still spawning
  const updatedJob = withStateLock(jobDir, () => {
    const cur = readJsonSafe(jobPaths.jobPath, null);
    if (!cur) return null;
    if (cancelledRunNonce && cur.runNonce && cur.runNonce !== cancelledRunNonce) {
      return cur;
    }
    const now = new Date().toISOString();
    if (stillAlive) {
      const next = {
        ...cur,
        status: "cancelling",
        phase: "cancel_timeout",
        cancellerPid: null,
        updatedAt: now,
      };
      writeJsonAtomic(jobPaths.jobPath, next);
      return next;
    }
    const next = {
      ...cur,
      spawning: false,
      status: "cancelled",
      phase: "cancelled",
      pid: null,
      childPid: null,
      dispatcherPid: null,
      cancellerPid: null,
      updatedAt: now,
    };
    writeJsonAtomic(jobPaths.jobPath, next);
    return next;
  });

  if (stillAlive) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "CANCEL_TIMEOUT",
      status: "cancelling",
      slug: resolvedSlug,
      actionId: dispatchAction.actionId,
      terminatedPid: targetPid,
      job: updatedJob,
      jobPath: normSlash(jobPaths.jobPath),
    };
  }

  appendEvent(jobPaths.eventsPath, { kind: "cancelled", terminatedPid: targetPid });

  return {
    ok: true,
    exitCode: DISPATCH_EXIT_CODES.OK,
    status: "cancelled",
    slug: resolvedSlug,
    actionId: dispatchAction.actionId,
    terminatedPid: targetPid,
    job: updatedJob,
    jobPath: normSlash(jobPaths.jobPath),
  };
}

const __dispatcherDir = path.dirname(fileURLToPath(import.meta.url));
const ASK_WORKER_PATH = path.join(__dispatcherDir, "ask-worker.mjs");

/**
 * Inspect available provider CLI drivers, preset role cards, configured routing tables
 * (primary, named profiles, fallbacks, tierDefaults), and active cooldowns.
 */
export function getDispatchCapabilities(
  repoRoot = process.cwd(),
  {
    providerDriverMap = {},
    extraDrivers = [],
    allowTestDrivers = false,
    homeDir = os.homedir(),
    env = process.env,
    nowMs = Date.now(),
  } = {}
) {
  const roots = resolveGitRoots(repoRoot);
  const workspaceRoot = roots.isGitRepo ? roots.cwdRoot : path.resolve(repoRoot);
  const mainRepoRoot = roots.isGitRepo ? roots.mainRepoRoot : workspaceRoot;

  let projectRoutingPath = null;
  let rolesDirRel = ".agents/roles";
  let repoSlug = path.basename(mainRepoRoot);
  try {
    const ctx = loadProjectContext(workspaceRoot);
    projectRoutingPath = ctx.routingPath;
    rolesDirRel = ctx.profile.rolesDir || rolesDirRel;
    repoSlug = ctx.profile.repoSlug || repoSlug;
  } catch {
    const fallbackRouting = path.join(workspaceRoot, ".agent-wf", "routing.json");
    if (fs.existsSync(fallbackRouting)) projectRoutingPath = fallbackRouting;
  }

  const registry = createDriverRegistry({
    allowTestDrivers: allowTestDrivers === true,
    providerDriverMap,
    extraDrivers,
  });
  const drivers = registry.probeAll(env);

  const userCfgDir = resolveUserConfigDir({ homeDir, env });
  const userModels = readJsonSafe(path.join(userCfgDir, "models.json"), null);
  const projectRouting = projectRoutingPath ? readJsonSafe(projectRoutingPath, null) : null;
  const runtimeQuota = readJsonSafe(path.join(userCfgDir, "runtime-quota.json"), null);

  const activeCooldowns = {};
  for (const [k, cd] of Object.entries(runtimeQuota?.cooldowns || {})) {
    if (Number(cd?.untilMs || 0) > nowMs) {
      activeCooldowns[k] = {
        reason: cd.reason || "cooldown_active",
        remainingSec: Math.max(1, Math.ceil((Number(cd.untilMs) - nowMs) / 1000)),
        untilIso: new Date(Number(cd.untilMs)).toISOString(),
      };
    }
  }

  const roleIds = new Set([
    ...Object.keys(projectRouting?.roles || {}),
    ...Object.keys(userModels?.roles || {}),
    ...Object.keys(userModels?.projectOverrides?.[repoSlug] || {}),
  ]);
  const roleCards = new Map();
  const rolesDirAbs = path.join(workspaceRoot, rolesDirRel);
  if (fs.existsSync(rolesDirAbs)) {
    for (const ent of fs.readdirSync(rolesDirAbs, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      const rel = normRel(path.join(rolesDirRel, ent.name));
      try {
        const loaded = loadRoleSpec(workspaceRoot, rel);
        roleCards.set(loaded.spec.id, loaded);
        roleIds.add(loaded.spec.id);
      } catch {}
    }
  }

  const roles = [];
  for (const roleId of [...roleIds].sort()) {
    const loaded = roleCards.get(roleId) || null;
    const projBlock = projectRouting?.roles?.[roleId] || null;
    const userBlock = userModels?.projectOverrides?.[repoSlug]?.[roleId] || userModels?.roles?.[roleId] || null;
    const profileNames = [
      ...new Set([...Object.keys(projBlock?.profiles || {}), ...Object.keys(userBlock?.profiles || {})]),
    ].sort();
    let resolved = null;
    let resolveError = null;
    try {
      const r = resolveModelRouting({
        roleId,
        roleSpec: loaded?.spec || null,
        repoSlug,
        projectRoutingPath,
        homeDir,
        env,
        nowMs,
      });
      resolved = { target: r.target, fallbackTargets: r.fallbackTargets };
    } catch (err) {
      resolveError = err?.message || String(err);
    }

    const profiles = {};
    for (const pname of profileNames) {
      try {
        const pr = resolveModelRouting({
          roleId,
          roleSpec: loaded?.spec || null,
          repoSlug,
          projectRoutingPath,
          routingProfile: pname,
          homeDir,
          env,
          nowMs,
        });
        profiles[pname] = {
          description: userBlock?.profiles?.[pname]?.description || projBlock?.profiles?.[pname]?.description || "",
          target: pr.target,
        };
      } catch (err) {
        profiles[pname] = { error: err?.message || String(err) };
      }
    }

    roles.push({
      id: roleId,
      name: loaded?.spec?.name || roleId,
      description: loaded?.spec?.description || "",
      defaultIsolation: loaded?.spec?.isolation?.mode || "read-only",
      tierHint: loaded?.spec?.modelPreferences?.tierHint || null,
      defaultEffort: loaded?.spec?.modelPreferences?.defaultEffort || null,
      hasRoleCard: Boolean(loaded),
      resolved,
      ...(resolveError ? { resolveError } : {}),
      profiles,
    });
  }

  const tierDefaults = {
    ...(projectRouting?.tierDefaults || {}),
    ...(userModels?.tierDefaults || {}),
  };

  return {
    ok: true,
    exitCode: DISPATCH_EXIT_CODES.OK,
    workspaceRoot: normSlash(workspaceRoot),
    repoSlug,
    drivers,
    roles,
    tierDefaults,
    activeCooldowns,
  };
}

/** Default watchdogs for a synchronous call (the caller blocks on it). */
export const STANDALONE_CALL_DEFAULTS = Object.freeze({ idleTimeoutMs: 90_000, wallTimeoutMs: 600_000 });

/**
 * Default watchdogs for a detached async job. Flagship models at high reasoning effort routinely
 * run 20-50 minutes, so async jobs get a 90-minute wall clock and a 20-minute idle window.
 */
export const STANDALONE_JOB_DEFAULTS = Object.freeze({ idleTimeoutMs: 1_200_000, wallTimeoutMs: 5_400_000 });

const STANDALONE_FALLBACK_MODES = new Set(["auto", "none"]);

function normalizeExtraDirs(extraDirs, baseDir) {
  if (extraDirs === null || extraDirs === undefined) return { ok: true, dirs: [] };
  const list = Array.isArray(extraDirs) ? extraDirs : [extraDirs];
  const dirs = [];
  for (const raw of list) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      return { ok: false, error: "extraDirs entries must be non-empty directory paths." };
    }
    const abs = path.resolve(baseDir, raw.trim());
    let stat = null;
    try {
      stat = fs.statSync(abs);
    } catch {}
    if (!stat || !stat.isDirectory()) {
      return { ok: false, error: `extraDirs entry is not an existing directory: ${abs}` };
    }
    if (!dirs.includes(abs)) dirs.push(abs);
  }
  return { ok: true, dirs };
}

/**
 * General-purpose standalone cross-model call entrypoint.
 * Lets any Agent invoke any configured provider/model (with optional preset role, named profile,
 * abstract tier, custom systemPrompt, or explicit provider:model target) using the same 3-tier
 * routing, multi-provider drivers, cooldown/fallback loop, watchdogs, and external dispatch store.
 *
 * Fallback rules:
 *   - fallback "auto" (default): advance to the next routed target on failure, except that a
 *     shared-write attempt which already ran and then failed is terminal (it may have edited files,
 *     and another model must not continue on top of a half-done change). Provider refusals
 *     (missing CLI, auth, quota, rate limit, unknown model) still advance in every mode.
 *   - fallback "none": only the resolved primary target is tried.
 *   - A truncated answer (output limit hit) is always terminal: ok=false, errorCode
 *     OUTPUT_TRUNCATED, with the partial outputText kept so the caller can ask for a continuation.
 *
 * reviewReceipt=false keeps a read-only call (planning, brainstorming) from stamping a
 * cross-review receipt, so it can never count as a review of the current diff.
 */
export async function runStandaloneAsk(
  repoRoot = process.cwd(),
  {
    prompt = null,
    promptFile = null,
    systemPrompt = null,
    useRolePrompt = false,
    roleId = "reviewer",
    tier = null,
    targetOverride = null,
    effortOverride = null,
    routingProfile = null,
    isolationMode = "read-only",
    askIdOverride = null,
    dispatchBaseDir = null,
    providerDriverMap = {},
    extraDrivers = [],
    allowTestDrivers = false,
    idleTimeoutMs = STANDALONE_CALL_DEFAULTS.idleTimeoutMs,
    wallTimeoutMs = STANDALONE_CALL_DEFAULTS.wallTimeoutMs,
    maxRepeatedToolErrors = 4,
    extraDirs = [],
    fallback = "auto",
    reviewReceipt = true,
    redactSecrets = [],
    allowedMcpTools = [],
    mcpEnvVars = {},
    abortSignal = null,
    onEvent = null,
    homeDir = os.homedir(),
    env = process.env,
  } = {}
) {
  const fallbackMode = typeof fallback === "string" && fallback.trim() ? fallback.trim() : "auto";
  if (!STANDALONE_FALLBACK_MODES.has(fallbackMode)) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "INVALID_OPTION",
      error: `fallback must be "auto" or "none" (got "${fallbackMode}").`,
    };
  }
  const extraDirsRes = normalizeExtraDirs(extraDirs, repoRoot);
  if (!extraDirsRes.ok) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "EXTRA_DIR_INVALID",
      error: extraDirsRes.error,
    };
  }
  const extraDirList = extraDirsRes.dirs;

  let effectivePrompt = typeof prompt === "string" ? prompt.trim() : "";
  if (!effectivePrompt && promptFile) {
    const pAbs = path.resolve(repoRoot, promptFile);
    if (!fs.existsSync(pAbs)) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: "PROMPT_FILE_NOT_FOUND",
        error: `Prompt file not found: ${pAbs}`,
      };
    }
    effectivePrompt = fs.readFileSync(pAbs, "utf8").trim();
  }
  if (!effectivePrompt) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "MISSING_PROMPT",
      error: "Standalone call requires non-empty --prompt <text> or --prompt-file <path>.",
    };
  }

  const roots = resolveGitRoots(repoRoot);
  const workspaceRoot = roots.isGitRepo ? roots.cwdRoot : path.resolve(repoRoot);
  const mainRepoRoot = roots.isGitRepo ? roots.mainRepoRoot : workspaceRoot;

  let projectRoutingPath = null;
  let repoSlug = path.basename(mainRepoRoot);
  let roleLoaded = null;
  try {
    const ctx = loadProjectContext(workspaceRoot);
    projectRoutingPath = ctx.routingPath;
    repoSlug = ctx.profile.repoSlug || repoSlug;
    const roleRel = normRel(path.join(ctx.profile.rolesDir, `${roleId}.md`));
    if (fs.existsSync(path.join(workspaceRoot, roleRel))) {
      roleLoaded = loadRoleSpec(workspaceRoot, roleRel);
    }
  } catch {
    const fallbackRouting = path.join(workspaceRoot, ".agent-wf", "routing.json");
    if (fs.existsSync(fallbackRouting)) projectRoutingPath = fallbackRouting;
  }

  const normalizedTier = typeof tier === "string" && tier.trim().length > 0 ? tier.trim() : null;
  const effectiveRoleId = normalizedTier && !targetOverride && roleId === "reviewer" ? "__tier__" : roleId;
  const effectiveRoleSpec = normalizedTier
    ? {
        ...(roleLoaded?.spec || {}),
        modelPreferences: {
          ...(roleLoaded?.spec?.modelPreferences || {}),
          tierHint: normalizedTier,
        },
      }
    : roleLoaded?.spec || null;

  const promptParts = [];
  if (useRolePrompt === true && roleLoaded?.body) {
    promptParts.push(roleLoaded.body.trim());
  }
  if (typeof systemPrompt === "string" && systemPrompt.trim().length > 0) {
    promptParts.push(systemPrompt.trim());
  }
  promptParts.push(effectivePrompt);
  const fullPrompt = promptParts.join("\n\n---\n\n");

  let routing;
  try {
    routing = resolveModelRouting({
      roleId: effectiveRoleId,
      roleSpec: effectiveRoleSpec,
      repoSlug,
      projectRoutingPath,
      perRunTarget: targetOverride,
      perRunEffort: effortOverride,
      routingProfile,
      homeDir,
      env,
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: err?.code || "MODEL_ROUTE_UNRESOLVED",
      error: err?.message || String(err),
    };
  }

  const askId =
    typeof askIdOverride === "string" && askIdOverride.trim().length > 0
      ? askIdOverride.trim()
      : `ask_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: mainRepoRoot,
      slug: "standalone",
      actionId: askId,
      dispatchBaseDir,
      cwdRoot: workspaceRoot,
      knownGitRoots: roots,
      env,
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: err?.code || "DISPATCH_STORE_INSIDE_REPO",
      error: err?.message || String(err),
    };
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const runNonce = generateRunNonce();
  const jobPaths = getJobPaths(jobDir, runNonce);

  const syntheticAction = {
    schemaVersion: "1.0.0",
    actionId: askId,
    slug: "standalone",
    role: { id: roleId },
    isolation: { mode: isolationMode === "shared-write" ? "shared-write" : "read-only" },
    workspace: { rootPath: normSlash(workspaceRoot) },
  };

  const registry = createDriverRegistry({
    allowTestDrivers: allowTestDrivers === true,
    providerDriverMap,
    extraDrivers,
  });

  const candidates =
    fallbackMode === "none" ? [routing.target] : [routing.target, ...(routing.fallbackTargets || [])];
  const startedAtMs = Date.now();
  const overallDeadlineMs =
    startedAtMs + Math.max(5_000, Number(wallTimeoutMs) || STANDALONE_CALL_DEFAULTS.wallTimeoutMs);
  const attempts = [];
  const isSharedWrite = syntheticAction.isolation.mode === "shared-write";

  const secretList = Array.isArray(redactSecrets)
    ? redactSecrets.filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length)
    : [];

  // Terminal failure that deliberately does not advance to another target.
  const failTerminal = ({ errorCode, error, stopReason, outputText = null, truncation = null, fallbackSkipped = null }) => {
    const durationMs = Math.max(1, Date.now() - startedAtMs);
    const nowIso = new Date().toISOString();
    const safeError = secretList.length > 0 ? redactSecretText(error, secretList) : error;
    const safeOutputText =
      outputText && secretList.length > 0 ? redactSecretText(outputText, secretList) : outputText;
    const payload = {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode,
      error: safeError,
      askId,
      jobId: askId,
      status: "failed",
      stopReason,
      ...(safeOutputText ? { outputText: safeOutputText } : {}),
      ...(truncation ? { truncation } : {}),
      ...(fallbackSkipped ? { fallbackSkipped } : {}),
      durationMs,
      attempts,
    };
    writeJsonAtomic(jobPaths.jobPath, {
      schemaVersion: "1.0.0",
      mode: "standalone-ask",
      roleId,
      tier: normalizedTier,
      isolationMode: syntheticAction.isolation.mode,
      ...payload,
      finishedAt: nowIso,
      updatedAt: nowIso,
    });
    return { ...payload, jobDir: normSlash(jobDir) };
  };

  // Capture workspace diff snapshot BEFORE invoking reviewer so concurrent edits during review cannot inherit this receipt
  let preExecDiffHash = null;
  if (syntheticAction.isolation.mode === "read-only" && reviewReceipt !== false) {
    try {
      const { config: guardCfg } = loadGuardWorkflowConfig("cross-review", {
        repoRoot: workspaceRoot,
        homeDir,
        env,
      });
      const preSnap = computeWorkspaceDiffSnapshot(workspaceRoot, {
        ignoreGlobs: guardCfg?.trigger?.ignoreGlobs || [],
        criticalGlobs: guardCfg?.trigger?.adaptiveEffort?.criticalGlobs || [],
        smallMaxLines: guardCfg?.trigger?.adaptiveEffort?.smallMaxLines ?? 40,
        mediumMaxLines: guardCfg?.trigger?.adaptiveEffort?.mediumMaxLines ?? 200,
      });
      preExecDiffHash = preSnap?.diffHash || null;
    } catch {}
  }

  writeJsonAtomic(jobPaths.jobPath, {
    schemaVersion: "1.0.0",
    mode: "standalone-ask",
    askId,
    jobId: askId,
    roleId,
    tier: normalizedTier,
    isolationMode: syntheticAction.isolation.mode,
    fallback: fallbackMode,
    ...(extraDirList.length > 0 ? { extraDirs: extraDirList.map(normSlash) } : {}),
    status: "running",
    runNonce,
    dispatcherPid: process.pid,
    workerPid: process.pid,
    childPid: null,
    startedAt: new Date(startedAtMs).toISOString(),
    updatedAt: new Date(startedAtMs).toISOString(),
  });

  let persistedPrompt = fullPrompt;
  for (const secret of secretList) {
    persistedPrompt = persistedPrompt.split(secret).join("[REDACTED]");
  }
  fs.writeFileSync(jobPaths.promptPath, persistedPrompt, "utf8");

  for (let idx = 0; idx < candidates.length; idx++) {
    if (isJobCancellingOrCancelled(jobPaths.jobPath, runNonce)) {
      const durationMs = Math.max(1, Date.now() - startedAtMs);
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: "CANCELLED",
        askId,
        jobId: askId,
        status: "cancelled",
        durationMs,
        attempts,
        jobDir: normSlash(jobDir),
      };
    }

    const target = candidates[idx];
    const tKey = targetKey(target);
    const activeCd = findActiveCooldown(target, { homeDir, env });
    if (activeCd) {
      attempts.push({ target: tKey, skipped: true, reason: activeCd.reason || "cooldown_active" });
      continue;
    }

    let driver;
    try {
      driver = registry.resolve(target.provider, target.driver || null);
      validateDriverContract(driver);
      if (allowTestDrivers !== true && driver.isTestOnly === true) {
        throw createTestDriverForbiddenError(driver.id);
      }
    } catch (err) {
      if (isDriverForbiddenError(err)) {
        return {
          ok: false,
          exitCode: DISPATCH_EXIT_CODES.ERROR,
          errorCode: err.code || "TEST_DRIVER_FORBIDDEN",
          error: err.message,
          askId,
          jobId: askId,
          jobDir: normSlash(jobDir),
        };
      }
      attempts.push({ target: tKey, errorClass: ERROR_CLASSES.DRIVER_NOT_FOUND, error: err?.message || String(err) });
      continue;
    }

    if (extraDirList.length > 0 && driver.supportsExtraDirs !== true) {
      attempts.push({
        target: tKey,
        driver: driver.id,
        errorClass: ERROR_CLASSES.UNSUPPORTED_OPTION,
        error: `Driver '${driver.id}' cannot grant access to extraDirs.`,
      });
      continue;
    }

    const probeRes = driver.probe(env);
    if (!isProbeAvailable(probeRes)) {
      attempts.push({
        target: tKey,
        driver: driver.id,
        errorClass: probeRes?.errorClass || ERROR_CLASSES.MISSING_CLI,
        error: probeRes?.reason || "Driver CLI unavailable",
      });
      continue;
    }

    const remainingWall = getRemainingWallMs(overallDeadlineMs);
    if (remainingWall <= 0) {
      attempts.push({ target: tKey, driver: driver.id, errorClass: ERROR_CLASSES.WALL_TIMEOUT, error: "Wall timeout expired" });
      break;
    }

    const attemptOutputPath = path.join(jobDir, `output-${idx + 1}.txt`);
    try {
      fs.rmSync(attemptOutputPath, { force: true });
    } catch {}

    const effectiveOutputFilePath = secretList.length > 0 ? null : attemptOutputPath;
    const rawCmd = driver.buildCommand({
      target,
      dispatchAction: syntheticAction,
      promptText: fullPrompt,
      outputSchemaPath: null,
      outputFilePath: effectiveOutputFilePath,
      promptFilePath: secretList.length > 0 ? null : jobPaths.promptPath,
      promptViaStdin: secretList.length > 0,
      workspaceRoot,
      persistSession: false,
      wallTimeoutMs: remainingWall,
      extraDirs: extraDirList,
      allowedMcpTools: Array.isArray(allowedMcpTools) ? allowedMcpTools : [],
      mcpEnvVars: mcpEnvVars && typeof mcpEnvVars === "object" ? mcpEnvVars : {},
      env,
    });
    const cmdSpec = normalizeCommandSpec(rawCmd, workspaceRoot, env);

    const execRes = await executeDriverInvocation({
      driver,
      cmdSpec,
      target,
      jobPaths,
      runNonce,
      idleTimeoutMs,
      wallTimeoutMs: remainingWall,
      overallDeadlineMs,
      maxRepeatedToolErrors,
      onEvent,
      phase: "standalone_ask",
      redactSecrets: secretList,
      abortSignal,
    });

    if (secretList.length > 0 && fs.existsSync(attemptOutputPath)) {
      try {
        const rawOut = fs.readFileSync(attemptOutputPath, "utf8");
        const redactedOut = redactSecretText(rawOut, secretList);
        if (redactedOut !== rawOut) {
          fs.writeFileSync(attemptOutputPath, redactedOut, "utf8");
        }
      } catch {}
    }

    if (
      execRes.stopReason === "cancelled" ||
      abortSignal?.aborted ||
      isJobCancellingOrCancelled(jobPaths.jobPath, runNonce)
    ) {
      const durationMs = Math.max(1, Date.now() - startedAtMs);
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: "CANCELLED",
        askId,
        jobId: askId,
        status: "cancelled",
        durationMs,
        attempts,
        jobDir: normSlash(jobDir),
      };
    }

    if (execRes.stopReason === "completed") {
      const rawOutputText = resolveFinalAnswerText({
        outputFilePath: effectiveOutputFilePath,
        events: execRes.allEvents,
        lastFinalOutput: execRes.lastFinalOutput,
        streamState: execRes.streamState,
        rawStdout: secretList.length > 0 ? redactSecretText(execRes.rawStdout, secretList) : execRes.rawStdout,
        rawStderr: secretList.length > 0 ? redactSecretText(execRes.rawStderr, secretList) : execRes.rawStderr,
        extractFinalOutput: (opts) => driver.extractFinalOutput(opts),
      });
      const outputText =
        rawOutputText && secretList.length > 0
          ? redactSecretText(rawOutputText, secretList)
          : rawOutputText;

      // A clean exit without any answer text is a failed attempt (e.g. the model gave up after a
      // denied tool call): never report it as success, and let the next candidate target try
      // (unless a shared-write attempt already ran: it may have left edits behind).
      if (!outputText) {
        attempts.push({
          target: tKey,
          driver: driver.id,
          ok: false,
          stopReason: "empty_output",
          errorClass: ERROR_CLASSES.EMPTY_OUTPUT,
          error: `Driver '${driver.id}' exited cleanly but returned no final answer text.`,
        });
        if (isSharedWrite) {
          return failTerminal({
            errorCode: "EMPTY_OUTPUT",
            error: `Driver '${driver.id}' exited cleanly but returned no final answer text.`,
            stopReason: "empty_output",
            fallbackSkipped: "shared-write attempt already ran; review the workspace before retrying",
          });
        }
        continue;
      }

      // An answer cut off by the output limit is not a success, and switching to another model
      // would silently replace a partial answer: report it with the partial text kept.
      const truncation = detectTruncatedAnswer({
        text: outputText,
        stopReason: execRes.lastFinalOutput?.stopReason ?? null,
      });
      if (truncation.truncated) {
        attempts.push({
          target: tKey,
          driver: driver.id,
          ok: false,
          stopReason: "output_truncated",
          errorClass: ERROR_CLASSES.OUTPUT_TRUNCATED,
          error: `Final answer was cut off (${truncation.evidence}).`,
        });
        return failTerminal({
          errorCode: "OUTPUT_TRUNCATED",
          error: `The final answer from '${tKey}' was cut off before it finished (${truncation.evidence}). outputText holds the partial answer; ask the same target to continue from where it stopped, or have it write long output to files.`,
          stopReason: "output_truncated",
          outputText,
          truncation: { evidence: truncation.evidence, target: tKey, driver: driver.id },
        });
      }

      // Caller-facing parsedOutput only accepts JSON that is the answer itself; the receipt keeps the
      // lenient extraction so a FAIL verdict object anywhere in a review still blocks.
      const parsedOutput = extractAnswerJsonObject(outputText);
      const durationMs = Math.max(1, Date.now() - startedAtMs);
      attempts.push({ target: tKey, driver: driver.id, ok: true, exitCode: 0 });

      let guardReceipt = null;
      if (syntheticAction.isolation.mode === "read-only" && reviewReceipt !== false && outputText.trim().length > 0) {
        try {
          guardReceipt = recordCrossReviewReceipt(workspaceRoot, {
            target,
            driver: driver.id,
            roleId,
            isolationMode: syntheticAction.isolation.mode,
            outputText,
            parsedOutput: extractJsonFromText(outputText),
            jobId: askId,
            expectedDiffHash: preExecDiffHash,
            dispatchBaseDir,
            homeDir,
            env,
          });
        } catch {}
      }

      const finalPayload = {
        schemaVersion: "1.0.0",
        mode: "standalone-ask",
        askId,
        jobId: askId,
        roleId,
        tier: normalizedTier,
        isolationMode: syntheticAction.isolation.mode,
        status: "completed",
        ok: true,
        exitCode: DISPATCH_EXIT_CODES.OK,
        target,
        driver: driver.id,
        outputText,
        ...(parsedOutput && typeof parsedOutput === "object" ? { parsedOutput } : {}),
        ...(guardReceipt ? { guardReceipt } : {}),
        durationMs,
        attempts,
        finishedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(jobPaths.jobPath, finalPayload);

      return {
        ok: true,
        exitCode: DISPATCH_EXIT_CODES.OK,
        askId,
        jobId: askId,
        status: "completed",
        target,
        driver: driver.id,
        outputText,
        ...(parsedOutput && typeof parsedOutput === "object" ? { parsedOutput } : {}),
        ...(guardReceipt ? { guardReceipt } : {}),
        durationMs,
        attempts,
        jobDir: normSlash(jobDir),
      };
    }

    const classified = classifyFailureFromExec(execRes);
    const errClass = classified?.errorClass || ERROR_CLASSES.EXEC_FAILED;
    const rawErrMsg = boundErrorText(
      classified?.message || `Driver '${driver.id}' stopped with reason '${execRes.stopReason}'`
    );
    const errMsg = secretList.length > 0 ? redactSecretText(rawErrMsg, secretList) : rawErrMsg;
    attempts.push({
      target: tKey,
      driver: driver.id,
      ok: false,
      stopReason: execRes.stopReason,
      errorClass: errClass,
      error: errMsg,
    });

    if (FALLBACK_ERROR_CLASSES.has(errClass)) {
      const ttl = COOLDOWN_TTL_MS[errClass] || 300_000;
      try {
        recordProviderCooldown({
          provider: target.provider,
          model: target.model,
          ttlMs: ttl,
          reason: errClass,
          homeDir,
          env,
        });
      } catch {}
      continue;
    }

    // A shared-write attempt that started working and then failed (watchdog, crash, tool loop)
    // may have edited files; never let another model continue on top of a half-done change.
    if (isSharedWrite) {
      return failTerminal({
        errorCode: "ATTEMPT_FAILED",
        error: `Shared-write attempt on '${tKey}' failed (${execRes.stopReason}): ${errMsg}`,
        stopReason: execRes.stopReason,
        fallbackSkipped: "shared-write attempt already ran; review the workspace before retrying",
      });
    }

    if (idx + 1 < candidates.length && !isWallDeadlineExpired(overallDeadlineMs)) {
      continue;
    }
    break;
  }

  const durationMs = Math.max(1, Date.now() - startedAtMs);
  writeJsonAtomic(jobPaths.jobPath, {
    schemaVersion: "1.0.0",
    mode: "standalone-ask",
    askId,
    jobId: askId,
    roleId,
    tier: normalizedTier,
    status: "exhausted",
    ok: false,
    exitCode: DISPATCH_EXIT_CODES.ALL_TARGETS_EXHAUSTED,
    errorCode: "ALL_TARGETS_EXHAUSTED",
    error: `All ${candidates.length} candidate model target(s) failed or were unavailable.`,
    durationMs,
    attempts,
    finishedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  return {
    ok: false,
    exitCode: DISPATCH_EXIT_CODES.ALL_TARGETS_EXHAUSTED,
    errorCode: "ALL_TARGETS_EXHAUSTED",
    error: `All ${candidates.length} candidate model target(s) failed or were unavailable for standalone call.`,
    askId,
    jobId: askId,
    status: "exhausted",
    durationMs,
    attempts,
    jobDir: normSlash(jobDir),
  };
}

export function submitStandaloneAsk(repoRoot = process.cwd(), opts = {}) {
  const effectivePrompt = typeof opts.prompt === "string" ? opts.prompt.trim() : "";
  if (!effectivePrompt && !opts.promptFile) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "MISSING_PROMPT",
      error: "dispatch_submit requires non-empty prompt or promptFile.",
    };
  }
  const fallbackMode = typeof opts.fallback === "string" && opts.fallback.trim() ? opts.fallback.trim() : "auto";
  if (!STANDALONE_FALLBACK_MODES.has(fallbackMode)) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "INVALID_OPTION",
      error: `fallback must be "auto" or "none" (got "${fallbackMode}").`,
    };
  }
  const extraDirsRes = normalizeExtraDirs(opts.extraDirs, repoRoot);
  if (!extraDirsRes.ok) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "EXTRA_DIR_INVALID",
      error: extraDirsRes.error,
    };
  }
  const roots = resolveGitRoots(repoRoot);
  const workspaceRoot = roots.isGitRepo ? roots.cwdRoot : path.resolve(repoRoot);
  const mainRepoRoot = roots.isGitRepo ? roots.mainRepoRoot : workspaceRoot;
  const env = opts.env || process.env;

  const jobId = `ask_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: mainRepoRoot,
      slug: "standalone",
      actionId: jobId,
      dispatchBaseDir: opts.dispatchBaseDir || null,
      cwdRoot: workspaceRoot,
      knownGitRoots: roots,
      env,
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: err?.code || "DISPATCH_STORE_INSIDE_REPO",
      error: err?.message || String(err),
    };
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const jobPath = path.join(jobDir, "job.json");
  const reqPath = path.join(jobDir, "req.json");
  const now = new Date().toISOString();

  writeJsonAtomic(jobPath, {
    schemaVersion: "1.0.0",
    mode: "standalone-ask",
    askId: jobId,
    jobId,
    roleId: opts.roleId || "reviewer",
    tier: opts.tier || null,
    status: "queued",
    workerPid: null,
    childPid: null,
    submittedAt: now,
    updatedAt: now,
  });

  writeJsonAtomic(reqPath, {
    jobId,
    repoRoot: workspaceRoot,
    jobPath,
    opts: {
      prompt: opts.prompt || null,
      promptFile: opts.promptFile || null,
      systemPrompt: opts.systemPrompt || null,
      useRolePrompt: Boolean(opts.useRolePrompt),
      roleId: opts.roleId || "reviewer",
      tier: opts.tier || null,
      targetOverride: opts.targetOverride || null,
      effortOverride: opts.effortOverride || null,
      routingProfile: opts.routingProfile || null,
      isolationMode: opts.isolationMode === "shared-write" ? "shared-write" : "read-only",
      askIdOverride: jobId,
      dispatchBaseDir: opts.dispatchBaseDir || null,
      providerDriverMap: opts.providerDriverMap || {},
      allowTestDrivers: opts.allowTestDrivers === true,
      idleTimeoutMs: opts.idleTimeoutMs ?? STANDALONE_JOB_DEFAULTS.idleTimeoutMs,
      wallTimeoutMs: opts.wallTimeoutMs ?? STANDALONE_JOB_DEFAULTS.wallTimeoutMs,
      maxRepeatedToolErrors: opts.maxRepeatedToolErrors ?? 4,
      extraDirs: extraDirsRes.dirs,
      fallback: fallbackMode,
      reviewReceipt: opts.reviewReceipt !== false,
      homeDir: opts.homeDir || os.homedir(),
    },
  });

  const child = spawn(process.execPath, [ASK_WORKER_PATH, reqPath], {
    cwd: os.tmpdir(),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...env },
  });
  child.unref();

  withStateLock(jobDir, () => {
    const cur = readJsonSafe(jobPath, null);
    if (cur && !cur.workerPid) {
      cur.workerPid = child.pid;
      cur.updatedAt = new Date().toISOString();
      writeJsonAtomic(jobPath, cur);
    }
  });

  return {
    ok: true,
    exitCode: DISPATCH_EXIT_CODES.OK,
    jobId,
    askId: jobId,
    status: "queued",
    workerPid: child.pid,
    jobDir: normSlash(jobDir),
    submittedAt: now,
  };
}

export function getStandaloneJobStatus(
  repoRoot = process.cwd(),
  { jobId, dispatchBaseDir = null, tailEvents = 20, env = process.env } = {}
) {
  if (!jobId || typeof jobId !== "string") {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "JOB_NOT_FOUND",
      error: "jobId is required.",
    };
  }
  const roots = resolveGitRoots(repoRoot);
  const workspaceRoot = roots.isGitRepo ? roots.cwdRoot : path.resolve(repoRoot);
  const mainRepoRoot = roots.isGitRepo ? roots.mainRepoRoot : workspaceRoot;
  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: mainRepoRoot,
      slug: "standalone",
      actionId: jobId,
      dispatchBaseDir,
      cwdRoot: workspaceRoot,
      knownGitRoots: roots,
      env,
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: err?.code || "DISPATCH_STORE_INSIDE_REPO",
      error: err?.message || String(err),
    };
  }
  const jobPath = path.join(jobDir, "job.json");
  const eventsPath = path.join(jobDir, "events.ndjson");

  if (!fs.existsSync(jobPath)) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "JOB_NOT_FOUND",
      error: `Standalone dispatch job '${jobId}' not found.`,
    };
  }

  const job = withStateLock(jobDir, () => {
    const cur = readJsonSafe(jobPath, null);
    if (!cur) return null;
    if ((cur.status === "queued" || cur.status === "running") && cur.workerPid && !isPidAlive(cur.workerPid)) {
      cur.status = "failed";
      cur.ok = false;
      cur.errorCode = cur.errorCode || "WORKER_EXITED";
      cur.error = cur.error || `Worker PID ${cur.workerPid} exited before writing terminal result.`;
      cur.finishedAt = cur.finishedAt || new Date().toISOString();
      cur.updatedAt = cur.finishedAt;
      writeJsonAtomic(jobPath, cur);
    }
    return cur;
  });

  return {
    ok: true,
    exitCode: DISPATCH_EXIT_CODES.OK,
    jobId,
    jobDir: normSlash(jobDir),
    job,
    recentEvents: readTailEvents(eventsPath, tailEvents),
  };
}

export async function cancelStandaloneJob(
  repoRoot = process.cwd(),
  { jobId, dispatchBaseDir = null, env = process.env } = {}
) {
  if (!jobId || typeof jobId !== "string") {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "JOB_NOT_FOUND",
      error: "jobId is required.",
    };
  }
  const roots = resolveGitRoots(repoRoot);
  const workspaceRoot = roots.isGitRepo ? roots.cwdRoot : path.resolve(repoRoot);
  const mainRepoRoot = roots.isGitRepo ? roots.mainRepoRoot : workspaceRoot;
  let jobDir;
  try {
    jobDir = resolveDispatchStoreDir({
      repoRoot: mainRepoRoot,
      slug: "standalone",
      actionId: jobId,
      dispatchBaseDir,
      cwdRoot: workspaceRoot,
      knownGitRoots: roots,
      env,
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: err?.code || "DISPATCH_STORE_INSIDE_REPO",
      error: err?.message || String(err),
    };
  }
  const jobPath = path.join(jobDir, "job.json");

  if (!fs.existsSync(jobPath)) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "JOB_NOT_FOUND",
      error: `Standalone dispatch job '${jobId}' not found.`,
    };
  }

  let pidsToKill = [];
  withStateLock(jobDir, () => {
    const cur = readJsonSafe(jobPath, null);
    if (!cur) return;
    if (cur.childPid && isPidAlive(cur.childPid)) pidsToKill.push(cur.childPid);
    if (cur.workerPid && isPidAlive(cur.workerPid)) pidsToKill.push(cur.workerPid);
    cur.status = "cancelling";
    cur.cancellerPid = process.pid;
    cur.updatedAt = new Date().toISOString();
    writeJsonAtomic(jobPath, cur);
  });

  pidsToKill = [...new Set(pidsToKill)];
  for (const pid of pidsToKill) {
    try {
      await terminateProcessTree(pid);
    } catch {}
  }

  const now = new Date().toISOString();
  const updated = withStateLock(jobDir, () => {
    const cur = readJsonSafe(jobPath, {}) || {};
    cur.status = "cancelled";
    cur.ok = false;
    cur.errorCode = "CANCELLED";
    cur.childPid = null;
    cur.workerPid = null;
    cur.cancellerPid = null;
    cur.finishedAt = cur.finishedAt || now;
    cur.updatedAt = now;
    writeJsonAtomic(jobPath, cur);
    return cur;
  });

  return {
    ok: true,
    exitCode: DISPATCH_EXIT_CODES.OK,
    jobId,
    status: "cancelled",
    terminatedPids: pidsToKill,
    job: updated,
    jobDir: normSlash(jobDir),
  };
}
