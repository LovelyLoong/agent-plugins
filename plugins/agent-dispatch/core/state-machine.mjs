/**
 * Fixed Code-Enumerated Transition Table & Atomic Outbox State Machine (CONTRACTS.md Section 2).
 *
 * Legal states:
 *   implementing -> dispatch_pending -> awaiting_review
 *     -> verified | changes_requested | blocked
 *     -> phase_end_pending -> ready
 *
 * Mandatory invariants enforced here:
 *   1. All state mutations happen inside withStateLock + atomic temp-rename.
 *   2. Outbox intent (actionId, attemptId, resumeToken, challenges, resolvedTarget, promptDigest)
 *      is persisted BEFORE yielding DispatchAction to any HostAdapter.
 *   3. Opening a new round ALWAYS clears reviewedCodeHash, reviewedSpecHash, lastVerdict.
 *   4. Policy Admission (decision/policyValid) is separated from Review Outcome (PASS|FAIL|BLOCKED*);
 *      policy violations reject in-place without burning round budget.
 *   5. Review reports MUST provide round or attemptId (MISSING_ROUND_OR_ATTEMPT if omitted).
 *   6. Zero repo mutations in read-only gates; zero engine/model/harness strings in Core.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDocSyncAdapter } from "../adapters/docsync/index.mjs";
import { validateByName } from "../schemas/schema-validator.mjs";
import { cleanupOrphanTempFiles, readJsonSafe, withStateLock, writeJsonAtomic } from "./fs-lock.mjs";
import {
  buildGateVerdict,
  evaluateReceiptForCheck,
  evaluateVerificationMatrix,
  loadRoleSpec,
  parseChecklistItems,
} from "./gate.mjs";
import { resolveModelRouting } from "./model-router.mjs";
import { findReceiptAcrossStores, listVerifiedReceiptsAcrossStores } from "./receipt-store.mjs";
import {
  evaluateWorkflowPolicy,
  listWorkflowDefinitions,
  loadWorkflowDefinition,
} from "./workflows.mjs";
import {
  buildCodeHashPolicy,
  buildWorktreeHashPolicy,
  canonicalJson,
  computeWorkspaceHash,
  listChangedFiles,
  normRel,
  normSlash,
  resolveGitRoots,
  sha256Digest,
} from "./workspace-hash.mjs";

export const WORKFLOW_STATES = Object.freeze({
  IMPLEMENTING: "implementing",
  DISPATCH_PENDING: "dispatch_pending",
  AWAITING_REVIEW: "awaiting_review",
  VERIFIED: "verified",
  CHANGES_REQUESTED: "changes_requested",
  BLOCKED: "blocked",
  PHASE_END_PENDING: "phase_end_pending",
  READY: "ready",
});

export const LEGAL_TRANSITIONS = Object.freeze({
  implementing: new Set(["dispatch_pending", "phase_end_pending", "ready"]),
  dispatch_pending: new Set(["awaiting_review", "dispatch_pending"]),
  awaiting_review: new Set(["awaiting_review", "verified", "changes_requested", "blocked"]),
  changes_requested: new Set(["dispatch_pending"]),
  blocked: new Set(["dispatch_pending"]),
  verified: new Set(["phase_end_pending", "ready", "dispatch_pending"]),
  phase_end_pending: new Set(["phase_end_pending", "ready", "dispatch_pending"]),
  ready: new Set(["dispatch_pending"]),
});

function sanitizeSlug(raw) {
  const s = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .slice(0, 96);
  if (!s) throw new Error("[INVALID_STATE_TRANSITION] Task slug must be non-empty.");
  return s;
}

function renderTemplate(str, vars) {
  return String(str || "").replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k) =>
    vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : `{{${k}}}`
  );
}

export function loadProjectContext(repoRoot) {
  const roots = resolveGitRoots(repoRoot);
  if (!roots.isGitRepo) {
    throw new Error(`[WORKSPACE_HEALTH_VIOLATION] Not inside a Git repository: ${repoRoot}`);
  }
  const profilePath = path.join(roots.cwdRoot, ".agent-wf", "profile.json");
  const rawProfile = readJsonSafe(profilePath, {}) || {};
  const profile = {
    schemaVersion: rawProfile.schemaVersion || "1.0.0",
    profileId: rawProfile.profileId || "generic-profile",
    repoSlug: rawProfile.repoSlug || path.basename(roots.mainRepoRoot),
    workspaceDir: normRel(rawProfile.workspaceDir || ".agents/workspace"),
    rolesDir: normRel(rawProfile.rolesDir || ".agents/roles"),
    workflowsDir: normRel(rawProfile.workflowsDir || ".agent-wf/workflows"),
    defaultWorkflow:
      typeof rawProfile.defaultWorkflow === "string" && rawProfile.defaultWorkflow.trim().length > 0
        ? rawProfile.defaultWorkflow.trim()
        : null,
    verificationMatrixPath: normRel(rawProfile.verificationMatrixPath || ".agent-wf/verification-matrix.json"),
    routingPath: normRel(rawProfile.routingPath || ".agent-wf/routing.json"),
    docSyncAdapter: rawProfile.docSyncAdapter || "noop",
    docSyncConfigPath: normRel(rawProfile.docSyncConfigPath || ".agent-wf/docsync-config.json"),
    trustedStores: Array.isArray(rawProfile.trustedStores) && rawProfile.trustedStores.length > 0
      ? rawProfile.trustedStores
      : ["attest-run"],
    hashPolicy: {
      scratchPrefixes: Array.isArray(rawProfile.hashPolicy?.scratchPrefixes)
        ? rawProfile.hashPolicy.scratchPrefixes
        : [`${normRel(rawProfile.workspaceDir || ".agents/workspace")}/`],
      sideEffectIgnorePaths: Array.isArray(rawProfile.hashPolicy?.sideEffectIgnorePaths)
        ? rawProfile.hashPolicy.sideEffectIgnorePaths
        : [],
      crlfTolerantPaths: Array.isArray(rawProfile.hashPolicy?.crlfTolerantPaths)
        ? rawProfile.hashPolicy.crlfTolerantPaths
        : [],
    },
    specPlaceholderPatterns: Array.isArray(rawProfile.specPlaceholderPatterns)
      ? rawProfile.specPlaceholderPatterns
      : ["TODO_FILL_GOAL"],
  };

  const matrixAbs = path.join(roots.cwdRoot, profile.verificationMatrixPath);
  const matrix = readJsonSafe(matrixAbs, null);
  if (!matrix) {
    throw new Error(`[SCHEMA_VALIDATION_FAILED] Missing verification matrix at ${profile.verificationMatrixPath}`);
  }
  const matrixVal = validateByName("verification-matrix", matrix);
  if (!matrixVal.valid) {
    throw new Error(
      `[SCHEMA_VALIDATION_FAILED] verification-matrix.json invalid: ${JSON.stringify(matrixVal.errors)}`
    );
  }

  const docSyncConfig = readJsonSafe(path.join(roots.cwdRoot, profile.docSyncConfigPath), {}) || {};
  const docSyncAdapter = createDocSyncAdapter(profile.docSyncAdapter);
  const docScopeGlobs = docSyncAdapter.docScopeGlobs(docSyncConfig);
  const codeHashPolicy = buildCodeHashPolicy({ profile, docScopeGlobs });
  const matrixDigest = sha256Digest(Buffer.from(canonicalJson(matrix), "utf8"));
  const policyDigest = sha256Digest(Buffer.from(canonicalJson({ profile, matrix }), "utf8"));

  return {
    roots,
    profile,
    matrix,
    matrixDigest,
    policyDigest,
    docSyncConfig,
    docSyncAdapter,
    docScopeGlobs,
    codeHashPolicy,
    routingPath: path.join(roots.cwdRoot, profile.routingPath),
  };
}

function getWorkspacePaths(ctx, slug) {
  const baseDir = path.join(ctx.roots.cwdRoot, ctx.profile.workspaceDir);
  const taskDir = path.join(baseDir, slug);
  return {
    baseDir,
    taskDir,
    currentPtrPath: path.join(baseDir, "current.json"),
    statePath: path.join(taskDir, "state.json"),
    specPath: path.join(taskDir, "spec.md"),
    specRelPath: normRel(path.join(ctx.profile.workspaceDir, slug, "spec.md")),
    stateRelPath: normRel(path.join(ctx.profile.workspaceDir, slug, "state.json")),
  };
}

function resolveSlug(ctx, explicitSlug) {
  if (explicitSlug) return sanitizeSlug(explicitSlug);
  const ptr = readJsonSafe(path.join(ctx.roots.cwdRoot, ctx.profile.workspaceDir, "current.json"), null);
  if (ptr?.activeSlug) return sanitizeSlug(ptr.activeSlug);
  throw new Error("[INVALID_STATE_TRANSITION] No active task slug. Run 'init <slug>' or pass '--slug <slug>'.");
}

function findActiveConcurrentReview(ctx, currentSlug, maxAgeMinutes = 45) {
  const baseDir = path.join(ctx.roots.cwdRoot, ctx.profile.workspaceDir);
  if (!fs.existsSync(baseDir)) return null;
  const now = Date.now();
  const maxAgeMs = maxAgeMinutes * 60 * 1000;
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name === currentSlug) continue;
    const st = readJsonSafe(path.join(baseDir, ent.name, "state.json"), null);
    if (!st) continue;
    if (st.status !== WORKFLOW_STATES.AWAITING_REVIEW && st.status !== WORKFLOW_STATES.DISPATCH_PENDING) {
      continue;
    }
    const updatedMs = Date.parse(st.updatedAt || st.createdAt || "") || 0;
    if (now - updatedMs <= maxAgeMs) {
      return { slug: st.slug || ent.name, round: st.reviewRound || 1, updatedAt: st.updatedAt };
    }
  }
  return null;
}

function buildSpecTemplate(slug, levelId) {
  return `# Task Plan & Acceptance Checklist: ${slug}

## 1. Goal & Scope
- **Goal**: TODO_FILL_GOAL
- **Non-goals**: List out-of-scope items
- **Verification Level**: \`${levelId}\`

## 2. Design Notes
- Document verified repository facts and implementation approach.

## 3. Acceptance Checklist (C1..Cn)
- [ ] C1: Implementation meets requirements with zero unintended side effects
- [ ] C2: Deterministic verification receipts pass against current snapshot
`;
}

export function listWorkflows(repoRoot, { includeInactive = false } = {}) {
  const ctx = loadProjectContext(repoRoot);
  const workflows = listWorkflowDefinitions(ctx.roots.cwdRoot, ctx.profile.workflowsDir, { includeInactive });
  return {
    ok: true,
    workflowsDir: ctx.profile.workflowsDir,
    defaultWorkflow: ctx.profile.defaultWorkflow,
    count: workflows.length,
    workflows,
  };
}

export function initTask(
  repoRoot,
  { slug: rawSlug, workflowId = null, level = null, routingProfile = null, force = false } = {}
) {
  const ctx = loadProjectContext(repoRoot);
  const slug = sanitizeSlug(rawSlug);
  const paths = getWorkspacePaths(ctx, slug);
  fs.mkdirSync(paths.taskDir, { recursive: true });

  const explicitWorkflowId = workflowId && String(workflowId).trim().length > 0 ? String(workflowId).trim() : null;
  const workflowDef = explicitWorkflowId
    ? loadWorkflowDefinition(ctx.roots.cwdRoot, ctx.profile.workflowsDir, explicitWorkflowId, { required: true })
    : ctx.profile.defaultWorkflow
    ? loadWorkflowDefinition(ctx.roots.cwdRoot, ctx.profile.workflowsDir, ctx.profile.defaultWorkflow, {
        required: false,
      })
    : null;

  const effectiveLevel = level || workflowDef?.defaultLevel || null;
  const effectiveProfile =
    routingProfile && String(routingProfile).trim().length > 0
      ? String(routingProfile).trim()
      : workflowDef?.defaultProfile || null;

  return withStateLock(paths.taskDir, () => {
    cleanupOrphanTempFiles(paths.statePath);
    const defaultLevel = effectiveLevel || ctx.matrix.levels[0].id;
    if (!fs.existsSync(paths.specPath) || force) {
      let specBody = buildSpecTemplate(slug, defaultLevel);
      if (workflowDef?.specTemplatePath) {
        const tplAbs = path.join(ctx.roots.cwdRoot, workflowDef.specTemplatePath);
        if (fs.existsSync(tplAbs)) {
          specBody = renderTemplate(fs.readFileSync(tplAbs, "utf8"), {
            slug,
            level: defaultLevel,
            workflowId: workflowDef.id,
          });
        }
      }
      fs.writeFileSync(paths.specPath, specBody, "utf8");
    }

    const now = new Date().toISOString();
    const state = {
      schemaVersion: "1.0.0",
      slug,
      profileId: ctx.profile.profileId,
      workflowId: workflowDef?.id || null,
      workspaceRoot: ctx.roots.cwdRoot,
      baseHeadCommit: ctx.roots.headCommit,
      requestedLevel: effectiveLevel,
      routingProfile: effectiveProfile,
      status: WORKFLOW_STATES.IMPLEMENTING,
      reviewRound: 0,
      completedRounds: 0,
      consecutiveFails: 0,
      activeAttempt: null,
      outbox: {},
      reviewedCodeHash: null,
      reviewedSpecHash: null,
      lastVerdict: null,
      lastReviewAt: null,
      docSyncDecision: null,
      history: [{ event: "init", to: WORKFLOW_STATES.IMPLEMENTING, at: now }],
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(paths.statePath, state);
    writeJsonAtomic(paths.currentPtrPath, { activeSlug: slug, updatedAt: now });

    const concurrent = findActiveConcurrentReview(ctx, slug);
    return {
      ok: true,
      slug,
      status: state.status,
      specPath: paths.specRelPath,
      statePath: paths.stateRelPath,
      ...(state.workflowId ? { workflowId: state.workflowId } : {}),
      ...(workflowDef?.guidePath ? { workflowGuidePath: workflowDef.guidePath } : {}),
      ...(state.routingProfile ? { routingProfile: state.routingProfile } : {}),
      ...(concurrent ? { concurrentReviewWarning: concurrent } : {}),
    };
  });
}

function makeChallengeId(slug, attemptId, checkId, codeHash, defDigest) {
  const raw = `${slug}|${attemptId}|${checkId}|${codeHash}|${defDigest}`;
  return `chg_${crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16)}`;
}

function assembleInlineBrief({ roleLoaded, slug, round, attemptId, actionId, specPath, checklist, changedFiles, requiredChecks, guards, codeHashPolicy, outputPath, postActionGateCommand, budgetBytes }) {
  const lines = [
    roleLoaded.body,
    "",
    `---`,
    `Task: ${slug} | Round: ${round} | Attempt: ${attemptId} | Action: ${actionId}`,
    `Spec: ${specPath} (checklist: ${checklist.map((c) => c.id).join(", ")})`,
    `Guards: codeHash=${guards.preDispatchCodeHash} worktreeHash=${guards.preDispatchWorktreeHash} codeHashPolicyDigest=${guards.codeHashPolicyDigest}`,
    `CodeHashPolicy: ${JSON.stringify(codeHashPolicy || { ignorePaths: [], crlfTolerantPaths: [] })}`,
    `Changed files (${changedFiles.length}): ${changedFiles.slice(0, 30).map((f) => `${f.status} ${f.path}`).join(", ")}`,
    `Required checks (${requiredChecks.length}): ${requiredChecks.map((c) => `${c.checkId} [challenge=${c.challengeId}, runner=${c.runnerHint}]`).join("; ") || "none"}`,
    `Write report to: ${outputPath}`,
    `Verify with: ${postActionGateCommand}`,
  ];
  let text = renderTemplate(lines.join("\n"), {
    slug,
    round,
    attemptId,
    actionId,
    specPath,
    outputPath,
    postActionGateCommand,
  });
  const buf = Buffer.from(text, "utf8");
  if (buf.length > budgetBytes) {
    text = buf.subarray(0, Math.max(256, budgetBytes - 32)).toString("utf8") + "\n...[truncated]";
  }
  return text;
}

export function planDispatch(
  repoRoot,
  {
    slug: explicitSlug = null,
    roleId = null,
    level = null,
    escalatedChecks = [],
    targetOverride = null,
    effortOverride = null,
    profileOverride = null,
    userContinue = false,
    forceConcurrent = false,
    replayPending = false,
    hostAdapter = null,
    homeDir = os.homedir(),
    env = process.env,
    nowMs = Date.now(),
  } = {}
) {
  const ctx = loadProjectContext(repoRoot);
  const slug = resolveSlug(ctx, explicitSlug);
  const paths = getWorkspacePaths(ctx, slug);

  return withStateLock(paths.taskDir, () => {
    cleanupOrphanTempFiles(paths.statePath);
    const state = readJsonSafe(paths.statePath, null);
    if (!state) {
      throw new Error(`[INVALID_STATE_TRANSITION] Task state not found at ${paths.stateRelPath}. Run 'init' first.`);
    }

    const workflowDef = state.workflowId
      ? loadWorkflowDefinition(ctx.roots.cwdRoot, ctx.profile.workflowsDir, state.workflowId, { required: false })
      : null;
    const effectiveRoleId = roleId || workflowDef?.defaultRole || "reviewer";
    const mergedEscalatedChecks = [
      ...new Set([...(workflowDef?.requiredChecks || []), ...(escalatedChecks || [])]),
    ];

    const codeSnap = computeWorkspaceHash(ctx.roots.cwdRoot, ctx.codeHashPolicy);
    const changedFiles = listChangedFiles(ctx.roots.cwdRoot, {
      ignorePaths: ctx.codeHashPolicy.ignorePaths,
    });
    const matrixEval = evaluateVerificationMatrix(ctx.matrix, changedFiles, {
      requestedLevel: level || state.requestedLevel || null,
      escalatedChecks: mergedEscalatedChecks,
    });

    const baseSubject = {
      slug,
      round: Number(state.reviewRound || 0),
      workspaceRoot: ctx.roots.cwdRoot,
      codeHash: codeSnap.hash,
    };
    const basePolicyContext = {
      profileId: ctx.profile.profileId,
      policyDigest: ctx.policyDigest,
      verificationFloorLevel: matrixEval.floorLevel,
      effectiveLevel: matrixEval.effectiveLevel,
      requiredChecks: matrixEval.leafChecks.map((c) => c.checkId),
      verifiedChecks: [],
      missingChecks: matrixEval.leafChecks.map((c) => c.checkId),
      docSyncAdapterId: ctx.docSyncAdapter.id,
    };

    // Idempotent replay of an unconfirmed dispatch_pending outbox action (NEVER increments round)
    if (state.status === WORKFLOW_STATES.DISPATCH_PENDING && replayPending && state.activeAttempt?.actionId) {
      const existingAction = state.outbox?.[state.activeAttempt.actionId]?.dispatchAction;
      if (existingAction) {
        const formatted = hostAdapter
          ? { ...existingAction, hostAdapterPayload: hostAdapter.formatDispatch(existingAction) }
          : existingAction;
        const gateVerdict = buildGateVerdict({
          gate: "prepare-dispatch",
          subject: { ...baseSubject, attemptId: existingAction.attemptId, stepId: existingAction.stepId, round: existingAction.round },
          policyContext: basePolicyContext,
          violations: [],
          warnings: [{ code: "OUTBOX_REPLAY", ruleId: "outbox.idempotent-replay", layer: "core", message: `Replayed pending outbox action '${existingAction.actionId}' without incrementing round.` }],
          nextAction: { kind: "dispatch", hint: "Dispatch pending outbox action via HostAdapter." },
        });
        return { ok: true, replayed: true, status: state.status, dispatchAction: formatted, gateVerdict };
      }
    }

    const violations = [...matrixEval.violations];
    const warnings = [];

    if (!LEGAL_TRANSITIONS[state.status]?.has(WORKFLOW_STATES.DISPATCH_PENDING)) {
      violations.push({
        code: "INVALID_STATE_TRANSITION",
        severity: "blocking",
        ruleId: "fsm.plan-dispatch.state",
        layer: "core",
        message: `Cannot run plan-dispatch while task '${slug}' is in state '${state.status}'.`,
      });
    }

    const concurrent = findActiveConcurrentReview(ctx, slug);
    if (concurrent && !forceConcurrent) {
      violations.push({
        code: "CONCURRENT_REVIEW_CONFLICT",
        severity: "blocking",
        ruleId: "fsm.concurrent-checkout",
        layer: "core",
        message: `Another task '${concurrent.slug}' (round ${concurrent.round}) is active in this checkout.`,
        details: concurrent,
      });
    }

    let specText = "";
    let specHash = null;
    let checklist = [];
    if (!fs.existsSync(paths.specPath)) {
      violations.push({
        code: "MISSING_SPEC",
        severity: "blocking",
        ruleId: "spec.exists",
        layer: "core",
        message: `Missing spec.md at ${paths.specRelPath}.`,
      });
    } else {
      specText = fs.readFileSync(paths.specPath, "utf8");
      specHash = sha256Digest(Buffer.from(specText, "utf8"));
      for (const pat of ctx.profile.specPlaceholderPatterns || []) {
        if (pat && specText.includes(pat)) {
          violations.push({
            code: "UNMODIFIED_SPEC_TEMPLATE",
            severity: "blocking",
            ruleId: "spec.placeholder",
            layer: "core",
            message: `spec.md still contains unmodified placeholder '${pat}'.`,
          });
          break;
        }
      }
      checklist = parseChecklistItems(specText);
      if (checklist.length === 0) {
        violations.push({
          code: "EMPTY_CHECKLIST",
          severity: "blocking",
          ruleId: "spec.checklist-non-empty",
          layer: "core",
          message: "spec.md must declare at least one '- [ ] C1: ...' checklist item.",
        });
      }
    }

    let roleLoaded = null;
    try {
      const roleRel = normRel(path.join(ctx.profile.rolesDir, `${effectiveRoleId}.md`));
      roleLoaded = loadRoleSpec(ctx.roots.cwdRoot, roleRel);
    } catch (err) {
      violations.push({
        code: "SCHEMA_VALIDATION_FAILED",
        severity: "fatal",
        ruleId: "role.load",
        layer: "project-profile",
        message: err.message,
      });
    }

    const maxAutoRounds = Number(roleLoaded?.spec?.policy?.maxAutoRounds ?? 2);
    const completedRounds = Number(state.completedRounds ?? state.reviewRound ?? 0);
    if (completedRounds >= maxAutoRounds && !userContinue) {
      violations.push({
        code: "REVIEW_ROUND_LIMIT",
        severity: "blocking",
        ruleId: "fsm.circuit-breaker",
        layer: "core",
        message: `Task '${slug}' already completed ${completedRounds} automatic review round(s) (limit=${maxAutoRounds}). Escalate to user and pass --user-continue after approval.`,
        details: { completedRounds, maxAutoRounds },
      });
    }

    let routing = null;
    if (roleLoaded && violations.length === 0) {
      try {
        routing = resolveModelRouting({
          roleId: roleLoaded.spec.id,
          roleSpec: roleLoaded.spec,
          repoSlug: ctx.profile.repoSlug,
          projectRoutingPath: ctx.routingPath,
          perRunTarget: targetOverride,
          perRunEffort: effortOverride,
          routingProfile: profileOverride || state.routingProfile || null,
          homeDir,
          env,
          nowMs,
        });
        if (routing.skippedCandidates.length > 0) {
          warnings.push({
            code: "MODEL_FALLBACK_USED",
            ruleId: "router.quota-fallback",
            layer: "core",
            message: `Skipped ${routing.skippedCandidates.length} unavailable/cooldown model candidate(s).`,
            details: { skipped: routing.skippedCandidates },
          });
        }
      } catch (err) {
        violations.push({
          code: err.code === "MODEL_ROUTE_UNRESOLVED" ? "MODEL_ROUTE_UNRESOLVED" : "CUSTOM_POLICY_VIOLATION",
          severity: "blocking",
          ruleId: "router.resolve",
          layer: "core",
          message: err.message,
        });
      }
    }

    if (violations.length > 0) {
      const denyVerdict = buildGateVerdict({
        gate: "prepare-dispatch",
        subject: { ...baseSubject, ...(specHash ? { specHash } : {}) },
        policyContext: basePolicyContext,
        violations,
        warnings,
        nextAction: {
          kind: violations.some((v) => v.code === "REVIEW_ROUND_LIMIT") ? "escalate-to-user" : "reject-in-place",
          hint: violations[0].message,
        },
      });
      return { ok: false, status: state.status, dispatchAction: null, gateVerdict: denyVerdict };
    }

    const nextRound = completedRounds + 1;
    const actionId = `act_${crypto.randomBytes(6).toString("hex")}`;
    const attemptId = `att_${crypto.randomBytes(6).toString("hex")}`;
    const stepId = `${roleLoaded.spec.id}.round-${nextRound}`;
    const resumeToken = `res_${crypto.randomBytes(12).toString("hex")}`;
    const issuedAt = new Date(nowMs).toISOString();

    const tplVars = { slug, round: nextRound, attemptId, actionId, resumeToken };
    const resolvedAllowedWrites = (roleLoaded.spec.isolation.allowedWritePaths || []).map((p) =>
      normRel(renderTemplate(p, tplVars))
    );
    const internalStateIgnores = [
      paths.stateRelPath,
      normRel(path.join(ctx.profile.workspaceDir, "current.json")),
      normRel(path.join(ctx.profile.workspaceDir, slug, "m.lk/")),
    ];
    const worktreeHashPolicy = buildWorktreeHashPolicy({
      profile: ctx.profile,
      allowedWritePaths: [...resolvedAllowedWrites, ...internalStateIgnores],
    });
    const worktreeSnap = computeWorkspaceHash(ctx.roots.cwdRoot, worktreeHashPolicy);

    const outputPath = normRel(renderTemplate(roleLoaded.spec.outputContract.outputPathTemplate, tplVars));
    const postActionGateCommand = renderTemplate(
      roleLoaded.spec.outputContract.postActionGateCommand ||
        `node tools/agent-wf/core/cli.mjs verify-output --slug ${slug} --token ${resumeToken}`,
      tplVars
    );

    const challenges = {};
    const requiredChecks = matrixEval.leafChecks.map((lc) => {
      const challengeId = makeChallengeId(slug, attemptId, lc.checkId, codeSnap.hash, lc.checkDefinitionDigest);
      challenges[lc.checkId] = {
        challengeId,
        checkDefinitionDigest: lc.checkDefinitionDigest,
      };
      const cmdSummary =
        lc.recipe.kind === "cli-recipe"
          ? `node tools/agent-wf/core/attest-run.mjs --recipe ${lc.checkId} --challenge ${challengeId}`
          : `${lc.recipe.runnerHint || lc.recipe.allowedToolIds[0]} operation=${lc.recipe.operation} challenge=${challengeId}`;
      return {
        checkId: lc.checkId,
        challengeId,
        checkDefinitionDigest: lc.checkDefinitionDigest,
        level: lc.level,
        source: lc.source,
        runnerHint: lc.recipe.runnerHint || lc.recipe.allowedToolIds[0],
        commandSummary: cmdSummary,
      };
    });

    const maxFiles = Number(roleLoaded.spec.contextBudget.maxChangedFilesListed ?? 200);
    const listedChanged = changedFiles.slice(0, maxFiles).map((f) => ({ status: f.status, path: f.path }));
    const guards = {
      preDispatchCodeHash: codeSnap.hash,
      preDispatchWorktreeHash: worktreeSnap.hash,
      codeHashPolicyDigest: codeSnap.hashPolicyDigest,
      ...(specHash ? { preDispatchSpecHash: specHash } : {}),
    };

    const budgetBytes = Number(roleLoaded.spec.contextBudget.maxInlineBytes ?? 32768);
    const inlineBrief = assembleInlineBrief({
      roleLoaded,
      slug,
      round: nextRound,
      attemptId,
      actionId,
      specPath: paths.specRelPath,
      checklist,
      changedFiles: listedChanged,
      requiredChecks,
      guards,
      codeHashPolicy: codeSnap.policy,
      outputPath,
      postActionGateCommand,
      budgetBytes,
    });
    const promptDigest = sha256Digest(Buffer.from(inlineBrief, "utf8"));

    // STALE-PASS PREVENTION: unconditionally clear prior PASS stamps when opening a new round
    state.status = WORKFLOW_STATES.DISPATCH_PENDING;
    state.reviewRound = nextRound;
    state.requestedLevel = matrixEval.effectiveLevel;
    state.reviewedCodeHash = null;
    state.reviewedSpecHash = null;
    state.lastVerdict = null;
    state.activeAttempt = {
      actionId,
      attemptId,
      stepId,
      round: nextRound,
      resumeToken,
      roleId: roleLoaded.spec.id,
      roleRevision: roleLoaded.spec.revision,
      roleSpecPath: roleLoaded.specPath,
      roleSpecHash: roleLoaded.specHash,
      isolation: roleLoaded.spec.isolation,
      allowedWritePaths: resolvedAllowedWrites,
      outputPath,
      effectiveLevel: matrixEval.effectiveLevel,
      verificationFloorLevel: matrixEval.floorLevel,
      requiredTopChecks: matrixEval.topLevelChecks,
      requiredLeafChecks: matrixEval.leafChecks.map((c) => c.checkId),
      challenges,
      preDispatchCodeHash: codeSnap.hash,
      preDispatchWorktreeHash: worktreeSnap.hash,
      codeHashPolicyDigest: codeSnap.hashPolicyDigest,
      worktreeHashPolicyDigest: worktreeSnap.hashPolicyDigest,
      preDispatchSpecHash: specHash,
      matrixDigest: ctx.matrixDigest,
      policyDigest: ctx.policyDigest,
      checklistIds: checklist.map((c) => c.id),
      resolvedTarget: routing.target,
      promptDigest,
      issuedAt,
    };
    state.updatedAt = issuedAt;
    state.history.push({ event: "plan-dispatch", to: state.status, round: nextRound, actionId, attemptId, at: issuedAt });

    const checkpointStateHash = sha256Digest(Buffer.from(canonicalJson(state), "utf8"));

    const dispatchAction = {
      schemaVersion: "1.0.0",
      actionType: "dispatch",
      actionId,
      attemptId,
      slug,
      stepId,
      round: nextRound,
      outboxState: "dispatch_pending",
      maxAutoRounds,
      issuedAt,
      policyDigest: ctx.policyDigest,
      role: {
        id: roleLoaded.spec.id,
        revision: roleLoaded.spec.revision,
        specPath: roleLoaded.specPath,
        specHash: roleLoaded.specHash,
      },
      routing: {
        target: routing.target,
        fallbackTargets: routing.fallbackTargets,
        resolutionTrace: routing.resolutionTrace,
      },
      isolation: {
        mode: roleLoaded.spec.isolation.mode,
        workspaceRoot: ctx.roots.cwdRoot,
        allowedWritePaths: resolvedAllowedWrites,
        ...(roleLoaded.spec.isolation.mode === "isolated-worktree"
          ? {
              worktreePolicy: {
                sourceRoot: ctx.roots.cwdRoot,
                seedUncommitted: true,
                handoff: roleLoaded.spec.isolation.worktreeHandoff || "patch-export",
              },
            }
          : {}),
        guards,
      },
      contextSlice: {
        budgetBytes,
        actualBytes: Buffer.byteLength(inlineBrief, "utf8"),
        baseCommit: codeSnap.headCommit,
        specPath: paths.specRelPath,
        checklistIds: checklist.map((c) => c.id),
        changedFiles: listedChanged,
        changedFilesTruncated: changedFiles.length > maxFiles,
        requiredChecks,
        artifactRefs: [{ kind: "spec", path: paths.specRelPath, sha256: specHash }],
        inlineBrief,
        promptDigest,
      },
      outputContract: {
        outputPath,
        outputSchemaRef: roleLoaded.spec.outputContract.schemaRef,
        postActionGateCommand,
      },
      resumeToken,
      checkpointRef: {
        checkpointId: `chk_${attemptId.slice(4)}`,
        path: paths.stateRelPath,
        stateHash: checkpointStateHash,
      },
      ...(hostAdapter ? { hostAdapterPayload: hostAdapter.formatDispatch({
        schemaVersion: "1.0.0",
        actionType: "dispatch",
        actionId,
        attemptId,
        slug,
        stepId,
        round: nextRound,
        outboxState: "dispatch_pending",
        role: { id: roleLoaded.spec.id },
        routing: { target: routing.target, fallbackTargets: routing.fallbackTargets },
        isolation: {
          mode: roleLoaded.spec.isolation.mode,
          worktreePolicy: { handoff: roleLoaded.spec.isolation.worktreeHandoff || "patch-export" },
        },
        contextSlice: { inlineBrief },
        outputContract: { outputPath, postActionGateCommand },
        resumeToken,
      }) } : {}),
      extensions: {
        codeHashPolicy: codeSnap.policy,
      },
    };

    const daVal = validateByName("dispatch-action", dispatchAction);
    if (!daVal.valid) {
      throw new Error(
        `[SCHEMA_VALIDATION_FAILED] Emitted DispatchAction invalid: ${JSON.stringify(daVal.errors)}`
      );
    }

    // Persist atomic outbox entry BEFORE yielding to HostAdapter
    state.outbox = state.outbox || {};
    state.outbox[actionId] = {
      actionId,
      attemptId,
      round: nextRound,
      status: "dispatch_pending",
      resolvedTarget: routing.target,
      promptDigest,
      dispatchAction,
      createdAt: issuedAt,
    };
    writeJsonAtomic(paths.statePath, state);

    const gateVerdict = buildGateVerdict({
      gate: "prepare-dispatch",
      subject: {
        slug,
        attemptId,
        stepId,
        round: nextRound,
        workspaceRoot: ctx.roots.cwdRoot,
        codeHash: codeSnap.hash,
        worktreeHash: worktreeSnap.hash,
        specHash,
      },
      policyContext: basePolicyContext,
      violations: [],
      warnings,
      nextAction: {
        kind: "dispatch",
        hint: `Dispatch action '${actionId}' via host adapter and confirm with confirm-dispatch.`,
        command: `node tools/agent-wf/core/cli.mjs confirm-dispatch --slug ${slug} --action ${actionId}`,
      },
    });

    return { ok: true, replayed: false, status: state.status, dispatchAction, gateVerdict };
  });
}

export function confirmDispatch(repoRoot, { slug: explicitSlug = null, actionId, externalRef = null } = {}) {
  if (!actionId || typeof actionId !== "string" || actionId.trim().length === 0) {
    const err = new Error("[INVALID_STATE_TRANSITION] confirm-dispatch requires explicit --action <actionId>.");
    err.code = "INVALID_STATE_TRANSITION";
    throw err;
  }
  const ctx = loadProjectContext(repoRoot);
  const slug = resolveSlug(ctx, explicitSlug);
  const paths = getWorkspacePaths(ctx, slug);

  return withStateLock(paths.taskDir, () => {
    const state = readJsonSafe(paths.statePath, null);
    if (!state || !state.activeAttempt) {
      throw new Error(`[INVALID_STATE_TRANSITION] No active dispatch attempt for '${slug}'.`);
    }
    if (state.activeAttempt.actionId !== actionId) {
      const err = new Error(
        `[STALE_RESUME_TOKEN] Expected active actionId '${state.activeAttempt.actionId}', got '${actionId}'.`
      );
      err.code = "STALE_RESUME_TOKEN";
      throw err;
    }

    const now = new Date().toISOString();
    const outEntry = state.outbox?.[state.activeAttempt.actionId];
    const alreadyAwaiting = state.status === WORKFLOW_STATES.AWAITING_REVIEW;

    if (state.status !== WORKFLOW_STATES.DISPATCH_PENDING && !alreadyAwaiting) {
      const err = new Error(
        `[INVALID_STATE_TRANSITION] Cannot confirm-dispatch from state '${state.status}'.`
      );
      err.code = "INVALID_STATE_TRANSITION";
      throw err;
    }

    if (!alreadyAwaiting) {
      state.status = WORKFLOW_STATES.AWAITING_REVIEW;
      if (outEntry) {
        outEntry.status = "dispatched";
        outEntry.confirmedAt = now;
        if (externalRef) outEntry.externalRef = externalRef;
        if (outEntry.dispatchAction) outEntry.dispatchAction.outboxState = "dispatched";
      }
      state.updatedAt = now;
      state.history.push({
        event: "confirm-dispatch",
        to: state.status,
        actionId: state.activeAttempt.actionId,
        at: now,
      });
      writeJsonAtomic(paths.statePath, state);
    }

    return {
      ok: true,
      idempotentNoop: alreadyAwaiting,
      slug,
      status: state.status,
      round: state.activeAttempt.round,
      actionId: state.activeAttempt.actionId,
      attemptId: state.activeAttempt.attemptId,
    };
  });
}

export function verifyOutput(
  repoRoot,
  {
    slug: explicitSlug = null,
    resumeToken = null,
    reportPath = null,
    storeDirs = {},
    env = process.env,
  } = {}
) {
  const ctx = loadProjectContext(repoRoot);
  const slug = resolveSlug(ctx, explicitSlug);
  const paths = getWorkspacePaths(ctx, slug);

  return withStateLock(paths.taskDir, () => {
    cleanupOrphanTempFiles(paths.statePath);
    const state = readJsonSafe(paths.statePath, null);
    if (!state) {
      throw new Error(`[INVALID_STATE_TRANSITION] Task state not found at ${paths.stateRelPath}.`);
    }

    const codeSnap = computeWorkspaceHash(ctx.roots.cwdRoot, ctx.codeHashPolicy);
    const attempt = state.activeAttempt;
    const violations = [];
    const warnings = [];

    if (
      !attempt ||
      (state.status !== WORKFLOW_STATES.AWAITING_REVIEW && state.status !== WORKFLOW_STATES.DISPATCH_PENDING)
    ) {
      const deny = buildGateVerdict({
        gate: "verify-output",
        reviewOutcome: null,
        subject: {
          slug,
          round: Number(state.reviewRound || 0),
          workspaceRoot: ctx.roots.cwdRoot,
          codeHash: codeSnap.hash,
        },
        policyContext: {
          profileId: ctx.profile.profileId,
          policyDigest: ctx.policyDigest,
          verificationFloorLevel: ctx.matrix.levels[0].id,
          effectiveLevel: state.requestedLevel || ctx.matrix.levels[0].id,
          requiredChecks: [],
          verifiedChecks: [],
          missingChecks: [],
          docSyncAdapterId: ctx.docSyncAdapter.id,
        },
        violations: [
          {
            code: "INVALID_STATE_TRANSITION",
            severity: "blocking",
            ruleId: "fsm.verify-output.state",
            layer: "core",
            message: `verify-output requires state 'awaiting_review' or 'dispatch_pending' (current='${state.status}').`,
          },
        ],
        warnings,
        nextAction: { kind: "reject-in-place", hint: "Run plan-dispatch before verify-output." },
      });
      return deny;
    }

    // Record entry state; NEVER mutate dispatch_pending -> awaiting_review before validating token & report!
    const startedInDispatchPending = state.status === WORKFLOW_STATES.DISPATCH_PENDING;

    if (startedInDispatchPending) {
      if (typeof resumeToken !== "string" || resumeToken.length === 0) {
        violations.push({
          code: "STALE_RESUME_TOKEN",
          severity: "blocking",
          ruleId: "outbox.resume-token-required",
          layer: "core",
          message: `verify-output in state 'dispatch_pending' requires a valid --token matching active attempt (or run 'confirm-dispatch --action ${attempt.actionId}' first).`,
        });
      } else if (resumeToken !== attempt.resumeToken) {
        violations.push({
          code: "STALE_RESUME_TOKEN",
          severity: "blocking",
          ruleId: "outbox.resume-token",
          layer: "core",
          message: `Resume token '${resumeToken}' does not match active attempt token '${attempt.resumeToken}'.`,
        });
      }
    } else if (resumeToken !== null && resumeToken !== undefined) {
      if (typeof resumeToken !== "string" || resumeToken !== attempt.resumeToken) {
        violations.push({
          code: "STALE_RESUME_TOKEN",
          severity: "blocking",
          ruleId: "outbox.resume-token",
          layer: "core",
          message: `Resume token '${resumeToken}' does not match active attempt token '${attempt.resumeToken}'.`,
        });
      }
    }

    // 1. Read-only worktree guard (INCLUDES docs like README.md, AGENTS.md, docs/wiki/!)
    const internalStateIgnores = [
      paths.stateRelPath,
      normRel(path.join(ctx.profile.workspaceDir, "current.json")),
      normRel(path.join(ctx.profile.workspaceDir, slug, "m.lk/")),
    ];
    const worktreeHashPolicy = buildWorktreeHashPolicy({
      profile: ctx.profile,
      allowedWritePaths: [...(attempt.allowedWritePaths || []), ...internalStateIgnores],
    });
    const currentWorktreeSnap = computeWorkspaceHash(ctx.roots.cwdRoot, worktreeHashPolicy);
    if (attempt.isolation?.forbidBusinessFileMutation && currentWorktreeSnap.hash !== attempt.preDispatchWorktreeHash) {
      violations.push({
        code: "READ_ONLY_VIOLATION",
        severity: "blocking",
        ruleId: "isolation.read-only-worktree",
        layer: "core",
        message: `Workspace files changed outside allowedWritePaths during read-only execution (${attempt.preDispatchWorktreeHash.slice(0, 19)} -> ${currentWorktreeSnap.hash.slice(0, 19)}).`,
      });
    }

    // 2. Spec tamper guard
    let currentSpecHash = null;
    let expectedItems = [];
    if (!fs.existsSync(paths.specPath)) {
      violations.push({
        code: "MISSING_SPEC",
        severity: "blocking",
        ruleId: "spec.exists",
        layer: "core",
        message: `spec.md missing at ${paths.specRelPath}.`,
      });
    } else {
      const specText = fs.readFileSync(paths.specPath, "utf8");
      currentSpecHash = sha256Digest(Buffer.from(specText, "utf8"));
      if (attempt.isolation?.forbidSpecMutation && currentSpecHash !== attempt.preDispatchSpecHash) {
        violations.push({
          code: "SPEC_TAMPERED",
          severity: "blocking",
          ruleId: "spec.immutable-during-review",
          layer: "core",
          message: `spec.md changed after dispatch (${attempt.preDispatchSpecHash?.slice(0, 19)} -> ${currentSpecHash.slice(0, 19)}).`,
        });
      }
      expectedItems = parseChecklistItems(specText);
    }

    // 3. Matrix tamper guard
    if (ctx.matrixDigest !== attempt.matrixDigest) {
      violations.push({
        code: "MATRIX_TAMPERED",
        severity: "fatal",
        ruleId: "matrix.immutable-during-review",
        layer: "project-profile",
        message: `verification-matrix.json changed after dispatch (${attempt.matrixDigest.slice(0, 19)} -> ${ctx.matrixDigest.slice(0, 19)}).`,
      });
    }

    // 4. Load & validate structured review report
    const resolvedReportPath = reportPath ? path.resolve(reportPath) : path.join(ctx.roots.cwdRoot, attempt.outputPath);
    let report = null;
    if (!fs.existsSync(resolvedReportPath)) {
      violations.push({
        code: "SCHEMA_VALIDATION_FAILED",
        severity: "blocking",
        ruleId: "report.exists",
        layer: "core",
        message: `Missing review report at ${normSlash(resolvedReportPath)}.`,
      });
    } else {
      try {
        const parsedReport = JSON.parse(fs.readFileSync(resolvedReportPath, "utf8"));
        if (!parsedReport || typeof parsedReport !== "object" || Array.isArray(parsedReport)) {
          violations.push({
            code: "SCHEMA_VALIDATION_FAILED",
            severity: "blocking",
            ruleId: "report.json-object",
            layer: "core",
            message: "Review report JSON root must be an object.",
          });
        } else {
          report = parsedReport;
        }
      } catch (err) {
        violations.push({
          code: "SCHEMA_VALIDATION_FAILED",
          severity: "blocking",
          ruleId: "report.json-parse",
          layer: "core",
          message: `Invalid JSON in review report: ${err.message}`,
        });
      }
    }

    const roleLoaded = loadRoleSpec(ctx.roots.cwdRoot, attempt.roleSpecPath);
    const blockingSevs = new Set(roleLoaded.spec.policy?.blockingSeverities || ["P0", "P1"]);
    const allowVerdicts = new Set(
      roleLoaded.spec.policy?.allowVerdicts || ["PASS", "FAIL", "BLOCKED", "BLOCKED_ENV", "BLOCKED_TOOL"]
    );
    const minEvidenceLength = Number(roleLoaded.spec.policy?.minEvidenceLength ?? 12);

    let reviewOutcome = null;
    const checksBreakdown = [];
    const verifiedChecksSet = new Set();
    const verifiedReceiptIds = [];
    let claimedCount = 0;

    if (report && typeof report === "object") {
      // Mandatory round or attemptId binding (NEVER skipped when omitted!)
      if (report.round === undefined && report.attemptId === undefined) {
        violations.push({
          code: "MISSING_ROUND_OR_ATTEMPT",
          severity: "blocking",
          ruleId: "report.round-binding-required",
          layer: "core",
          message: "Review report MUST include 'round' or 'attemptId' matching the active dispatch attempt.",
        });
      } else {
        if (
          report.round !== undefined &&
          (typeof report.round === "boolean" || Number(report.round) !== Number(attempt.round))
        ) {
          violations.push({
            code: "STALE_ROUND_REPORT",
            severity: "blocking",
            ruleId: "report.round-match",
            layer: "core",
            message: `Review report round (${report.round}) does not match active round (${attempt.round}).`,
          });
        }
        if (report.attemptId !== undefined && report.attemptId !== attempt.attemptId) {
          violations.push({
            code: "STALE_ROUND_REPORT",
            severity: "blocking",
            ruleId: "report.attempt-match",
            layer: "core",
            message: `Review report attemptId (${report.attemptId}) does not match active attemptId (${attempt.attemptId}).`,
          });
        }
      }

      if (startedInDispatchPending && report.actionId === undefined) {
        violations.push({
          code: "STALE_ROUND_REPORT",
          severity: "blocking",
          ruleId: "report.action-required",
          layer: "core",
          message: `Review report MUST include 'actionId' matching active actionId (${attempt.actionId}) for implicit confirmation from 'dispatch_pending'.`,
        });
      } else if (
        report.actionId !== undefined &&
        (typeof report.actionId !== "string" || report.actionId !== attempt.actionId)
      ) {
        violations.push({
          code: "STALE_ROUND_REPORT",
          severity: "blocking",
          ruleId: "report.action-match",
          layer: "core",
          message: `Review report actionId (${report.actionId}) does not match active actionId (${attempt.actionId}).`,
        });
      }

      const rawVerdict = String(report.verdict || "").toUpperCase();
      if (!allowVerdicts.has(rawVerdict)) {
        violations.push({
          code: "SCHEMA_VALIDATION_FAILED",
          severity: "blocking",
          ruleId: "report.verdict-enum",
          layer: "core",
          message: `Invalid report verdict '${report.verdict}'. Allowed: ${[...allowVerdicts].join(", ")}.`,
        });
      } else {
        reviewOutcome = rawVerdict;
      }

      // Checklist coverage & evidence verification
      const reportedMap = new Map();
      for (const item of Array.isArray(report.checklist) ? report.checklist : []) {
        if (item && typeof item.id === "string") reportedMap.set(item.id.trim(), item);
      }

      for (const exp of expectedItems) {
        const rep = reportedMap.get(exp.id);
        if (!rep) {
          violations.push({
            code: "MISSING_CHECKLIST_ITEM",
            severity: "blocking",
            ruleId: "checklist.coverage",
            layer: "core",
            message: `Missing checklist item '${exp.id}' (${exp.description}) in review report.`,
          });
          checksBreakdown.push({ id: exp.id, status: "missing", evidenceRefs: [] });
          continue;
        }
        const st = typeof rep.status === "string" ? rep.status.toLowerCase() : "";
        if (!["pass", "fail", "blocked"].includes(st)) {
          violations.push({
            code: "INVALID_CHECKLIST_STATUS",
            severity: "blocking",
            ruleId: "checklist.status-enum",
            layer: "core",
            message: `Checklist '${exp.id}' has invalid status '${rep.status}'.`,
          });
        }
        const ev = typeof rep.evidence === "string" ? rep.evidence.trim() : "";
        if (ev.length < minEvidenceLength || /^(ok|pass|passed|lgtm|checked|none|无|通过|已检查)$/i.test(ev)) {
          violations.push({
            code: "INSUFFICIENT_EVIDENCE",
            severity: "blocking",
            ruleId: "checklist.evidence-quality",
            layer: "core",
            message: `Checklist '${exp.id}' lacks concrete verification evidence (>= ${minEvidenceLength} chars).`,
          });
        }
        if (reviewOutcome === "PASS" && st !== "pass") {
          violations.push({
            code: "INCONSISTENT_PASS_VERDICT",
            severity: "blocking",
            ruleId: "verdict.pass-all-checklist",
            layer: "core",
            message: `Verdict is PASS but checklist '${exp.id}' has status '${rep.status}'.`,
          });
        }
        checksBreakdown.push({
          id: exp.id,
          status: ["pass", "fail", "blocked"].includes(st) ? st : "missing",
          evidenceRefs: ev ? [ev.slice(0, 120)] : [],
        });
      }

      // Blocking vs non-blocking severity check
      const findings = Array.isArray(report.findings) ? report.findings : [];
      const blockingFindings = findings.filter((f) => f && blockingSevs.has(String(f.severity || "").toUpperCase()));
      const nonBlockingFindings = findings.filter(
        (f) => f && !blockingSevs.has(String(f.severity || "").toUpperCase())
      );

      if (reviewOutcome === "PASS" && blockingFindings.length > 0) {
        violations.push({
          code: "INCONSISTENT_PASS_VERDICT",
          severity: "blocking",
          ruleId: "verdict.pass-no-blocking-findings",
          layer: "core",
          message: `Cannot issue PASS while ${blockingFindings.length} blocking finding(s) exist.`,
        });
      }
      if (reviewOutcome === "FAIL" && blockingFindings.length === 0) {
        violations.push({
          code: "INVALID_BLOCKING_VERDICT",
          severity: "blocking",
          ruleId: "verdict.fail-requires-blocking",
          layer: "core",
          message: "Cannot issue FAIL with zero blocking (P0/P1) findings; non-blocking observations belong in a PASS report.",
        });
      }
      if (reviewOutcome === "PASS" && nonBlockingFindings.length > 0) {
        warnings.push({
          code: "NON_BLOCKING_FINDINGS",
          ruleId: "report.advisories",
          layer: "core",
          message: `Review PASSED with ${nonBlockingFindings.length} non-blocking observation(s) recorded in findings.`,
        });
      }

      // Attestation receipts lookup & recipe evaluation
      const rawAttestations = report.attestations;
      const claimedIds = [];
      if (rawAttestations !== undefined && !Array.isArray(rawAttestations)) {
        violations.push({
          code: "SCHEMA_VALIDATION_FAILED",
          severity: "blocking",
          ruleId: "attestation.array",
          layer: "attestation-store",
          message: "Report 'attestations' must be an array of receipt IDs.",
        });
      } else if (Array.isArray(rawAttestations)) {
        const seenIds = new Set();
        for (const rawId of rawAttestations) {
          if (typeof rawId !== "string" || rawId.trim().length === 0) {
            violations.push({
              code: "UNTRUSTED_RECEIPT",
              severity: "blocking",
              ruleId: "attestation.id-format",
              layer: "attestation-store",
              message: `Invalid receipt reference ${JSON.stringify(rawId)}.`,
            });
            continue;
          }
          const trimmed = rawId.trim();
          if (/[\/\\]/.test(trimmed) || trimmed.endsWith(".json") || !/^rcpt_[a-zA-Z0-9_-]{6,64}$/.test(trimmed)) {
            violations.push({
              code: "UNTRUSTED_RECEIPT",
              severity: "blocking",
              ruleId: "attestation.no-workspace-json-paths",
              layer: "attestation-store",
              message: `Untrusted receipt reference '${trimmed}'; only external store receipt IDs (rcpt_...) are accepted.`,
            });
            continue;
          }
          if (seenIds.has(trimmed)) {
            violations.push({
              code: "DUPLICATE_RECEIPT_ID",
              severity: "blocking",
              ruleId: "attestation.no-duplicates",
              layer: "attestation-store",
              message: `Duplicate receipt ID '${trimmed}' in report.attestations.`,
            });
            continue;
          }
          seenIds.add(trimmed);
          claimedIds.push(trimmed);
        }
      }
      claimedCount = claimedIds.length;

      const resolvedReceipts = [];
      for (const cid of claimedIds) {
        const found = findReceiptAcrossStores(cid, ctx.profile.trustedStores, ctx.roots.mainRepoRoot, {
          cwdRoot: ctx.roots.cwdRoot,
          storeDirs,
          env,
        });
        if (found.untrustedStore) {
          violations.push({
            code: "UNTRUSTED_RECEIPT",
            severity: "fatal",
            ruleId: "attestation.external-store-required",
            layer: "attestation-store",
            message: `Trusted store '${found.storeId}' resolves inside the repository working tree.`,
          });
          continue;
        }
        if (!found.found) {
          violations.push({
            code: "RECEIPT_NOT_FOUND",
            severity: "blocking",
            ruleId: "attestation.store-lookup",
            layer: "attestation-store",
            message: `Claimed receipt '${cid}' does not exist in external trusted stores [${ctx.profile.trustedStores.join(", ")}].`,
          });
          continue;
        }
        if (!found.integrityValid) {
          violations.push({
            code: "RECEIPT_INTEGRITY_INVALID",
            severity: "fatal",
            ruleId: "attestation.hash-chain",
            layer: "attestation-store",
            message: `Receipt '${cid}' failed hash-chain integrity check: ${found.integrityError}`,
          });
          continue;
        }
        const schemaVal = validateByName("attestation-receipt", found.receipt);
        if (!schemaVal.valid) {
          violations.push({
            code: "SCHEMA_VALIDATION_FAILED",
            severity: "blocking",
            ruleId: "attestation.schema",
            layer: "attestation-store",
            message: `Receipt '${cid}' failed schema validation.`,
          });
          continue;
        }
        resolvedReceipts.push(found.receipt);
        verifiedReceiptIds.push(cid);
      }

      // Match required leaf checks against verified external receipts on PASS
      const requiredLeafChecks = attempt.requiredLeafChecks || [];
      if (reviewOutcome === "PASS" && requiredLeafChecks.length > 0) {
        for (const reqCheckId of requiredLeafChecks) {
          const recipe = ctx.matrix.recipeCatalog?.[reqCheckId];
          if (!recipe) continue;
          const expectedChg = attempt.challenges?.[reqCheckId]?.challengeId || null;

          // Find candidate receipts matching either checkId or operation
          const candidates = resolvedReceipts.filter((r) => {
            if (r.invocation?.checkId === reqCheckId) return true;
            if (recipe.kind === "driver-operation" && r.invocation?.operation === recipe.operation) return true;
            return false;
          });

          if (candidates.length === 0) {
            // If receipts exist but none matched checkId/operation, check if any claimed receipt failed hash/command/challenge
            violations.push({
              code: "MISSING_REQUIRED_ATTESTATION",
              severity: "blocking",
              ruleId: "attestation.required-check",
              layer: "attestation-store",
              message: `Missing trusted passing receipt for required check '${reqCheckId}'.`,
            });
            continue;
          }

          let passedCandidate = false;
          let firstCandidateViolations = [];
          for (const cand of candidates) {
            const cViolations = evaluateReceiptForCheck({
              checkId: reqCheckId,
              recipe,
              receipt: cand,
              expectedCodeHash: attempt.preDispatchCodeHash,
              expectedCodeHashPolicyDigest: attempt.codeHashPolicyDigest,
              expectedChallengeId: expectedChg,
            });
            if (cViolations.length === 0) {
              passedCandidate = true;
              break;
            }
            if (firstCandidateViolations.length === 0) {
              firstCandidateViolations = cViolations;
            }
          }

          if (passedCandidate) {
            verifiedChecksSet.add(reqCheckId);
          } else {
            violations.push(...firstCandidateViolations);
          }
        }
      }
    }

    const requiredLeafChecks = attempt.requiredLeafChecks || [];
    const verifiedChecks = [...verifiedChecksSet];
    const missingChecks = requiredLeafChecks.filter((c) => !verifiedChecksSet.has(c));

    const policyValid = violations.length === 0;
    let nextAction;
    const now = new Date().toISOString();

    if (!policyValid) {
      // CRITICAL INVARIANT: Reject in-place without burning completedRounds!
      // Preserve state.json byte-for-byte (zero mutation/write) when invoked from dispatch_pending
      // OR when rejecting unbound/mismatched token/action/attempt/round or malformed/schema-invalid reports.
      const preserveStateUntouched =
        startedInDispatchPending ||
        violations.some(
          (v) =>
            v.code === "STALE_RESUME_TOKEN" ||
            v.code === "STALE_ROUND_REPORT" ||
            v.code === "MISSING_ROUND_OR_ATTEMPT" ||
            v.code === "SCHEMA_VALIDATION_FAILED"
        );
      if (!preserveStateUntouched) {
        state.status = WORKFLOW_STATES.AWAITING_REVIEW;
        state.updatedAt = now;
        state.history.push({
          event: "verify-output-denied",
          to: state.status,
          round: attempt.round,
          codes: violations.map((v) => v.code),
          at: now,
        });
        writeJsonAtomic(paths.statePath, state);
      }
      nextAction = {
        kind: "reject-in-place",
        hint: `Policy denied (${violations.map((v) => v.code).join(", ")}); fix review report/violations in-place without burning round budget.`,
      };
    } else {
      state.completedRounds = attempt.round;
      state.lastVerdict = reviewOutcome;
      state.lastReviewAt = now;
      if (state.outbox?.[attempt.actionId]) {
        if (startedInDispatchPending) {
          state.outbox[attempt.actionId].confirmedAt = now;
          if (state.outbox[attempt.actionId].dispatchAction) {
            state.outbox[attempt.actionId].dispatchAction.outboxState = "dispatched";
          }
        }
        state.outbox[attempt.actionId].status = "completed";
        state.outbox[attempt.actionId].completedAt = now;
      }

      if (reviewOutcome === "PASS") {
        state.status = WORKFLOW_STATES.VERIFIED;
        state.reviewedCodeHash = attempt.preDispatchCodeHash;
        state.reviewedSpecHash = attempt.preDispatchSpecHash;
        state.consecutiveFails = 0;
        nextAction = {
          kind: ctx.docSyncAdapter.id === "noop" ? "deliver" : "run-docsync",
          hint:
            ctx.docSyncAdapter.id === "noop"
              ? "Review PASSED; run check-ready to finalize delivery."
              : `Review PASSED; complete Phase-End DocSync (${ctx.docSyncAdapter.id}) then run check-ready.`,
        };
      } else if (reviewOutcome === "FAIL") {
        state.status = WORKFLOW_STATES.CHANGES_REQUESTED;
        state.consecutiveFails = Number(state.consecutiveFails || 0) + 1;
        const maxAutoRounds = Number(roleLoaded.spec.policy?.maxAutoRounds ?? 2);
        nextAction =
          attempt.round >= maxAutoRounds
            ? {
                kind: "escalate-to-user",
                hint: `Review round ${attempt.round}/${maxAutoRounds} returned FAIL; escalate to user before next round.`,
              }
            : {
                kind: "fix-and-retry",
                hint: `Review round ${attempt.round} returned FAIL with blocking findings; fix issues and run plan-dispatch.`,
              };
      } else {
        state.status = WORKFLOW_STATES.BLOCKED;
        nextAction = {
          kind: "escalate-to-user",
          hint: `Review returned ${reviewOutcome}; resolve external blocker before retrying.`,
        };
      }

      state.updatedAt = now;
      state.history.push({
        event: "verify-output-allowed",
        to: state.status,
        round: attempt.round,
        reviewOutcome,
        at: now,
      });
      writeJsonAtomic(paths.statePath, state);
    }

    return buildGateVerdict({
      gate: "verify-output",
      reviewOutcome,
      subject: {
        slug,
        attemptId: attempt.attemptId,
        stepId: attempt.stepId,
        round: attempt.round,
        workspaceRoot: ctx.roots.cwdRoot,
        codeHash: codeSnap.hash,
        worktreeHash: currentWorktreeSnap.hash,
        ...(currentSpecHash ? { specHash: currentSpecHash } : {}),
      },
      policyContext: {
        profileId: ctx.profile.profileId,
        policyDigest: ctx.policyDigest,
        verificationFloorLevel: attempt.verificationFloorLevel,
        effectiveLevel: attempt.effectiveLevel,
        requiredChecks: requiredLeafChecks,
        verifiedChecks,
        missingChecks,
        docSyncAdapterId: ctx.docSyncAdapter.id,
      },
      violations,
      warnings,
      checks: checksBreakdown,
      attestationSummary: {
        claimedCount,
        verifiedCount: verifiedReceiptIds.length,
        verifiedReceiptIds,
        trustedStoresChecked: ctx.profile.trustedStores,
      },
      nextAction,
    });
  });
}

export function recordDocSync(
  repoRoot,
  { slug: explicitSlug = null, updatedFiles = [], skipReason = "", allowMajorRewriteReason = "" } = {}
) {
  const ctx = loadProjectContext(repoRoot);
  const slug = resolveSlug(ctx, explicitSlug);
  const paths = getWorkspacePaths(ctx, slug);

  return withStateLock(paths.taskDir, () => {
    const state = readJsonSafe(paths.statePath, null);
    if (!state) {
      throw new Error(`[INVALID_STATE_TRANSITION] Task state not found at ${paths.stateRelPath}.`);
    }

    const workflowDef = state.workflowId
      ? loadWorkflowDefinition(ctx.roots.cwdRoot, ctx.profile.workflowsDir, state.workflowId, { required: false })
      : null;
    const codeSnap = computeWorkspaceHash(ctx.roots.cwdRoot, ctx.codeHashPolicy);
    const changedFiles = listChangedFiles(ctx.roots.cwdRoot, {
      ignorePaths: ctx.codeHashPolicy.ignorePaths,
    });
    const matrixEval = evaluateVerificationMatrix(ctx.matrix, changedFiles, {
      requestedLevel: state.requestedLevel || null,
      escalatedChecks: workflowDef?.requiredChecks || [],
    });
    const workflowPolicy = evaluateWorkflowPolicy(workflowDef, ctx.matrix, matrixEval, changedFiles);

    const violations = [];
    const warnings = [];
    const allowedUnreviewedBypass =
      state.status === WORKFLOW_STATES.IMPLEMENTING && !workflowPolicy.reviewRequired;
    if (
      state.status !== WORKFLOW_STATES.VERIFIED &&
      state.status !== WORKFLOW_STATES.PHASE_END_PENDING &&
      !allowedUnreviewedBypass
    ) {
      violations.push({
        code: "INVALID_STATE_TRANSITION",
        severity: "blocking",
        ruleId: "fsm.docsync.phase-end-only",
        layer: "core",
        message: `record-docsync is a Phase-End operation requiring state 'verified' or 'phase_end_pending' (got '${state.status}').`,
      });
    } else {
      const res = ctx.docSyncAdapter.record(
        {
          repoRoot: ctx.roots.cwdRoot,
          slug,
          scratchPrefixes: ctx.profile.hashPolicy.scratchPrefixes,
        },
        { updatedFiles, skipReason, allowMajorRewriteReason },
        ctx.docSyncConfig
      );
      violations.push(...(res.violations || []));
      warnings.push(...(res.warnings || []));
      if (violations.length === 0) {
        const now = new Date().toISOString();
        state.docSyncDecision = res.decisionRecord;
        state.status = WORKFLOW_STATES.PHASE_END_PENDING;
        state.updatedAt = now;
        state.history.push({ event: "record-docsync", to: state.status, adapter: ctx.docSyncAdapter.id, at: now });
        writeJsonAtomic(paths.statePath, state);
      }
    }

    return buildGateVerdict({
      gate: "phase-end-docsync",
      reviewOutcome: null,
      subject: {
        slug,
        round: Number(state.reviewRound || 0),
        workspaceRoot: ctx.roots.cwdRoot,
        codeHash: codeSnap.hash,
      },
      policyContext: {
        profileId: ctx.profile.profileId,
        policyDigest: ctx.policyDigest,
        verificationFloorLevel: matrixEval.floorLevel,
        effectiveLevel: matrixEval.effectiveLevel,
        requiredChecks: matrixEval.leafChecks.map((c) => c.checkId),
        verifiedChecks: [],
        missingChecks: [],
        docSyncAdapterId: ctx.docSyncAdapter.id,
      },
      violations,
      warnings,
      nextAction:
        violations.length === 0
          ? { kind: "deliver", hint: "DocSync recorded; run check-ready to finalize." }
          : { kind: "reject-in-place", hint: violations[0].message },
    });
  });
}

export function checkReady(repoRoot, { slug: explicitSlug = null, storeDirs = {}, env = process.env } = {}) {
  // Strictly READ-ONLY: zero disk writes to state.json, locks, or repo files!
  const ctx = loadProjectContext(repoRoot);
  const slug = resolveSlug(ctx, explicitSlug);
  const paths = getWorkspacePaths(ctx, slug);
  const state = readJsonSafe(paths.statePath, null);
  if (!state) {
    throw new Error(`[INVALID_STATE_TRANSITION] Task state not found at ${paths.stateRelPath}.`);
  }

  const workflowDef = state.workflowId
    ? loadWorkflowDefinition(ctx.roots.cwdRoot, ctx.profile.workflowsDir, state.workflowId, { required: false })
    : null;
  const codeSnap = computeWorkspaceHash(ctx.roots.cwdRoot, ctx.codeHashPolicy);
  const changedFiles = listChangedFiles(ctx.roots.cwdRoot, {
    ignorePaths: ctx.codeHashPolicy.ignorePaths,
  });
  const matrixEval = evaluateVerificationMatrix(ctx.matrix, changedFiles, {
    requestedLevel: state.requestedLevel || null,
    escalatedChecks: workflowDef?.requiredChecks || [],
  });
  const workflowPolicy = evaluateWorkflowPolicy(workflowDef, ctx.matrix, matrixEval, changedFiles);

  const violations = [];
  const warnings = [];
  const verifiedChecks = [];
  const missingChecks = [];
  const specExists = fs.existsSync(paths.specPath);
  const specText = specExists ? fs.readFileSync(paths.specPath, "utf8") : "";
  const currentSpecHash = specExists ? sha256Digest(Buffer.from(specText, "utf8")) : null;

  const activeOrFailedStates = new Set([
    WORKFLOW_STATES.DISPATCH_PENDING,
    WORKFLOW_STATES.AWAITING_REVIEW,
    WORKFLOW_STATES.CHANGES_REQUESTED,
    WORKFLOW_STATES.BLOCKED,
  ]);
  const isUnreviewedEligible =
    !workflowPolicy.reviewRequired &&
    (state.status === WORKFLOW_STATES.IMPLEMENTING || state.status === WORKFLOW_STATES.PHASE_END_PENDING) &&
    !state.activeAttempt;

  if (activeOrFailedStates.has(state.status)) {
    violations.push({
      code: "STALE_VERDICT_CONTAMINATION",
      severity: "blocking",
      ruleId: "ready.no-active-or-failed-review",
      layer: "core",
      message: `Task '${slug}' cannot pass check-ready while in state '${state.status}'.`,
    });
  } else if (isUnreviewedEligible) {
    if (!specExists || !currentSpecHash) {
      violations.push({
        code: "MISSING_SPEC",
        severity: "blocking",
        ruleId: "ready.l0-spec-required",
        layer: "core",
        message: `Task '${slug}' requires a valid spec.md at ${paths.specRelPath}.`,
      });
    } else {
      for (const pat of ctx.profile.specPlaceholderPatterns || []) {
        if (pat && specText.includes(pat)) {
          violations.push({
            code: "UNMODIFIED_SPEC_TEMPLATE",
            severity: "blocking",
            ruleId: "ready.l0-spec-placeholder",
            layer: "core",
            message: `spec.md still contains unmodified placeholder '${pat}'.`,
          });
          break;
        }
      }
      if (parseChecklistItems(specText).length === 0) {
        violations.push({
          code: "EMPTY_CHECKLIST",
          severity: "blocking",
          ruleId: "ready.l0-checklist-non-empty",
          layer: "core",
          message: "spec.md must declare at least one checklist item.",
        });
      }
    }

    // For deterministic non-reviewed workflows with requiredChecks, verify real passing receipts
    // in external trustedStores bound strictly to the exact current codeHash + hashPolicyDigest.
    if (workflowPolicy.requiredCheckIds.length > 0) {
      const storeScan = listVerifiedReceiptsAcrossStores(ctx.profile.trustedStores, ctx.roots.mainRepoRoot, {
        cwdRoot: ctx.roots.cwdRoot,
        storeDirs,
        env,
      });
      if (!storeScan.ok) {
        violations.push({
          code: "UNTRUSTED_RECEIPT",
          severity: "blocking",
          ruleId: "ready.deterministic-store-trusted",
          layer: "core",
          message: `Trusted receipt store '${storeScan.storeId}' failed boundary check (${storeScan.errorCode}).`,
        });
      } else {
        for (const cid of workflowPolicy.requiredCheckIds) {
          const recipe = ctx.matrix.recipeCatalog?.[cid];
          if (!recipe) {
            missingChecks.push(cid);
            violations.push({
              code: "MISSING_REQUIRED_ATTESTATION",
              severity: "blocking",
              ruleId: "ready.deterministic-recipe-exists",
              layer: "core",
              message: `Workflow required check '${cid}' is missing from verification-matrix recipeCatalog.`,
            });
            continue;
          }
          let matchedReceipt = null;
          for (const entry of storeScan.entries) {
            if (!entry.integrityValid) continue;
            const ev = evaluateReceiptForCheck({
              checkId: cid,
              recipe,
              receipt: entry.receipt,
              expectedCodeHash: codeSnap.hash,
              expectedCodeHashPolicyDigest: codeSnap.hashPolicyDigest,
              expectedChallengeId: null,
              enforceChallenge: false,
            });
            if (Array.isArray(ev) && ev.length === 0) {
              matchedReceipt = entry.receipt;
              break;
            }
          }
          if (matchedReceipt) {
            verifiedChecks.push(cid);
          } else {
            missingChecks.push(cid);
            violations.push({
              code: "MISSING_REQUIRED_ATTESTATION",
              severity: "blocking",
              ruleId: "ready.deterministic-receipt-required",
              layer: "core",
              message: `Deterministic workflow '${workflowPolicy.workflowId || "default"}' requires a passing receipt for '${cid}' matching current codeHash ${codeSnap.hash.slice(0, 19)} (runnerHint=${recipe.runnerHint}).`,
              details: { checkId: cid, runnerHint: recipe.runnerHint, expectedCodeHash: codeSnap.hash },
            });
          }
        }
      }
    }
  } else {
    const readyEligibleStates = new Set([
      WORKFLOW_STATES.VERIFIED,
      WORKFLOW_STATES.PHASE_END_PENDING,
      WORKFLOW_STATES.READY,
    ]);
    if (
      !readyEligibleStates.has(state.status) ||
      !state.reviewedCodeHash ||
      !state.reviewedSpecHash ||
      state.lastVerdict !== "PASS"
    ) {
      violations.push({
        code: "STALE_VERDICT_CONTAMINATION",
        severity: "blocking",
        ruleId: "ready.verified-state-required",
        layer: "core",
        message: `Task '${slug}' is missing a verified PASS stamp with reviewedCodeHash & reviewedSpecHash (status='${state.status}', lastVerdict='${state.lastVerdict || "none"}').`,
      });
    } else {
      if (codeSnap.hash !== state.reviewedCodeHash) {
        violations.push({
          code: "UNVERIFIED_CHANGES",
          severity: "blocking",
          ruleId: "ready.code-hash-unchanged",
          layer: "core",
          message: `Business files were modified after PASS review (${state.reviewedCodeHash.slice(0, 19)} -> ${codeSnap.hash.slice(0, 19)}).`,
        });
      }
      if (!currentSpecHash || currentSpecHash !== state.reviewedSpecHash) {
        violations.push({
          code: "SPEC_TAMPERED",
          severity: "blocking",
          ruleId: "ready.spec-hash-unchanged",
          layer: "core",
          message: `spec.md changed or went missing after PASS review (${state.reviewedSpecHash.slice(0, 19)} -> ${currentSpecHash?.slice(0, 19) || "missing"}).`,
        });
      }
    }
  }

  if (workflowPolicy.docSyncRequired) {
    const docRes = ctx.docSyncAdapter.validate(
      {
        repoRoot: ctx.roots.cwdRoot,
        slug,
        scratchPrefixes: ctx.profile.hashPolicy.scratchPrefixes,
      },
      state.docSyncDecision,
      ctx.docSyncConfig
    );
    violations.push(...(docRes.violations || []));
    warnings.push(...(docRes.warnings || []));
  }

  const finalVerifiedChecks = isUnreviewedEligible
    ? verifiedChecks
    : violations.length === 0
    ? workflowPolicy.requiredCheckIds
    : [];
  const finalMissingChecks = isUnreviewedEligible
    ? missingChecks
    : violations.length === 0
    ? []
    : workflowPolicy.requiredCheckIds;

  return buildGateVerdict({
    gate: "check-ready",
    reviewOutcome: null,
    subject: {
      slug,
      ...(state.activeAttempt?.attemptId ? { attemptId: state.activeAttempt.attemptId } : {}),
      round: Number(state.reviewRound || 0),
      workspaceRoot: ctx.roots.cwdRoot,
      codeHash: codeSnap.hash,
      ...(currentSpecHash ? { specHash: currentSpecHash } : {}),
    },
    policyContext: {
      profileId: ctx.profile.profileId,
      policyDigest: ctx.policyDigest,
      verificationFloorLevel: matrixEval.floorLevel,
      effectiveLevel: matrixEval.effectiveLevel,
      requiredChecks: workflowPolicy.requiredCheckIds,
      verifiedChecks: finalVerifiedChecks,
      missingChecks: finalMissingChecks,
      docSyncAdapterId: ctx.docSyncAdapter.id,
    },
    violations,
    warnings,
    nextAction:
      violations.length === 0
        ? { kind: "deliver", hint: "All gates passed; present delivery summary and await user instruction." }
        : { kind: "reject-in-place", hint: violations[0].message },
  });
}

export function getStatus(repoRoot, { slug: explicitSlug = null } = {}) {
  const ctx = loadProjectContext(repoRoot);
  const slug = resolveSlug(ctx, explicitSlug);
  const paths = getWorkspacePaths(ctx, slug);
  const state = readJsonSafe(paths.statePath, null);
  if (!state) {
    throw new Error(`[INVALID_STATE_TRANSITION] Task state not found at ${paths.stateRelPath}.`);
  }
  const codeSnap = computeWorkspaceHash(ctx.roots.cwdRoot, ctx.codeHashPolicy);
  return {
    ok: true,
    ...state,
    currentCodeHash: codeSnap.hash,
    codeHashPolicyDigest: codeSnap.hashPolicyDigest,
    codeMatchesLastPass: Boolean(state.reviewedCodeHash && state.reviewedCodeHash === codeSnap.hash),
  };
}
