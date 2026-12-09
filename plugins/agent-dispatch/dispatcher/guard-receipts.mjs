/**
 * Out-of-Repo Guard Workflow Diff-Hash & Tamper-Evident Receipt Store.
 *
 * Strictly zero coupling to any model provider, CLI binary, or project domain.
 * Provider/model -> vendor inference is delegated exclusively to ./drivers/vendor-map.mjs.
 *
 * Responsibilities:
 *   - Compute deterministic `diffHash` & effective changed line counts (filtering `ignoreGlobs`)
 *     and adaptive effort recommendations (`low` / `medium` / `high` / `xhigh` + `critical` profile).
 *   - Issue tamper-evident SHA-256 hash-chained out-of-repo receipts whenever a read-only
 *     standalone dispatch completes on a Git workspace with effective code changes.
 *   - Verify receipts on Stop / pre-push guard checks (guaranteeing zero duplicate reviews when
 *     code has not changed since the last valid read-only review).
 *   - Track per-turn block budget (`maxBlocksPerTurn`) strictly outside the repo tree.
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonSafe, sleepMs, withStateLock, writeJsonAtomic } from "../core/fs-lock.mjs";
import { matchGlob } from "../core/gate.mjs";
import { loadGuardWorkflowConfig } from "../core/workflows.mjs";
import {
  canonicalJson,
  codepointCmp,
  isTransientGitSpawnFailure,
  normRel,
  normSlash,
  normalizeBytesForHash,
  resolveGitRoots,
  sha256Digest,
} from "../core/workspace-hash.mjs";
import { resolveDispatchStoreDir } from "./driver-interface.mjs";
import { inferModelVendor } from "./drivers/vendor-map.mjs";

const GUARD_WORKFLOW_ID = "cross-review";

function runGit(cwd, args) {
  const backoffs = [25, 75, 150];
  let lastRes = null;
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    const res = spawnSync("git", ["--no-optional-locks", "-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    lastRes = res;
    if (res.status === 0 && !res.error) {
      return res;
    }
    const candidateErr = {
      status: res.status,
      code: res.error?.code,
      stderr: res.stderr,
      stdout: res.stdout,
    };
    if (attempt < backoffs.length && isTransientGitSpawnFailure(candidateErr)) {
      sleepMs(backoffs[attempt]);
      continue;
    }
    return res;
  }
  return lastRes;
}

function parsePorcelainZ(stdout) {
  const tokens = String(stdout || "").split("\0").filter((t) => t.length > 0);
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.length < 4) continue;
    const xy = tok.slice(0, 2);
    const rel = normRel(tok.slice(3));
    const isUntracked = xy === "??";
    if (xy.includes("R") || xy.includes("C")) {
      const origRel = i + 1 < tokens.length ? normRel(tokens[++i]) : null;
      if (origRel) out.push({ rel: origRel, status: "D", untracked: false });
    }
    out.push({ rel, status: xy.trim() || "M", untracked: isUntracked });
  }
  return out;
}

function parseNumstatMap(stdout) {
  const map = new Map();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 1 : Number.parseInt(parts[0], 10) || 0;
    const deleted = parts[1] === "-" ? 1 : Number.parseInt(parts[1], 10) || 0;
    const rel = normRel(parts[parts.length - 1]);
    map.set(rel, (map.get(rel) || 0) + added + deleted);
  }
  return map;
}

function countFileLinesSafe(absPath) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return 0;
    if (stat.size === 0) return 0;
    const buf = fs.readFileSync(absPath);
    const sampleLen = Math.min(buf.length, 4096);
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) return 1; // binary file counts as 1 changed unit
    }
    let lines = 1;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) lines++;
    }
    if (buf[buf.length - 1] === 0x0a && lines > 1) lines--;
    return lines;
  } catch {
    return 0;
  }
}

function matchesAnyGlob(rel, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  return globs.some((g) => matchGlob(rel, normRel(String(g))));
}

export function computeWorkspaceDiffSnapshot(
  repoRoot,
  {
    ignoreGlobs = [],
    criticalGlobs = [],
    smallMaxLines = 40,
    mediumMaxLines = 200,
  } = {}
) {
  const roots = resolveGitRoots(repoRoot);
  if (!roots.isGitRepo) {
    return {
      isGitRepo: false,
      workspaceRoot: normSlash(path.resolve(repoRoot)),
      mainRepoRoot: normSlash(path.resolve(repoRoot)),
      headCommit: null,
      hasChanges: false,
      diffHash: null,
      totalChangedFiles: 0,
      effectiveFiles: [],
      ignoredFiles: [],
      effectiveLines: 0,
      isCritical: false,
      criticalMatches: [],
      recommendedEffort: "low",
      recommendedProfile: null,
    };
  }

  const cwd = roots.cwdRoot;
  const headRes = runGit(cwd, ["rev-parse", "HEAD"]);
  const hasHead = headRes.status === 0 && /^[0-9a-f]{40}$/i.test((headRes.stdout || "").trim());
  const headCommit = hasHead ? headRes.stdout.trim().toLowerCase() : "UNBORN";

  const statusRes = runGit(cwd, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"]);
  if (statusRes.status !== 0) {
    return {
      isGitRepo: true,
      workspaceRoot: normSlash(cwd),
      mainRepoRoot: normSlash(roots.mainRepoRoot),
      headCommit,
      hasChanges: false,
      diffHash: null,
      totalChangedFiles: 0,
      effectiveFiles: [],
      ignoredFiles: [],
      effectiveLines: 0,
      isCritical: false,
      criticalMatches: [],
      recommendedEffort: "low",
      recommendedProfile: null,
      error: (statusRes.stderr || "git status failed").trim(),
    };
  }

  const rawEntries = parsePorcelainZ(statusRes.stdout);
  const dedup = new Map();
  for (const ent of rawEntries) {
    const prev = dedup.get(ent.rel);
    if (!prev || (!ent.untracked && prev.untracked)) {
      dedup.set(ent.rel, ent);
    }
  }

  const effectiveEntries = [];
  const ignoredFiles = [];
  for (const ent of dedup.values()) {
    if (matchesAnyGlob(ent.rel, ignoreGlobs)) {
      ignoredFiles.push(ent.rel);
      continue;
    }
    effectiveEntries.push(ent);
  }
  effectiveEntries.sort((a, b) => codepointCmp(a.rel, b.rel));
  ignoredFiles.sort(codepointCmp);

  if (effectiveEntries.length === 0) {
    return {
      isGitRepo: true,
      workspaceRoot: normSlash(cwd),
      mainRepoRoot: normSlash(roots.mainRepoRoot),
      headCommit,
      hasChanges: false,
      diffHash: null,
      totalChangedFiles: dedup.size,
      effectiveFiles: [],
      ignoredFiles,
      effectiveLines: 0,
      isCritical: false,
      criticalMatches: [],
      recommendedEffort: "low",
      recommendedProfile: null,
    };
  }

  // Compute changed line counts for tracked files via git diff --numstat
  let numstatMap = new Map();
  if (hasHead) {
    const diffRes = runGit(cwd, ["-c", "core.quotepath=false", "diff", "--numstat", "HEAD"]);
    if (diffRes.status === 0) numstatMap = parseNumstatMap(diffRes.stdout);
  } else {
    const cachedRes = runGit(cwd, ["-c", "core.quotepath=false", "diff", "--numstat", "--cached"]);
    const workRes = runGit(cwd, ["-c", "core.quotepath=false", "diff", "--numstat"]);
    numstatMap = parseNumstatMap(`${cachedRes.stdout || ""}\n${workRes.stdout || ""}`);
  }

  let effectiveLines = 0;
  const criticalMatches = [];
  const hasher = crypto.createHash("sha256");
  hasher.update(`HEAD:${headCommit}\n`);

  for (const ent of effectiveEntries) {
    const abs = path.join(cwd, ent.rel);
    let existsAsFile = false;
    try {
      existsAsFile = fs.statSync(abs).isFile();
    } catch {
      existsAsFile = false;
    }

    if (existsAsFile) {
      const buf = fs.readFileSync(abs);
      const fh = crypto.createHash("sha256").update(normalizeBytesForHash(buf)).digest("hex");
      hasher.update(`F:${ent.rel}:${fh}\n`);
    } else {
      hasher.update(`D:${ent.rel}\n`);
    }

    if (ent.untracked) {
      effectiveLines += existsAsFile ? countFileLinesSafe(abs) : 0;
    } else if (numstatMap.has(ent.rel)) {
      effectiveLines += numstatMap.get(ent.rel);
    } else if (existsAsFile) {
      effectiveLines += countFileLinesSafe(abs);
    } else {
      effectiveLines += 1;
    }

    if (matchesAnyGlob(ent.rel, criticalGlobs)) {
      criticalMatches.push(ent.rel);
    }
  }

  const isCritical = criticalMatches.length > 0;
  let recommendedEffort = "high";
  let recommendedProfile = null;
  if (isCritical) {
    recommendedEffort = "xhigh";
    recommendedProfile = "critical";
  } else if (effectiveLines <= smallMaxLines) {
    recommendedEffort = "low";
  } else if (effectiveLines <= mediumMaxLines) {
    recommendedEffort = "medium";
  }

  return {
    isGitRepo: true,
    workspaceRoot: normSlash(cwd),
    mainRepoRoot: normSlash(roots.mainRepoRoot),
    headCommit,
    hasChanges: true,
    diffHash: `sha256:${hasher.digest("hex")}`,
    totalChangedFiles: dedup.size,
    effectiveFiles: effectiveEntries.map((e) => e.rel),
    ignoredFiles,
    effectiveLines,
    isCritical,
    criticalMatches,
    recommendedEffort,
    recommendedProfile,
  };
}

export function detectBlockingIssuesFromOutput(outputText = "", parsedOutput = null) {
  if (parsedOutput && typeof parsedOutput === "object" && !Array.isArray(parsedOutput)) {
    const verdict = String(parsedOutput.verdict || parsedOutput.reviewOutcome || "").toUpperCase();
    if (verdict === "FAIL" || verdict === "BLOCKED") return true;
    if (Array.isArray(parsedOutput.blockingIssues) && parsedOutput.blockingIssues.length > 0) return true;
    if (Array.isArray(parsedOutput.issues)) {
      const hasBlocking = parsedOutput.issues.some((it) => {
        const sev = String(it?.severity || it?.level || "").toLowerCase();
        return sev === "p0" || sev === "p1" || sev === "blocking" || sev === "blocker" || sev === "critical";
      });
      if (hasBlocking) return true;
    }
    if (verdict === "PASS") return false;
  }

  const text = String(outputText || "");
  if (!text.trim()) return false;
  if (/\b(?:verdict|conclusion)\s*[:：]\s*\*{0,2}\s*FAIL\b/i.test(text)) return true;

  // Match whole-body empty markers only (so a real finding containing "none" in prose is NOT suppressed)
  const EMPTY_BODY_RE = /^(?:none(?:\s+found)?|nil|null|n\/a|0|no\s+(?:blocking\s+)?issues?(?:\s+found)?|无|没有|未发现)[.!。，,;；\s]*$/i;
  const lines = text.split(/\r?\n/);
  let inBlockingSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Detect Markdown section headings: e.g. "## P0", "### P1 Findings", "### P2"
    const headingMatch = line.match(/^#{1,6}\s*(.+)$/);
    if (headingMatch) {
      const heading = headingMatch[1].trim();
      inBlockingSection = /^(?:P0|P1|BLOCKING)\b/i.test(heading);
      continue;
    }

    if (inBlockingSection) {
      const stripped = line.replace(/^[-*•\d.)]+\s*/, "").trim();
      if (stripped.length > 0 && !EMPTY_BODY_RE.test(stripped)) {
        return true;
      }
      continue;
    }

    const m = line.match(/^(?:[-*•]\s*)?(?:\*{0,2}\[?\s*(P0|P1|BLOCKING)\s*\]?\*{0,2})\s*[:：-]\s*(.+)$/i);
    if (!m) continue;
    const body = m[2].trim();
    if (body.length > 0 && !EMPTY_BODY_RE.test(body)) {
      return true;
    }
  }
  return false;
}

export function computeCommitRangeDiffSnapshot(
  repoRoot,
  {
    baseSha = null,
    headSha = "HEAD",
    ignoreGlobs = [],
    criticalGlobs = [],
    smallMaxLines = 40,
    mediumMaxLines = 200,
  } = {}
) {
  const roots = resolveGitRoots(repoRoot);
  if (!roots.isGitRepo) {
    return { isGitRepo: false, hasChanges: false, diffHash: null, effectiveFiles: [], effectiveLines: 0 };
  }
  const cwd = roots.cwdRoot;
  const zeroRe = /^0{40}$/;
  const resolvedHeadRes = runGit(cwd, ["rev-parse", headSha]);
  if (resolvedHeadRes.status !== 0) {
    return { isGitRepo: true, hasChanges: false, diffHash: null, effectiveFiles: [], effectiveLines: 0 };
  }
  const resolvedHead = resolvedHeadRes.stdout.trim().toLowerCase();
  const hasBase = Boolean(baseSha && !zeroRe.test(baseSha));

  const numstatArgs = hasBase
    ? ["-c", "core.quotepath=false", "diff", "--numstat", `${baseSha}..${resolvedHead}`]
    : ["-c", "core.quotepath=false", "diff-tree", "--no-commit-id", "--numstat", "-r", "--root", resolvedHead];
  const diffRes = runGit(cwd, numstatArgs);
  if (diffRes.status !== 0) {
    return { isGitRepo: true, hasChanges: false, diffHash: null, effectiveFiles: [], effectiveLines: 0 };
  }

  const numstatMap = parseNumstatMap(diffRes.stdout);
  const effectiveFiles = [];
  const ignoredFiles = [];
  let effectiveLines = 0;
  const criticalMatches = [];

  for (const [rel, lines] of numstatMap.entries()) {
    if (matchesAnyGlob(rel, ignoreGlobs)) {
      ignoredFiles.push(rel);
      continue;
    }
    effectiveFiles.push(rel);
    effectiveLines += lines;
    if (matchesAnyGlob(rel, criticalGlobs)) {
      criticalMatches.push(rel);
    }
  }
  effectiveFiles.sort(codepointCmp);
  ignoredFiles.sort(codepointCmp);

  if (effectiveFiles.length === 0) {
    return {
      isGitRepo: true,
      workspaceRoot: normSlash(cwd),
      mainRepoRoot: normSlash(roots.mainRepoRoot),
      headCommit: resolvedHead,
      hasChanges: false,
      diffHash: null,
      effectiveFiles: [],
      ignoredFiles,
      effectiveLines: 0,
      isCritical: false,
      criticalMatches: [],
      recommendedEffort: "low",
      recommendedProfile: null,
    };
  }

  const hasher = crypto.createHash("sha256");
  hasher.update(`COMMIT_RANGE:${hasBase ? baseSha.toLowerCase() : "ROOT"}..${resolvedHead}\n`);
  for (const rel of effectiveFiles) {
    const showRes = runGit(cwd, ["rev-parse", `${resolvedHead}:${rel}`]);
    const blobSha = showRes.status === 0 ? showRes.stdout.trim() : "DELETED";
    hasher.update(`C:${rel}:${blobSha}\n`);
  }

  const isCritical = criticalMatches.length > 0;
  let recommendedEffort = "high";
  let recommendedProfile = null;
  if (isCritical) {
    recommendedEffort = "xhigh";
    recommendedProfile = "critical";
  } else if (effectiveLines <= smallMaxLines) {
    recommendedEffort = "low";
  } else if (effectiveLines <= mediumMaxLines) {
    recommendedEffort = "medium";
  }

  return {
    isGitRepo: true,
    workspaceRoot: normSlash(cwd),
    mainRepoRoot: normSlash(roots.mainRepoRoot),
    headCommit: resolvedHead,
    hasChanges: true,
    diffHash: `sha256:${hasher.digest("hex")}`,
    effectiveFiles,
    ignoredFiles,
    effectiveLines,
    isCritical,
    criticalMatches,
    recommendedEffort,
    recommendedProfile,
  };
}

function resolveGuardReceiptFile(repoRoot, { dispatchBaseDir = null, env = process.env } = {}) {
  const roots = resolveGitRoots(repoRoot);
  const workspaceRoot = roots.isGitRepo ? roots.cwdRoot : path.resolve(repoRoot);
  const mainRepoRoot = roots.isGitRepo ? roots.mainRepoRoot : workspaceRoot;
  const storeDir = resolveDispatchStoreDir({
    repoRoot: mainRepoRoot,
    slug: "_guard",
    actionId: GUARD_WORKFLOW_ID,
    dispatchBaseDir,
    cwdRoot: workspaceRoot,
    env,
  });
  const guardDir = path.join(storeDir, "receipts");
  return {
    roots,
    workspaceRoot,
    mainRepoRoot,
    storeDir,
    guardDir,
    receiptPath: path.join(guardDir, `${GUARD_WORKFLOW_ID}.jsonl`),
    stateDir: path.join(storeDir, "state"),
  };
}

function readChainedReceipts(receiptPath) {
  if (!fs.existsSync(receiptPath)) return [];
  const lines = fs
    .readFileSync(receiptPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const out = [];
  let expectedPrev = "GENESIS";
  let chainIntact = true;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const { entryHash, ...withoutHash } = obj;
      const computed = sha256Digest(Buffer.from(canonicalJson(withoutHash), "utf8"));
      const validLink = chainIntact && obj.prevHash === expectedPrev && entryHash === computed;
      if (!validLink) chainIntact = false;
      out.push({ record: obj, integrityValid: validLink });
      expectedPrev = typeof entryHash === "string" ? entryHash : "__BROKEN__";
    } catch {
      chainIntact = false;
    }
  }
  return out;
}

export function recordCrossReviewReceipt(
  repoRoot,
  {
    target = null,
    driver = null,
    roleId = "reviewer",
    isolationMode = "read-only",
    outputText = "",
    parsedOutput = null,
    jobId = null,
    hostVendor = null,
    expectedDiffHash = null,
    dispatchBaseDir = null,
    homeDir = os.homedir(),
    env = process.env,
    nowMs = Date.now(),
  } = {}
) {
  if (isolationMode !== "read-only") return null;
  if (typeof outputText !== "string" || outputText.trim().length === 0) return null;

  const { config } = loadGuardWorkflowConfig(GUARD_WORKFLOW_ID, { repoRoot, homeDir, env });
  const snap = computeWorkspaceDiffSnapshot(repoRoot, {
    ignoreGlobs: config?.trigger?.ignoreGlobs || [],
    criticalGlobs: config?.trigger?.adaptiveEffort?.criticalGlobs || [],
    smallMaxLines: config?.trigger?.adaptiveEffort?.smallMaxLines ?? 40,
    mediumMaxLines: config?.trigger?.adaptiveEffort?.mediumMaxLines ?? 200,
  });
  if (!snap.isGitRepo) {
    return null;
  }
  // If workspace drifted while reviewer was running, refuse to stamp receipt for unseen edits!
  if (expectedDiffHash && snap.diffHash !== expectedDiffHash) {
    return null;
  }
  // Allow stamping receipt for either dirty diffHash OR clean HEAD commit (for strict pre-push after commit)
  const effectiveDiffHash = snap.hasChanges && snap.diffHash ? snap.diffHash : `head:${snap.headCommit}`;
  if (!snap.hasChanges && (!snap.headCommit || snap.headCommit === "UNBORN")) {
    return null;
  }

  const paths = resolveGuardReceiptFile(repoRoot, { dispatchBaseDir, env });
  fs.mkdirSync(paths.guardDir, { recursive: true });

  const ttlMin = Math.max(1, Number(config?.gate?.receiptTtlMinutes) || 60);
  const reviewerProvider = target?.provider ? String(target.provider) : "unknown";
  const reviewerModel = target?.model ? String(target.model) : "unknown";
  const reviewerVendor = inferModelVendor({
    provider: reviewerProvider,
    model: reviewerModel,
    vendor: target?.vendor || null,
  });
  const blockingIssuesFound = detectBlockingIssuesFromOutput(outputText, parsedOutput);
  const receiptId = `gr_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

  const written = withStateLock(paths.guardDir, () => {
    const existing = readChainedReceipts(paths.receiptPath);
    const prevHash =
      existing.length > 0 && existing[existing.length - 1].record?.entryHash
        ? existing[existing.length - 1].record.entryHash
        : "GENESIS";

    const payload = {
      schemaVersion: "1.0.0",
      receiptId,
      workflowId: GUARD_WORKFLOW_ID,
      workspaceRoot: snap.workspaceRoot,
      headCommit: snap.headCommit,
      diffHash: effectiveDiffHash,
      effectiveFilesCount: snap.effectiveFiles.length,
      effectiveLines: snap.effectiveLines,
      isolationMode: "read-only",
      roleId: String(roleId || "reviewer"),
      driver: driver ? String(driver) : null,
      reviewerTarget: `${reviewerProvider}:${reviewerModel}`,
      reviewerProvider,
      reviewerModel,
      reviewerVendor,
      hostVendor: hostVendor || null,
      blockingIssuesFound,
      jobId: jobId || null,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMin * 60_000).toISOString(),
      prevHash,
    };
    const entryHash = sha256Digest(Buffer.from(canonicalJson(payload), "utf8"));
    const fullRecord = { ...payload, entryHash };
    fs.appendFileSync(paths.receiptPath, `${JSON.stringify(fullRecord)}\n`, "utf8");
    return fullRecord;
  });

  return {
    receiptId: written.receiptId,
    diffHash: written.diffHash,
    reviewerVendor: written.reviewerVendor,
    reviewerTarget: written.reviewerTarget,
    blockingIssuesFound: written.blockingIssuesFound,
    expiresAt: written.expiresAt,
    receiptPath: normSlash(paths.receiptPath),
  };
}

export function findValidCrossReviewReceipt(
  repoRoot,
  {
    diffHash,
    headCommit = null,
    policy,
    hostVendor = "unknown",
    hasCrossVendorAvailable = true,
    nowMs = Date.now(),
    dispatchBaseDir = null,
    env = process.env,
  } = {}
) {
  if (!diffHash) return { valid: false, reason: "NO_DIFF_HASH", receipt: null };
  let paths;
  try {
    paths = resolveGuardReceiptFile(repoRoot, { dispatchBaseDir, env });
  } catch (err) {
    return { valid: false, reason: err?.code || "STORE_ERROR", receipt: null };
  }
  const entries = readChainedReceipts(paths.receiptPath);
  const requireCrossVendor = policy?.vendor?.requireCrossVendor !== false;
  const sameVendorPolicy = policy?.vendor?.sameVendorPolicy || "fresh-context";

  let lastMismatchReason = "NO_MATCHING_RECEIPT";
  for (let i = entries.length - 1; i >= 0; i--) {
    const { record, integrityValid } = entries[i];
    if (!integrityValid) {
      lastMismatchReason = "RECEIPT_CHAIN_TAMPERED";
      continue;
    }
    if (record.diffHash !== diffHash && !(headCommit && record.diffHash === `head:${headCommit}`)) continue;
    if (record.isolationMode !== "read-only") {
      lastMismatchReason = "NOT_READ_ONLY";
      continue;
    }
    const expMs = Date.parse(record.expiresAt || "");
    if (!Number.isFinite(expMs) || nowMs > expMs) {
      lastMismatchReason = "RECEIPT_EXPIRED";
      continue;
    }
    const reviewerUnknown = !record.reviewerVendor || record.reviewerVendor === "unknown";
    const isSameVendor =
      hostVendor !== "unknown" &&
      !reviewerUnknown &&
      record.reviewerVendor === hostVendor;

    if (requireCrossVendor && (isSameVendor || (reviewerUnknown && hasCrossVendorAvailable))) {
      if (hasCrossVendorAvailable) {
        lastMismatchReason = reviewerUnknown ? "UNKNOWN_VENDOR_RECEIPT_REJECTED" : "SAME_VENDOR_RECEIPT_REJECTED";
        continue;
      }
      if (sameVendorPolicy === "block") {
        lastMismatchReason = "CROSS_VENDOR_REQUIRED_UNAVAILABLE";
        continue;
      }
      // sameVendorPolicy === "fresh-context" (or "skip") accepts a fresh-context sub-invocation receipt
    }

    return {
      valid: true,
      reason: "VALID_RECEIPT",
      receipt: record,
      blockingIssuesFound: Boolean(record.blockingIssuesFound),
    };
  }

  return { valid: false, reason: lastMismatchReason, receipt: null, blockingIssuesFound: false };
}

export function checkGuardBlockBudget(
  repoRoot,
  {
    sessionKey,
    diffHash,
    maxBlocksPerTurn = 1,
    increment = false,
    dispatchBaseDir = null,
    env = process.env,
    nowMs = Date.now(),
  } = {}
) {
  if (!sessionKey || !diffHash) {
    return { allowedToBlock: maxBlocksPerTurn > 0, count: 0, maxBlocksPerTurn };
  }
  const paths = resolveGuardReceiptFile(repoRoot, { dispatchBaseDir, env });
  fs.mkdirSync(paths.stateDir, { recursive: true });
  const statePath = path.join(paths.stateDir, "blocks.json");
  const key = `${sessionKey}::${diffHash}`;

  return withStateLock(paths.stateDir, () => {
    const data = readJsonSafe(statePath, { schemaVersion: "1.0.0", entries: {} }) || {
      schemaVersion: "1.0.0",
      entries: {},
    };
    if (!data.entries || typeof data.entries !== "object") data.entries = {};

    // Prune stale entries older than 24h to keep file tiny
    for (const [k, v] of Object.entries(data.entries)) {
      if (nowMs - Number(v?.updatedAtMs || 0) > 24 * 60 * 60 * 1000) {
        delete data.entries[k];
      }
    }

    const prevCount = Number(data.entries[key]?.count || 0);
    const allowedToBlock = prevCount < maxBlocksPerTurn;
    let nextCount = prevCount;
    if (increment && allowedToBlock) {
      nextCount = prevCount + 1;
      data.entries[key] = { count: nextCount, updatedAtMs: nowMs };
      writeJsonAtomic(statePath, data);
    }
    return { allowedToBlock, count: nextCount, previousCount: prevCount, maxBlocksPerTurn };
  });
}
