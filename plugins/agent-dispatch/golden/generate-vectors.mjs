#!/usr/bin/env node
/**
 * Deterministic ws-hash/v1 golden vector generator & Wave 1 contract self-checker.
 * - Computes exact node:crypto SHA-256 digests for ws-hash-v1.vectors.json (zero hand-computed hashes).
 * - With --check, verifies existing vectors without modifying disk; otherwise stamps & verifies.
 * - Also validates all 5 schemas and any optional project profile/role files present in the workspace.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSchemas, validateAgainstSchema } from "../schemas/schema-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const vectorsPath = path.join(__dirname, "ws-hash-v1.vectors.json");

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
  return i < a.length ? 1 : j < b.length ? -1 : 0;
}

export function normRel(p) {
  return String(p).replace(/\\/g, "/").replace(/^\.\//, "");
}

export function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

export function canonicalizeHashPolicy(policy = {}) {
  const dedupSort = (arr) =>
    [...new Set((Array.isArray(arr) ? arr : []).map(normRel).filter(Boolean))].sort(codepointCmp);
  const canonical = {
    crlfTolerantPaths: dedupSort(policy.crlfTolerantPaths),
    ignorePaths: dedupSort(policy.ignorePaths),
  };
  const json = JSON.stringify(canonical);
  const digest = `sha256:${sha256Hex(Buffer.from(json, "utf8"))}`;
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

function matchesIgnore(rel, ignorePaths) {
  for (const p of ignorePaths) {
    if (p.endsWith("/")) {
      if (rel.startsWith(p)) return true;
    } else if (rel === p) {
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
    if (matchesIgnore(rel, canonical.ignorePaths)) continue;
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
      const buf = Buffer.from(entry.content, entry.encoding || "utf8");
      const fh = sha256Hex(normalizeBytesForHash(buf));
      h.update(`F:${entry.rel}:${fh}\n`);
    } else {
      h.update(`D:${entry.rel}\n`);
    }
  }
  return {
    hash: `sha256:${h.digest("hex")}`,
    hashPolicyDigest,
    sortedRels: sorted.map((e) => e.rel),
  };
}

function parseSimpleYamlFrontmatter(mdText) {
  const m = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) throw new Error("Missing YAML frontmatter delimited by ---");
  const lines = m[1].split(/\r?\n/);
  const root = {};
  const stack = [{ indent: -1, container: root, key: null }];

  function parseScalar(raw) {
    const s = raw.trim();
    if (s === "[]") return [];
    if (s === "{}") return {};
    if (s === "true") return true;
    if (s === "false") return false;
    if (s === "null") return null;
    if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.startsWith('"') ? JSON.parse(s) : s.slice(1, -1);
    }
    return s;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.match(/^ */)[0].length;
    const trimmed = line.trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];

    if (trimmed.startsWith("- ")) {
      if (!Array.isArray(parent.container)) {
        throw new Error(`Unexpected list item at line ${i + 1}: ${line}`);
      }
      parent.container.push(parseScalar(trimmed.slice(2)));
      continue;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) throw new Error(`Invalid YAML line ${i + 1}: ${line}`);
    const key = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();

    if (rest.length > 0) {
      parent.container[key] = parseScalar(rest);
    } else {
      let nextTrim = "";
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && !lines[j].trim().startsWith("#")) {
          nextTrim = lines[j].trim();
          break;
        }
      }
      const nextContainer = nextTrim.startsWith("- ") ? [] : {};
      parent.container[key] = nextContainer;
      stack.push({ indent, container: nextContainer, key });
    }
  }
  return root;
}

function run() {
  const checkOnly = process.argv.includes("--check");
  const doc = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));

  // 1. Policy digest vectors
  for (const pv of doc.policyDigestVectors) {
    if (pv.policyA && pv.policyB) {
      const a = canonicalizeHashPolicy(pv.policyA);
      const b = canonicalizeHashPolicy(pv.policyB);
      assert.equal(a.json, b.json, `${pv.id}: canonical JSON must match`);
      assert.equal(a.digest, b.digest, `${pv.id}: digest must match`);
      assert.equal(a.json, pv.expectedCanonicalJson, `${pv.id}: canonical JSON mismatch`);
      if (checkOnly) assert.equal(a.digest, pv.expectedHashPolicyDigest, `${pv.id}: digest mismatch`);
      else pv.expectedHashPolicyDigest = a.digest;
    } else if (pv.policy) {
      const r = canonicalizeHashPolicy(pv.policy);
      assert.equal(r.json, pv.expectedCanonicalJson, `${pv.id}: canonical JSON mismatch`);
      if (checkOnly) assert.equal(r.digest, pv.expectedHashPolicyDigest, `${pv.id}: digest mismatch`);
      else pv.expectedHashPolicyDigest = r.digest;
    }
  }

  // 2. Workspace hash vectors
  for (const v of doc.workspaceHashVectors) {
    if (v.id === "text-crlf-vs-lf-parity") {
      const a = hashVirtualWorkspace(v.headCommit, v.entriesA, v.policy);
      const b = hashVirtualWorkspace(v.headCommit, v.entriesB, v.policy);
      assert.equal(a.hash, b.hash, "CRLF and LF text must hash identically");
      if (checkOnly) {
        assert.equal(a.hash, v.expectedHash);
        assert.equal(a.hashPolicyDigest, v.expectedHashPolicyDigest);
      } else {
        v.expectedHash = a.hash;
        v.expectedHashPolicyDigest = a.hashPolicyDigest;
      }
    } else if (v.id === "binary-nul-byte-exactness") {
      const c = hashVirtualWorkspace(v.headCommit, v.entriesWithCrlf, v.policy);
      const l = hashVirtualWorkspace(v.headCommit, v.entriesWithLf, v.policy);
      assert.notEqual(c.hash, l.hash, "Binary files with NUL byte must stay byte-exact");
      if (checkOnly) {
        assert.equal(c.hash, v.expectedHashWithCrlf);
        assert.equal(l.hash, v.expectedHashWithLf);
        assert.equal(c.hashPolicyDigest, v.expectedHashPolicyDigest);
      } else {
        v.expectedHashWithCrlf = c.hash;
        v.expectedHashWithLf = l.hash;
        v.expectedHashPolicyDigest = c.hashPolicyDigest;
      }
    } else if (v.id === "unicode-codepoint-sort-order") {
      // Prove true Unicode scalar ordering (U+E000 < U+10000), distinct from JS UTF-16 '<'
      assert.equal(codepointCmp("u_\uE000.txt", "u_\uD800\uDC00.txt"), -1, "U+E000 must sort before U+10000");
      assert.equal("u_\uE000.txt" < "u_\uD800\uDC00.txt", false, "Sanity: UTF-16 '<' reverses U+E000 vs U+10000");
      const r = hashVirtualWorkspace(v.headCommit, v.entries, v.policy);
      assert.deepEqual(r.sortedRels, v.expectedSortedOrder);
      if (checkOnly) {
        assert.equal(r.hash, v.expectedHash);
        assert.equal(r.hashPolicyDigest, v.expectedHashPolicyDigest);
      } else {
        v.expectedHash = r.hash;
        v.expectedHashPolicyDigest = r.hashPolicyDigest;
      }
    } else if (v.id === "dual-codeHash-vs-worktreeHash") {
      const baseCode = hashVirtualWorkspace(v.headCommit, v.baseEntries, v.codeHashPolicy);
      const mutCode = hashVirtualWorkspace(v.headCommit, v.docMutatedEntries, v.codeHashPolicy);
      const baseWt = hashVirtualWorkspace(v.headCommit, v.baseEntries, v.worktreeHashPolicy);
      const mutWt = hashVirtualWorkspace(v.headCommit, v.docMutatedEntries, v.worktreeHashPolicy);
      assert.equal(baseCode.hash, mutCode.hash, "Doc edit must not change codeHash");
      assert.notEqual(baseWt.hash, mutWt.hash, "Doc edit MUST change worktreeHash");
      if (checkOnly) {
        assert.equal(baseCode.hash, v.expectedBaseCodeHash);
        assert.equal(mutCode.hash, v.expectedDocMutatedCodeHash);
        assert.equal(baseCode.hashPolicyDigest, v.expectedCodeHashPolicyDigest);
        assert.equal(baseWt.hash, v.expectedBaseWorktreeHash);
        assert.equal(mutWt.hash, v.expectedDocMutatedWorktreeHash);
        assert.equal(baseWt.hashPolicyDigest, v.expectedWorktreeHashPolicyDigest);
      } else {
        v.expectedBaseCodeHash = baseCode.hash;
        v.expectedDocMutatedCodeHash = mutCode.hash;
        v.expectedCodeHashPolicyDigest = baseCode.hashPolicyDigest;
        v.expectedBaseWorktreeHash = baseWt.hash;
        v.expectedDocMutatedWorktreeHash = mutWt.hash;
        v.expectedWorktreeHashPolicyDigest = baseWt.hashPolicyDigest;
      }
    } else if (v.id === "rename-and-delete-entries") {
      const r = hashVirtualWorkspace(v.headCommit, v.entries, v.policy);
      if (checkOnly) {
        assert.equal(r.hash, v.expectedHash);
        assert.equal(r.hashPolicyDigest, v.expectedHashPolicyDigest);
      } else {
        v.expectedHash = r.hash;
        v.expectedHashPolicyDigest = r.hashPolicyDigest;
      }
    }
  }

  if (!checkOnly) {
    fs.writeFileSync(vectorsPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  }

  // 3. Load all 5 schemas & run zero-coupling static check on schemas/
  const schemas = loadSchemas();
  assert.equal(Object.keys(schemas).length >= 5, true);
  const schemasDir = path.resolve(__dirname, "../schemas");
  const forbiddenRe = /\b(Unity|unicli|codex|claude|gemini|antigravity|T3|providerInstanceId)\b/i;
  for (const fname of fs.readdirSync(schemasDir)) {
    const content = fs.readFileSync(path.join(schemasDir, fname), "utf8");
    const hit = content.match(forbiddenRe);
    assert.equal(hit, null, `Forbidden coupling token ${hit?.[0]} found in plugins/agent-dispatch/schemas/${fname}`);
  }

  // 4. Validate Part B repo profile & role files if present
  const checked = [];
  const matrixPath = path.join(repoRoot, ".agent-wf", "verification-matrix.json");
  if (fs.existsSync(matrixPath)) {
    const matrix = JSON.parse(fs.readFileSync(matrixPath, "utf8"));
    const res = validateAgainstSchema(schemas.verificationMatrix, matrix);
    assert.equal(res.valid, true, `verification-matrix.json invalid: ${JSON.stringify(res.errors)}`);
    checked.push(".agent-wf/verification-matrix.json");
  }
  for (const roleFile of ["reviewer.md", "implementer.md"]) {
    const rp = path.join(repoRoot, ".agents", "roles", roleFile);
    if (fs.existsSync(rp)) {
      const fm = parseSimpleYamlFrontmatter(fs.readFileSync(rp, "utf8"));
      const res = validateAgainstSchema(schemas.roleSpec, fm);
      assert.equal(res.valid, true, `${roleFile} frontmatter invalid: ${JSON.stringify(res.errors)}`);
      checked.push(`.agents/roles/${roleFile}`);
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: checkOnly ? "check" : "stamp",
        policyVectors: doc.policyDigestVectors.length,
        workspaceVectors: doc.workspaceHashVectors.length,
        schemasVerified: 5,
        zeroCouplingSchemas: true,
        profileArtifactsValidated: checked,
      },
      null,
      2
    )
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  run();
}
