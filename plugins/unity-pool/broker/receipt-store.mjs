/**
 * External Tamper-Evident AttestationReceipt v1.0.0 Store.
 *
 * Features:
 *  - Strictly outside the Git working tree (refuses any store inside repoRoot)
 *  - Emits exact AttestationReceipt v1.0.0 records with `workspaceSnapshot.hashPolicyDigest`,
 *    flat `outcome.metrics` & `outcome.semantic`, and SHA-256 hash-chain (`recordSha256` + `prevRecordSha256`)
 *  - Full reverse-scan receipt lookup (no slice(-300/-500) truncation cliff!)
 *  - Compact `<slug8>-<hash8>` repoKey for Windows MAX_PATH safety
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { withStateLock } from "./fs-lock.mjs";
import { HASH_SPEC_VERSION, canonicalJson } from "./workspace-hash.mjs";
import { normKey, normSlash } from "./process-scan.mjs";

export const RECEIPT_SCHEMA_VERSION = "1.0.0";
export const TOOL_ID = "unity-pool-mcp";
export const TOOL_VERSION = "1.0.0";

export function computeRepoKey(mainRepoRoot) {
  const rawBase = path.basename(mainRepoRoot).replace(/[^a-zA-Z0-9_-]/g, "_") || "repo";
  const slug8 = rawBase.slice(0, 8);
  const hash8 = crypto.createHash("sha256").update(normKey(mainRepoRoot), "utf8").digest("hex").slice(0, 8);
  return `${slug8}-${hash8}`;
}

export function isPathInside(candidatePath, parentDir) {
  const rel = path.relative(normSlash(parentDir), normSlash(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function getTrustedReceiptDir(mainRepoRoot, baseDirOverride = null) {
  const base =
    baseDirOverride ||
    process.env.UNITY_POOL_RECEIPT_DIR ||
    process.env.UNITY_POOL_STATE_DIR ||
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "UnityPool");
  const dir = path.join(base, computeRepoKey(mainRepoRoot));
  if (isPathInside(dir, mainRepoRoot)) {
    throw new Error(`Refusing to store AttestationReceipts inside Git working tree: ${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Read the last non-empty JSONL line efficiently without loading the entire file.
 */
function readLastLine(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (stat.size === 0) return null;
  const fd = fs.openSync(filePath, "r");
  try {
    const chunkSize = 8192;
    let pos = stat.size;
    let acc = "";
    while (pos > 0) {
      const readLen = Math.min(chunkSize, pos);
      pos -= readLen;
      const buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, pos);
      acc = buf.toString("utf8") + acc;
      const lines = acc.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length > 1 || pos === 0) {
        return lines.length > 0 ? lines[lines.length - 1] : null;
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function sanitizeMetrics(raw) {
  if (!raw || typeof raw !== "object") return null;
  const allowed = ["passed", "failed", "skipped", "executed", "errors", "warnings", "assembliesCompiled"];
  const out = {};
  for (const k of allowed) {
    if (Number.isInteger(raw[k]) && raw[k] >= 0) out[k] = raw[k];
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeSemantic(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.parserId !== "string" || !raw.parserId) return null;
  if (typeof raw.parserVersion !== "string" || !raw.parserVersion) return null;
  if (typeof raw.assertionsPassed !== "boolean") return null;
  const out = {
    parserId: raw.parserId,
    parserVersion: raw.parserVersion,
    assertionsPassed: raw.assertionsPassed,
  };
  if (typeof raw.actualTarget === "string" && raw.actualTarget) out.actualTarget = raw.actualTarget;
  if (Array.isArray(raw.failureReasons) && raw.failureReasons.length > 0) {
    out.failureReasons = raw.failureReasons.map(String).filter(Boolean);
  }
  return out;
}

function sanitizeArtifactRefs(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = [];
  for (const item of raw) {
    if (item && typeof item.kind === "string" && typeof item.path === "string" && /^sha256:[0-9a-f]{64}$/.test(item.sha256 || "")) {
      out.push({ kind: item.kind, path: item.path, sha256: item.sha256 });
    }
  }
  return out.length > 0 ? out : null;
}

export function appendAttestationReceipt(storeDir, entry) {
  fs.mkdirSync(storeDir, { recursive: true });
  const mainRepoRoot = normSlash(entry.mainRepoRoot || entry.executedPath || process.cwd());
  if (isPathInside(storeDir, mainRepoRoot)) {
    throw new Error(`Refusing to write AttestationReceipt inside Git working tree: ${storeDir}`);
  }

  const executedPath = normSlash(entry.executedPath || mainRepoRoot);
  let headCommit = entry.headCommit || null;
  if (!headCommit) {
    try {
      headCommit = execFileSync("git", ["--no-optional-locks", "-C", executedPath, "rev-parse", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      headCommit = "0000000";
    }
  }

  const finishedAt = entry.finishedAt || new Date().toISOString();
  const startedAt = entry.startedAt || finishedAt;
  const receiptId = `rcpt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

  const rawOutput = String(entry.rawOutput ?? entry.outputSnippet ?? "");
  const outputSha256 = `sha256:${crypto.createHash("sha256").update(rawOutput, "utf8").digest("hex")}`;

  const operation = String(entry.operation || "custom");
  const argv = Array.isArray(entry.argv) ? entry.argv.map(String) : [];
  const executable = String(entry.executable || argv[0] || entry.driverId || "unity-driver");
  const workingDir = String(entry.workingDir || ".");
  const command = String(entry.command || [executable, ...argv].join(" ") || operation);
  const commandSha256 = `sha256:${crypto
    .createHash("sha256")
    .update(canonicalJson({ operation, executable, argv, workingDir }), "utf8")
    .digest("hex")}`;

  const drifted = Boolean(entry.drifted);
  const exitCode = Number.isInteger(entry.exitCode) ? entry.exitCode : 1;
  const preExecCodeHash = entry.preExecCodeHash;
  const postExecCodeHash = entry.postExecCodeHash;
  const sourceCodeHash = drifted ? `drifted:${postExecCodeHash}` : preExecCodeHash;

  const correlation = {};
  if (entry.slug) correlation.slug = entry.slug;
  if (entry.attemptId) correlation.attemptId = entry.attemptId;
  if (entry.actionId) correlation.actionId = entry.actionId;
  if (entry.challengeId) correlation.challengeId = entry.challengeId;
  if (entry.checkDefinitionDigest) correlation.checkDefinitionDigest = entry.checkDefinitionDigest;
  if (entry.jobId) correlation.jobId = entry.jobId;

  const executor = {
    toolId: entry.toolId || TOOL_ID,
    toolVersion: entry.toolVersion || TOOL_VERSION,
    driverId: entry.driverId || "unknown",
    sessionId: entry.sessionId || `pid-${process.pid}`,
    mode: entry.mode || "headless",
    hostPid: process.pid,
  };
  if (entry.slotId) executor.slotId = entry.slotId;
  if (entry.leaseId) executor.leaseId = entry.leaseId;
  if (Number.isInteger(entry.workerPid) && entry.workerPid >= 1) executor.workerPid = entry.workerPid;

  const invocation = {
    operation,
    executable,
    argv,
    command,
    commandSha256,
    workingDir,
    shellWrapped: false,
  };
  if (entry.checkId) invocation.checkId = entry.checkId;
  if (entry.params && typeof entry.params === "object" && Object.keys(entry.params).length > 0) {
    invocation.params = entry.params;
  }
  if (entry.recipeDigest) invocation.recipeDigest = entry.recipeDigest;

  const derivedStatus =
    entry.status && ["pass", "fail", "error", "timeout", "aborted"].includes(entry.status)
      ? drifted && entry.status === "pass"
        ? "fail"
        : entry.status
      : exitCode === 0 && !drifted
        ? "pass"
        : "fail";

  const outcome = {
    status: derivedStatus,
    exitCode,
    durationMs: Math.max(0, Math.round(Number(entry.durationMs || 0))),
    outputSnippet: rawOutput.trim().slice(0, 1800),
    outputSha256,
  };
  const metrics = sanitizeMetrics(entry.metrics);
  if (metrics) outcome.metrics = metrics;
  const semantic = sanitizeSemantic(entry.semantic);
  if (semantic) outcome.semantic = semantic;
  const artifactRefs = sanitizeArtifactRefs(entry.artifactRefs);
  if (artifactRefs) outcome.artifactRefs = artifactRefs;
  if (typeof entry.fullLogPath === "string" && entry.fullLogPath) outcome.fullLogPath = entry.fullLogPath;

  const body = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    receiptId,
    timestamp: finishedAt,
    startedAt,
    finishedAt,
    ...(Object.keys(correlation).length > 0 ? { correlation } : {}),
    repo: {
      mainRepoRoot,
      repoKey: computeRepoKey(mainRepoRoot),
      executedPath,
      syncedFrom: entry.syncedFrom ? normSlash(entry.syncedFrom) : null,
      headCommit,
    },
    workspaceSnapshot: {
      hashSpecVersion: HASH_SPEC_VERSION,
      hashPolicyDigest: entry.hashPolicyDigest,
      preExecCodeHash,
      postExecCodeHash,
      sourceCodeHash,
      drifted,
    },
    executor,
    invocation,
    outcome,
    ...(entry.extensions && typeof entry.extensions === "object" && Object.keys(entry.extensions).length > 0
      ? { extensions: entry.extensions }
      : {}),
  };

  const recordSha256 = `sha256:${crypto.createHash("sha256").update(canonicalJson(body), "utf8").digest("hex")}`;
  const receiptsFile = path.join(storeDir, "receipts.jsonl");

  return withStateLock(storeDir, () => {
    let prevRecordSha256 = null;
    const lastLine = readLastLine(receiptsFile);
    if (lastLine) {
      try {
        const lastRec = JSON.parse(lastLine);
        if (lastRec?.integrity?.recordSha256 && /^sha256:[0-9a-f]{64}$/.test(lastRec.integrity.recordSha256)) {
          prevRecordSha256 = lastRec.integrity.recordSha256;
        }
      } catch {}
    }

    const record = {
      ...body,
      integrity: {
        storeId: entry.storeId || "unity-pool",
        recordSha256,
        prevRecordSha256,
      },
    };
    fs.appendFileSync(receiptsFile, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  });
}

/**
 * Reverse-scan the ENTIRE receipts.jsonl file in 64 KiB chunks from EOF to byte 0.
 * Zero truncation cliff: finds even genesis receipt #1 in a 10,000-line audit log!
 */
export function findReceiptById(storeDir, receiptId) {
  const filePath = path.join(storeDir, "receipts.jsonl");
  if (!fs.existsSync(filePath) || !receiptId) return null;
  const stat = fs.statSync(filePath);
  if (stat.size === 0) return null;

  const fd = fs.openSync(filePath, "r");
  try {
    const chunkSize = 65536;
    let pos = stat.size;
    let remainder = "";
    const needle = `"receiptId":"${receiptId}"`;

    while (pos > 0) {
      const readLen = Math.min(chunkSize, pos);
      pos -= readLen;
      const buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, pos);
      const chunkStr = buf.toString("utf8") + remainder;
      const lines = chunkStr.split(/\r?\n/);
      // lines[0] may be partial unless pos === 0
      remainder = pos > 0 ? lines.shift() : "";
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes(needle)) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.receiptId === receiptId) return parsed;
        } catch {}
      }
    }
    if (remainder.trim() && remainder.includes(needle)) {
      try {
        const parsed = JSON.parse(remainder.trim());
        if (parsed && parsed.receiptId === receiptId) return parsed;
      } catch {}
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * List the most recent `limit` receipts (or all if limit === 0) scanning backwards from EOF.
 */
export function listRecentReceipts(storeDir, limit = 20) {
  const filePath = path.join(storeDir, "receipts.jsonl");
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  const slice = limit > 0 ? lines.slice(-limit) : lines;
  const out = [];
  for (const line of slice) {
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}
