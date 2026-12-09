/**
 * Core Unit Tests:
 *   1. Static zero-coupling scan across plugins/agent-dispatch/core/*
 *   2. Bit-for-bit ws-hash/v1 golden vector parity (all 7 vectors in golden/ws-hash-v1.vectors.json)
 *   3. 3-Tier Global Model Router (per-run > user-home > project-default > role-hint,
 *      projectOverrides, tierDefaults, separate runtime-quota.json cooldowns, MODEL_ROUTE_UNRESOLVED)
 *   4. fs-lock.mjs mutex, orphan temp cleanup, and dead-PID stale-lock reclamation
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
import { cleanupOrphanTempFiles, withStateLock, writeJsonAtomic } from "../core/fs-lock.mjs";
import { recordProviderCooldown, resolveModelRouting, resolveUserConfigDir } from "../core/model-router.mjs";
import { resolveStoreBaseDir } from "../core/receipt-store.mjs";
import { checkReady, initTask, listWorkflows, recordDocSync } from "../core/state-machine.mjs";
import {
  canonicalizeHashPolicy,
  codepointCmp,
  computeRepoKey,
  formatGitExecError,
  hashVirtualWorkspace,
  isTransientGitSpawnFailure,
  runWithGitRetry,
} from "../core/workspace-hash.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENT_WF_ROOT = path.resolve(__dirname, "..");
const CORE_DIR = path.join(AGENT_WF_ROOT, "core");
const GOLDEN_PATH = path.join(AGENT_WF_ROOT, "golden", "ws-hash-v1.vectors.json");

test("1. Static zero-coupling scan: zero forbidden domain/model/host tokens in plugins/agent-dispatch/core/*", () => {
  const forbiddenRe = /\b(Unity|unicli|codex|claude|gemini|antigravity|T3|providerInstanceId)\b/i;
  const files = fs.readdirSync(CORE_DIR).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length >= 8, `Expected >= 8 core modules, found ${files.length}`);
  for (const fname of files) {
    const text = fs.readFileSync(path.join(CORE_DIR, fname), "utf8");
    const hit = text.match(forbiddenRe);
    assert.equal(hit, null, `Forbidden coupling token '${hit?.[0]}' found in plugins/agent-dispatch/core/${fname}`);
  }
});

test("2. Golden ws-hash/v1 parity: all policy & workspace vectors match bit-for-bit", () => {
  const doc = JSON.parse(fs.readFileSync(GOLDEN_PATH, "utf8"));

  for (const pv of doc.policyDigestVectors) {
    if (pv.policyA && pv.policyB) {
      const a = canonicalizeHashPolicy(pv.policyA);
      const b = canonicalizeHashPolicy(pv.policyB);
      assert.equal(a.json, b.json, `${pv.id}: canonical JSON parity`);
      assert.equal(a.digest, b.digest, `${pv.id}: digest parity`);
      assert.equal(a.json, pv.expectedCanonicalJson);
      assert.equal(a.digest, pv.expectedHashPolicyDigest);
    } else if (pv.policy) {
      const r = canonicalizeHashPolicy(pv.policy);
      assert.equal(r.json, pv.expectedCanonicalJson);
      assert.equal(r.digest, pv.expectedHashPolicyDigest);
    }
  }

  for (const v of doc.workspaceHashVectors) {
    if (v.id === "text-crlf-vs-lf-parity") {
      const a = hashVirtualWorkspace(v.headCommit, v.entriesA, v.policy);
      const b = hashVirtualWorkspace(v.headCommit, v.entriesB, v.policy);
      assert.equal(a.hash, b.hash);
      assert.equal(a.hash, v.expectedHash);
      assert.equal(a.hashPolicyDigest, v.expectedHashPolicyDigest);
    } else if (v.id === "binary-nul-byte-exactness") {
      const c = hashVirtualWorkspace(v.headCommit, v.entriesWithCrlf, v.policy);
      const l = hashVirtualWorkspace(v.headCommit, v.entriesWithLf, v.policy);
      assert.notEqual(c.hash, l.hash);
      assert.equal(c.hash, v.expectedHashWithCrlf);
      assert.equal(l.hash, v.expectedHashWithLf);
    } else if (v.id === "unicode-codepoint-sort-order") {
      const r = hashVirtualWorkspace(v.headCommit, v.entries, v.policy);
      assert.deepEqual(r.sortedRels, v.expectedSortedOrder);
      assert.equal(r.hash, v.expectedHash);
    } else if (v.id === "dual-codeHash-vs-worktreeHash") {
      const baseCode = hashVirtualWorkspace(v.headCommit, v.baseEntries, v.codeHashPolicy);
      const mutCode = hashVirtualWorkspace(v.headCommit, v.docMutatedEntries, v.codeHashPolicy);
      const baseWt = hashVirtualWorkspace(v.headCommit, v.baseEntries, v.worktreeHashPolicy);
      const mutWt = hashVirtualWorkspace(v.headCommit, v.docMutatedEntries, v.worktreeHashPolicy);
      assert.equal(baseCode.hash, v.expectedBaseCodeHash);
      assert.equal(mutCode.hash, v.expectedDocMutatedCodeHash);
      assert.equal(baseCode.hash, mutCode.hash);
      assert.equal(baseCode.hashPolicyDigest, v.expectedCodeHashPolicyDigest);
      assert.equal(baseWt.hash, v.expectedBaseWorktreeHash);
      assert.equal(mutWt.hash, v.expectedDocMutatedWorktreeHash);
      assert.notEqual(baseWt.hash, mutWt.hash);
      assert.equal(baseWt.hashPolicyDigest, v.expectedWorktreeHashPolicyDigest);
    } else if (v.id === "rename-and-delete-entries") {
      const r = hashVirtualWorkspace(v.headCommit, v.entries, v.policy);
      assert.equal(r.hash, v.expectedHash);
    } else if (v.entries && v.expectedHash) {
      const r = hashVirtualWorkspace(v.headCommit, v.entries, v.policy);
      if (v.expectedSortedOrder) assert.deepEqual(r.sortedRels, v.expectedSortedOrder);
      assert.equal(r.hash, v.expectedHash);
      if (v.expectedHashPolicyDigest) assert.equal(r.hashPolicyDigest, v.expectedHashPolicyDigest);
    }
  }
  // True Unicode codepoint comparison: U+E000 (57344) < U+10000 (65536), unlike UTF-16 code units!
  assert.equal(codepointCmp("\uE000", "\u{10000}"), -1);
  assert.equal(codepointCmp("\u{10000}", "\uE000"), 1);
});

test("3. 3-Tier Model Router: precedence, projectOverrides, separate runtime-quota.json, MODEL_ROUTE_UNRESOLVED", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-mr-"));
  try {
    const projectRouting = {
      schemaVersion: "1.0.0",
      roles: {
        reviewer: {
          primary: { provider: "prov-proj", model: "proj-rev-v1", options: { reasoningEffort: "high" } },
          fallbacks: [{ provider: "prov-proj-fb", model: "proj-fb-v1" }],
        },
      },
      tierDefaults: {
        "deep-reasoning": { provider: "prov-tier", model: "tier-deep-v1" },
      },
    };

    // Tier 3 (project default) when user home is empty
    const emptyHome = path.join(tmp, "h-empty");
    fs.mkdirSync(emptyHome, { recursive: true });
    const t3 = resolveModelRouting({
      roleId: "reviewer",
      projectRouting,
      homeDir: emptyHome,
      env: {},
    });
    assert.equal(t3.target.provider, "prov-proj");
    assert.equal(t3.target.model, "proj-rev-v1");
    assert.equal(t3.target.resolvedFrom, "project-default");

    // Tier 2 (user home via $AGENT_WF_HOME direct dir) overrides Tier 3
    const cfgDir = path.join(tmp, "user-cfg");
    fs.mkdirSync(cfgDir, { recursive: true });
    const modelsJsonPath = path.join(cfgDir, "models.json");
    const originalModelsJson = JSON.stringify(
      {
        schemaVersion: "1.0.0",
        providers: { "prov-user": { enabled: true }, "prov-user-fb": { enabled: true } },
        roles: {
          reviewer: {
            primary: { provider: "prov-user", model: "user-rev-v2", options: { reasoningEffort: "high" } },
            fallbacks: [{ provider: "prov-user-fb", model: "user-fb-v2", fallbackReason: "backup" }],
          },
        },
        projectOverrides: {
          "special-repo": {
            reviewer: {
              primary: { provider: "prov-special", model: "special-rev-v3" },
            },
          },
        },
      },
      null,
      2
    );
    fs.writeFileSync(modelsJsonPath, originalModelsJson, "utf8");
    assert.equal(resolveUserConfigDir({ env: { AGENT_WF_HOME: cfgDir } }), cfgDir);

    const t2 = resolveModelRouting({
      roleId: "reviewer",
      repoSlug: "normal-repo",
      projectRouting,
      env: { AGENT_WF_HOME: cfgDir },
    });
    assert.equal(t2.target.provider, "prov-user");
    assert.equal(t2.target.model, "user-rev-v2");
    assert.equal(t2.target.resolvedFrom, "user-home");

    // projectOverrides wins within Tier 2
    const t2Proj = resolveModelRouting({
      roleId: "reviewer",
      repoSlug: "special-repo",
      projectRouting,
      env: { AGENT_WF_HOME: cfgDir },
    });
    assert.equal(t2Proj.target.model, "special-rev-v3");

    // Tier 1 (per-run) overrides Tier 2 & Tier 3
    const t1 = resolveModelRouting({
      roleId: "reviewer",
      repoSlug: "special-repo",
      projectRouting,
      perRunTarget: "prov-run:run-override-v9",
      perRunEffort: "xhigh",
      env: { AGENT_WF_HOME: cfgDir },
    });
    assert.equal(t1.target.provider, "prov-run");
    assert.equal(t1.target.model, "run-override-v9");
    assert.equal(t1.target.options.reasoningEffort, "xhigh");
    assert.equal(t1.target.resolvedFrom, "per-run");

    // Cooldown written ONLY to runtime-quota.json (models.json untouched!) causes automatic fallback
    const now = 1_700_000_000_000;
    recordProviderCooldown({
      provider: "prov-user",
      model: "user-rev-v2",
      ttlMs: 60000,
      reason: "rate_limit",
      env: { AGENT_WF_HOME: cfgDir },
      nowMs: now,
    });
    assert.equal(fs.readFileSync(modelsJsonPath, "utf8"), originalModelsJson, "models.json must remain read-only");
    assert.equal(fs.existsSync(path.join(cfgDir, "runtime-quota.json")), true);

    const tFb = resolveModelRouting({
      roleId: "reviewer",
      repoSlug: "normal-repo",
      projectRouting,
      env: { AGENT_WF_HOME: cfgDir },
      nowMs: now + 1000,
    });
    assert.equal(tFb.target.provider, "prov-user-fb");
    assert.equal(tFb.target.model, "user-fb-v2");
    assert.equal(tFb.target.resolvedFrom, "fallback");

    // Explicit MODEL_ROUTE_UNRESOLVED when no candidate exists
    assert.throws(
      () =>
        resolveModelRouting({
          roleId: "unconfigured-role",
          projectRouting: { roles: {} },
          homeDir: emptyHome,
          env: {},
        }),
      (err) => err.code === "MODEL_ROUTE_UNRESOLVED"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("4. fs-lock.mjs: dead-PID stale lock reclamation + orphan temp cleanup", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-lk-"));
  try {
    // Plant a stale lock owned by dead PID 999999
    const staleLockDir = path.join(tmp, "m.lk");
    fs.mkdirSync(staleLockDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleLockDir, "o.json"),
      JSON.stringify({ pid: 999999, token: "dead", acquiredAt: Date.now() - 120000 }),
      "utf8"
    );

    const statePath = path.join(tmp, "state.json");
    const deadTmp = `${statePath}.t.999999.beef`;
    fs.writeFileSync(deadTmp, "{corrupt", "utf8");

    const val = withStateLock(tmp, () => {
      const cleaned = cleanupOrphanTempFiles(statePath);
      assert.equal(cleaned, 1);
      writeJsonAtomic(statePath, { ok: true, step: 1 });
      return 42;
    });
    assert.equal(val, 42);
    assert.equal(fs.existsSync(deadTmp), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), { ok: true, step: 1 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. Cross-package repoKey (<slug8>-<hash8>) & <STORE>_RECEIPT_DIR > <STORE>_STATE_DIR precedence", () => {
  const rk = computeRepoKey("/repos/sample_app_repo");
  assert.match(rk, /^sample_a-[0-9a-f]{8}$/);

  const baseFromReceiptEnv = resolveStoreBaseDir("custom-pool", {
    env: { CUSTOM_POOL_RECEIPT_DIR: "/tmp/rcpt-dir", CUSTOM_POOL_STATE_DIR: "/tmp/state-dir" },
  });
  assert.equal(baseFromReceiptEnv, path.resolve("/tmp/rcpt-dir"));

  const baseFromStateEnv = resolveStoreBaseDir("custom-pool", {
    env: { CUSTOM_POOL_STATE_DIR: "/tmp/state-dir" },
  });
  assert.equal(baseFromStateEnv, path.resolve("/tmp/state-dir"));
});

test("6. T3McpHostAdapter maps role enum (implementer->implementation, reviewer->review, fallback->general), clientRequestId, and mode=async", () => {
  const adapter = createHostAdapter({ T3CODE_THREAD_ID: "thr_unit_1" });
  assert.equal(adapter.id, "t3-mcp");

  const mkAction = (roleId, actionId) => ({
    slug: "demo",
    actionId,
    role: { id: roleId },
    routing: { target: { provider: "prov-a", model: "model-a", options: { reasoningEffort: "high" } }, fallbackTargets: [] },
    isolation: { mode: "read-only" },
    contextSlice: { inlineBrief: "Check code." },
    outputContract: { postActionGateCommand: "node cli.mjs verify-output" },
    resumeToken: "res_1234567890abcdef",
  });

  const rev = adapter.formatDispatch(mkAction("reviewer", "act_rev001"));
  assert.equal(rev.payload.arguments.role, "review");
  assert.equal(rev.payload.arguments.mode, "async");
  assert.equal(rev.payload.arguments.clientRequestId, "act_rev001");
  assert.equal(rev.payload.arguments.target.providerInstanceId, "prov-a");

  const imp = adapter.formatDispatch(mkAction("implementer", "act_imp002"));
  assert.equal(imp.payload.arguments.role, "implementation");
  assert.equal(imp.payload.arguments.mode, "async");
  assert.equal(imp.payload.arguments.clientRequestId, "act_imp002");

  const custom = adapter.formatDispatch(mkAction("custom-specialist", "act_cus003"));
  assert.equal(custom.payload.arguments.role, "general");
  assert.equal(custom.payload.arguments.clientRequestId, "act_cus003");
});

test("7. Static P2-1 audit: every read-only git invocation in tools/agent-wf/core/* and adapters/** passes --no-optional-locks", () => {
  function collectMjs(dir) {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...collectMjs(full));
      else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
    }
    return out;
  }

  const files = [...collectMjs(CORE_DIR), ...collectMjs(path.join(AGENT_WF_ROOT, "adapters"))];
  let checkedGitCalls = 0;
  for (const abs of files) {
    const rel = path.relative(AGENT_WF_ROOT, abs).replace(/\\/g, "/");
    const text = fs.readFileSync(abs, "utf8");
    assert.equal(
      /\b(?:spawnSync|spawn|execSync|exec)\s*\(\s*["']git\b/.test(text),
      false,
      `Unexpected non-execFileSync git invocation in ${rel}`
    );
    const re = /\b(?:execFileSync\s*\(\s*["']git["']\s*,|execGitSync\s*\()\s*\[([\s\S]*?)\]/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      checkedGitCalls++;
      const argsBody = m[1].trim();
      assert.match(
        argsBody,
        /^["']--no-optional-locks["']/,
        `Read-only git call in ${rel} must pass "--no-optional-locks" as its leading flag; got: [${argsBody.slice(0, 80)}]`
      );
    }
  }
  assert.ok(checkedGitCalls >= 10, `Expected >= 10 audited read-only git calls, found ${checkedGitCalls}`);
});

test("8. Named routing profiles: option overlay, primary override, --effort precedence, fail-closed unknown profile, and repo .agent-wf/routing.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-prof-"));
  try {
    const emptyHome = path.join(tmp, "h-empty");
    fs.mkdirSync(emptyHome, { recursive: true });
    const projectRouting = {
      schemaVersion: "1.0.0",
      roles: {
        reviewer: {
          primary: {
            provider: "prov-a",
            model: "model-main",
            options: { reasoningEffort: "high", serviceTier: "priority" },
          },
          profiles: {
            critical: {
              options: { reasoningEffort: "xhigh", serviceTier: "priority" },
            },
            specialist: {
              primary: {
                provider: "prov-b",
                model: "model-spec",
                options: { reasoningEffort: "xhigh" },
              },
            },
          },
          fallbacks: [
            {
              provider: "prov-a",
              model: "model-fb",
              options: { reasoningEffort: "high", serviceTier: "priority" },
            },
          ],
        },
      },
    };

    // Default (no profile): high + priority
    const def = resolveModelRouting({ roleId: "reviewer", projectRouting, homeDir: emptyHome, env: {} });
    assert.equal(def.target.model, "model-main");
    assert.deepEqual(def.target.options, { reasoningEffort: "high", serviceTier: "priority" });

    // Option-overlay profile ('critical'): upgrades primary AND fallbacks to xhigh while keeping priority
    const crit = resolveModelRouting({
      roleId: "reviewer",
      projectRouting,
      routingProfile: "critical",
      homeDir: emptyHome,
      env: {},
    });
    assert.equal(crit.target.model, "model-main");
    assert.deepEqual(crit.target.options, { reasoningEffort: "xhigh", serviceTier: "priority" });
    assert.deepEqual(crit.fallbackTargets[0].options, { reasoningEffort: "xhigh", serviceTier: "priority" });
    assert.match(crit.resolutionTrace.find((t) => t.tier === "project-default").note, /profile=critical/);

    // Full primary override profile ('specialist')
    const spec = resolveModelRouting({
      roleId: "reviewer",
      projectRouting,
      routingProfile: "specialist",
      homeDir: emptyHome,
      env: {},
    });
    assert.equal(spec.target.provider, "prov-b");
    assert.equal(spec.target.model, "model-spec");
    assert.equal(spec.target.options.reasoningEffort, "xhigh");

    // Explicit perRunEffort overrides profile effort while preserving serviceTier
    const effOver = resolveModelRouting({
      roleId: "reviewer",
      projectRouting,
      routingProfile: "critical",
      perRunEffort: "medium",
      homeDir: emptyHome,
      env: {},
    });
    assert.deepEqual(effOver.target.options, { reasoningEffort: "medium", serviceTier: "priority" });

    // Fail-closed on unknown profile (prevents silent typo downgrade!)
    assert.throws(
      () =>
        resolveModelRouting({
          roleId: "reviewer",
          projectRouting,
          routingProfile: "nonexistent-profile",
          homeDir: emptyHome,
          env: {},
        }),
      (err) => err.code === "MODEL_ROUTE_UNRESOLVED" && /Available profiles: critical, specialist/.test(err.message)
    );

    // Template multi-CLI routing: default reviewer is Codex at xhigh, critical profile stays xhigh
    const templateRoutingPath = path.resolve(AGENT_WF_ROOT, "..", "..", "templates", "models.multi-cli.json");
    const repoDef = resolveModelRouting({
      roleId: "reviewer",
      projectRoutingPath: templateRoutingPath,
      homeDir: emptyHome,
      env: {},
    });
    assert.equal(repoDef.target.model, "gpt-6.2-astra");
    assert.equal(repoDef.target.options.reasoningEffort, "xhigh");

    const repoCrit = resolveModelRouting({
      roleId: "reviewer",
      projectRoutingPath: templateRoutingPath,
      routingProfile: "critical",
      homeDir: emptyHome,
      env: {},
    });
    assert.equal(repoCrit.target.options.reasoningEffort, "xhigh");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("9. Standardized workflow registry: listWorkflows, init --workflow, fail-closed unknown workflow, and reviewPolicy='conditional' deterministic receipt gate", () => {
  // 9a & 9b. Isolated temp repo E2E for listWorkflows + reviewPolicy='conditional'
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-wfreg-"));
  const repoDir = path.join(tmp, "repo");
  const storeDir = path.join(tmp, "store-attest");
  try {
    fs.mkdirSync(path.join(repoDir, ".agent-wf", "workflows", "data-pipe"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "data"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "data", "items.json"), '{"v":1}\n', "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "check.mjs"), "process.exit(0);\n", "utf8");

    fs.writeFileSync(
      path.join(repoDir, ".agent-wf", "profile.json"),
      JSON.stringify(
        {
          schemaVersion: "1.0.0",
          profileId: "wf-test-profile",
          repoSlug: "wf-test",
          workspaceDir: ".agents/workspace",
          rolesDir: ".agents/roles",
          workflowsDir: ".agent-wf/workflows",
          defaultWorkflow: "data-pipe",
          verificationMatrixPath: ".agent-wf/verification-matrix.json",
          routingPath: ".agent-wf/routing.json",
          docSyncAdapter: "noop",
          trustedStores: ["attest-run"],
          hashPolicy: { scratchPrefixes: [".agents/workspace/"], sideEffectIgnorePaths: [], crlfTolerantPaths: [] },
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(repoDir, ".agent-wf", "verification-matrix.json"),
      JSON.stringify(
        {
          schemaVersion: "1.0.0",
          profileId: "wf-test-profile",
          levels: [
            { id: "L0", rank: 0, description: "Docs" },
            { id: "L1", rank: 1, description: "Data/Code" },
          ],
          rules: [
            { id: "data-or-src", matchGlobs: ["data/**", "src/**"], minLevel: "L1", requiredChecks: ["data.validate"], reviewRequired: true },
            { id: "default", matchGlobs: ["**"], minLevel: "L0", requiredChecks: [], reviewRequired: false },
          ],
          recipeCatalog: {
            "data.validate": {
              kind: "cli-recipe",
              allowedToolIds: ["attest-run"],
              runnerHint: "attest-run",
              executable: process.execPath,
              argv: ["check.mjs"],
              workingDir: ".",
              allowShellWrapped: false,
              requireChallenge: false,
              requireExitZero: true,
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(repoDir, ".agent-wf", "workflows", "data-pipe", "workflow.json"),
      JSON.stringify(
        {
          schemaVersion: "1.0.0",
          id: "data-pipe",
          name: "Data Pipeline",
          summary: "Conditional review pipeline",
          status: "active",
          reviewPolicy: "conditional",
          conditionalReviewGlobs: ["src/**"],
          requiredChecks: ["data.validate"],
          docSyncRequired: true,
        },
        null,
        2
      ),
      "utf8"
    );

    execFileSync("git", ["-C", repoDir, "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    // Unknown explicit workflow MUST fail closed
    assert.throws(
      () => initTask(repoDir, { slug: "bad-wf", workflowId: "does-not-exist" }),
      (err) => err.code === "UNKNOWN_WORKFLOW" && /Available active workflows: data-pipe/.test(err.message)
    );

    // Init with conditional workflow
    const initRes = initTask(repoDir, { slug: "pure-data", workflowId: "data-pipe" });
    assert.equal(initRes.workflowId, "data-pipe");
    fs.writeFileSync(
      path.join(repoDir, ".agents", "workspace", "pure-data", "spec.md"),
      "# Spec\n- [ ] C1: Update item value\n",
      "utf8"
    );

    // Mutate ONLY data/items.json (does NOT match conditionalReviewGlobs ['src/**'])
    fs.writeFileSync(path.join(repoDir, "data", "items.json"), '{"v":2}\n', "utf8");
    const docRes = recordDocSync(repoDir, { slug: "pure-data", skipReason: "pure data tweak" });
    assert.equal(docRes.decision, "allow");

    // Before running data.validate receipt: check-ready MUST block with MISSING_REQUIRED_ATTESTATION
    const denyNoReceipt = checkReady(repoDir, { slug: "pure-data", storeDirs: { "attest-run": storeDir } });
    assert.equal(denyNoReceipt.decision, "deny");
    assert.ok(denyNoReceipt.violations.some((v) => v.code === "MISSING_REQUIRED_ATTESTATION"));

    // Run attested cli recipe -> writes real receipt matching current codeHash -> check-ready MUST allow!
    const att = runPinnedRecipe({
      repoRoot: repoDir,
      recipeId: "data.validate",
      storeDirs: { "attest-run": storeDir },
    });
    assert.equal(att.ok, true);
    const allowWithReceipt = checkReady(repoDir, { slug: "pure-data", storeDirs: { "attest-run": storeDir } });
    assert.equal(allowWithReceipt.decision, "allow", JSON.stringify(allowWithReceipt.violations));
    assert.deepEqual(allowWithReceipt.policyContext.verifiedChecks, ["data.validate"]);

    // Now mutate src/app.js (matches conditionalReviewGlobs ['src/**']) -> automatically escalates to reviewRequired=true!
    fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const x = 2;\n", "utf8");
    const att2 = runPinnedRecipe({
      repoRoot: repoDir,
      recipeId: "data.validate",
      storeDirs: { "attest-run": storeDir },
    });
    assert.equal(att2.ok, true);
    const denyNeedsReview = checkReady(repoDir, { slug: "pure-data", storeDirs: { "attest-run": storeDir } });
    assert.equal(denyNeedsReview.decision, "deny");
    assert.ok(
      denyNeedsReview.violations.some((v) => v.code === "STALE_VERDICT_CONTAMINATION"),
      `Expected STALE_VERDICT_CONTAMINATION requiring review when src/** changed, got ${JSON.stringify(denyNeedsReview.violations)}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("10. Transient git startup failure retry (0xC0000142) and exit-code diagnostics", () => {
  // 0xC0000142 (STATUS_DLL_INIT_FAILED) as unsigned 3221225794 or signed -1073741502 must be retried
  const dllInitErr = Object.assign(new Error("Command failed: git worktree list"), {
    status: 3221225794,
    stderr: "",
    stdout: "",
  });
  assert.equal(isTransientGitSpawnFailure(dllInitErr, "win32"), true);
  assert.equal(isTransientGitSpawnFailure({ status: -1073741502, stderr: "" }, "win32"), true);
  assert.equal(isTransientGitSpawnFailure({ code: "EAGAIN" }, "linux"), true);
  // Genuine git errors (128, 1, ENOENT) must NOT be treated as transient startup failures
  assert.equal(isTransientGitSpawnFailure({ status: 128, stderr: "fatal: not a git repository" }, "win32"), false);
  assert.equal(isTransientGitSpawnFailure({ status: 1, stderr: "" }, "win32"), false);
  assert.equal(isTransientGitSpawnFailure({ code: "ENOENT" }, "win32"), false);

  // Fails twice with 0xC0000142, succeeds on 3rd attempt
  let calls = 0;
  const slept = [];
  const val = runWithGitRetry(
    () => {
      calls++;
      if (calls < 3) {
        const e = new Error("Command failed: git");
        e.status = 3221225794;
        e.stderr = "";
        throw e;
      }
      return "worktree /tmp/repo\n";
    },
    { maxRetries: 3, backoffMs: [10, 20, 30], sleep: (ms) => slept.push(ms), platform: "win32" }
  );
  assert.equal(val, "worktree /tmp/repo\n");
  assert.equal(calls, 3);
  assert.deepEqual(slept, [10, 20]);

  // Exhausted retries attach attempt count and formatGitExecError reports decimal + 0xC0000142 hex
  let exhaustedErr = null;
  let exCalls = 0;
  try {
    runWithGitRetry(
      () => {
        exCalls++;
        const e = new Error("Command failed: git");
        e.status = 3221225794;
        e.stderr = "";
        throw e;
      },
      { maxRetries: 2, backoffMs: [1, 2], sleep: () => {}, platform: "win32" }
    );
  } catch (err) {
    exhaustedErr = err;
  }
  assert.ok(exhaustedErr);
  assert.equal(exCalls, 3);
  assert.equal(exhaustedErr.gitAttempts, 3);
  const formatted = formatGitExecError(exhaustedErr);
  assert.match(formatted, /3221225794/);
  assert.match(formatted, /0xC0000142/);
  assert.match(formatted, /attempts=3/);

  // Non-transient status 128 fails immediately without retrying
  let nonTransCalls = 0;
  assert.throws(() => {
    runWithGitRetry(
      () => {
        nonTransCalls++;
        const e = new Error("Command failed");
        e.status = 128;
        e.stderr = "fatal: bad revision";
        throw e;
      },
      { maxRetries: 3, sleep: () => {}, platform: "win32" }
    );
  });
  assert.equal(nonTransCalls, 1);
});
