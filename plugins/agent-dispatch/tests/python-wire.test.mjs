/**
 * Python Cross-Language Wire Interop Test:
 * Runs py-driver-demo.py against tools/agent-wf/core/cli.mjs --stdin-json on an isolated temp repo
 * and validates every returned payload against Draft 2020-12 JSON schemas (0 errors).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateByName } from "../schemas/schema-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const PY_DRIVER = path.join(__dirname, "py-driver-demo.py");

function git(cwd, args) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

test("Python 3.14 outer script drives Node Core CLI over JSON stdin/stdout end-to-end with 0 schema errors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-py-"));
  try {
    const repo = path.join(tmp, "repo");
    const store = path.join(tmp, "st");
    fs.mkdirSync(path.join(repo, ".agent-wf"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".agents", "roles"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });

    fs.writeFileSync(path.join(repo, ".gitignore"), "/.agents/workspace/\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "app.mjs"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "test", "app.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { v } from "../src/app.mjs";\ntest("v", () => assert.equal(v, 2));\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(repo, ".agent-wf", "profile.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        profileId: "py-wire-canary",
        repoSlug: "py-wire-canary",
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
        profileId: "py-wire-canary",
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
            argv: ["--test", "test/app.test.mjs"],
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
        roles: { reviewer: { primary: { provider: "prov-py", model: "model-py", options: { reasoningEffort: "medium" } } } },
      }),
      "utf8"
    );
    fs.copyFileSync(
      path.join(__dirname, "fixtures", "reviewer.md"),
      path.join(repo, ".agents", "roles", "reviewer.md")
    );

    git(repo, ["init"]);
    git(repo, ["config", "user.email", "py@test.local"]);
    git(repo, ["config", "user.name", "PyTest"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    fs.writeFileSync(path.join(repo, "src", "app.mjs"), "export const v = 2;\n", "utf8");

    const out = execFileSync("python", [PY_DRIVER, repo, store], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.driver, "python");
    assert.equal(validateByName("dispatch-action", parsed.dispatchAction).valid, true);
    assert.equal(validateByName("attestation-receipt", parsed.receipt).valid, true);
    assert.equal(validateByName("gate-verdict", parsed.verifyVerdict).valid, true);
    assert.equal(validateByName("gate-verdict", parsed.readyVerdict).valid, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
