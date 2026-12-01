#!/usr/bin/env node
/**
 * Unified Guard Workflow Hook Runner (`hook-runner.mjs`).
 *
 * Single zero-dependency entrypoint compatible with:
 *   - Claude Code Stop hook (`~/.claude/settings.json` -> `{ decision: "block", reason }`)
 *   - Codex CLI Stop hook (`~/.codex/hooks.json` -> `{ decision: "block", reason }`)
 *   - Antigravity Stop hook (`~/.gemini/config/hooks.json` -> `{ decision: "continue", reason }`)
 *   - Optional Git `pre-push` hook (when `enforcement === "strict"` -> exit 1 with reason on stderr)
 *
 * Anti-loop & zero-intrusion guarantees:
 *   - Immediately allows when `enabled !== true` or `enforcement === "off"`.
 *   - Honors `stop_hook_active` / `continuationActive` AND out-of-repo `maxBlocksPerTurn` cap.
 *   - Never touches repository files or `git status`.
 *   - Recognizes out-of-repo `diffHash` receipts written by `agent-dispatch-mcp` (zero duplicate reviews).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchGlob } from "../core/gate.mjs";
import { loadGuardWorkflowConfig } from "../core/workflows.mjs";
import { normSlash, resolveGitRoots } from "../core/workspace-hash.mjs";
import { getDispatchCapabilities } from "./dispatcher.mjs";
import { inferHostVendor, selectCrossVendorRecommendation } from "./drivers/vendor-map.mjs";
import {
  checkGuardBlockBudget,
  computeCommitRangeDiffSnapshot,
  computeWorkspaceDiffSnapshot,
  findValidCrossReviewReceipt,
} from "./guard-receipts.mjs";

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
    const v =
      eq > 0
        ? a.slice(eq + 1)
        : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")
        ? argv[++i]
        : true;
    flags[k] = v;
  }
  return flags;
}

function readStdinSafe() {
  if (process.stdin.isTTY) return "";
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseJsonSafe(raw) {
  const s = String(raw || "").trim();
  if (!s) return {};
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function matchesRepoEntry(repoRoot, pattern) {
  const pat = String(pattern || "").trim();
  if (!pat) return false;
  const normRepo = normSlash(path.resolve(repoRoot));
  const baseName = path.basename(normRepo);
  const normPat = normSlash(pat);
  if (normRepo.toLowerCase() === normPat.toLowerCase()) return true;
  if (baseName.toLowerCase() === normPat.toLowerCase()) return true;
  if (matchGlob(normRepo, normPat) || matchGlob(baseName, normPat)) return true;
  return false;
}

function isRepoInScope(repoRoot, scope = {}) {
  const excludes = Array.isArray(scope.excludeRepos) ? scope.excludeRepos : [];
  if (excludes.some((pat) => matchesRepoEntry(repoRoot, pat))) {
    return { inScope: false, reason: "REPO_EXCLUDED" };
  }
  const mode = scope.mode === "opt-in" ? "opt-in" : "all";
  if (mode === "opt-in") {
    const includes = Array.isArray(scope.includeRepos) ? scope.includeRepos : [];
    const matched = includes.some((pat) => matchesRepoEntry(repoRoot, pat));
    if (!matched) return { inScope: false, reason: "REPO_NOT_OPTED_IN" };
  }
  return { inScope: true, reason: "IN_SCOPE" };
}

function resolveSessionKey(host, stdinPayload) {
  const raw =
    stdinPayload?.session_id ||
    stdinPayload?.sessionId ||
    stdinPayload?.conversation_id ||
    stdinPayload?.conversationId ||
    stdinPayload?.thread_id ||
    stdinPayload?.turn_id ||
    stdinPayload?.transcript_path ||
    null;
  return raw ? `${host}:${String(raw)}` : `${host}:default`;
}

function formatReviewInstruction({
  repoRoot,
  diffSnap,
  vendorRec,
  sameVendorFreshContext = false,
  blockingIssuesFound = false,
}) {
  const filePreview = diffSnap.effectiveFiles.slice(0, 8).join(", ");
  const moreSuffix = diffSnap.effectiveFiles.length > 8 ? ` (+${diffSnap.effectiveFiles.length - 8} more)` : "";
  const effort = diffSnap.recommendedEffort || "high";
  const profilePart = diffSnap.recommendedProfile ? `, profile: "${diffSnap.recommendedProfile}"` : "";
  const targetPart = vendorRec.recommendedTarget ? `, target: "${vendorRec.recommendedTarget}"` : "";
  const modeHint = sameVendorFreshContext
    ? "No cross-vendor model is installed locally; run a fresh-context read-only review via agent-dispatch-mcp."
    : vendorRec.recommendedTarget
    ? `Use cross-vendor reviewer target "${vendorRec.recommendedTarget}" (vendor: ${vendorRec.recommendedVendor}).`
    : `Use role "reviewer" with agent-dispatch-mcp.`;

  const header = blockingIssuesFound
    ? `[cross-review guard] Previous blind review flagged blocking issues (P0/P1/FAIL) on current diff (${diffSnap.diffHash.slice(0, 19)}). Fix blocking issues and re-run read-only blind review before finishing.`
    : `[cross-review guard] Unreviewed code changes detected (${diffSnap.effectiveFiles.length} file(s), ${diffSnap.effectiveLines} changed line(s), diffHash=${diffSnap.diffHash.slice(0, 19)}).`;

  return [
    header,
    `Changed files: ${filePreview}${moreSuffix}`,
    `${modeHint} Recommended effort: "${effort}"${diffSnap.isCritical ? ` (critical paths matched: ${diffSnap.criticalMatches.join(", ")})` : ""}.`,
    `Call agent-dispatch-mcp dispatch_call({ repo: "${normSlash(repoRoot)}", role: "reviewer", effort: "${effort}"${profilePart}${targetPart}, isolation: "read-only", prompt: "Read-only blind review of current git diff. Report P0/P1/P2/P3 findings and verdict PASS/FAIL." }) and address any P0/P1 issues.`,
  ].join("\n");
}

function formatHostDecision(host, action, reason = "") {
  if (host === "git-pre-push") {
    if (action === "block") {
      return { exitCode: 1, stdoutObj: null, stderrText: `${reason}\n` };
    }
    if (action === "remind") {
      return { exitCode: 0, stdoutObj: null, stderrText: `${reason}\n` };
    }
    return { exitCode: 0, stdoutObj: null, stderrText: "" };
  }

  if (action === "allow") {
    return { exitCode: 0, stdoutObj: null, stderrText: "" };
  }

  if (action === "remind") {
    if (host === "antigravity") {
      return { exitCode: 0, stdoutObj: {}, stderrText: `${reason}\n` };
    }
    return { exitCode: 0, stdoutObj: { continue: true, systemMessage: reason }, stderrText: "" };
  }

  // action === "block"
  if (host === "antigravity") {
    return {
      exitCode: 0,
      stdoutObj: { decision: "continue", reason },
      stderrText: "",
    };
  }
  // Claude Code & Codex CLI Stop hook protocol
  return {
    exitCode: 0,
    stdoutObj: { decision: "block", reason },
    stderrText: "",
  };
}

function parseGitPrePushUpdates(rawStdin) {
  const zeroRe = /^0{40}$/;
  const updates = [];
  for (const line of String(rawStdin || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    if (!/^[0-9a-f]{40}$/i.test(localSha) || zeroRe.test(localSha)) continue;
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return updates;
}

export function evaluateGuardHook({
  host = "auto",
  workflowId = "cross-review",
  repoRoot = null,
  hostVendor = null,
  stdinPayload = {},
  prePushUpdates = null,
  dispatchBaseDir = null,
  homeDir = os.homedir(),
  env = process.env,
  nowMs = Date.now(),
  allowTestDrivers = false,
  capabilitiesOverride = null,
} = {}) {
  const effectiveHost =
    host && host !== "auto"
      ? String(host).toLowerCase()
      : stdinPayload?.continuationActive !== undefined
      ? "antigravity"
      : "claude";

  const candidateRepo = repoRoot || stdinPayload?.cwd || stdinPayload?.workspaceRoot || process.cwd();
  const roots = resolveGitRoots(candidateRepo);
  const effectiveRepo = roots.isGitRepo ? roots.cwdRoot : path.resolve(candidateRepo);

  const loaded = loadGuardWorkflowConfig(workflowId, {
    repoRoot: effectiveRepo,
    homeDir,
    env,
  });
  const policy = loaded.config || {};

  // 1. Master switch check (default enabled: false -> silent allow)
  if (policy.enabled !== true || policy.enforcement === "off") {
    return {
      action: "allow",
      reasonCode: "GUARD_DISABLED",
      host: effectiveHost,
      ...formatHostDecision(effectiveHost, "allow"),
    };
  }

  // 2. Scope check
  const scopeRes = isRepoInScope(effectiveRepo, policy.scope);
  if (!scopeRes.inScope) {
    return {
      action: "allow",
      reasonCode: scopeRes.reason,
      host: effectiveHost,
      ...formatHostDecision(effectiveHost, "allow"),
    };
  }

  // 3. Anti-loop native continuation check (for Stop hooks)
  if (effectiveHost !== "git-pre-push") {
    if (stdinPayload?.stop_hook_active === true || stdinPayload?.continuationActive === true) {
      return {
        action: "allow",
        reasonCode: "STOP_HOOK_ALREADY_ACTIVE",
        host: effectiveHost,
        ...formatHostDecision(effectiveHost, "allow"),
      };
    }
  }

  // 4. Git workspace & diff threshold check
  const diffOpts = {
    ignoreGlobs: policy?.trigger?.ignoreGlobs || [],
    criticalGlobs: policy?.trigger?.adaptiveEffort?.criticalGlobs || [],
    smallMaxLines: policy?.trigger?.adaptiveEffort?.smallMaxLines ?? 40,
    mediumMaxLines: policy?.trigger?.adaptiveEffort?.mediumMaxLines ?? 200,
  };
  let diffSnap;
  if (effectiveHost === "git-pre-push" && Array.isArray(prePushUpdates) && prePushUpdates.length > 0) {
    const firstPush = prePushUpdates[0];
    diffSnap = computeCommitRangeDiffSnapshot(effectiveRepo, {
      ...diffOpts,
      baseSha: firstPush.remoteSha,
      headSha: firstPush.localSha,
    });
  } else {
    diffSnap = computeWorkspaceDiffSnapshot(effectiveRepo, diffOpts);
  }

  if (!diffSnap.isGitRepo) {
    return {
      action: "allow",
      reasonCode: "NOT_A_GIT_REPO",
      host: effectiveHost,
      ...formatHostDecision(effectiveHost, "allow"),
    };
  }

  const minLines = Math.max(0, Number(policy?.trigger?.minChangedLines ?? 10));
  if (!diffSnap.hasChanges || diffSnap.effectiveFiles.length === 0 || diffSnap.effectiveLines < minLines) {
    return {
      action: "allow",
      reasonCode: "BELOW_DIFF_THRESHOLD",
      host: effectiveHost,
      diffSnap,
      ...formatHostDecision(effectiveHost, "allow"),
    };
  }

  // 5. Vendor inference & available reviewer discovery
  const resolvedHostVendor = inferHostVendor({
    host: effectiveHost,
    hostVendor,
    model: stdinPayload?.model || null,
    provider: stdinPayload?.provider || null,
    env,
  });

  const capabilities =
    capabilitiesOverride ||
    getDispatchCapabilities(effectiveRepo, {
      allowTestDrivers,
      homeDir,
      env,
    });
  const vendorRec = selectCrossVendorRecommendation({
    hostVendor: resolvedHostVendor,
    capabilities,
    policy,
  });

  const requireCrossVendor = policy?.vendor?.requireCrossVendor !== false;
  const sameVendorPolicy = policy?.vendor?.sameVendorPolicy || "fresh-context";

  if (requireCrossVendor && !vendorRec.hasCrossVendor) {
    if (sameVendorPolicy === "skip") {
      return {
        action: "allow",
        reasonCode: "NO_CROSS_VENDOR_SKIPPED",
        host: effectiveHost,
        hostVendor: resolvedHostVendor,
        diffSnap,
        ...formatHostDecision(effectiveHost, "allow"),
      };
    }
    if (sameVendorPolicy === "block") {
      const msg =
        `[cross-review guard] Cross-vendor review is required (sameVendorPolicy="block"), ` +
        `but no model from a vendor other than "${resolvedHostVendor}" is currently available.`;
      const effectiveAction =
        policy.enforcement === "remind"
          ? "remind"
          : effectiveHost === "git-pre-push" && policy.enforcement !== "strict"
          ? "remind"
          : "block";
      if (effectiveAction === "block" && effectiveHost !== "git-pre-push") {
        const maxBlocks = Math.max(0, Number(policy?.gate?.maxBlocksPerTurn ?? 1));
        const sessionKey = resolveSessionKey(effectiveHost, stdinPayload);
        const budget = checkGuardBlockBudget(effectiveRepo, {
          sessionKey,
          diffHash: diffSnap.diffHash,
          maxBlocksPerTurn: maxBlocks,
          increment: true,
          dispatchBaseDir,
          env,
          nowMs,
        });
        if (!budget.allowedToBlock) {
          return {
            action: "allow",
            reasonCode: "MAX_BLOCKS_PER_TURN_REACHED",
            host: effectiveHost,
            hostVendor: resolvedHostVendor,
            diffSnap,
            ...formatHostDecision(effectiveHost, "allow"),
          };
        }
      }
      return {
        action: effectiveAction,
        reasonCode: "NO_CROSS_VENDOR_BLOCKED",
        host: effectiveHost,
        hostVendor: resolvedHostVendor,
        diffSnap,
        reason: msg,
        ...formatHostDecision(effectiveHost, effectiveAction, msg),
      };
    }
  }

  // 6. Receipt verification (zero duplicate reviews for identical diffHash or committed HEAD)
  const receiptCheck = findValidCrossReviewReceipt(effectiveRepo, {
    diffHash: diffSnap.diffHash,
    headCommit: diffSnap.headCommit || null,
    policy,
    hostVendor: resolvedHostVendor,
    hasCrossVendorAvailable: vendorRec.hasCrossVendor,
    nowMs,
    dispatchBaseDir,
    env,
  });

  if (receiptCheck.valid) {
    const blockOn = policy?.gate?.blockOn || "unreviewed";
    if (blockOn === "blocking-issues" && receiptCheck.blockingIssuesFound) {
      // Fall through to enforce re-review after fixing blocking issues
    } else {
      return {
        action: "allow",
        reasonCode: "VALID_RECEIPT_FOUND",
        host: effectiveHost,
        hostVendor: resolvedHostVendor,
        diffSnap,
        receiptId: receiptCheck.receipt?.receiptId || null,
        ...formatHostDecision(effectiveHost, "allow"),
      };
    }
  }

  // 7. Determine action by enforcement & host
  const isBlockingIssuesCase = Boolean(receiptCheck.valid && receiptCheck.blockingIssuesFound);
  const instruction = formatReviewInstruction({
    repoRoot: effectiveRepo,
    diffSnap,
    vendorRec,
    sameVendorFreshContext: requireCrossVendor && !vendorRec.hasCrossVendor && sameVendorPolicy === "fresh-context",
    blockingIssuesFound: isBlockingIssuesCase,
  });

  if (policy.enforcement === "remind") {
    return {
      action: "remind",
      reasonCode: isBlockingIssuesCase ? "BLOCKING_ISSUES_REMIND" : "UNREVIEWED_REMIND",
      host: effectiveHost,
      hostVendor: resolvedHostVendor,
      diffSnap,
      reason: instruction,
      ...formatHostDecision(effectiveHost, "remind", instruction),
    };
  }

  if (effectiveHost === "git-pre-push" && policy.enforcement !== "strict") {
    return {
      action: "remind",
      reasonCode: "PRE_PUSH_NON_STRICT_REMIND",
      host: effectiveHost,
      hostVendor: resolvedHostVendor,
      diffSnap,
      reason: instruction,
      ...formatHostDecision(effectiveHost, "remind", instruction),
    };
  }

  // 8. Enforce per-turn block cap (`maxBlocksPerTurn`) for Stop hooks
  if (effectiveHost !== "git-pre-push") {
    const maxBlocks = Math.max(0, Number(policy?.gate?.maxBlocksPerTurn ?? 1));
    const sessionKey = resolveSessionKey(effectiveHost, stdinPayload);
    const budget = checkGuardBlockBudget(effectiveRepo, {
      sessionKey,
      diffHash: diffSnap.diffHash,
      maxBlocksPerTurn: maxBlocks,
      increment: true,
      dispatchBaseDir,
      env,
      nowMs,
    });
    if (!budget.allowedToBlock) {
      return {
        action: "allow",
        reasonCode: "MAX_BLOCKS_PER_TURN_REACHED",
        host: effectiveHost,
        hostVendor: resolvedHostVendor,
        diffSnap,
        ...formatHostDecision(effectiveHost, "allow"),
      };
    }
  }

  return {
    action: "block",
    reasonCode: isBlockingIssuesCase ? "BLOCKING_ISSUES_FOUND" : "UNREVIEWED_CHANGES",
    host: effectiveHost,
    hostVendor: resolvedHostVendor,
    diffSnap,
    reason: instruction,
    ...formatHostDecision(effectiveHost, "block", instruction),
  };
}

function main() {
  try {
    const flags = parseArgs(process.argv.slice(2));
    const host = typeof flags.host === "string" ? flags.host : "auto";
    const workflowId = typeof flags.workflow === "string" ? flags.workflow : "cross-review";
    const repoRoot = typeof flags.repo === "string" ? flags.repo : null;
    const hostVendor = typeof flags["host-vendor"] === "string" ? flags["host-vendor"] : null;
    const dispatchBaseDir = typeof flags["dispatch-dir"] === "string" ? flags["dispatch-dir"] : null;
    const homeDir = typeof flags.home === "string" ? flags.home : os.homedir();
    const allowTestDrivers = flags["allow-test-drivers"] === true || flags["allow-mock"] === true;

    const rawStdin = readStdinSafe();
    const stdinPayload = host === "git-pre-push" ? {} : parseJsonSafe(rawStdin);
    const prePushUpdates = host === "git-pre-push" ? parseGitPrePushUpdates(rawStdin) : null;

    const res = evaluateGuardHook({
      host,
      workflowId,
      repoRoot,
      hostVendor,
      stdinPayload,
      prePushUpdates,
      dispatchBaseDir,
      homeDir,
      env: process.env,
      allowTestDrivers,
    });

    if (res.stderrText) {
      process.stderr.write(res.stderrText);
    }
    if (res.stdoutObj) {
      process.stdout.write(`${JSON.stringify(res.stdoutObj)}\n`);
    }
    process.exitCode = res.exitCode ?? 0;
  } catch (err) {
    // Fail open on unexpected hook runtime crash so user terminal is never bricked
    process.stderr.write(`[agent-dispatch hook-runner warning] ${err?.message || String(err)}\n`);
    process.exitCode = 0;
  }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectEntrypoint()) {
  main();
}
