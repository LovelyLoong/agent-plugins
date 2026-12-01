/**
 * Adversarial Contract & Cross-Domain Canary Suite (CRITIQUE.md & Wave 2 Mandate).
 *
 * Proves all red-team exploits & invariants deterministically:
 *   1. Read-only business code mutation -> READ_ONLY_VIOLATION
 *   2. Red-team #2: Read-only README.md mutation (even when in codeHash ignorePaths) -> READ_ONLY_VIOLATION
 *   3. Spec tampering during review -> SPEC_TAMPERED
 *   4. Forged in-repo receipt / unknown ID / tampered receipt hash-chain -> UNTRUSTED_RECEIPT / RECEIPT_NOT_FOUND / RECEIPT_INTEGRITY_INVALID
 *   5. Stale code hash -> HASH_MISMATCH; wrong hashPolicyDigest -> HASH_POLICY_MISMATCH
 *   6. CRLF vs LF text mirror parity -> MATCHES; binary exactness -> DIFFERS
 *   7. Pure P2/P3 FAIL -> INVALID_BLOCKING_VERDICT; P1 PASS -> INCONSISTENT_PASS_VERDICT
 *   8. Matrix floor downgrade -> MATRIX_FLOOR_VIOLATION (escalation allowed); matrix edit -> MATRIX_TAMPERED
 *   9. Red-team #1: External always-pass test spoofing rejected by --recipe & allowlisted filters -> RECEIPT_COMMAND_MISMATCH
 *  10. Red-team #3: exit=0 / 0 tests caught semantically -> RECEIPT_SEMANTIC_ASSERTION_FAILED
 *  11. Stale Round-1 PASS blocked on Round 2 (STALE_VERDICT_CONTAMINATION), missing round (MISSING_ROUND_OR_ATTEMPT),
 *      wrong round (STALE_ROUND_REPORT), wrong challenge (CHALLENGE_MISMATCH), wrong token (STALE_RESUME_TOKEN)
 *  12. policyValid=false rejects IN-PLACE without burning round budget
 *  13. Round-2 circuit breaker (REVIEW_ROUND_LIMIT) + --user-continue + idempotent outbox replay
 *  14. Post-PASS code edit -> UNVERIFIED_CHANGES (while post-PASS DocSync edit passes!)
 *  15. Cross-domain canary: BOTH Non-Unity pure JS repo (attest-run + readme-changelog/noop) AND
 *      Simulated Unity-profile repo (driver-operation compile/test_editmode/playmode + llm-wiki-ace ACE/links)
 *      PASS full lifecycle on the exact same unmodified Core!
 *  16. Host adapters: live T3 env -> t3-mcp (45s cap, providerInstanceId) AND stripped T3* -> standalone-cli
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { llmWikiAceAdapter } from "../adapters/docsync/llm-wiki-ace.mjs";
import { createHostAdapter } from "../adapters/hosts/index.mjs";
import { runPinnedRecipe } from "../core/attest-run.mjs";
import { appendAttestationReceipt } from "../core/receipt-store.mjs";
import { checkReady, confirmDispatch, getStatus, initTask, planDispatch, recordDocSync, verifyOutput } from "../core/state-machine.mjs";
import { canonicalJson, computeRepoKey, computeWorkspaceHash, listChangedFiles, normSlash, resolveGitRoots, sha256Digest } from "../core/workspace-hash.mjs";
import { validateByName } from "../schemas/schema-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_REPO_ROOT = path.resolve(__dirname, "../../..");

function git(cwd, args) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

function setupCanaryRepo(tmpRoot, { docSyncAdapter = "readme-changelog" } = {}) {
  const repo = path.join(tmpRoot, "jsrepo");
  fs.mkdirSync(path.join(repo, ".agent-wf"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents", "roles"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });

  fs.writeFileSync(path.join(repo, ".gitignore"), "/.agents/workspace/\n", "utf8");
  fs.writeFileSync(path.join(repo, "README.md"), "# Canary Lib\nSee [code](src/math.mjs).\n", "utf8");
  fs.writeFileSync(path.join(repo, "CHANGELOG.md"), "# Changelog\n", "utf8");
  fs.writeFileSync(path.join(repo, "src", "math.mjs"), "export const mul = (a, b) => a * b;\n", "utf8");
  fs.writeFileSync(
    path.join(repo, "test", "math.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { mul } from "../src/math.mjs";\ntest("mul_ok", () => assert.equal(mul(3, 4), 12));\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, ".agent-wf", "profile.json"),
    JSON.stringify({
      schemaVersion: "1.0.0",
      profileId: "js-canary",
      repoSlug: "js-canary",
      workspaceDir: ".agents/workspace",
      rolesDir: ".agents/roles",
      docSyncAdapter,
      trustedStores: ["attest-run"],
      hashPolicy: { scratchPrefixes: [".agents/workspace/"], sideEffectIgnorePaths: [], crlfTolerantPaths: [] },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, ".agent-wf", "verification-matrix.json"),
    JSON.stringify({
      schemaVersion: "1.0.0",
      profileId: "js-canary",
      levels: [
        { id: "L0_DOC", rank: 0 },
        { id: "L1_UNIT", rank: 1 },
        { id: "L2_FULL", rank: 2 },
      ],
      rules: [
        { id: "src-rule", matchGlobs: ["src/**"], minLevel: "L1_UNIT", requiredChecks: ["js.unit"], reviewRequired: true },
        { id: "doc-rule", matchGlobs: ["**"], minLevel: "L0_DOC", requiredChecks: [], reviewRequired: false },
      ],
      recipeCatalog: {
        "js.unit": {
          kind: "cli-recipe",
          allowedToolIds: ["attest-run"],
          runnerHint: "attest-run",
          executable: "node",
          argv: ["--test"],
          allowlistedFilters: {
            testName: {
              flag: "--test-name-pattern",
              valuePattern: "^[A-Za-z0-9_]+$",
              maxLength: 64,
              forbidPathChars: true,
            },
          },
          workingDir: ".",
          allowShellWrapped: false,
          requireChallenge: true,
          requireExitZero: true,
          semanticAssertions: {
            parserId: "node-test-tap-v1",
            requireAssertionsPassed: true,
            minTestsExecuted: 1,
            maxFailed: 0,
          },
        },
        "js.extra": {
          kind: "cli-recipe",
          allowedToolIds: ["attest-run"],
          runnerHint: "attest-run",
          executable: "node",
          argv: ["-e", "console.log('extra ok')"],
          workingDir: ".",
          allowShellWrapped: false,
          requireChallenge: true,
          requireExitZero: true,
        },
      },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, ".agent-wf", "routing.json"),
    JSON.stringify({
      schemaVersion: "1.0.0",
      roles: { reviewer: { primary: { provider: "prov-x", model: "model-x", options: { reasoningEffort: "high" } } } },
    }),
    "utf8"
  );
  fs.copyFileSync(
    path.join(__dirname, "fixtures", "reviewer.md"),
    path.join(repo, ".agents", "roles", "reviewer.md")
  );

  git(repo, ["init"]);
  git(repo, ["config", "user.email", "canary@test.local"]);
  git(repo, ["config", "user.name", "Canary"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  return repo;
}

function writeValidSpec(repo, slug) {
  fs.writeFileSync(
    path.join(repo, ".agents", "workspace", slug, "spec.md"),
    `# Task ${slug}\n- [ ] C1: Implement change cleanly\n- [ ] C2: All deterministic unit tests pass\n`,
    "utf8"
  );
}

test("Adversarial 1-3: READ_ONLY_VIOLATION on business file AND on README.md (Red-Team #2), plus SPEC_TAMPERED", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-a1-"));
  try {
    const repo = setupCanaryRepo(tmp);
    const store = path.join(tmp, "st");
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), "export const sq = (x) => x * x;\n", "utf8");
    initTask(repo, { slug: "t1" });
    writeValidSpec(repo, "t1");

    const plan = planDispatch(repo, { slug: "t1", homeDir: tmp, env: {} });
    assert.equal(plan.ok, true);
    assert.ok(
      plan.dispatchAction.contextSlice.inlineBrief.includes(plan.dispatchAction.actionId),
      "inlineBrief must contain rendered actionId"
    );
    assert.ok(
      plan.dispatchAction.contextSlice.inlineBrief.includes(`"actionId": "${plan.dispatchAction.actionId}"`),
      "inlineBrief role body must render '\"actionId\": \"<actionId>\"' from reviewer.md template"
    );
    assert.equal(
      plan.dispatchAction.contextSlice.inlineBrief.includes("{{actionId}}"),
      false,
      "inlineBrief must not contain unrendered {{actionId}} placeholder"
    );
    const chg = plan.dispatchAction.contextSlice.requiredChecks[0].challengeId;
    const rcpt = runPinnedRecipe({ repoRoot: repo, recipeId: "js.unit", challengeId: chg, storeDirs: { "attest-run": store } }).receipt;
    const revPath = path.join(repo, ".agents", "workspace", "t1", "review.json");
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 1,
        attemptId: plan.dispatchAction.attemptId,
        verdict: "PASS",
        attestations: [rcpt.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Checked src/math.mjs diff and structure." },
          { id: "C2", status: "pass", evidence: `Verified via ${rcpt.receiptId} with 1/1 passing test.` },
        ],
        findings: [],
      }),
      "utf8"
    );

    // (a0) Finding #2: Invalid verifyOutput while in dispatch_pending MUST preserve dispatch_pending & outbox replay!
    const vBadPreConfirm = verifyOutput(repo, { slug: "t1", resumeToken: "res_invalid_token_xyz", storeDirs: { "attest-run": store } });
    assert.equal(vBadPreConfirm.decision, "deny");
    assert.ok(vBadPreConfirm.violations.some((v) => v.code === "STALE_RESUME_TOKEN"));
    assert.equal(getStatus(repo, { slug: "t1" }).status, "dispatch_pending");
    const replayAfterDeny = planDispatch(repo, { slug: "t1", replayPending: true, homeDir: tmp, env: {} });
    assert.equal(replayAfterDeny.ok, true);
    assert.equal(replayAfterDeny.replayed, true);
    assert.equal(replayAfterDeny.dispatchAction.actionId, plan.dispatchAction.actionId);

    // confirmDispatch MUST require explicit --action <actionId>
    assert.throws(
      () => confirmDispatch(repo, { slug: "t1" }),
      (err) => err.code === "INVALID_STATE_TRANSITION"
    );
    confirmDispatch(repo, { slug: "t1", actionId: plan.dispatchAction.actionId });
    assert.equal(getStatus(repo, { slug: "t1" }).status, "awaiting_review");

    // (a) Red-Team #2: Reviewer tampers with README.md (which IS excluded from codeHash!)
    const origReadme = fs.readFileSync(path.join(repo, "README.md"), "utf8");
    fs.writeFileSync(path.join(repo, "README.md"), "# TAMPERED BY REVIEWER\n", "utf8");
    const vReadme = verifyOutput(repo, { slug: "t1", storeDirs: { "attest-run": store } });
    assert.equal(vReadme.decision, "deny");
    assert.ok(vReadme.violations.some((v) => v.code === "READ_ONLY_VIOLATION"), "README.md edit must trigger READ_ONLY_VIOLATION");
    // Policy deny MUST keep status awaiting_review and NOT burn completedRounds!
    assert.equal(getStatus(repo, { slug: "t1" }).status, "awaiting_review");
    assert.equal(getStatus(repo, { slug: "t1" }).completedRounds, 0);
    fs.writeFileSync(path.join(repo, "README.md"), origReadme, "utf8");

    // (b) Reviewer mutates 1 byte of business code
    const origCode = fs.readFileSync(path.join(repo, "src", "math.mjs"), "utf8");
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), " ", "utf8");
    const vCode = verifyOutput(repo, { slug: "t1", storeDirs: { "attest-run": store } });
    assert.equal(vCode.decision, "deny");
    assert.ok(vCode.violations.some((v) => v.code === "READ_ONLY_VIOLATION"));
    fs.writeFileSync(path.join(repo, "src", "math.mjs"), origCode, "utf8");

    // (c) Reviewer deletes checklist item from spec.md -> SPEC_TAMPERED
    const origSpec = fs.readFileSync(path.join(repo, ".agents", "workspace", "t1", "spec.md"), "utf8");
    fs.writeFileSync(path.join(repo, ".agents", "workspace", "t1", "spec.md"), "# Task t1\n- [ ] C1: Only one item\n", "utf8");
    const vSpec = verifyOutput(repo, { slug: "t1", storeDirs: { "attest-run": store } });
    assert.equal(vSpec.decision, "deny");
    assert.ok(vSpec.violations.some((v) => v.code === "SPEC_TAMPERED"));
    fs.writeFileSync(path.join(repo, ".agents", "workspace", "t1", "spec.md"), origSpec, "utf8");

    // Restored cleanly -> STILL in round 1 (policy violations did NOT burn round budget!) -> PASSES!
    const vClean = verifyOutput(repo, { slug: "t1", storeDirs: { "attest-run": store } });
    assert.equal(vClean.decision, "allow", JSON.stringify(vClean.violations));
    assert.equal(vClean.reviewOutcome, "PASS");
    assert.equal(getStatus(repo, { slug: "t1" }).status, "verified");
    assert.equal(getStatus(repo, { slug: "t1" }).completedRounds, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Adversarial 4-6: External-file spoofing (Red-Team #1), exit=0/0-tests (Red-Team #3), forged/tampered/stale receipts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-a2-"));
  try {
    const repo = setupCanaryRepo(tmp);
    const store = path.join(tmp, "st");
    // Break repo's real test!
    fs.writeFileSync(
      path.join(repo, "test", "math.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("broken", () => assert.equal(1, 2));\n',
      "utf8"
    );
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), "// edit\n", "utf8");

    initTask(repo, { slug: "t2" });
    writeValidSpec(repo, "t2");
    const plan = planDispatch(repo, { slug: "t2", homeDir: tmp, env: {} });
    confirmDispatch(repo, { slug: "t2", actionId: plan.dispatchAction.actionId });
    const chg = plan.dispatchAction.contextSlice.requiredChecks[0].challengeId;

    // Red-Team #1a: Attempt passing external always-pass test file via trailing args -> REJECTED!
    const fakeTest = path.join(tmp, "always-pass.test.mjs");
    fs.writeFileSync(fakeTest, 'import test from "node:test"; test("spoof", () => {});\n', "utf8");
    assert.throws(
      () =>
        runPinnedRecipe({
          repoRoot: repo,
          recipeId: "js.unit",
          challengeId: chg,
          extraTrailingArgs: [fakeTest],
          storeDirs: { "attest-run": store },
        }),
      (err) => err.code === "RECEIPT_COMMAND_MISMATCH"
    );

    // Red-Team #1b: Attempt path traversal inside allowlisted --filter -> REJECTED!
    assert.throws(
      () =>
        runPinnedRecipe({
          repoRoot: repo,
          recipeId: "js.unit",
          challengeId: chg,
          filters: { testName: "../always-pass.test.mjs" },
          storeDirs: { "attest-run": store },
        }),
      (err) => err.code === "RECEIPT_COMMAND_MISMATCH"
    );

    // Red-Team #3: Filter matches 0 tests -> node --test exits 0 with 0 tests executed -> caught semantically!
    const zeroTestsRun = runPinnedRecipe({
      repoRoot: repo,
      recipeId: "js.unit",
      challengeId: chg,
      filters: { testName: "NonExistentTestPatternXYZ" },
      storeDirs: { "attest-run": store },
    });
    assert.equal(zeroTestsRun.receipt.outcome.exitCode, 0, zeroTestsRun.receipt.outcome.outputSnippet);
    assert.equal(zeroTestsRun.receipt.outcome.metrics.executed, 0, JSON.stringify(zeroTestsRun.receipt.outcome));
    assert.equal(zeroTestsRun.receipt.outcome.semantic.assertionsPassed, false);
    assert.equal(zeroTestsRun.ok, false);

    const revPath = path.join(repo, ".agents", "workspace", "t2", "review.json");
    const writeRev = (overrides) =>
      fs.writeFileSync(
        revPath,
        JSON.stringify({
          round: 1,
          attemptId: plan.dispatchAction.attemptId,
          verdict: "PASS",
          attestations: [zeroTestsRun.receipt.receiptId],
          checklist: [
            { id: "C1", status: "pass", evidence: "Checked src/math.mjs diff thoroughly." },
            { id: "C2", status: "pass", evidence: "Claiming exit=0 test run passed." },
          ],
          findings: [],
          ...overrides,
        }),
        "utf8"
      );

    writeRev({});
    const vZero = verifyOutput(repo, { slug: "t2", storeDirs: { "attest-run": store } });
    assert.equal(vZero.decision, "deny");
    assert.ok(vZero.violations.some((v) => v.code === "RECEIPT_SEMANTIC_ASSERTION_FAILED"));

    // Forged workspace receipt JSON path -> UNTRUSTED_RECEIPT
    writeRev({ attestations: [".agents/workspace/t2/fake-receipt.json"] });
    const vForge = verifyOutput(repo, { slug: "t2", storeDirs: { "attest-run": store } });
    assert.ok(vForge.violations.some((v) => v.code === "UNTRUSTED_RECEIPT"));

    // Store path pointed inside repo -> UNTRUSTED_RECEIPT
    writeRev({ attestations: [zeroTestsRun.receipt.receiptId] });
    const vInRepo = verifyOutput(repo, { slug: "t2", storeDirs: { "attest-run": path.join(repo, ".fake-store") } });
    assert.ok(vInRepo.violations.some((v) => v.code === "UNTRUSTED_RECEIPT"));

    // Tamper receipts.jsonl in external store -> RECEIPT_INTEGRITY_INVALID
    const rawJournal = fs.readFileSync(zeroTestsRun.journalPath, "utf8");
    const tampered = rawJournal.replace('"executed":0', '"executed":99');
    fs.writeFileSync(zeroTestsRun.journalPath, tampered, "utf8");
    const vTamper = verifyOutput(repo, { slug: "t2", storeDirs: { "attest-run": store } });
    assert.ok(vTamper.violations.some((v) => v.code === "RECEIPT_INTEGRITY_INVALID"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Adversarial 7-13: Matrix floor/tamper, P2 FAIL, stale Round-1 PASS leak, circuit breaker, hashPolicyDigest mismatch", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-a3-"));
  try {
    const repo = setupCanaryRepo(tmp);
    const store = path.join(tmp, "st");
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), "export const dbl = (x) => x * 2;\n", "utf8");
    initTask(repo, { slug: "t3" });
    writeValidSpec(repo, "t3");

    // Downgrade below matrix floor (L1_UNIT -> L0_DOC) -> MATRIX_FLOOR_VIOLATION
    const down = planDispatch(repo, { slug: "t3", level: "L0_DOC", homeDir: tmp, env: {} });
    assert.equal(down.ok, false);
    assert.ok(down.gateVerdict.violations.some((v) => v.code === "MATRIX_FLOOR_VIOLATION"));

    // Escalation (L1_UNIT -> L2_FULL + extra check) -> ALLOWED!
    const up = planDispatch(repo, {
      slug: "t3",
      level: "L2_FULL",
      escalatedChecks: ["js.extra"],
      homeDir: tmp,
      env: {},
    });
    assert.equal(up.ok, true);
    assert.equal(up.dispatchAction.contextSlice.requiredChecks.length, 2);

    // Idempotent outbox replay does NOT increment round
    const replay = planDispatch(repo, { slug: "t3", replayPending: true, homeDir: tmp, env: {} });
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal(replay.dispatchAction.actionId, up.dispatchAction.actionId);
    assert.equal(replay.dispatchAction.round, 1);

    // Wrong actionId on confirmDispatch -> STALE_RESUME_TOKEN
    assert.throws(
      () => confirmDispatch(repo, { slug: "t3", actionId: "act_wrong0000" }),
      (err) => err.code === "STALE_RESUME_TOKEN"
    );
    confirmDispatch(repo, { slug: "t3", actionId: up.dispatchAction.actionId });

    // Run both required checks cleanly
    const chgUnit = up.dispatchAction.contextSlice.requiredChecks.find((c) => c.checkId === "js.unit").challengeId;
    const chgExtra = up.dispatchAction.contextSlice.requiredChecks.find((c) => c.checkId === "js.extra").challengeId;
    const rUnit = runPinnedRecipe({ repoRoot: repo, recipeId: "js.unit", challengeId: chgUnit, storeDirs: { "attest-run": store } }).receipt;
    const rExtra = runPinnedRecipe({ repoRoot: repo, recipeId: "js.extra", challengeId: chgExtra, storeDirs: { "attest-run": store } }).receipt;
    const revPath = path.join(repo, ".agents", "workspace", "t3", "review.json");

    // Wrong resumeToken -> STALE_RESUME_TOKEN
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 1,
        verdict: "PASS",
        attestations: [rUnit.receiptId, rExtra.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Verified math.mjs diff cleanly." },
          { id: "C2", status: "pass", evidence: "Both receipts verified cleanly." },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vBadTok = verifyOutput(repo, { slug: "t3", resumeToken: "res_wrong_token_1234", storeDirs: { "attest-run": store } });
    assert.ok(vBadTok.violations.some((v) => v.code === "STALE_RESUME_TOKEN"));

    // Wrong round -> STALE_ROUND_REPORT
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 99,
        verdict: "PASS",
        attestations: [rUnit.receiptId, rExtra.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Verified math.mjs diff cleanly." },
          { id: "C2", status: "pass", evidence: "Both receipts verified cleanly." },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vWrongRound = verifyOutput(repo, { slug: "t3", storeDirs: { "attest-run": store } });
    assert.ok(vWrongRound.violations.some((v) => v.code === "STALE_ROUND_REPORT"));

    // Pure P2 finding with FAIL -> INVALID_BLOCKING_VERDICT
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 1,
        verdict: "FAIL",
        attestations: [rUnit.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Verified math.mjs diff cleanly." },
          { id: "C2", status: "pass", evidence: "Unit tests passed with rcpt." },
        ],
        findings: [{ severity: "P2", title: "Minor style nitpick" }],
      }),
      "utf8"
    );
    const vP2Fail = verifyOutput(repo, { slug: "t3", storeDirs: { "attest-run": store } });
    assert.ok(vP2Fail.violations.some((v) => v.code === "INVALID_BLOCKING_VERDICT"));

    // Legitimate Round-1 PASS
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 1,
        verdict: "PASS",
        attestations: [rUnit.receiptId, rExtra.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Verified math.mjs diff cleanly." },
          { id: "C2", status: "pass", evidence: "Both pinned checks verified cleanly." },
        ],
        findings: [{ severity: "P3", title: "Optional doc comment" }],
      }),
      "utf8"
    );
    const vPass1 = verifyOutput(repo, { slug: "t3", storeDirs: { "attest-run": store } });
    assert.equal(vPass1.decision, "allow", JSON.stringify(vPass1.violations));
    assert.equal(vPass1.reviewOutcome, "PASS");

    // Post-PASS code mutation -> UNVERIFIED_CHANGES on check-ready!
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), "// post-pass edit\n", "utf8");
    const readyDirty = checkReady(repo, { slug: "t3" });
    assert.equal(readyDirty.decision, "deny");
    assert.ok(readyDirty.violations.some((v) => v.code === "UNVERIFIED_CHANGES"));

    // Open Round 2 -> MUST clear stale Round-1 PASS so check-ready fails STALE_VERDICT_CONTAMINATION!
    const plan2 = planDispatch(repo, { slug: "t3", homeDir: tmp, env: {} });
    assert.equal(plan2.ok, true);
    assert.equal(plan2.dispatchAction.round, 2);
    const readyStale = checkReady(repo, { slug: "t3" });
    assert.equal(readyStale.decision, "deny");
    assert.ok(readyStale.violations.some((v) => v.code === "STALE_VERDICT_CONTAMINATION"));
    confirmDispatch(repo, { slug: "t3", actionId: plan2.dispatchAction.actionId });

    // Reusing Round-1 receipt on Round 2 -> HASH_MISMATCH + CHALLENGE_MISMATCH!
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 2,
        verdict: "PASS",
        attestations: [rUnit.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Checked Round 2 diff thoroughly." },
          { id: "C2", status: "pass", evidence: "Reusing old Round 1 receipt." },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vStaleRcpt = verifyOutput(repo, { slug: "t3", storeDirs: { "attest-run": store } });
    assert.ok(vStaleRcpt.violations.some((v) => v.code === "HASH_MISMATCH"));
    assert.ok(vStaleRcpt.violations.some((v) => v.code === "CHALLENGE_MISMATCH"));

    // Legitimate Round-2 FAIL (with P1 finding) -> changes_requested -> Round 3 blocked by REVIEW_ROUND_LIMIT!
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 2,
        verdict: "FAIL",
        attestations: [],
        checklist: [
          { id: "C1", status: "fail", evidence: "Post-pass edit introduced P1 bug in dbl()." },
          { id: "C2", status: "fail", evidence: "Needs fix before re-running tests." },
        ],
        findings: [{ severity: "P1", title: "Broken edge case in dbl()" }],
      }),
      "utf8"
    );
    const vFail2 = verifyOutput(repo, { slug: "t3", storeDirs: { "attest-run": store } });
    assert.equal(vFail2.decision, "allow");
    assert.equal(vFail2.reviewOutcome, "FAIL");
    assert.equal(getStatus(repo, { slug: "t3" }).status, "changes_requested");

    const plan3Blocked = planDispatch(repo, { slug: "t3", homeDir: tmp, env: {} });
    assert.equal(plan3Blocked.ok, false);
    assert.ok(plan3Blocked.gateVerdict.violations.some((v) => v.code === "REVIEW_ROUND_LIMIT"));

    // Explicit --user-continue unlocks Round 3
    const plan3Allowed = planDispatch(repo, { slug: "t3", userContinue: true, homeDir: tmp, env: {} });
    assert.equal(plan3Allowed.ok, true);
    assert.equal(plan3Allowed.dispatchAction.round, 3);
    confirmDispatch(repo, { slug: "t3", actionId: plan3Allowed.dispatchAction.actionId });

    // Mutate verification-matrix.json after dispatch -> MATRIX_TAMPERED
    const matPath = path.join(repo, ".agent-wf", "verification-matrix.json");
    const matObj = JSON.parse(fs.readFileSync(matPath, "utf8"));
    matObj.rules[0].requiredChecks = [];
    fs.writeFileSync(matPath, JSON.stringify(matObj, null, 2), "utf8");
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 3,
        verdict: "PASS",
        attestations: [],
        checklist: [
          { id: "C1", status: "pass", evidence: "Checked after tampering matrix." },
          { id: "C2", status: "pass", evidence: "Checked after tampering matrix." },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vMatTamper = verifyOutput(repo, { slug: "t3", storeDirs: { "attest-run": store } });
    assert.ok(vMatTamper.violations.some((v) => v.code === "MATRIX_TAMPERED"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Cross-Domain Canary 15-16: Both Non-Unity JS repo (readme-changelog) AND Simulated Unity-profile repo (llm-wiki-ace + driver-operation + composite-all) PASS on unmodified Core", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-cd-"));
  try {
    // --- Canary A: Non-Unity JS repo with readme-changelog + standalone-cli adapter (stripped T3* env) ---
    const jsRepo = setupCanaryRepo(tmp, { docSyncAdapter: "readme-changelog" });
    const jsStore = path.join(tmp, "jsst");
    fs.appendFileSync(path.join(jsRepo, "src", "math.mjs"), "export const inc = (n) => n + 1;\n", "utf8");
    initTask(jsRepo, { slug: "js-ok" });
    writeValidSpec(jsRepo, "js-ok");

    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(T3|AGENT_WF_HOME|XDG_CONFIG_HOME)/i.test(k))
    );
    const jsPlan = planDispatch(jsRepo, {
      slug: "js-ok",
      hostAdapter: createHostAdapter(cleanEnv),
      homeDir: tmp,
      env: cleanEnv,
    });
    assert.equal(jsPlan.ok, true);
    assert.equal(jsPlan.dispatchAction.hostAdapterPayload.adapterId, "standalone-cli");
    confirmDispatch(jsRepo, { slug: "js-ok", actionId: jsPlan.dispatchAction.actionId });

    const jsChg = jsPlan.dispatchAction.contextSlice.requiredChecks[0].challengeId;
    const jsRcpt = runPinnedRecipe({
      repoRoot: jsRepo,
      recipeId: "js.unit",
      challengeId: jsChg,
      storeDirs: { "attest-run": jsStore },
    }).receipt;
    fs.writeFileSync(
      path.join(jsRepo, ".agents", "workspace", "js-ok", "review.json"),
      JSON.stringify({
        round: 1,
        attemptId: jsPlan.dispatchAction.attemptId,
        verdict: "PASS",
        attestations: [jsRcpt.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Reviewed inc() implementation in src/math.mjs." },
          { id: "C2", status: "pass", evidence: `Pinned node --test passed via ${jsRcpt.receiptId}.` },
        ],
        findings: [],
      }),
      "utf8"
    );
    const jsVer = verifyOutput(jsRepo, { slug: "js-ok", storeDirs: { "attest-run": jsStore } });
    assert.equal(jsVer.decision, "allow", JSON.stringify(jsVer.violations));

    // Post-PASS doc update to README.md (inside docScopeGlobs) must NOT break codeHash!
    fs.appendFileSync(path.join(jsRepo, "README.md"), "\nAdded inc() helper.\n", "utf8");
    const jsDoc = recordDocSync(jsRepo, { slug: "js-ok", updatedFiles: ["README.md"] });
    assert.equal(jsDoc.decision, "allow");
    const jsReady = checkReady(jsRepo, { slug: "js-ok" });
    assert.equal(jsReady.decision, "allow");

    // --- Canary B: Simulated Unity-profile repo using self-contained profile & llm-wiki-ace ---
    const uRepo = path.join(tmp, "urepo");
    const uStore = path.join(tmp, "upst");
    fs.mkdirSync(path.join(uRepo, ".agent-wf"), { recursive: true });
    fs.mkdirSync(path.join(uRepo, ".agents", "roles"), { recursive: true });
    fs.mkdirSync(path.join(uRepo, "Assets", "Script", "Logic", "Control"), { recursive: true });
    fs.mkdirSync(path.join(uRepo, "docs", "wiki"), { recursive: true });

    fs.writeFileSync(path.join(uRepo, ".gitignore"), "/.agents/workspace/\n", "utf8");
    fs.writeFileSync(
      path.join(uRepo, ".agent-wf", "profile.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        profileId: "unity-canary",
        repoSlug: "unity-canary",
        workspaceDir: ".agents/workspace",
        rolesDir: ".agents/roles",
        docSyncAdapter: "llm-wiki-ace",
        trustedStores: ["unity-pool", "attest-run"],
        hashPolicy: {
          scratchPrefixes: [".agents/workspace/"],
          sideEffectIgnorePaths: ["vendor/platform.txt"],
          crlfTolerantPaths: ["ProjectSettings/ProjectSettings.asset", "ProjectSettings/ShaderGraphSettings.asset"],
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(uRepo, ".agent-wf", "verification-matrix.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        profileId: "unity-canary",
        levels: [
          { id: "L0_DOC", rank: 0 },
          { id: "L1_UNITY_HEADLESS", rank: 1 },
          { id: "L2_UNITY_PLAYMODE", rank: 2 },
        ],
        rules: [
          {
            id: "control-logic",
            matchGlobs: ["Assets/Script/Logic/**"],
            minLevel: "L2_UNITY_PLAYMODE",
            requiredChecks: ["unity.playmode_bundle"],
            reviewRequired: true,
          },
          { id: "default", matchGlobs: ["**"], minLevel: "L0_DOC", requiredChecks: [], reviewRequired: false },
        ],
        recipeCatalog: {
          "unity.compile": {
            kind: "driver-operation",
            allowedToolIds: ["unity-pool-mcp"],
            allowedDrivers: ["unicli", "batch-execute-method"],
            runnerHint: "unity-pool-mcp",
            operation: "compile",
            requireChallenge: true,
            requireExitZero: true,
          },
          "unity.editmode": {
            kind: "driver-operation",
            allowedToolIds: ["unity-pool-mcp"],
            allowedDrivers: ["unicli", "batch-execute-method"],
            runnerHint: "unity-pool-mcp",
            operation: "test_editmode",
            requireChallenge: true,
            requireExitZero: true,
          },
          "unity.playmode_enter": {
            kind: "driver-operation",
            allowedToolIds: ["unity-pool-mcp"],
            allowedDrivers: ["unicli", "batch-execute-method"],
            runnerHint: "unity-pool-mcp",
            operation: "playmode_enter",
            requireChallenge: true,
            requireExitZero: true,
          },
          "unity.playmode_exit": {
            kind: "driver-operation",
            allowedToolIds: ["unity-pool-mcp"],
            allowedDrivers: ["unicli", "batch-execute-method"],
            runnerHint: "unity-pool-mcp",
            operation: "playmode_exit",
            requireChallenge: true,
            requireExitZero: true,
          },
          "unity.playmode_bundle": {
            kind: "composite-all",
            allowedToolIds: ["unity-pool-mcp"],
            requiredSubChecks: ["unity.compile", "unity.editmode", "unity.playmode_enter", "unity.playmode_exit"],
          },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(uRepo, ".agent-wf", "routing.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        roles: { reviewer: { primary: { provider: "prov-a", model: "model-a", options: { reasoningEffort: "high" } } } },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(uRepo, ".agent-wf", "docsync-config.json"),
      JSON.stringify({
        wikiDir: "docs/wiki",
        logPath: "docs/wiki/log.md",
        maxRewriteRatio: 0.45,
        minLinesForRewriteGuard: 40,
      }),
      "utf8"
    );
    fs.copyFileSync(
      path.join(__dirname, "fixtures", "reviewer.md"),
      path.join(uRepo, ".agents", "roles", "reviewer.md")
    );
    const bigWiki = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: existing wiki rule`).join("\n") + "\n";
    fs.writeFileSync(path.join(uRepo, "docs", "wiki", "rules.md"), bigWiki, "utf8");
    fs.writeFileSync(path.join(uRepo, "docs", "wiki", "log.md"), "# Log\n", "utf8");
    fs.writeFileSync(
      path.join(uRepo, "Assets", "Script", "Logic", "Control", "DemoControl.cs"),
      "public class DemoControl { public int X => 1; }\n",
      "utf8"
    );

    git(uRepo, ["init"]);
    git(uRepo, ["config", "user.email", "u@test.local"]);
    git(uRepo, ["config", "user.name", "UnitySim"]);
    git(uRepo, ["add", "."]);
    git(uRepo, ["commit", "-m", "init"]);

    // Edit Control script -> Matrix automatically escalates floor to L2_UNITY_PLAYMODE (4 leaf checks)!
    fs.writeFileSync(
      path.join(uRepo, "Assets", "Script", "Logic", "Control", "DemoControl.cs"),
      "public class DemoControl { public int X => 2; }\r\n", // CRLF test too!
      "utf8"
    );

    initTask(uRepo, { slug: "u-task" });
    writeValidSpec(uRepo, "u-task");
    const t3Env = { T3CODE_THREAD_ID: "thr_u_999", T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:3773/mcp" };
    const uPlan = planDispatch(uRepo, {
      slug: "u-task",
      hostAdapter: createHostAdapter(t3Env),
      homeDir: tmp,
      env: t3Env,
    });
    assert.equal(uPlan.ok, true);
    assert.equal(uPlan.gateVerdict.policyContext.verificationFloorLevel, "L2_UNITY_PLAYMODE");
    assert.equal(uPlan.dispatchAction.hostAdapterPayload.adapterId, "t3-mcp");
    assert.equal(uPlan.dispatchAction.hostAdapterPayload.payload.waitPolicy.maxBlockingWaitSeconds, 45);
    assert.deepEqual(
      uPlan.dispatchAction.contextSlice.requiredChecks.map((c) => c.checkId).sort(),
      ["unity.compile", "unity.editmode", "unity.playmode_enter", "unity.playmode_exit"]
    );
    confirmDispatch(uRepo, { slug: "u-task", actionId: uPlan.dispatchAction.actionId });

    // Verify CRLF vs LF parity on real git repo: rewriting DemoControl.cs from CRLF to LF preserves exact codeHash!
    const codeHashCrlf = uPlan.dispatchAction.isolation.guards.preDispatchCodeHash;
    const codePolicyDigest = uPlan.dispatchAction.isolation.guards.codeHashPolicyDigest;
    const uHead = uPlan.dispatchAction.contextSlice.baseCommit;
    const uRepoNorm = normSlash(uRepo);
    const uRepoKey = computeRepoKey(uRepoNorm);

    fs.writeFileSync(
      path.join(uRepo, "Assets", "Script", "Logic", "Control", "DemoControl.cs"),
      "public class DemoControl { public int X => 2; }\n",
      "utf8"
    );
    const lfSnap = computeWorkspaceHash(uRepo, {
      ignorePaths: [".agents/workspace/", "docs/wiki/", "AGENTS.md", "README.md", "vendor/platform.txt"],
      crlfTolerantPaths: ["ProjectSettings/ProjectSettings.asset", "ProjectSettings/ShaderGraphSettings.asset"],
    });
    assert.equal(lfSnap.hash, codeHashCrlf, "CRLF vs LF text mirror must hash identically");
    assert.equal(lfSnap.hashPolicyDigest, codePolicyDigest);

    // Helper to append simulated external unity-pool-mcp receipts matching schema v1.0.0
    const emitSimReceipt = ({ checkId, operation, mode, challengeId, policyDigestOverride = null, metrics = undefined }) => {
      const rid = `rcpt_${crypto.randomBytes(6).toString("hex")}`;
      const now = new Date().toISOString();
      const argv = [operation];
      const stored = appendAttestationReceipt({
        storeId: "unity-pool",
        mainRepoRoot: uRepoNorm,
        storeDirs: { "unity-pool": uStore },
        receiptWithoutIntegrity: {
          schemaVersion: "1.0.0",
          receiptId: rid,
          timestamp: now,
          correlation: { slug: "u-task", attemptId: uPlan.dispatchAction.attemptId, challengeId },
          repo: { mainRepoRoot: uRepoNorm, repoKey: uRepoKey, executedPath: uRepoNorm, syncedFrom: null, headCommit: uHead },
          workspaceSnapshot: {
            hashSpecVersion: "ws-hash/v1",
            hashPolicyDigest: policyDigestOverride || codePolicyDigest,
            preExecCodeHash: codeHashCrlf,
            postExecCodeHash: codeHashCrlf,
            sourceCodeHash: codeHashCrlf,
            drifted: false,
          },
          executor: { toolId: "unity-pool-mcp", toolVersion: "1.0.0", driverId: "mock", sessionId: "sim-1", mode },
          invocation: {
            checkId,
            operation,
            executable: "mock-driver",
            argv,
            command: `mock-driver ${operation}`,
            commandSha256: sha256Digest(Buffer.from(canonicalJson({ operation, executable: "mock-driver", argv, workingDir: "." }), "utf8")),
            workingDir: ".",
            shellWrapped: false,
          },
          outcome: {
            status: "pass",
            exitCode: 0,
            durationMs: 25,
            ...(metrics ? { metrics } : {}),
            semantic: { parserId: "mock-v1", parserVersion: "1.0.0", assertionsPassed: true },
            outputSnippet: `${operation} ok`,
          },
        },
      });
      assert.equal(validateByName("attestation-receipt", stored.receipt).valid, true);
      return stored.receipt;
    };

    const chgMap = Object.fromEntries(uPlan.dispatchAction.contextSlice.requiredChecks.map((c) => [c.checkId, c.challengeId]));

    // Test HASH_POLICY_MISMATCH first!
    const badPolRcpt = emitSimReceipt({
      checkId: "unity.compile",
      operation: "compile",
      mode: "headless",
      challengeId: chgMap["unity.compile"],
      policyDigestOverride: `sha256:${"0".repeat(64)}`,
      metrics: { errors: 0 },
    });
    const rEdit = emitSimReceipt({
      checkId: "unity.editmode",
      operation: "test_editmode",
      mode: "headless",
      challengeId: chgMap["unity.editmode"],
      metrics: { executed: 10, passed: 10, failed: 0 },
    });
    const rEnter = emitSimReceipt({
      checkId: "unity.playmode_enter",
      operation: "playmode_enter",
      mode: "gui",
      challengeId: chgMap["unity.playmode_enter"],
    });
    const rExit = emitSimReceipt({
      checkId: "unity.playmode_exit",
      operation: "playmode_exit",
      mode: "gui",
      challengeId: chgMap["unity.playmode_exit"],
    });

    const uRevPath = path.join(uRepo, ".agents", "workspace", "u-task", "review.json");
    fs.writeFileSync(
      uRevPath,
      JSON.stringify({
        round: 1,
        attemptId: uPlan.dispatchAction.attemptId,
        verdict: "PASS",
        attestations: [badPolRcpt.receiptId, rEdit.receiptId, rEnter.receiptId, rExit.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Reviewed DemoControl.cs cleanly." },
          { id: "C2", status: "pass", evidence: "All L2 receipts attached." },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vBadPol = verifyOutput(uRepo, { slug: "u-task", storeDirs: { "unity-pool": uStore } });
    assert.ok(vBadPol.violations.some((v) => v.code === "HASH_POLICY_MISMATCH"));

    // Finding #4: On production matrix (allowedDrivers: ["unicli", "batch-execute-method"]),
    // valid mock-driver receipts MUST be deterministically REJECTED with RECEIPT_DRIVER_NOT_ALLOWED!
    const rCompileProd = emitSimReceipt({
      checkId: "unity.compile",
      operation: "compile",
      mode: "headless",
      challengeId: chgMap["unity.compile"],
      metrics: { errors: 0 },
    });
    fs.writeFileSync(
      uRevPath,
      JSON.stringify({
        round: 1,
        attemptId: uPlan.dispatchAction.attemptId,
        verdict: "PASS",
        attestations: [rCompileProd.receiptId, rEdit.receiptId, rEnter.receiptId, rExit.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Reviewed DemoControl.cs cleanly." },
          { id: "C2", status: "pass", evidence: "Attempting mock driver against production matrix." },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vMockRejectedOnProd = verifyOutput(uRepo, { slug: "u-task", storeDirs: { "unity-pool": uStore } });
    assert.equal(vMockRejectedOnProd.decision, "deny");
    assert.ok(
      vMockRejectedOnProd.violations.some((v) => v.code === "RECEIPT_DRIVER_NOT_ALLOWED"),
      `Expected RECEIPT_DRIVER_NOT_ALLOWED on prod matrix, got ${JSON.stringify(vMockRejectedOnProd.violations)}`
    );

    // Now configure the simulated test repo matrix explicitly with allowedDrivers: ["mock"] and run clean task u-mock!
    const simMatrixPath = path.join(uRepo, ".agent-wf", "verification-matrix.json");
    const simMatrix = JSON.parse(fs.readFileSync(simMatrixPath, "utf8"));
    for (const k of ["unity.compile", "unity.build_android", "unity.editmode", "unity.playmode_enter", "unity.playmode_exit"]) {
      if (simMatrix.recipeCatalog[k]) simMatrix.recipeCatalog[k].allowedDrivers = ["mock"];
    }
    fs.writeFileSync(simMatrixPath, JSON.stringify(simMatrix, null, 2), "utf8");

    initTask(uRepo, { slug: "u-mock" });
    writeValidSpec(uRepo, "u-mock");
    const uMockPlan = planDispatch(uRepo, {
      slug: "u-mock",
      forceConcurrent: true,
      hostAdapter: createHostAdapter(t3Env),
      homeDir: tmp,
      env: t3Env,
    });
    assert.equal(uMockPlan.ok, true);
    const mockCodeHash = uMockPlan.dispatchAction.isolation.guards.preDispatchCodeHash;
    const mockPolicyDigest = uMockPlan.dispatchAction.isolation.guards.codeHashPolicyDigest;
    const mockChg = Object.fromEntries(uMockPlan.dispatchAction.contextSlice.requiredChecks.map((c) => [c.checkId, c.challengeId]));

    const emitMockReceiptFor = ({ checkId, operation, mode, challengeId, metrics = undefined }) => {
      const rid = `rcpt_${crypto.randomBytes(6).toString("hex")}`;
      const now = new Date().toISOString();
      const argv = [operation];
      const stored = appendAttestationReceipt({
        storeId: "unity-pool",
        mainRepoRoot: uRepoNorm,
        storeDirs: { "unity-pool": uStore },
        receiptWithoutIntegrity: {
          schemaVersion: "1.0.0",
          receiptId: rid,
          timestamp: now,
          correlation: { slug: "u-mock", attemptId: uMockPlan.dispatchAction.attemptId, challengeId },
          repo: { mainRepoRoot: uRepoNorm, repoKey: uRepoKey, executedPath: uRepoNorm, syncedFrom: null, headCommit: uHead },
          workspaceSnapshot: {
            hashSpecVersion: "ws-hash/v1",
            hashPolicyDigest: mockPolicyDigest,
            preExecCodeHash: mockCodeHash,
            postExecCodeHash: mockCodeHash,
            sourceCodeHash: mockCodeHash,
            drifted: false,
          },
          executor: { toolId: "unity-pool-mcp", toolVersion: "1.0.0", driverId: "mock", sessionId: "sim-1", mode },
          invocation: {
            checkId,
            operation,
            executable: "mock-driver",
            argv,
            command: `mock-driver ${operation}`,
            commandSha256: sha256Digest(Buffer.from(canonicalJson({ operation, executable: "mock-driver", argv, workingDir: "." }), "utf8")),
            workingDir: ".",
            shellWrapped: false,
          },
          outcome: {
            status: "pass",
            exitCode: 0,
            durationMs: 25,
            ...(metrics ? { metrics } : {}),
            semantic: { parserId: "mock-v1", parserVersion: "1.0.0", assertionsPassed: true },
            outputSnippet: `${operation} ok`,
          },
        },
      });
      return stored.receipt;
    };

    const mCompile = emitMockReceiptFor({ checkId: "unity.compile", operation: "compile", mode: "headless", challengeId: mockChg["unity.compile"], metrics: { errors: 0 } });
    const mEdit = emitMockReceiptFor({ checkId: "unity.editmode", operation: "test_editmode", mode: "headless", challengeId: mockChg["unity.editmode"], metrics: { executed: 10, passed: 10, failed: 0 } });
    const mEnter = emitMockReceiptFor({ checkId: "unity.playmode_enter", operation: "playmode_enter", mode: "gui", challengeId: mockChg["unity.playmode_enter"] });
    const mExit = emitMockReceiptFor({ checkId: "unity.playmode_exit", operation: "playmode_exit", mode: "gui", challengeId: mockChg["unity.playmode_exit"] });

    const uMockRevPath = path.join(uRepo, ".agents", "workspace", "u-mock", "review.json");
    fs.writeFileSync(
      uMockRevPath,
      JSON.stringify({
        round: 1,
        attemptId: uMockPlan.dispatchAction.attemptId,
        actionId: uMockPlan.dispatchAction.actionId,
        verdict: "PASS",
        attestations: [mCompile.receiptId, mEdit.receiptId, mEnter.receiptId, mExit.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Reviewed DemoControl.cs cleanly." },
          { id: "C2", status: "pass", evidence: "Compile, EditMode (10/10), and PlayMode verified." },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vUPass = verifyOutput(uRepo, {
      slug: "u-mock",
      resumeToken: uMockPlan.dispatchAction.resumeToken,
      storeDirs: { "unity-pool": uStore },
    });
    assert.equal(vUPass.decision, "allow", JSON.stringify(vUPass.violations));

    // Test llm-wiki-ace ACE large-deletion block -> DOC_MAJOR_REWRITE_BLOCKED!
    fs.writeFileSync(path.join(uRepo, "docs", "wiki", "rules.md"), "Line 1: wiped almost everything\n", "utf8");
    const vAceDeny = recordDocSync(uRepo, { slug: "u-mock", updatedFiles: ["docs/wiki/rules.md"] });
    assert.equal(vAceDeny.decision, "deny");
    assert.ok(vAceDeny.violations.some((v) => v.code === "DOC_MAJOR_REWRITE_BLOCKED"));

    // Test broken relative link -> BROKEN_DOC_LINKS!
    fs.writeFileSync(path.join(uRepo, "docs", "wiki", "rules.md"), `${bigWiki}\nSee [missing](./does-not-exist.md).\n`, "utf8");
    const vLinkDeny = recordDocSync(uRepo, { slug: "u-mock", updatedFiles: ["docs/wiki/rules.md"] });
    assert.equal(vLinkDeny.decision, "deny");
    assert.ok(vLinkDeny.violations.some((v) => v.code === "BROKEN_DOC_LINKS"));

    // Surgical incremental wiki update with valid relative link -> PASS + strictly read-only check-ready PASS!
    fs.writeFileSync(path.join(uRepo, "docs", "wiki", "rules.md"), `${bigWiki}\nSee [log](./log.md).\n`, "utf8");
    fs.appendFileSync(path.join(uRepo, "docs", "wiki", "log.md"), "- Updated rules.md\n", "utf8");
    const vDocOk = recordDocSync(uRepo, { slug: "u-mock", updatedFiles: ["docs/wiki/rules.md", "docs/wiki/log.md"] });
    assert.equal(vDocOk.decision, "allow");

    // Finding #3: checkReady MUST be strictly read-only (zero writes to state.json!)
    const uMockStatePath = path.join(uRepo, ".agents", "workspace", "u-mock", "state.json");
    const stateBeforeReady = fs.readFileSync(uMockStatePath, "utf8");
    const vUReady = checkReady(uRepo, { slug: "u-mock" });
    assert.equal(vUReady.decision, "allow", JSON.stringify(vUReady.violations));
    const stateAfterReady = fs.readFileSync(uMockStatePath, "utf8");
    assert.equal(stateAfterReady, stateBeforeReady, "check-ready must be strictly read-only and never write state.json");

    // Finding #3: Missing reviewedSpecHash MUST fail checkReady (never silently skipped!)
    const stNoSpecHash = JSON.parse(stateBeforeReady);
    stNoSpecHash.reviewedSpecHash = null;
    fs.writeFileSync(uMockStatePath, JSON.stringify(stNoSpecHash, null, 2), "utf8");
    const vNoSpecHash = checkReady(uRepo, { slug: "u-mock" });
    assert.equal(vNoSpecHash.decision, "deny");
    assert.ok(vNoSpecHash.violations.some((v) => v.code === "STALE_VERDICT_CONTAMINATION"));

    // Finding #3: L0 task with unmodified placeholder spec MUST fail checkReady!
    const l0Repo = setupCanaryRepo(path.join(tmp, "l0tmp"), { docSyncAdapter: "noop" });
    initTask(l0Repo, { slug: "l0-bad" });
    const vL0Placeholder = checkReady(l0Repo, { slug: "l0-bad" });
    assert.equal(vL0Placeholder.decision, "deny");
    assert.ok(vL0Placeholder.violations.some((v) => v.code === "UNMODIFIED_SPEC_TEMPLATE"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Regression P1-2: dispatch_pending requires valid --token; mismatched report.actionId rejected in-place in both dispatch_pending and awaiting_review", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-p12-"));
  try {
    const repo = setupCanaryRepo(tmp, { docSyncAdapter: "noop" });
    const store = path.join(tmp, "st");
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), "export const cube = (x) => x * x * x;\n", "utf8");
    initTask(repo, { slug: "p12" });
    writeValidSpec(repo, "p12");

    const plan = planDispatch(repo, { slug: "p12", homeDir: tmp, env: {} });
    assert.equal(plan.ok, true);
    assert.equal(getStatus(repo, { slug: "p12" }).status, "dispatch_pending");

    const chg = plan.dispatchAction.contextSlice.requiredChecks[0].challengeId;
    const rcpt = runPinnedRecipe({
      repoRoot: repo,
      recipeId: "js.unit",
      challengeId: chg,
      storeDirs: { "attest-run": store },
    }).receipt;
    const revPath = path.join(repo, ".agents", "workspace", "p12", "review.json");
    const statePath = path.join(repo, ".agents", "workspace", "p12", "state.json");
    const stateBefore = fs.readFileSync(statePath, "utf8");

    const writeReport = (overrides = {}) => {
      fs.writeFileSync(
        revPath,
        JSON.stringify({
          round: 1,
          attemptId: plan.dispatchAction.attemptId,
          verdict: "PASS",
          attestations: [rcpt.receiptId],
          checklist: [
            { id: "C1", status: "pass", evidence: "Reviewed cube() diff in src/math.mjs cleanly." },
            { id: "C2", status: "pass", evidence: `Pinned unit test passed via ${rcpt.receiptId}.` },
          ],
          findings: [],
          ...overrides,
        }),
        "utf8"
      );
    };

    // 1. dispatch_pending + omitted --token (even with matching actionId) -> rejected in-place, zero state mutation
    writeReport({ actionId: plan.dispatchAction.actionId });
    const vNoToken = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vNoToken.decision, "deny");
    assert.equal(validateByName("gate-verdict", vNoToken).valid, true);
    assert.ok(
      vNoToken.violations.some((v) => v.code === "STALE_RESUME_TOKEN" && v.ruleId === "outbox.resume-token-required"),
      JSON.stringify(vNoToken.violations)
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "dispatch_pending");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);

    // 2. dispatch_pending + omitted --token + mismatched report.actionId -> rejected in-place, zero state mutation
    writeReport({ actionId: "act_mismatch_no_tok" });
    const vNoTokBadAct = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vNoTokBadAct.decision, "deny");
    assert.equal(validateByName("gate-verdict", vNoTokBadAct).valid, true);
    assert.ok(vNoTokBadAct.violations.some((v) => v.code === "STALE_RESUME_TOKEN"));
    assert.ok(
      vNoTokBadAct.violations.some((v) => v.code === "STALE_ROUND_REPORT" && v.ruleId === "report.action-match"),
      JSON.stringify(vNoTokBadAct.violations)
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "dispatch_pending");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);

    // 3. dispatch_pending + valid --token + mismatched report.actionId -> rejected in-place, zero state mutation
    const vValidTokBadAct = verifyOutput(repo, {
      slug: "p12",
      resumeToken: plan.dispatchAction.resumeToken,
      storeDirs: { "attest-run": store },
    });
    assert.equal(vValidTokBadAct.decision, "deny");
    assert.equal(validateByName("gate-verdict", vValidTokBadAct).valid, true);
    assert.equal(
      vValidTokBadAct.violations.some((v) => v.code === "STALE_RESUME_TOKEN"),
      false
    );
    assert.ok(
      vValidTokBadAct.violations.some((v) => v.code === "STALE_ROUND_REPORT" && v.ruleId === "report.action-match"),
      JSON.stringify(vValidTokBadAct.violations)
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "dispatch_pending");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);

    // 3b. dispatch_pending + valid --token + omitted report.actionId -> rejected in-place, zero state mutation, outbox stays dispatch_pending
    writeReport({});
    const vValidTokNoAct = verifyOutput(repo, {
      slug: "p12",
      resumeToken: plan.dispatchAction.resumeToken,
      storeDirs: { "attest-run": store },
    });
    assert.equal(vValidTokNoAct.decision, "deny");
    assert.equal(validateByName("gate-verdict", vValidTokNoAct).valid, true);
    assert.equal(
      vValidTokNoAct.violations.some((v) => v.code === "STALE_RESUME_TOKEN"),
      false
    );
    assert.ok(
      vValidTokNoAct.violations.some((v) => v.code === "STALE_ROUND_REPORT" && v.ruleId === "report.action-required"),
      JSON.stringify(vValidTokNoAct.violations)
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "dispatch_pending");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(getStatus(repo, { slug: "p12" }).outbox[plan.dispatchAction.actionId].status, "dispatch_pending");
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);

    // 4. dispatch_pending + empty --token -> rejected in-place
    writeReport({ actionId: plan.dispatchAction.actionId });
    const vEmptyTok = verifyOutput(repo, { slug: "p12", resumeToken: "", storeDirs: { "attest-run": store } });
    assert.equal(vEmptyTok.decision, "deny");
    assert.ok(vEmptyTok.violations.some((v) => v.code === "STALE_RESUME_TOKEN"));
    assert.equal(getStatus(repo, { slug: "p12" }).status, "dispatch_pending");
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);

    // Pending outbox replay still works cleanly after all dispatch_pending rejections
    const replay = planDispatch(repo, { slug: "p12", replayPending: true, homeDir: tmp, env: {} });
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal(replay.dispatchAction.actionId, plan.dispatchAction.actionId);

    // 5. awaiting_review + mismatched/null report.actionId, malformed/schema-invalid report, or bad --token -> rejected in-place with ZERO state.json mutation
    confirmDispatch(repo, { slug: "p12", actionId: plan.dispatchAction.actionId });
    assert.equal(getStatus(repo, { slug: "p12" }).status, "awaiting_review");
    const stateAwaitingBefore = fs.readFileSync(statePath, "utf8");

    writeReport({ actionId: "act_mismatch_awaiting" });
    const vAwaitBadAct = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vAwaitBadAct.decision, "deny");
    assert.equal(validateByName("gate-verdict", vAwaitBadAct).valid, true);
    assert.ok(
      vAwaitBadAct.violations.some((v) => v.code === "STALE_ROUND_REPORT" && v.ruleId === "report.action-match"),
      JSON.stringify(vAwaitBadAct.violations)
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "awaiting_review");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(getStatus(repo, { slug: "p12" }).lastVerdict, null);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateAwaitingBefore);

    writeReport({ actionId: null });
    const vAwaitNullAct = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vAwaitNullAct.decision, "deny");
    assert.ok(
      vAwaitNullAct.violations.some((v) => v.code === "STALE_ROUND_REPORT" && v.ruleId === "report.action-match")
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "awaiting_review");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateAwaitingBefore);

    // Malformed non-object report root (array) in awaiting_review -> rejected in-place with zero state.json mutation
    fs.writeFileSync(revPath, "[]", "utf8");
    const vAwaitNonObj = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vAwaitNonObj.decision, "deny");
    assert.equal(validateByName("gate-verdict", vAwaitNonObj).valid, true);
    assert.ok(
      vAwaitNonObj.violations.some((v) => v.code === "SCHEMA_VALIDATION_FAILED" && v.ruleId === "report.json-object"),
      JSON.stringify(vAwaitNonObj.violations)
    );
    assert.equal(fs.readFileSync(statePath, "utf8"), stateAwaitingBefore);

    // Invalid report.verdict with valid bindings in awaiting_review -> rejected in-place with zero state.json mutation
    writeReport({ actionId: plan.dispatchAction.actionId, verdict: "BOGUS_VERDICT" });
    const vAwaitBadVerdict = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vAwaitBadVerdict.decision, "deny");
    assert.equal(validateByName("gate-verdict", vAwaitBadVerdict).valid, true);
    assert.ok(
      vAwaitBadVerdict.violations.some((v) => v.code === "SCHEMA_VALIDATION_FAILED" && v.ruleId === "report.verdict-enum"),
      JSON.stringify(vAwaitBadVerdict.violations)
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "awaiting_review");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateAwaitingBefore);

    // Non-array report.attestations with valid bindings in awaiting_review -> rejected in-place with zero state.json mutation
    writeReport({ actionId: plan.dispatchAction.actionId, attestations: "not-an-array" });
    const vAwaitBadAtt = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vAwaitBadAtt.decision, "deny");
    assert.equal(validateByName("gate-verdict", vAwaitBadAtt).valid, true);
    assert.ok(
      vAwaitBadAtt.violations.some((v) => v.code === "SCHEMA_VALIDATION_FAILED" && v.ruleId === "attestation.array"),
      JSON.stringify(vAwaitBadAtt.violations)
    );
    assert.equal(getStatus(repo, { slug: "p12" }).status, "awaiting_review");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 0);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateAwaitingBefore);

    // Empty --token in awaiting_review -> rejected in-place with zero state.json mutation
    writeReport({ actionId: plan.dispatchAction.actionId });
    const vAwaitEmptyTok = verifyOutput(repo, { slug: "p12", resumeToken: "", storeDirs: { "attest-run": store } });
    assert.equal(vAwaitEmptyTok.decision, "deny");
    assert.ok(vAwaitEmptyTok.violations.some((v) => v.code === "STALE_RESUME_TOKEN"));
    assert.equal(fs.readFileSync(statePath, "utf8"), stateAwaitingBefore);

    // 6a. Legitimate awaiting_review + matching report.actionId (without --token) -> PASS
    writeReport({ actionId: plan.dispatchAction.actionId });
    const vAwaitOk = verifyOutput(repo, { slug: "p12", storeDirs: { "attest-run": store } });
    assert.equal(vAwaitOk.decision, "allow", JSON.stringify(vAwaitOk.violations));
    assert.equal(vAwaitOk.reviewOutcome, "PASS");
    assert.equal(getStatus(repo, { slug: "p12" }).status, "verified");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 1);

    // 6b. Legitimate dispatch_pending + valid --token + matching report.actionId -> implicit confirm PASS
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), "export const neg = (x) => -x;\n", "utf8");
    const plan2 = planDispatch(repo, { slug: "p12", homeDir: tmp, env: {} });
    assert.equal(plan2.ok, true);
    assert.equal(getStatus(repo, { slug: "p12" }).status, "dispatch_pending");

    const chg2 = plan2.dispatchAction.contextSlice.requiredChecks[0].challengeId;
    const rcpt2 = runPinnedRecipe({
      repoRoot: repo,
      recipeId: "js.unit",
      challengeId: chg2,
      storeDirs: { "attest-run": store },
    }).receipt;
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 2,
        attemptId: plan2.dispatchAction.attemptId,
        actionId: plan2.dispatchAction.actionId,
        verdict: "PASS",
        attestations: [rcpt2.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Reviewed neg() diff in src/math.mjs cleanly." },
          { id: "C2", status: "pass", evidence: `Pinned unit test passed via ${rcpt2.receiptId}.` },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vImplicitOk = verifyOutput(repo, {
      slug: "p12",
      resumeToken: plan2.dispatchAction.resumeToken,
      storeDirs: { "attest-run": store },
    });
    assert.equal(vImplicitOk.decision, "allow", JSON.stringify(vImplicitOk.violations));
    assert.equal(vImplicitOk.reviewOutcome, "PASS");
    assert.equal(getStatus(repo, { slug: "p12" }).status, "verified");
    assert.equal(getStatus(repo, { slug: "p12" }).completedRounds, 2);
    assert.equal(getStatus(repo, { slug: "p12" }).outbox[plan2.dispatchAction.actionId].status, "completed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Regression P2-1: read-only workspace hashing, DocSync validation, and check-ready do NOT modify .git/index mtime", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-p21-"));
  try {
    const repo = setupCanaryRepo(tmp, { docSyncAdapter: "readme-changelog" });
    const store = path.join(tmp, "st");
    fs.appendFileSync(path.join(repo, "src", "math.mjs"), "export const half = (x) => x / 2;\n", "utf8");
    initTask(repo, { slug: "p21" });
    writeValidSpec(repo, "p21");

    const plan = planDispatch(repo, { slug: "p21", homeDir: tmp, env: {} });
    assert.equal(plan.ok, true);
    confirmDispatch(repo, { slug: "p21", actionId: plan.dispatchAction.actionId });

    const chg = plan.dispatchAction.contextSlice.requiredChecks[0].challengeId;
    const rcpt = runPinnedRecipe({
      repoRoot: repo,
      recipeId: "js.unit",
      challengeId: chg,
      storeDirs: { "attest-run": store },
    }).receipt;
    fs.writeFileSync(
      path.join(repo, ".agents", "workspace", "p21", "review.json"),
      JSON.stringify({
        round: 1,
        attemptId: plan.dispatchAction.attemptId,
        actionId: plan.dispatchAction.actionId,
        verdict: "PASS",
        attestations: [rcpt.receiptId],
        checklist: [
          { id: "C1", status: "pass", evidence: "Reviewed half() in src/math.mjs cleanly." },
          { id: "C2", status: "pass", evidence: `Pinned unit test passed via ${rcpt.receiptId}.` },
        ],
        findings: [],
      }),
      "utf8"
    );
    const vPass = verifyOutput(repo, { slug: "p21", storeDirs: { "attest-run": store } });
    assert.equal(vPass.decision, "allow", JSON.stringify(vPass.violations));

    // Append to README.md and append-only CHANGELOG.md so checkReady exercises md-links git diff too
    fs.appendFileSync(path.join(repo, "README.md"), "\nAdded half() helper.\n", "utf8");
    fs.appendFileSync(path.join(repo, "CHANGELOG.md"), "- Added [math](src/math.mjs) helper.\n", "utf8");
    const docV = recordDocSync(repo, { slug: "p21", updatedFiles: ["README.md", "CHANGELOG.md"] });
    assert.equal(docV.decision, "allow", JSON.stringify(docV.violations));

    // Make a tracked file stat-dirty (shift mtime without changing content) & backdate .git/index by 5s
    const trackedFile = path.join(repo, "test", "math.test.mjs");
    const origTrackedStat = fs.statSync(trackedFile);
    const shiftedTrackedTime = new Date(origTrackedStat.mtimeMs - 10_000);
    fs.utimesSync(trackedFile, shiftedTrackedTime, shiftedTrackedTime);

    const indexPath = path.join(repo, ".git", "index");
    const origIndexStat = fs.statSync(indexPath);
    const backdatedIndexTime = new Date(origIndexStat.mtimeMs - 5_000);
    fs.utimesSync(indexPath, backdatedIndexTime, backdatedIndexTime);
    const indexMtimeBefore = fs.statSync(indexPath).mtimeMs;

    // Exercise ALL read-only git paths in tools/agent-wf/**
    const roots = resolveGitRoots(repo);
    assert.equal(roots.isGitRepo, true);
    const changed = listChangedFiles(repo, { ignorePaths: [".agents/workspace/"] });
    assert.ok(changed.some((f) => f.path === "src/math.mjs"));
    const snap = computeWorkspaceHash(repo, {
      ignorePaths: [".agents/workspace/"],
      crlfTolerantPaths: ["src/math.mjs"],
    });
    assert.match(snap.hash, /^sha256:[0-9a-f]{64}$/);

    const readyV = checkReady(repo, { slug: "p21" });
    assert.equal(readyV.decision, "allow", JSON.stringify(readyV.violations));

    const aceRes = llmWikiAceAdapter.validate(
      { repoRoot: repo, slug: "p21", scratchPrefixes: [".agents/workspace/"] },
      { adapter: "llm-wiki-ace", mode: "updated", files: ["README.md", "CHANGELOG.md"], allowMajorRewriteReason: null },
      { guardedPaths: ["README.md", "CHANGELOG.md"], appendOnlyFiles: ["CHANGELOG.md"] }
    );
    assert.deepEqual(aceRes.violations, []);

    const indexMtimeAfterReadOnly = fs.statSync(indexPath).mtimeMs;
    assert.equal(
      indexMtimeAfterReadOnly,
      indexMtimeBefore,
      `Read-only agent-wf calls must NOT rewrite .git/index (${indexMtimeBefore} -> ${indexMtimeAfterReadOnly})`
    );

    // Non-vacuous proof: plain git status WITHOUT --no-optional-locks DOES refresh .git/index!
    const plainGitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^git_optional_locks$/i.test(k))
    );
    execFileSync("git", ["-C", repo, "status", "--porcelain=v1"], {
      env: plainGitEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const indexMtimeAfterPlainGit = fs.statSync(indexPath).mtimeMs;
    assert.ok(
      indexMtimeAfterPlainGit > indexMtimeBefore,
      `Sanity check failed: plain git status without --no-optional-locks should refresh .git/index (${indexMtimeBefore} -> ${indexMtimeAfterPlainGit})`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
