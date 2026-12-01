/**
 * Runtime Schema Conformance Tests (0/0/0/0 errors):
 * Verifies every real artifact produced at runtime by Core, Adapters, and sample project
 * profiles validates cleanly against plugins/agent-dispatch/schemas/*.schema.json via schema-validator.mjs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHostAdapter } from "../adapters/hosts/index.mjs";
import { runPinnedRecipe } from "../core/attest-run.mjs";
import { loadRoleSpec } from "../core/gate.mjs";
import { checkReady, confirmDispatch, initTask, planDispatch, recordDocSync, verifyOutput } from "../core/state-machine.mjs";
import { validateByName } from "../schemas/schema-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");
const SAMPLE_REVIEWER_MD = fs.readFileSync(path.join(FIXTURES_DIR, "reviewer.md"), "utf8");
const SAMPLE_IMPLEMENTER_MD = fs.readFileSync(path.join(FIXTURES_DIR, "implementer.md"), "utf8");

function git(cwd, args) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

test("1. Sample repo profile (verification-matrix.json & reviewer/implementer role specs) conform with 0 errors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-sc1-"));
  try {
    fs.mkdirSync(path.join(tmp, ".agents", "roles"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".agents", "roles", "reviewer.md"), SAMPLE_REVIEWER_MD, "utf8");
    fs.writeFileSync(path.join(tmp, ".agents", "roles", "implementer.md"), SAMPLE_IMPLEMENTER_MD, "utf8");

    const sampleMatrix = {
      schemaVersion: "1.0.0",
      profileId: "sample-engine-profile",
      levels: [
        { id: "L0_DOC", rank: 0 },
        { id: "L1_UNIT", rank: 1 },
      ],
      rules: [
        { id: "code-change", matchGlobs: ["src/**"], minLevel: "L1_UNIT", requiredChecks: ["repo.unit"], reviewRequired: true },
        { id: "default", matchGlobs: ["**"], minLevel: "L0_DOC", requiredChecks: [], reviewRequired: false },
      ],
      recipeCatalog: {
        "repo.unit": {
          kind: "cli-recipe",
          allowedToolIds: ["attest-run"],
          runnerHint: "attest-run",
          executable: "node",
          argv: ["--test"],
          workingDir: ".",
          allowShellWrapped: false,
          requireChallenge: true,
          requireExitZero: true,
        },
      },
    };
    const mv = validateByName("verification-matrix", sampleMatrix);
    assert.equal(mv.valid, true, JSON.stringify(mv.errors));

    for (const roleFile of ["reviewer.md", "implementer.md"]) {
      const loaded = loadRoleSpec(tmp, `.agents/roles/${roleFile}`);
      const rv = validateByName("role-spec", loaded.spec);
      assert.equal(rv.valid, true, `${roleFile}: ${JSON.stringify(rv.errors)}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. Full runtime DispatchAction (t3-mcp & standalone-cli), AttestationReceipt, and GateVerdict (allow & deny) pass schemas with 0 errors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-sc-"));
  try {
    const repo = path.join(tmp, "repo");
    const rStore = path.join(tmp, "st");
    fs.mkdirSync(path.join(repo, ".agent-wf"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".agents", "roles"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });

    fs.writeFileSync(path.join(repo, ".gitignore"), "/.agents/workspace/\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "lib.mjs"), "export const add = (a, b) => a + b;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "test", "lib.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/lib.mjs";\ntest("add", () => assert.equal(add(1, 2), 3));\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(repo, ".agent-wf", "profile.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        profileId: "schema-canary",
        repoSlug: "schema-canary",
        workspaceDir: ".agents/workspace",
        rolesDir: ".agents/roles",
        docSyncAdapter: "noop",
        trustedStores: ["attest-run"],
        hashPolicy: { scratchPrefixes: [".agents/workspace/"], sideEffectIgnorePaths: [], crlfTolerantPaths: [] },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(repo, ".agent-wf", "verification-matrix.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        profileId: "schema-canary",
        levels: [
          { id: "L0_DOC", rank: 0 },
          { id: "L1_TEST", rank: 1 },
        ],
        rules: [
          { id: "src-js", matchGlobs: ["src/**"], minLevel: "L1_TEST", requiredChecks: ["js.unit"], reviewRequired: true },
          { id: "default", matchGlobs: ["**"], minLevel: "L0_DOC", requiredChecks: [], reviewRequired: false },
        ],
        recipeCatalog: {
          "js.unit": {
            kind: "cli-recipe",
            allowedToolIds: ["attest-run"],
            runnerHint: "attest-run",
            executable: "node",
            argv: ["--test", "test/lib.test.mjs"],
            workingDir: ".",
            allowShellWrapped: false,
            requireChallenge: true,
            requireExitZero: true,
            semanticAssertions: { parserId: "node-test-tap-v1", requireAssertionsPassed: true, minTestsExecuted: 1, maxFailed: 0 },
          },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(repo, ".agent-wf", "routing.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        roles: { reviewer: { primary: { provider: "prov-a", model: "model-a", options: { reasoningEffort: "high" } } } },
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(repo, ".agents", "roles", "reviewer.md"), SAMPLE_REVIEWER_MD, "utf8");

    git(repo, ["init"]);
    git(repo, ["config", "user.email", "t@t.local"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    fs.appendFileSync(path.join(repo, "src", "lib.mjs"), "export const sub = (a, b) => a - b;\n", "utf8");

    initTask(repo, { slug: "sc-task" });
    fs.writeFileSync(
      path.join(repo, ".agents", "workspace", "sc-task", "spec.md"),
      "# Task\n- [ ] C1: Add sub function cleanly\n",
      "utf8"
    );

    // Plan dispatch with T3 env -> validate DispatchAction + GateVerdict
    const t3Env = { T3CODE_THREAD_ID: "thr_test_1234", T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:3773/mcp" };
    const planT3 = planDispatch(repo, {
      slug: "sc-task",
      hostAdapter: createHostAdapter(t3Env),
      homeDir: tmp,
      env: t3Env,
    });
    assert.equal(planT3.ok, true);
    assert.equal(validateByName("dispatch-action", planT3.dispatchAction).valid, true);
    assert.equal(validateByName("gate-verdict", planT3.gateVerdict).valid, true);
    assert.equal(planT3.dispatchAction.hostAdapterPayload.adapterId, "t3-mcp");
    assert.equal(planT3.dispatchAction.hostAdapterPayload.payload.arguments.role, "review");
    assert.equal(planT3.dispatchAction.hostAdapterPayload.payload.arguments.mode, "async");
    assert.equal(planT3.dispatchAction.hostAdapterPayload.payload.arguments.clientRequestId, planT3.dispatchAction.actionId);
    assert.equal(planT3.dispatchAction.hostAdapterPayload.payload.arguments.target.providerInstanceId, "prov-a");
    assert.equal(planT3.dispatchAction.routing.target.provider, "prov-a");
    assert.ok(Array.isArray(planT3.dispatchAction.extensions?.codeHashPolicy?.ignorePaths));
    assert.ok(Array.isArray(planT3.dispatchAction.extensions?.codeHashPolicy?.crlfTolerantPaths));

    // Re-format same action through StandaloneCliAdapter (stripped T3 env) -> also 0 schema errors!
    const standalonePayload = createHostAdapter({}).formatDispatch(planT3.dispatchAction);
    const daStandalone = { ...planT3.dispatchAction, hostAdapterPayload: standalonePayload };
    assert.equal(validateByName("dispatch-action", daStandalone).valid, true);
    assert.equal(standalonePayload.adapterId, "standalone-cli");

    confirmDispatch(repo, { slug: "sc-task", actionId: planT3.dispatchAction.actionId });

    // Run attest-run -> validate AttestationReceipt (0 errors)
    const chg = planT3.dispatchAction.contextSlice.requiredChecks[0].challengeId;
    const attested = runPinnedRecipe({
      repoRoot: repo,
      recipeId: "js.unit",
      challengeId: chg,
      slug: "sc-task",
      attemptId: planT3.dispatchAction.attemptId,
      actionId: planT3.dispatchAction.actionId,
      storeDirs: { "attest-run": rStore },
    });
    assert.equal(attested.ok, true, JSON.stringify(attested.receipt.outcome));
    assert.equal(validateByName("attestation-receipt", attested.receipt).valid, true);

    // Deny GateVerdict (missing round/attemptId) -> 0 schema errors
    const revPath = path.join(repo, ".agents", "workspace", "sc-task", "review.json");
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        verdict: "PASS",
        attestations: [attested.receipt.receiptId],
        checklist: [{ id: "C1", status: "pass", evidence: "Verified lib.mjs and unit tests cleanly." }],
        findings: [],
      }),
      "utf8"
    );
    const denyV = verifyOutput(repo, { slug: "sc-task", storeDirs: { "attest-run": rStore } });
    assert.equal(denyV.decision, "deny");
    assert.equal(validateByName("gate-verdict", denyV).valid, true);

    // Allow GateVerdict -> 0 schema errors
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        round: 1,
        attemptId: planT3.dispatchAction.attemptId,
        verdict: "PASS",
        attestations: [attested.receipt.receiptId],
        checklist: [{ id: "C1", status: "pass", evidence: "Verified lib.mjs and unit tests via rcpt." }],
        findings: [],
      }),
      "utf8"
    );
    const allowV = verifyOutput(repo, { slug: "sc-task", storeDirs: { "attest-run": rStore } });
    assert.equal(allowV.decision, "allow");
    assert.equal(validateByName("gate-verdict", allowV).valid, true);

    const dsV = recordDocSync(repo, { slug: "sc-task" });
    assert.equal(dsV.decision, "allow");
    assert.equal(validateByName("gate-verdict", dsV).valid, true);

    const readyV = checkReady(repo, { slug: "sc-task" });
    assert.equal(readyV.decision, "allow");
    assert.equal(validateByName("gate-verdict", readyV).valid, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
