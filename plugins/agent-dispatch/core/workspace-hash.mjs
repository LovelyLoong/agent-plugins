/**
 * Canonical Workspace Hash v1 (ws-hash/v1) & Dual-Hash Policy Implementation.
 *
 * Implements CONTRACTS.md Section 3 bit-for-bit:
 *   - Unicode codepoint sort (a < b ? -1 : a > b ? 1 : 0; NEVER localeCompare)
 *   - Binary exactness when a 0x00 byte appears in the first 8192 bytes; CRLF -> LF for text
 *   - Canonical hashPolicyDigest = sha256(JSON.stringify({ crlfTolerantPaths, ignorePaths }))
 *   - Dual hash scopes: codeHash (for receipts & post-review edits) vs worktreeHash (strict read-only guard)
 *   - 100% read-only on repository files; all git subprocesses capture stdio safely.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sleepMs } from "./fs-lock.mjs";

export const HASH_SPEC_VERSION = "ws-hash/v1";

const TRANSIENT_GIT_ERRNO_CODES = new Set(["EAGAIN", "EMFILE", "ENFILE", "EBUSY"]);
const WIN32_DLL_INIT_FAILED_U32 = 0xc0000142;

export function isTransientGitSpawnFailure(err, platform = process.platform) {
  if (!err || typeof err !== "object") return false;
  if (typeof err.code === "string" && TRANSIENT_GIT_ERRNO_CODES.has(err.code)) {
    return true;
  }
  const status = err.status;
  if (Number.isInteger(status) && status !== 0) {
    const u32 = status >>> 0;
    if (u32 === WIN32_DLL_INIT_FAILED_U32) {
      return true;
    }
    if (platform === "win32" && u32 >= 0xc0000000) {
      const stderrText = Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : String(err.stderr || "").trim();
      const stdoutText = Buffer.isBuffer(err.stdout)
        ? err.stdout.toString("utf8").trim()
        : String(err.stdout || "").trim();
      if (!stderrText && !stdoutText) {
        return true;
      }
    }
  }
  return false;
}

export function formatGitExecError(err) {
  if (!err || typeof err !== "object") {
    return String(err || "git command failed");
  }
  const stderrText = Buffer.isBuffer(err.stderr)
    ? err.stderr.toString("utf8").trim()
    : String(err.stderr || "").trim();
  const meta = [];
  if (Number.isInteger(err.status)) {
    const u32 = err.status >>> 0;
    const statusStr =
      err.status < 0 || err.status > 255
        ? `${err.status} (0x${u32.toString(16).toUpperCase().padStart(8, "0")})`
        : String(err.status);
    meta.push(`exitCode=${statusStr}`);
  }
  if (err.signal) {
    meta.push(`signal=${err.signal}`);
  }
  if (err.code) {
    meta.push(`code=${err.code}`);
  }
  if (Number.isInteger(err.gitAttempts) && err.gitAttempts > 1) {
    meta.push(`attempts=${err.gitAttempts}`);
  }
  const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
  if (stderrText) {
    return `${stderrText}${suffix}`;
  }
  if (meta.length > 0) {
    return `git failed${suffix}`;
  }
  return String(err.message || "git command failed").trim();
}

export function runWithGitRetry(
  fn,
  { maxRetries = 3, backoffMs = [25, 75, 150], sleep = sleepMs, platform = process.platform } = {}
) {
  const limit = Math.max(0, Math.floor(Number(maxRetries) || 0));
  for (let attempt = 0; ; attempt++) {
    try {
      return fn(attempt);
    } catch (err) {
      if (attempt < limit && isTransientGitSpawnFailure(err, platform)) {
        const delay = Array.isArray(backoffMs)
          ? (backoffMs[attempt] ?? backoffMs[backoffMs.length - 1] ?? 150)
          : 50;
        if (delay > 0 && typeof sleep === "function") {
          sleep(delay);
        }
        continue;
      }
      if (err && typeof err === "object") {
        try {
          err.gitAttempts = attempt + 1;
        } catch {}
      }
      throw err;
    }
  }
}

export function execGitSync(args, options = {}, retryOpts = {}) {
  const effectiveOpts = {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...options,
  };
  return runWithGitRetry(() => execFileSync("git", args, effectiveOpts), retryOpts);
}

export function codepointCmp(a, b) {
  const sa = String(a);
  const sb = String(b);
  let ia = 0;
  let ib = 0;
  while (ia < sa.length && ib < sb.length) {
    const ca = sa.codePointAt(ia);
    const cb = sb.codePointAt(ib);
    if (ca !== cb) return ca < cb ? -1 : 1;
    ia += ca > 0xffff ? 2 : 1;
    ib += cb > 0xffff ? 2 : 1;
  }
  return ia < sa.length ? 1 : ib < sb.length ? -1 : 0;
}

export function normRel(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

export function normSlash(p) {
  return path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
}

export function normKey(p) {
  const s = normSlash(p);
  return process.platform === "win32" ? s.toLowerCase() : s;
}

export function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

export function sha256Digest(bufOrStr) {
  return `sha256:${sha256Hex(bufOrStr)}`;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort(codepointCmp);
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  }
  return `{${parts.join(",")}}`;
}

export function normalizeIgnorePattern(raw) {
  let p = normRel(raw);
  if (!p) return "";
  if (p.endsWith("/**")) {
    p = `${p.slice(0, -3)}/`;
  }
  return p;
}

export function canonicalizeHashPolicy(policy = {}) {
  const dedupSort = (arr) =>
    [...new Set((Array.isArray(arr) ? arr : []).map(normalizeIgnorePattern).filter(Boolean))].sort(
      codepointCmp
    );
  const canonical = {
    crlfTolerantPaths: dedupSort(policy.crlfTolerantPaths),
    ignorePaths: dedupSort(policy.ignorePaths),
  };
  const json = JSON.stringify(canonical);
  const digest = sha256Digest(Buffer.from(json, "utf8"));
  return { canonical, json, digest };
}

export function normalizeBytesForHash(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return buf;
  }
  let crlfCount = 0;
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) crlfCount++;
  }
  if (crlfCount === 0) return buf;
  const out = Buffer.allocUnsafe(buf.length - crlfCount);
  let w = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue;
    out[w++] = buf[i];
  }
  return out;
}

export function matchesIgnorePath(rel, ignorePaths) {
  const nRel = normRel(rel);
  for (const p of ignorePaths) {
    if (p.endsWith("/")) {
      if (nRel.startsWith(p)) return true;
    } else if (nRel === p) {
      return true;
    }
  }
  return false;
}

export function hashVirtualWorkspace(headCommit, entries, policy = {}) {
  const { canonical, digest: hashPolicyDigest } = canonicalizeHashPolicy(policy);
  const dedup = new Map();
  for (const raw of entries) {
    const rel = normRel(raw.rel);
    if (matchesIgnorePath(rel, canonical.ignorePaths)) continue;
    const prev = dedup.get(rel);
    if (!prev || raw.kind === "file") {
      dedup.set(rel, { ...raw, rel });
    }
  }
  const sorted = [...dedup.values()].sort((a, b) => codepointCmp(a.rel, b.rel));
  const h = crypto.createHash("sha256");
  h.update(`HEAD:${headCommit}\n`);
  for (const entry of sorted) {
    if (entry.kind === "file") {
      const buf = Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content, entry.encoding || "utf8");
      const fh = sha256Hex(normalizeBytesForHash(buf));
      h.update(`F:${entry.rel}:${fh}\n`);
    } else {
      h.update(`D:${entry.rel}\n`);
    }
  }
  return {
    hash: `sha256:${h.digest("hex")}`,
    hashPolicyDigest,
    headCommit,
    sortedRels: sorted.map((e) => e.rel),
  };
}

export function resolveGitRoots(startDir = process.cwd()) {
  try {
    const topRaw = execGitSync(["--no-optional-locks", "-C", startDir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim();
    const commonRaw = execGitSync(
      ["--no-optional-locks", "-C", startDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8" }
    ).trim();
    const headCommit = execGitSync(["--no-optional-locks", "-C", topRaw, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const cwdRoot = normSlash(topRaw);
    const commonGitDir = normSlash(commonRaw);
    const mainRepoRoot = commonGitDir.toLowerCase().endsWith("/.git")
      ? normSlash(path.dirname(commonGitDir))
      : cwdRoot;
    return {
      isGitRepo: true,
      cwdRoot,
      mainRepoRoot,
      commonGitDir,
      headCommit,
      repoKey: computeRepoKey(mainRepoRoot),
    };
  } catch {
    return {
      isGitRepo: false,
      cwdRoot: normSlash(startDir),
      mainRepoRoot: null,
      commonGitDir: null,
      headCommit: null,
      repoKey: null,
    };
  }
}

export function computeRepoKey(mainRepoRoot) {
  const slug = path.basename(normSlash(mainRepoRoot)).replace(/[^a-zA-Z0-9_-]/g, "_") || "repo";
  const shortSlug = slug.slice(0, 8);
  const hash8 = sha256Hex(normKey(mainRepoRoot)).slice(0, 8);
  return `${shortSlug}-${hash8}`;
}

export function listChangedFiles(repoRoot, { ignorePaths = [] } = {}) {
  const { canonical } = canonicalizeHashPolicy({ ignorePaths });
  const buf = execGitSync([
    "--no-optional-locks",
    "-C",
    repoRoot,
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
  ]);
  const rawEntries = buf.toString("utf8").split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    const xy = entry.slice(0, 2);
    const rel = normRel(entry.slice(3));
    let origRel = null;
    if (xy.includes("R") || xy.includes("C")) {
      origRel = normRel(rawEntries[++i] || "");
    }
    if (matchesIgnorePath(rel, canonical.ignorePaths)) continue;
    files.push({ status: xy.trim() || "M", path: rel, origPath: origRel });
  }
  files.sort((a, b) => codepointCmp(a.path, b.path));
  return files;
}

export function computeWorkspaceHash(repoRoot, policy = {}) {
  const { canonical, digest: hashPolicyDigest } = canonicalizeHashPolicy(policy);
  const headCommit = execGitSync(["--no-optional-locks", "-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const buf = execGitSync([
    "--no-optional-locks",
    "-C",
    repoRoot,
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
  ]);
  const rawEntries = buf.toString("utf8").split("\0").filter(Boolean);
  const crlfSet = new Set(canonical.crlfTolerantPaths);
  const dedup = new Map();

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    const xy = entry.slice(0, 2);
    const rel = normRel(entry.slice(3));

    if (xy.includes("R") || xy.includes("C")) {
      const origRel = normRel(rawEntries[++i] || "");
      if (origRel && !matchesIgnorePath(origRel, canonical.ignorePaths)) {
        if (!dedup.has(origRel)) {
          dedup.set(origRel, { kind: "delete", rel: origRel });
        }
      }
    }

    if (matchesIgnorePath(rel, canonical.ignorePaths)) continue;

    if (crlfSet.has(rel) && xy !== "??") {
      try {
        const diffOut = execGitSync(
          ["--no-optional-locks", "-C", repoRoot, "diff", "HEAD", "--ignore-cr-at-eol", "--", rel],
          { encoding: "utf8" }
        );
        if (diffOut.trim().length === 0) continue;
      } catch {
        // Fall through to normal hashing if diff check errors
      }
    }

    const abs = path.join(repoRoot, rel);
    let isRegFile = false;
    try {
      isRegFile = fs.existsSync(abs) && fs.statSync(abs).isFile();
    } catch {
      isRegFile = false;
    }

    if (isRegFile) {
      dedup.set(rel, { kind: "file", rel, abs });
    } else if (!dedup.has(rel)) {
      dedup.set(rel, { kind: "delete", rel });
    }
  }

  const sorted = [...dedup.values()].sort((a, b) => codepointCmp(a.rel, b.rel));
  const h = crypto.createHash("sha256");
  h.update(`HEAD:${headCommit}\n`);
  for (const item of sorted) {
    if (item.kind === "file") {
      const content = fs.readFileSync(item.abs);
      const fh = sha256Hex(normalizeBytesForHash(content));
      h.update(`F:${item.rel}:${fh}\n`);
    } else {
      h.update(`D:${item.rel}\n`);
    }
  }

  return {
    hash: `sha256:${h.digest("hex")}`,
    hashSpecVersion: HASH_SPEC_VERSION,
    hashPolicyDigest,
    headCommit,
    policy: canonical,
    entryCount: sorted.length,
  };
}

export function buildCodeHashPolicy({ profile = {}, docScopeGlobs = [] } = {}) {
  const hp = profile.hashPolicy || {};
  return {
    ignorePaths: [
      ...(hp.scratchPrefixes || []),
      ...(Array.isArray(docScopeGlobs) ? docScopeGlobs : []),
      ...(hp.sideEffectIgnorePaths || []),
    ],
    crlfTolerantPaths: [...(hp.crlfTolerantPaths || [])],
  };
}

export function buildWorktreeHashPolicy({ profile = {}, allowedWritePaths = [] } = {}) {
  const hp = profile.hashPolicy || {};
  return {
    ignorePaths: [
      ...(Array.isArray(allowedWritePaths) ? allowedWritePaths : []),
      ...(hp.sideEffectIgnorePaths || []),
    ],
    crlfTolerantPaths: [...(hp.crlfTolerantPaths || [])],
  };
}
