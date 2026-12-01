/**
 * Golden Vector Parity Suite for `plugins/unity-pool/broker/workspace-hash.mjs`.
 * Proves bit-for-bit parity with `ws-hash-v1.vectors.json` AND live Git trees.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  canonicalizeHashPolicy,
  codepointCmp,
  computeWorkspaceHash,
  hashWorkspaceEntries,
} from "../broker/workspace-hash.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = path.resolve(__dirname, "./fixtures/ws-hash-v1.vectors.json");
const VECTORS = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));

function materializeEntries(entries) {
  return entries.map((e) =>
    e.kind === "file"
      ? { kind: "file", rel: e.rel, content: Buffer.from(e.content, e.encoding || "utf8") }
      : { kind: "delete", rel: e.rel }
  );
}

test("1. policyDigestVectors match canonical JSON and hashPolicyDigest bit-for-bit", () => {
  for (const vec of VECTORS.policyDigestVectors) {
    if (vec.policyA && vec.policyB) {
      const a = canonicalizeHashPolicy(vec.policyA);
      const b = canonicalizeHashPolicy(vec.policyB);
      assert.equal(a.json, vec.expectedCanonicalJson, `${vec.id} policyA canonical JSON mismatch`);
      assert.equal(b.json, vec.expectedCanonicalJson, `${vec.id} policyB canonical JSON mismatch`);
      assert.equal(a.digest, vec.expectedHashPolicyDigest, `${vec.id} policyA digest mismatch`);
      assert.equal(b.digest, vec.expectedHashPolicyDigest, `${vec.id} policyB digest mismatch`);
    } else {
      const res = canonicalizeHashPolicy(vec.policy);
      assert.equal(res.json, vec.expectedCanonicalJson, `${vec.id} canonical JSON mismatch`);
      assert.equal(res.digest, vec.expectedHashPolicyDigest, `${vec.id} digest mismatch`);
    }
  }
});

test("2. All 5 ws-hash/v1 workspaceHashVectors match expected SHA-256 digests bit-for-bit", () => {
  for (const vec of VECTORS.workspaceHashVectors) {
    if (vec.id === "text-crlf-vs-lf-parity") {
      const a = hashWorkspaceEntries({ headCommit: vec.headCommit, entries: materializeEntries(vec.entriesA), policy: vec.policy });
      const b = hashWorkspaceEntries({ headCommit: vec.headCommit, entries: materializeEntries(vec.entriesB), policy: vec.policy });
      assert.equal(a.hash === b.hash, vec.expectedSameHash);
      assert.equal(a.hash, vec.expectedHash);
      assert.equal(a.hashPolicyDigest, vec.expectedHashPolicyDigest);
    } else if (vec.id === "binary-nul-byte-exactness") {
      const crlf = hashWorkspaceEntries({
        headCommit: vec.headCommit,
        entries: materializeEntries(vec.entriesWithCrlf),
        policy: vec.policy,
      });
      const lf = hashWorkspaceEntries({
        headCommit: vec.headCommit,
        entries: materializeEntries(vec.entriesWithLf),
        policy: vec.policy,
      });
      assert.equal(crlf.hash === lf.hash, vec.expectedSameHash);
      assert.equal(crlf.hash, vec.expectedHashWithCrlf);
      assert.equal(lf.hash, vec.expectedHashWithLf);
    } else if (vec.id === "unicode-codepoint-sort-order") {
      const res = hashWorkspaceEntries({ headCommit: vec.headCommit, entries: materializeEntries(vec.entries), policy: vec.policy });
      assert.deepEqual(res.sortedPaths, vec.expectedSortedOrder);
      assert.equal(res.hash, vec.expectedHash);
    } else if (vec.id === "dual-codeHash-vs-worktreeHash") {
      const baseCode = hashWorkspaceEntries({
        headCommit: vec.headCommit,
        entries: materializeEntries(vec.baseEntries),
        policy: vec.codeHashPolicy,
      });
      const mutCode = hashWorkspaceEntries({
        headCommit: vec.headCommit,
        entries: materializeEntries(vec.docMutatedEntries),
        policy: vec.codeHashPolicy,
      });
      const baseWt = hashWorkspaceEntries({
        headCommit: vec.headCommit,
        entries: materializeEntries(vec.baseEntries),
        policy: vec.worktreeHashPolicy,
      });
      const mutWt = hashWorkspaceEntries({
        headCommit: vec.headCommit,
        entries: materializeEntries(vec.docMutatedEntries),
        policy: vec.worktreeHashPolicy,
      });
      assert.equal(baseCode.hash, vec.expectedBaseCodeHash);
      assert.equal(mutCode.hash, vec.expectedDocMutatedCodeHash);
      assert.equal(baseCode.hashPolicyDigest, vec.expectedCodeHashPolicyDigest);
      assert.equal(baseCode.hash === mutCode.hash, vec.expectedCodeHashUnchangedOnDocEdit);
      assert.equal(baseWt.hash, vec.expectedBaseWorktreeHash);
      assert.equal(mutWt.hash, vec.expectedDocMutatedWorktreeHash);
      assert.equal(baseWt.hashPolicyDigest, vec.expectedWorktreeHashPolicyDigest);
      assert.equal(baseWt.hash !== mutWt.hash, vec.expectedWorktreeHashChangedOnDocEdit);
    } else if (vec.id === "rename-and-delete-entries") {
      const res = hashWorkspaceEntries({ headCommit: vec.headCommit, entries: materializeEntries(vec.entries), policy: vec.policy });
      assert.equal(res.hash, vec.expectedHash);
    } else {
      assert.fail(`Unhandled golden vector id: ${vec.id}`);
    }
  }
});

test("3. Live Git computeWorkspaceHash matches pure hashWorkspaceEntries bit-for-bit across CRLF/LF & binary files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upm-hash-live-"));
  try {
    const repo = path.join(tmp, "r");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "base.txt"), "base\n", "utf8");
    for (const args of [["init"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["add", "."], ["commit", "-m", "i"]]) {
      execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    }
    const head = execFileSync("git", ["--no-optional-locks", "-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Use distinct case-insensitive filenames on Windows NTFS while still testing Unicode codepoint sort (A < Z < _ < a)
    fs.writeFileSync(path.join(repo, "src", "A_upper.cs"), "class A {}\r\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "Z_upper.cs"), "class Z {}\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "_under.cs"), "class U {}\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "a_lower.cs"), "class a {}\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "blob.bin"), Buffer.from([0x00, 0x0d, 0x0a, 0x01]));
    const policy = { ignorePaths: ["README.md"], crlfTolerantPaths: [] };
    fs.writeFileSync(path.join(repo, "README.md"), "ignored doc\n", "utf8");

    const live = computeWorkspaceHash(repo, policy);
    const pure = hashWorkspaceEntries({
      headCommit: head,
      policy,
      entries: [
        { kind: "file", rel: "src/a_lower.cs", content: Buffer.from("class a {}\n", "utf8") },
        { kind: "file", rel: "src/_under.cs", content: Buffer.from("class U {}\n", "utf8") },
        { kind: "file", rel: "src/Z_upper.cs", content: Buffer.from("class Z {}\n", "utf8") },
        { kind: "file", rel: "src/A_upper.cs", content: Buffer.from("class A {}\n", "utf8") },
        { kind: "file", rel: "src/blob.bin", content: Buffer.from([0x00, 0x0d, 0x0a, 0x01]) },
      ],
    });
    assert.deepEqual(live.sortedPaths, [
      "src/A_upper.cs",
      "src/Z_upper.cs",
      "src/_under.cs",
      "src/a_lower.cs",
      "src/blob.bin",
    ]);
    assert.equal(live.hash, pure.hash);
    assert.equal(live.hashPolicyDigest, pure.hashPolicyDigest);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("4. True Unicode scalar codepoint ordering: U+E000 sorts BEFORE U+10000 (surrogate pair), unlike UTF-16 <", () => {
  const bmpHigh = "u_\uE000.txt";
  const astral = "u_\u{10000}.txt";
  // Sanity check that naive UTF-16 `<` gets this backwards
  assert.equal(bmpHigh < astral, false, "UTF-16 < places surrogate U+D800 before U+E000");
  // True Unicode scalar codepoint comparator MUST order U+E000 (57344) < U+10000 (65536)
  assert.equal(codepointCmp(bmpHigh, astral), -1);
  assert.equal(codepointCmp(astral, bmpHigh), 1);
  assert.equal(codepointCmp(astral, astral), 0);

  const canon = canonicalJson({ [astral]: 1, [bmpHigh]: 2 });
  assert.equal(canon, `{"${bmpHigh}":2,"${astral}":1}`);

  const hashed = hashWorkspaceEntries({
    headCommit: "6666666666666666666666666666666666666666",
    policy: { ignorePaths: [], crlfTolerantPaths: [] },
    entries: [
      { kind: "file", rel: astral, content: Buffer.from("astral\n", "utf8") },
      { kind: "file", rel: bmpHigh, content: Buffer.from("bmp\n", "utf8") },
    ],
  });
  assert.deepEqual(hashed.sortedPaths, [bmpHigh, astral]);
});

test("5. computeWorkspaceHash uses --no-optional-locks and never refreshes .git/index mtime", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upm-hash-ro-"));
  try {
    const repo = path.join(tmp, "r");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const trackedFile = path.join(repo, "src", "base.txt");
    fs.writeFileSync(trackedFile, "base\n", "utf8");
    for (const args of [["init"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["add", "."], ["commit", "-m", "i"]]) {
      execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    }

    // Touch tracked file mtime without changing content, and backdate .git/index by 5 seconds
    const indexPath = path.join(repo, ".git", "index");
    const touchedTime = new Date(Date.now() - 10000);
    const pastIndexTime = new Date(Date.now() - 5000);
    fs.utimesSync(trackedFile, touchedTime, touchedTime);
    fs.utimesSync(indexPath, pastIndexTime, pastIndexTime);
    const indexMtimeBefore = fs.statSync(indexPath).mtimeMs;

    const snap = computeWorkspaceHash(repo, { ignorePaths: [], crlfTolerantPaths: ["src/base.txt"] });
    assert.match(snap.hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(
      fs.statSync(indexPath).mtimeMs,
      indexMtimeBefore,
      "computeWorkspaceHash MUST NOT modify .git/index mtime"
    );

    // Positive control: plain git status WITHOUT --no-optional-locks (and without ambient GIT_OPTIONAL_LOCKS) DOES rewrite .git/index mtime
    const plainGitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^git_optional_locks$/i.test(k))
    );
    execFileSync("git", ["-C", repo, "status", "--porcelain=v1"], { env: plainGitEnv, stdio: "ignore" });
    assert.ok(
      fs.statSync(indexPath).mtimeMs > indexMtimeBefore,
      "Positive control: plain git status without --no-optional-locks should refresh .git/index mtime"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
