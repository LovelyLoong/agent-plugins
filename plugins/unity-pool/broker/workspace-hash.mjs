/**
 * Independent ws-hash/v1 canonical workspace source hasher & hashPolicyDigest calculator.
 *
 * Zero hardcoded project/workflow ignore paths: callers pass `{ ignorePaths, crlfTolerantPaths }`,
 * and every computation stamps the deterministic `hashPolicyDigest` alongside the workspace hash.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const HASH_SPEC_VERSION = "ws-hash/v1";

export function normRel(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

/** Strict Unicode scalar codepoint order (U+E000 < U+10000; NEVER localeCompare or UTF-16 `<`). */
export function codepointCmp(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i);
    const cpB = b.codePointAt(j);
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

/** Recursive canonical JSON serializer using Unicode codepoint key sorting (omits undefined values). */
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

/**
 * Canonicalize a hash policy into deterministic alphabetical JSON and compute `hashPolicyDigest`.
 */
export function canonicalizeHashPolicy(policy = {}) {
  const dedupSort = (arr) =>
    [...new Set((Array.isArray(arr) ? arr : []).map(normalizeIgnorePattern).filter(Boolean))].sort(codepointCmp);
  const canonical = {
    crlfTolerantPaths: dedupSort(policy.crlfTolerantPaths),
    ignorePaths: dedupSort(policy.ignorePaths),
  };
  const json = JSON.stringify(canonical);
  const digest = `sha256:${sha256Hex(Buffer.from(json, "utf8"))}`;
  return { canonical, json, digest };
}

/**
 * Git-compatible binary heuristic: NUL byte (0x00) in first 8192 bytes => byte-exact binary.
 * Otherwise text: strip every 0x0D immediately preceding 0x0A (CRLF -> LF on raw bytes).
 */
export function normalizeBytesForHash(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0x00) return buf;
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

export function isIgnoredByPolicy(rel, ignorePaths) {
  for (const p of ignorePaths) {
    if (p.endsWith("/")) {
      if (rel.startsWith(p)) return true;
    } else if (rel === p) {
      return true;
    }
  }
  return false;
}

/**
 * Pure ws-hash/v1 digest computation over in-memory entries (used both by live git hashing & golden vector tests).
 * Each entry: `{ kind: "file", rel, content: Buffer } | { kind: "delete", rel }`.
 */
export function hashWorkspaceEntries({ headCommit, entries = [], policy = {} }) {
  const { canonical, digest: hashPolicyDigest } = canonicalizeHashPolicy(policy);
  const byRel = new Map();

  for (const item of entries) {
    const rel = normRel(item.rel);
    if (!rel || isIgnoredByPolicy(rel, canonical.ignorePaths)) continue;
    const prev = byRel.get(rel);
    // File wins if both delete + file exist for same path
    if (prev && prev.kind === "file" && item.kind === "delete") continue;
    byRel.set(rel, { ...item, rel });
  }

  const sorted = [...byRel.values()].sort((a, b) => codepointCmp(a.rel, b.rel));
  const h = crypto.createHash("sha256");
  h.update(`HEAD:${headCommit}\n`);
  // Per-path digests (not part of the hash input) so callers can name exactly which paths drifted.
  const entryDigests = {};

  for (const entry of sorted) {
    if (entry.kind === "file") {
      const rawBuf = Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(String(entry.content ?? ""), entry.encoding || "utf8");
      const fh = sha256Hex(normalizeBytesForHash(rawBuf));
      h.update(`F:${entry.rel}:${fh}\n`);
      entryDigests[entry.rel] = `F:${fh}`;
    } else {
      h.update(`D:${entry.rel}\n`);
      entryDigests[entry.rel] = "D";
    }
  }

  return {
    hashSpecVersion: HASH_SPEC_VERSION,
    hash: `sha256:${h.digest("hex")}`,
    hashPolicyDigest,
    headCommit,
    sortedPaths: sorted.map((e) => e.rel),
    entryDigests,
  };
}

/**
 * Live Git working-tree ws-hash/v1 computation. Never mutates the working tree; captures all subprocess stdio.
 */
export function computeWorkspaceHash(repoRoot, policy = {}) {
  const { canonical } = canonicalizeHashPolicy(policy);
  const crlfSet = new Set(canonical.crlfTolerantPaths);

  const headCommit = execFileSync("git", ["--no-optional-locks", "-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

  const statusBuf = execFileSync(
    "git",
    ["--no-optional-locks", "-C", repoRoot, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  const rawEntries = statusBuf.toString("utf8").split("\0").filter(Boolean);
  const entries = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const raw = rawEntries[i];
    const xy = raw.slice(0, 2);
    const rel = normRel(raw.slice(3));
    if (xy.includes("R") || xy.includes("C")) {
      const orig = rawEntries[++i];
      if (orig) entries.push({ kind: "delete", rel: normRel(orig) });
    }
    if (!rel || isIgnoredByPolicy(rel, canonical.ignorePaths)) continue;
    if (crlfSet.has(rel)) {
      try {
        const realDiff = execFileSync(
          "git",
          ["--no-optional-locks", "-C", repoRoot, "diff", "HEAD", "--ignore-cr-at-eol", "--", rel],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        ).trim();
        if (!realDiff) continue;
      } catch {}
    }

    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      entries.push({ kind: "file", rel, content: fs.readFileSync(abs) });
    } else {
      entries.push({ kind: "delete", rel });
    }
  }

  return hashWorkspaceEntries({ headCommit, entries, policy: canonical });
}
