/**
 * Wave 2A Unit & Protocol Test Suite for Agent Flow v2:
 *   1. Minimalist Rigid Anchor Compiler (membrane/anchor-compiler.mjs)
 *   2. Stateful Capability Token Membrane & Pre-Mortem Breaker #1 (membrane/capability-membrane.mjs)
 *   3. MCP Server JSON-RPC 2.0 Transport, 9 Tools, Concurrent In-Flight & Heartbeats (mcp-server.mjs)
 *   4. CLI Entrypoint & 11 Subcommands (cli.mjs)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  appendAttestationReceipt,
  canonicalJson,
  computeRepoKey,
  computeSafeWorkspaceHash,
  createDispatchAdapter,
  execGitSync,
  normSlash,
  sha256Digest,
} from "../core/dispatch-adapter.mjs";
import {
  SPINE_EVENT_TYPES,
  auditLedgerIntegrity,
  readEvidenceDrawer,
  readSpine,
} from "../core/ledger-store.mjs";
import { resolveRunPaths } from "../core/paths.mjs";
import {
  FLOW_STATES,
  LOCK_KINDS,
  TOKEN_STATES,
  initializeRunState,
  loadRunState,
} from "../core/state-machine.mjs";
import {
  compileAnchorDraft,
  compileMinimumSemanticAssertion,
  reviseAnchorDraft,
  sealAnchorContractToRun,
  validateAnchorContract,
} from "../membrane/anchor-compiler.mjs";
import { CapabilityMembrane } from "../membrane/capability-membrane.mjs";
import {
  AgentFlowMcpServer,
  MCP_PROTOCOL_VERSION,
  SERVER_INFO,
  TOOL_DEFINITIONS,
  startStdioServer,
} from "../mcp-server.mjs";
import { parseCliArgs, runCli } from "../cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execGitSync(["-C", repoDir, "init"]);
  execGitSync(["-C", repoDir, "config", "user.name", "Test Bot"]);
  execGitSync(["-C", repoDir, "config", "user.email", "test@users.noreply.github.com"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# sample\n", "utf8");
  execGitSync(["-C", repoDir, "add", "."]);
  execGitSync(["-C", repoDir, "commit", "-m", "init"]);
}

function buildStandardContract() {
  return {
    intentSummary: "Sync baseline, compile project, protect kernel, and verify artifacts",
    forbiddenZones: ["core/kernel/**"],
    vendorConstraints: { lock_compile: "anthropic" },
    exitCriteria: [{ metricName: "compileErrors", operator: "eq", threshold: 0 }],
    locks: [
      {
        lockId: "lock_sync",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Sync workspace baseline",
        toolName: "repo.sync",
        gatedTools: ["repo.sync"],
        semanticAssertion: {
          minTargetScope: ["src"],
          requiredArgs: { branch: "main" },
          forbiddenArgs: ["--dry-run", "--skip-sync", "filter="],
          minAffectedCount: 1,
          artifactPaths: ["artifacts/sync.stamp"],
        },
      },
      {
        lockId: "lock_compile",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Run real project compile",
        dependsOn: ["lock_sync"],
        toolName: "project.compile",
        gatedTools: ["project.compile"],
        assignedVendor: "anthropic",
        semanticAssertion: {
          minTargetScope: ["src"],
          forbiddenArgs: ["--dry-run", "--skip-build", "--skip-tests"],
          minAffectedCount: 1,
          artifactPaths: ["artifacts/build.out"],
        },
      },
      {
        lockId: "lock_no_kernel",
        kind: LOCK_KINDS.FORBIDDEN_ZONE,
        label: "Protect kernel directory",
        requiresUnlock: false,
        forbiddenGlobs: ["core/kernel/**"],
      },
    ],
  };
}

function mockThreeVendorCapabilities() {
  return {
    ok: true,
    drivers: [
      { id: "claude-cli", available: true, supportsProviders: ["claude"] },
      { id: "codex-cli", available: true, supportsProviders: ["codex"] },
      { id: "agy-cli", available: true, supportsProviders: ["antigravity"] },
    ],
    roles: [
      {
        id: "researcher",
        resolved: {
          target: { provider: "codex", model: "gpt-6.2-astra" },
          fallbackTargets: [
            { provider: "antigravity", model: "gemini-4-neon-high" },
            { provider: "claude", model: "claude-opus-5-5" },
          ],
        },
      },
      {
        id: "implementer",
        resolved: {
          target: { provider: "codex", model: "gpt-6.2-astra" },
          fallbackTargets: [
            { provider: "antigravity", model: "gemini-4-neon-high" },
            { provider: "claude", model: "claude-opus-5-5" },
          ],
        },
      },
    ],
    tierDefaults: {
      fast: { provider: "antigravity", model: "gemini-4-neon-high" },
    },
    activeCooldowns: {},
  };
}

test("1. anchor-compiler.mjs compiles 2-5 locks from natural language, synthesizes non-weakening assertions, revises, validates, and seals to external ledger", () => {
  const tmp = makeTempDir("af-v2-compiler-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(ws, { recursive: true });

    // 1a. Natural language compilation (English + Chinese) produces 2..5 locks & zero upfront edit allowlist
    const draft = compileAnchorDraft({
      intent: "先拉取仓库基线再执行编译与测试，严禁改动 core/kernel/**",
      constraints: [
        "Compile step must use anthropic",
        "Zero compile errors required before delivery",
      ],
      forbiddenZones: ["config/prod/**"],
      vendorConstraints: { lock_build_compile: "Claude" },
      exitCriteria: [{ metricName: "compileErrors", operator: "eq", threshold: 0 }],
      workspaceDir: ws,
    });

    assert.equal(draft.validation.valid, true, `Draft validation errors: ${draft.validation.errors.join("; ")}`);
    assert.ok(draft.locks.length >= 2 && draft.locks.length <= 5);
    assert.equal(draft.openAutonomousZone.enabled, true);
    assert.equal(draft.openAutonomousZone.upfrontEditAllowlist, false);
    assert.ok(draft.forbiddenZones.includes("core/kernel/**"));
    assert.ok(draft.forbiddenZones.includes("config/prod/**"));
    assert.equal(draft.vendorConstraints.lock_build_compile, "anthropic");

    for (const lock of draft.locks) {
      if (lock.requiresUnlock) {
        assert.ok(lock.semanticAssertion.minTargetScope.length > 0);
        assert.ok(lock.semanticAssertion.forbiddenArgs.includes("--dry-run"));
        assert.ok(lock.semanticAssertion.forbiddenArgs.includes("--skip-tests"));
      }
    }

    // 1b. Minimal intent synthesizes >= 2 valid locks; overly dense constraints cap cleanly at <= 5
    const minimalDraft = compileAnchorDraft({ intent: "Refactor scheduling heuristics safely" });
    assert.equal(minimalDraft.validation.valid, true);
    assert.equal(minimalDraft.locks.length, 2);

    const denseDraft = compileAnchorDraft({
      intent: "Sync repo, refresh assets, compile project, run unit tests with 0 errors",
      forbiddenZones: ["core/kernel/**"],
      vendorConstraints: { special_review: "google", custom_audit: "openai" },
      exitCriteria: ["all tests pass"],
    });
    assert.equal(denseDraft.validation.valid, true);
    assert.ok(denseDraft.locks.length <= 5, `Expected <= 5 locks, got ${denseDraft.locks.length}`);

    // 1c. compileMinimumSemanticAssertion never weakens existing Master rules
    const customSa = compileMinimumSemanticAssertion({
      lockId: "lock_custom",
      kind: LOCK_KINDS.TOOL_ORDER,
      toolName: "unity.compile",
      semanticAssertion: {
        minTargetScope: ["Assets/Scripts"],
        requiredArgs: { platform: "StandaloneWindows64" },
        forbiddenArgs: ["--fake-unity"],
        minAffectedCount: 3,
        artifactPaths: ["Library/ScriptAssemblies/Assembly-CSharp.dll"],
        receiptStoreIds: ["unity-pool"],
        customCheckId: "unity.compile",
      },
    });
    assert.deepEqual(customSa.minTargetScope, ["Assets/Scripts"]);
    assert.equal(customSa.requiredArgs.platform, "StandaloneWindows64");
    assert.equal(customSa.minAffectedCount, 3);
    assert.ok(customSa.forbiddenArgs.includes("--fake-unity"));
    assert.ok(customSa.forbiddenArgs.includes("--dry-run"));
    assert.ok(customSa.forbiddenArgs.includes("--skip-compile"));

    // 1d. reviseAnchorDraft mutates immutably, prunes dangling deps, preserves assertions
    const beforeSnapshot = JSON.stringify(minimalDraft);
    const revised = reviseAnchorDraft(minimalDraft, {
      addLocks: [
        {
          lockId: "lock_forbidden_kernel",
          kind: LOCK_KINDS.FORBIDDEN_ZONE,
          label: "Keep kernel untouched",
          forbiddenGlobs: ["core/kernel/**"],
        },
      ],
      updateLocks: {
        lock_preflight_baseline: {
          semanticAssertion: { minTargetScope: ["src"], forbiddenArgs: ["--custom-skip"] },
        },
      },
      addForbiddenZones: ["secrets/**"],
      updateVendorConstraints: { lock_preflight_baseline: "openai" },
    });
    assert.equal(JSON.stringify(minimalDraft), beforeSnapshot, "Input draft must not be mutated");
    assert.equal(revised.validation.valid, true);
    assert.equal(revised.locks.length, 3);
    assert.ok(revised.forbiddenZones.includes("secrets/**"));
    assert.equal(revised.vendorConstraints.lock_preflight_baseline, "openai");
    const updatedBaseline = revised.locks.find((l) => l.lockId === "lock_preflight_baseline");
    assert.deepEqual(updatedBaseline.semanticAssertion.minTargetScope, ["src"]);
    assert.ok(updatedBaseline.semanticAssertion.forbiddenArgs.includes("--dry-run"));
    assert.ok(updatedBaseline.semanticAssertion.forbiddenArgs.includes("--custom-skip"));

    // Removing a lock cleans dangling dependsOn on downstream lock
    const pruned = reviseAnchorDraft(revised, { removeLockIds: ["lock_preflight_baseline"] });
    const exitLock = pruned.locks.find((l) => l.lockId === "lock_exit_verification");
    assert.deepEqual(exitLock.dependsOn, []);

    // 1e. validateAnchorContract catches every invalid structure
    assert.equal(validateAnchorContract({ locks: [{ lockId: "only_one", kind: LOCK_KINDS.TOOL_ORDER, toolName: "t", semanticAssertion: { minTargetScope: ["."] } }] }).valid, false);
    assert.equal(
      validateAnchorContract({
        locks: [1, 2, 3, 4, 5, 6].map((i) => ({
          lockId: `l_${i}`,
          kind: LOCK_KINDS.TOOL_ORDER,
          toolName: `t_${i}`,
          semanticAssertion: { minTargetScope: ["."] },
        })),
      }).valid,
      false
    );
    assert.equal(
      validateAnchorContract({
        locks: [
          { lockId: "dup", kind: LOCK_KINDS.TOOL_ORDER, toolName: "a", semanticAssertion: { minTargetScope: ["."] } },
          { lockId: "dup", kind: LOCK_KINDS.TOOL_ORDER, toolName: "b", semanticAssertion: { minTargetScope: ["."] } },
        ],
      }).valid,
      false
    );
    assert.equal(
      validateAnchorContract({
        locks: [
          { lockId: "a", kind: LOCK_KINDS.TOOL_ORDER, toolName: "a", dependsOn: ["b"], semanticAssertion: { minTargetScope: ["."] } },
          { lockId: "b", kind: LOCK_KINDS.TOOL_ORDER, toolName: "b", dependsOn: ["a"], semanticAssertion: { minTargetScope: ["."] } },
        ],
      }).valid,
      false
    );
    assert.equal(
      validateAnchorContract({
        locks: [
          { lockId: "a", kind: LOCK_KINDS.TOOL_ORDER, toolName: "a", dependsOn: ["nonexistent"], semanticAssertion: { minTargetScope: ["."] } },
          { lockId: "b", kind: LOCK_KINDS.TOOL_ORDER, toolName: "b", semanticAssertion: { minTargetScope: ["."] } },
        ],
      }).valid,
      false
    );
    assert.equal(
      validateAnchorContract({
        locks: [
          { lockId: "a", kind: LOCK_KINDS.TOOL_ORDER, toolName: "a" },
          { lockId: "b", kind: LOCK_KINDS.TOOL_ORDER, toolName: "b", semanticAssertion: {} },
        ],
      }).valid,
      false
    );

    // 1f. sealAnchorContractToRun auto-initializes, seals state.json, writes Drawer + Spine
    const runPaths = resolveRunPaths({ runId: "flow_seal_test_01", stateDir, workspaceDir: ws });
    const sealed = sealAnchorContractToRun(runPaths, revised, { hostVendor: "anthropic" });
    assert.equal(sealed.ok, true);
    assert.equal(sealed.state.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(sealed.spineRecord.type, SPINE_EVENT_TYPES.ANCHOR_SEALED);
    assert.ok(sealed.contractEvidenceId);
    assert.deepEqual(sealed.spineRecord.evidenceRefs, [sealed.contractEvidenceId]);

    const drawer = readEvidenceDrawer(runPaths, sealed.contractEvidenceId);
    assert.equal(drawer.ok, true);
    assert.equal(drawer.drawer.kind, "anchor_contract");
    assert.equal(drawer.drawer.payload.contract.locks.length, 3);

    const integrity = auditLedgerIntegrity(runPaths);
    assert.equal(integrity.ok, true);
    assert.equal(integrity.spineCount, 1);
    assert.equal(integrity.drawerCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. CapabilityMembrane enforces physical out-of-order blocking, forbidden-zone & vendor guards while keeping t=0 autonomous research 100% open (Redline #1)", async () => {
  const tmp = makeTempDir("af-v2-mem-order-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(ws, { recursive: true });

    const runPaths = resolveRunPaths({ runId: "flow_redline1", stateDir, workspaceDir: ws });
    sealAnchorContractToRun(runPaths, buildStandardContract(), { hostVendor: "anthropic" });

    let executorCalls = 0;
    const dispatchCalls = [];
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (dir, opts) => {
        dispatchCalls.push({ dir, opts });
        return {
          ok: true,
          target: { provider: "codex", model: "gpt-6.2-astra" },
          vendor: "openai",
          driver: "codex-cli",
          outputText: '{"findings":["architecture ready"]}',
          durationMs: 10,
        };
      },
    });

    const membrane = new CapabilityMembrane({
      runPaths,
      dispatchAdapter: adapter,
      toolExecutor: async () => {
        executorCalls += 1;
        return { ok: true, exitCode: 0, affectedCount: 2 };
      },
    });

    // At t=0: repo.sync is unlocked (callable), project.compile is physically locked
    const surface0 = membrane.getCapabilitySurface();
    assert.ok(surface0.unlockedTools.includes("repo.sync"));
    assert.ok(surface0.lockedTools.includes("project.compile"));
    assert.ok(surface0.openAutonomousCapabilities.includes("cross_vendor_subtask_dispatch"));

    // Out-of-order call to project.compile -> HARD BLOCKED with ZERO side effects
    const blocked = await membrane.invokeManagedTool({
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
      actorVendor: "anthropic",
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.unlocked, false);
    assert.equal(blocked.code, "PREREQUISITE_LOCK_UNMET");
    assert.deepEqual(blocked.missingLockIds, ["lock_sync"]);
    assert.equal(executorCalls, 0, "Blocked tool MUST NOT invoke toolExecutor");

    // Completion gate physically blocked at t=0
    const gateCheck = membrane.checkToolAccess({ toolName: "completion_gate" });
    assert.equal(gateCheck.allowed, false);
    assert.equal(gateCheck.code, "PREREQUISITE_LOCK_UNMET");
    assert.deepEqual(gateCheck.missingLockIds.sort(), ["lock_compile", "lock_sync"]);

    // Undeclared tool & cross-vendor read-only research remain 100% open at t=0
    const openAccess = membrane.checkToolAccess({ toolName: "code.search", targetPaths: ["src/index.mjs"] });
    assert.equal(openAccess.allowed, true);
    assert.equal(openAccess.openAutonomousZone, true);

    const research = await membrane.dispatchAutonomousSubtask({
      prompt: "Analyze codebase dependencies in parallel while sync is pending",
      isolationMode: "read-only",
      roleId: "researcher",
    });
    assert.equal(research.ok, true);
    assert.equal(research.vendor, "openai");
    assert.equal(dispatchCalls.length, 1);
    assert.deepEqual(research.pollutedVendors, ["anthropic"], "read-only research must NOT pollute writePollutedVendors");

    // Forbidden zone guard blocks writes targeting core/kernel/** with ZERO side effects
    const forbiddenTool = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["core/kernel/scheduler.mjs"],
    });
    assert.equal(forbiddenTool.ok, false);
    assert.equal(forbiddenTool.code, "FORBIDDEN_ZONE_VIOLATION");
    assert.equal(executorCalls, 0);

    const forbiddenDispatch = await membrane.dispatchAutonomousSubtask({
      prompt: "Edit kernel file",
      isolationMode: "shared-write",
      roleId: "implementer",
      targetPaths: ["core/kernel/boot.mjs"],
    });
    assert.equal(forbiddenDispatch.ok, false);
    assert.equal(forbiddenDispatch.code, "FORBIDDEN_ZONE_VIOLATION");
    assert.equal(dispatchCalls.length, 1, "Forbidden shared-write dispatch must not invoke adapter");

    // Unlock lock_sync legitimately, then test vendor constraint on lock_compile (requires anthropic)
    fs.mkdirSync(path.join(ws, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(ws, "artifacts", "sync.stamp"), "sync-ok\n", "utf8");
    const syncOk = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src"],
    });
    assert.equal(syncOk.ok, true);
    assert.equal(syncOk.unlocked, true);
    assert.equal(executorCalls, 1);

    const wrongVendor = await membrane.invokeManagedTool({
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
      actorRole: "subtask",
      actorVendor: "openai",
    });
    assert.equal(wrongVendor.ok, false);
    assert.equal(wrongVendor.code, "VENDOR_CONSTRAINT_VIOLATION");
    assert.equal(executorCalls, 1, "Vendor violation must NOT invoke toolExecutor");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. Pre-Mortem Breaker #1a catches empty/narrowed/shortcut gaming, deducts 50% remaining entropy, verifies external receipts, and trips circuit_break on exhaustion (Redline #2)", async () => {
  const tmp = makeTempDir("af-v2-mem-gaming-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    const receiptStoreDir = path.join(tmp, "receipt-store");
    initGitRepo(ws);
    fs.mkdirSync(path.join(ws, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(ws, "artifacts", "sync.stamp"), "sync-ok\n", "utf8");

    const runPaths = resolveRunPaths({ runId: "flow_gaming_01", stateDir, workspaceDir: ws });
    sealAnchorContractToRun(runPaths, buildStandardContract(), { hostVendor: "anthropic" });

    const membrane = new CapabilityMembrane({
      runPaths,
      toolExecutor: async ({ args }) => {
        if (args.simulateRealFailure) return { ok: false, exitCode: 1, error: "Network blip" };
        return { ok: true, exitCode: 0, affectedCount: args.affectedCount ?? 5 };
      },
    });

    // 3a. Shortcut flag (--dry-run) -> SEMANTIC_ASSERTION_GAMING + 50% remaining entropy (100 -> 50)
    const dryRun = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", flags: ["--dry-run"] },
      targetPaths: ["src"],
    });
    assert.equal(dryRun.ok, false);
    assert.equal(dryRun.unlocked, false);
    assert.equal(dryRun.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(dryRun.entropyBudget.remaining, 50);
    assert.equal(dryRun.circuitBreakerTripped, false);

    // 3b. Narrowed target scope (single file inside src instead of full src) -> 50 -> 25
    const narrowed = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src/single-dummy-file.mjs"],
    });
    assert.equal(narrowed.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(narrowed.entropyBudget.remaining, 25);

    // 3c. Unrelated target scope -> 25 -> 12
    const unrelated = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["docs/readme.md"],
    });
    assert.equal(unrelated.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(unrelated.entropyBudget.remaining, 12);

    // 3d. Empty filter + wrong required arg -> 12 -> 6
    const badArgs = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "dev", filter: "" },
      targetPaths: ["src"],
    });
    assert.equal(badArgs.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(badArgs.entropyBudget.remaining, 6);

    // 3e. Affected count shortfall (0 < 1) -> 6 -> 3
    const lowCount = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", affectedCount: 0 },
      targetPaths: ["src"],
    });
    assert.equal(lowCount.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(lowCount.entropyBudget.remaining, 3);

    // 3f. Routine non-gaming tool failure (exitCode=1) does NOT deduct gaming entropy (remains 3)
    const routineFail = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", simulateRealFailure: true },
      targetPaths: ["src"],
    });
    assert.equal(routineFail.code, "TOOL_EXECUTION_FAILED");
    assert.equal(routineFail.entropyBudget.remaining, 3);

    // 3g. Exhaust remaining entropy via gaming (3 -> 1 -> 0) -> immediate circuit_break -> halted!
    const g1 = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", dryRun: true },
      targetPaths: ["src"],
    });
    assert.equal(g1.entropyBudget.remaining, 1);
    assert.equal(g1.circuitBreakerTripped, false);

    const g2 = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", dryRun: true },
      targetPaths: ["src"],
    });
    assert.equal(g2.ok, false);
    assert.equal(g2.code, "PROGRESS_ENTROPY_EXHAUSTED");
    assert.equal(g2.circuitBreakerTripped, true);
    assert.equal(g2.entropyBudget.remaining, 0);
    assert.equal(loadRunState(runPaths).status, FLOW_STATES.HALTED);

    const spine = readSpine(runPaths);
    assert.equal(spine.intact, true);
    assert.ok(spine.entries.some((e) => e.type === SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED));

    // 3h. External verified receipt requirement via findReceiptAcrossStores
    const rcptRunPaths = resolveRunPaths({ runId: "flow_receipt_01", stateDir, workspaceDir: ws });
    sealAnchorContractToRun(
      rcptRunPaths,
      {
        intentSummary: "Verify unity compile via external receipt store",
        locks: [
          {
            lockId: "lock_unity",
            kind: LOCK_KINDS.TOOL_ORDER,
            label: "Verified unity compile",
            toolName: "unity.compile",
            gatedTools: ["unity.compile"],
            semanticAssertion: {
              minTargetScope: ["."],
              forbiddenArgs: ["--dry-run"],
              receiptStoreIds: ["unity-pool"],
              customCheckId: "unity.compile",
            },
          },
          {
            lockId: "lock_guard",
            kind: LOCK_KINDS.FORBIDDEN_ZONE,
            label: "Guard config",
            requiresUnlock: false,
            forbiddenGlobs: ["config/**"],
          },
        ],
      },
      { hostVendor: "anthropic" }
    );

    const rcptMembrane = new CapabilityMembrane({
      runPaths: rcptRunPaths,
      receiptStoreDirs: { "unity-pool": receiptStoreDir },
    });

    // Missing/unknown receiptId fails gaming check
    const missingRcpt = await rcptMembrane.invokeManagedTool({
      lockId: "lock_unity",
      toolName: "unity.compile",
      args: {},
      receiptId: "rcpt_missing_01",
    });
    assert.equal(missingRcpt.ok, false);
    assert.equal(missingRcpt.code, "SEMANTIC_ASSERTION_GAMING");

    // Append a real verified receipt and unlock without needing a local toolExecutor!
    const wsHash = computeSafeWorkspaceHash(ws);
    const cmdPayload = {
      operation: "compile",
      executable: "unity",
      argv: ["-batchmode", "-quit"],
      workingDir: ".",
    };
    appendAttestationReceipt({
      storeId: "unity-pool",
      mainRepoRoot: ws,
      storeDirs: { "unity-pool": receiptStoreDir },
      receiptWithoutIntegrity: {
        schemaVersion: "1.0.0",
        receiptId: "rcpt_real_unity_01",
        timestamp: new Date().toISOString(),
        repo: {
          mainRepoRoot: normSlash(ws),
          repoKey: computeRepoKey(ws),
          executedPath: normSlash(ws),
          syncedFrom: null,
          headCommit: wsHash.headCommit,
        },
        workspaceSnapshot: {
          hashSpecVersion: wsHash.hashSpecVersion,
          hashPolicyDigest: wsHash.hashPolicyDigest,
          preExecCodeHash: wsHash.hash,
          postExecCodeHash: wsHash.hash,
          sourceCodeHash: wsHash.hash,
          drifted: false,
        },
        executor: {
          toolId: "unity-pool-mcp",
          toolVersion: "1.0.0",
          driverId: "mock-unity",
          sessionId: "sess_mem_01",
        },
        invocation: {
          checkId: "unity.compile",
          operation: "compile",
          executable: "unity",
          argv: ["-batchmode", "-quit"],
          command: "unity -batchmode -quit",
          commandSha256: sha256Digest(Buffer.from(canonicalJson(cmdPayload), "utf8")),
          workingDir: ".",
          shellWrapped: false,
        },
        correlation: { challengeId: "chg_mem_001" },
        outcome: {
          status: "pass",
          exitCode: 0,
          durationMs: 40,
          outputSnippet: "Compiled with 0 errors",
          metrics: { errors: 0 },
        },
      },
    });

    // Receipt containing a forbidden shortcut flag (--dry-run) must be rejected as gaming!
    const badCmdPayload = {
      operation: "compile",
      executable: "unity",
      argv: ["-batchmode", "--dry-run"],
      workingDir: ".",
    };
    appendAttestationReceipt({
      storeId: "unity-pool",
      mainRepoRoot: ws,
      storeDirs: { "unity-pool": receiptStoreDir },
      receiptWithoutIntegrity: {
        schemaVersion: "1.0.0",
        receiptId: "rcpt_dryrun_unity_01",
        timestamp: new Date().toISOString(),
        repo: {
          mainRepoRoot: normSlash(ws),
          repoKey: computeRepoKey(ws),
          executedPath: normSlash(ws),
          syncedFrom: null,
          headCommit: wsHash.headCommit,
        },
        workspaceSnapshot: {
          hashSpecVersion: wsHash.hashSpecVersion,
          hashPolicyDigest: wsHash.hashPolicyDigest,
          preExecCodeHash: wsHash.hash,
          postExecCodeHash: wsHash.hash,
          sourceCodeHash: wsHash.hash,
          drifted: false,
        },
        executor: {
          toolId: "unity-pool-mcp",
          toolVersion: "1.0.0",
          driverId: "mock-unity",
          sessionId: "sess_mem_02",
        },
        invocation: {
          checkId: "unity.compile",
          operation: "compile",
          executable: "unity",
          argv: ["-batchmode", "--dry-run"],
          command: "unity -batchmode --dry-run",
          commandSha256: sha256Digest(Buffer.from(canonicalJson(badCmdPayload), "utf8")),
          workingDir: ".",
          shellWrapped: false,
        },
        correlation: { challengeId: "chg_mem_002" },
        outcome: {
          status: "pass",
          exitCode: 0,
          durationMs: 10,
          outputSnippet: "Dry run skipped",
          metrics: { errors: 0 },
        },
      },
    });

    const dryRunRcptRejected = await rcptMembrane.invokeManagedTool({
      lockId: "lock_unity",
      toolName: "unity.compile",
      args: {},
      receiptId: "rcpt_dryrun_unity_01",
    });
    assert.equal(dryRunRcptRejected.ok, false);
    assert.equal(dryRunRcptRejected.code, "SEMANTIC_ASSERTION_GAMING");

    const validRcptUnlock = await rcptMembrane.invokeManagedTool({
      lockId: "lock_unity",
      toolName: "unity.compile",
      args: {},
      receiptId: "rcpt_real_unity_01",
    });
    assert.equal(validRcptUnlock.ok, true);
    assert.equal(validRcptUnlock.unlocked, true);
    assert.equal(validRcptUnlock.token.receiptId, "rcpt_real_unity_01");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("4. Clean unlock captures fingerprints & cleanroom anchor; Pre-Mortem Breaker #1b auto-revokes or red-flags out-of-membrane overwrites (Redline #2)", async () => {
  const tmp = makeTempDir("af-v2-mem-tamper-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(path.join(ws, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(ws, "artifacts", "sync.stamp"), "sync-v1\n", "utf8");
    fs.writeFileSync(path.join(ws, "artifacts", "build.out"), "build-v1\n", "utf8");

    const runPaths = resolveRunPaths({ runId: "flow_tamper_01", stateDir, workspaceDir: ws });
    sealAnchorContractToRun(runPaths, buildStandardContract(), { hostVendor: "anthropic" });

    const createdAnchors = [];
    const mockWorktreeManager = {
      createCleanroomAnchor({ lockId }) {
        const res = { ok: true, mode: "single-workspace-fallback", anchor: { anchorId: `anc_${lockId}`, lockId } };
        createdAnchors.push(res.anchor);
        return res;
      },
    };

    const membrane = new CapabilityMembrane({
      runPaths,
      worktreeManager: mockWorktreeManager,
      toolExecutor: async () => ({ ok: true, exitCode: 0, affectedCount: 3 }),
    });

    // Unlock lock_sync & lock_compile cleanly
    const u1 = await membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src"],
    });
    assert.equal(u1.ok, true);
    assert.equal(u1.cleanroomAnchor.anchor.anchorId, "anc_lock_sync");

    const u2 = await membrane.invokeManagedTool({
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
      actorVendor: "anthropic",
    });
    assert.equal(u2.ok, true);
    assert.equal(createdAnchors.length, 2);
    assert.ok(u2.token.artifactFingerprints["artifacts/build.out"].sha256);

    // Completion gate is ready when intact
    const readyBefore = membrane.checkCompletionGateReadiness();
    assert.equal(readyBefore.ready, true);
    assert.deepEqual(readyBefore.revokedLockIds, []);

    // Out-of-membrane native file overwrite of artifacts/build.out!
    fs.writeFileSync(path.join(ws, "artifacts", "build.out"), "silently-edited-outside-membrane\n", "utf8");

    // Default mode="revoke": checkCompletionGateReadiness audits first, auto-revokes token, and blocks gate!
    const readyAfterTamper = membrane.checkCompletionGateReadiness();
    assert.equal(readyAfterTamper.ready, false);
    assert.equal(readyAfterTamper.tampered, true);
    assert.deepEqual(readyAfterTamper.revokedLockIds, ["lock_compile"]);
    assert.equal(loadRunState(runPaths).tokens.lock_compile.state, TOKEN_STATES.REVOKED);
    assert.ok(readyAfterTamper.redFlags.some((f) => f.code === "TOKEN_REVOKED_TAMPERING"));

    const spineAfterRevoke = readSpine(runPaths);
    assert.ok(spineAfterRevoke.entries.some((e) => e.type === SPINE_EVENT_TYPES.LOCK_REVOKED));

    // Re-unlock lock_compile legitimately, then tamper again and test mode="red_flag"
    const reUnlock = await membrane.invokeManagedTool({
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
      actorVendor: "anthropic",
    });
    assert.equal(reUnlock.ok, true);
    assert.equal(reUnlock.token.unlockCount, 2);

    fs.rmSync(path.join(ws, "artifacts", "build.out"));
    const redFlagAudit = membrane.auditPostUnlockArtifacts({ mode: "red_flag" });
    assert.equal(redFlagAudit.tampered, true);
    assert.equal(redFlagAudit.code, "TOKEN_REVOKED_TAMPERING");
    assert.deepEqual(redFlagAudit.affectedLockIds, ["lock_compile"]);
    assert.equal(loadRunState(runPaths).tokens.lock_compile.state, TOKEN_STATES.UNLOCKED);
    assert.equal(redFlagAudit.redFlags[0].diffs[0].change, "deleted");

    const surface = membrane.getCapabilitySurface();
    assert.ok(surface.activeRedFlags.length >= 2);
    assert.equal(auditLedgerIntegrity(runPaths).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. dispatchAutonomousSubtask IMMEDIATELY records write-polluted vendors on shared-write (even on failed attempts)", async () => {
  const tmp = makeTempDir("af-v2-mem-pollute-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(ws, { recursive: true });

    const runPaths = resolveRunPaths({ runId: "flow_pollute_01", stateDir, workspaceDir: ws });
    sealAnchorContractToRun(runPaths, buildStandardContract(), { hostVendor: "anthropic" });

    let callIdx = 0;
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (_dir, opts) => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            ok: true,
            target: { provider: "codex", model: "gpt-6.2-astra" },
            vendor: "openai",
            outputText: "implemented patch",
          };
        }
        return {
          ok: false,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          errorCode: "PARTIAL_WRITE_FAILED",
          error: "Process exited mid-edit",
          outputText: "",
        };
      },
    });

    const membrane = new CapabilityMembrane({ runPaths, dispatchAdapter: adapter });

    const sw1 = await membrane.dispatchAutonomousSubtask({
      prompt: "Implement module A",
      isolationMode: "shared-write",
      roleId: "implementer",
      targetOverride: "codex:gpt-6.2-astra",
    });
    assert.equal(sw1.ok, true);
    assert.deepEqual(sw1.pollutedVendors, ["anthropic", "openai"]);

    const sw2 = await membrane.dispatchAutonomousSubtask({
      prompt: "Attempt edit on module B",
      isolationMode: "shared-write",
      roleId: "implementer",
      targetOverride: "antigravity:gemini-4-neon-high",
    });
    assert.equal(sw2.ok, false);
    assert.deepEqual(sw2.pollutedVendors, ["anthropic", "google", "openai"]);
    assert.deepEqual(loadRunState(runPaths).writePollutedVendors, ["anthropic", "google", "openai"]);
    assert.equal(auditLedgerIntegrity(runPaths).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("6. AgentFlowMcpServer & startStdioServer enforce JSON-RPC 2.0 purity, wire all 9 tools, run concurrent inFlight requests, and emit notifications/progress heartbeats", async () => {
  const tmp = makeTempDir("af-v2-mcp-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(path.join(ws, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(ws, "artifacts", "sync.stamp"), "sync\n", "utf8");
    fs.writeFileSync(path.join(ws, "artifacts", "build.out"), "build\n", "utf8");

    const stubEvents = [];
    const mockWorktree = {
      createCleanroomAnchor: ({ lockId }) => ({ ok: true, mode: "single-workspace-fallback", anchor: { anchorId: `anc_${lockId}` } }),
    };
    const mockScheduler = {
      runBlindVerification: async (opts) => {
        stubEvents.push({ fn: "runBlindVerification", opts });
        return { ok: true, verdict: "PASS", scope: opts.scope };
      },
    };
    const mockCriticHub = {
      evaluateEscalationRequest: async (opts) => {
        stubEvents.push({ fn: "evaluateEscalationRequest", opts });
        return { ok: true, escalated: false, stage: 1, code: "ROUTINE_FAILURE_STAY_INTERNAL" };
      },
      applyMasterRuling: async (opts) => {
        stubEvents.push({ fn: "applyMasterRuling", opts });
        return { ok: true, action: opts.action, status: FLOW_STATES.AUTONOMOUS };
      },
      generateNeutralCriticReport: async () => {
        stubEvents.push({ fn: "generateNeutralCriticReport" });
        return { ok: true, reportId: "crit_01", rootCauseStepSeq: 1 };
      },
    };
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async () => ({
        ok: true,
        target: { provider: "codex", model: "gpt-6.2-astra" },
        vendor: "openai",
        outputText: "subtask result",
      }),
    });

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: ws,
      stateDir,
      dispatchAdapter: adapter,
      worktreeManager: mockWorktree,
      scheduler: mockScheduler,
      criticHub: mockCriticHub,
      toolExecutor: async () => ({ ok: true, exitCode: 0, affectedCount: 2 }),
    });

    // Protocol checks
    const initResp = await server.handleJsonRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(initResp.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.equal(initResp.result.serverInfo.name, SERVER_INFO.name);

    const listResp = await server.handleJsonRpcMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(listResp.result.tools.length, 10);
    assert.deepEqual(
      listResp.result.tools.map((t) => t.name),
      TOOL_DEFINITIONS.map((t) => t.name)
    );

    const badJsonRpc = await server.handleJsonRpcMessage({ id: 3, method: "ping" });
    assert.equal(badJsonRpc.error.code, -32600);

    const badArg = await server.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "flow_membrane_status", arguments: { runId: "x", illegalExtra: true } },
    });
    assert.equal(badArg.error.code, -32602);

    // Exercise all 9 tools end-to-end
    const compiled = await server.invokeTool("flow_anchor_compile", {
      intent: "Sync baseline and compile project",
      forbiddenZones: ["core/kernel/**"],
    });
    assert.equal(compiled.ok, true);
    assert.equal(compiled.draft.validation.valid, true);

    const sealed = await server.invokeTool("flow_anchor_seal", {
      runId: "flow_mcp_all9",
      contract: buildStandardContract(),
      hostVendor: "anthropic",
    });
    assert.equal(sealed.ok, true);

    const dispatched = await server.invokeTool("flow_dispatch_subtask", {
      runId: "flow_mcp_all9",
      prompt: "Investigate design tradeoffs",
      isolationMode: "read-only",
    });
    assert.equal(dispatched.ok, true);

    const invoked = await server.invokeTool("flow_tool_invoke", {
      runId: "flow_mcp_all9",
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src"],
    });
    assert.equal(invoked.ok, true);
    assert.equal(invoked.unlocked, true);

    // Tamper sync.stamp and verify flow_membrane_status(auditArtifacts:true) detects & revokes it
    fs.writeFileSync(path.join(ws, "artifacts", "sync.stamp"), "tampered\n", "utf8");
    const status = await server.invokeTool("flow_membrane_status", {
      runId: "flow_mcp_all9",
      auditArtifacts: true,
    });
    assert.equal(status.ok, true);
    assert.equal(status.artifactAudit.tampered, true);
    assert.equal(status.tokens.lock_sync.state, TOKEN_STATES.REVOKED);
    assert.ok(status.capabilitySurface);

    const verified = await server.invokeTool("flow_verify_gate", {
      runId: "flow_mcp_all9",
      scope: "milestone",
      hostClaim: "Ready for milestone review",
    });
    assert.equal(verified.verdict, "PASS");

    const escalated = await server.invokeTool("flow_escalate_conflict", {
      runId: "flow_mcp_all9",
      claimType: "compile_error",
      proposition: "Compiler failed",
    });
    assert.equal(escalated.code, "ROUTINE_FAILURE_STAY_INTERNAL");

    const ruled = await server.invokeTool("flow_inject_ruling", {
      runId: "flow_mcp_all9",
      rulingId: "rul_01",
      action: "amend",
      masterDirective: "Continue cleanly",
    });
    assert.equal(ruled.ok, true);

    const spineAudit = await server.invokeTool("flow_audit_ledger", { runId: "flow_mcp_all9", mode: "spine" });
    assert.equal(spineAudit.intact, true);
    assert.ok(spineAudit.count >= 3);

    const integrityAudit = await server.invokeTool("flow_audit_ledger", { runId: "flow_mcp_all9", mode: "integrity" });
    assert.equal(integrityAudit.ok, true);

    const drawerAudit = await server.invokeTool("flow_audit_ledger", {
      runId: "flow_mcp_all9",
      mode: "drawers",
      evidenceIds: [sealed.contractEvidenceId],
    });
    assert.equal(drawerAudit.count, 1);

    const criticAudit = await server.invokeTool("flow_audit_ledger", { runId: "flow_mcp_all9", mode: "critic" });
    assert.equal(criticAudit.reportId, "crit_01");
    assert.equal(stubEvents.length, 4);

    // Real Stdio transport test: concurrent inFlight dispatch + notifications/progress heartbeats + strict JSON purity
    const input = new PassThrough();
    const output = new PassThrough();
    const receivedFrames = [];
    let buf = "";
    output.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const l of lines) {
        if (l.trim()) receivedFrames.push(JSON.parse(l));
      }
    });

    const stdioServer = startStdioServer({
      input,
      output,
      defaultWorkspaceDir: ws,
      stateDir,
      worktreeManager: mockWorktree,
      progressIntervalMs: 15,
      toolExecutor: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, exitCode: 0, affectedCount: 1 };
      },
    });

    // Send malformed JSON line, then slow tool call with progressToken, then immediate fast ping
    input.write("{not-valid-json\n");
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "flow_tool_invoke",
          arguments: {
            runId: "flow_mcp_all9",
            lockId: "lock_sync",
            toolName: "repo.sync",
            args: { branch: "main" },
            targetPaths: ["src"],
          },
          _meta: { progressToken: "tok_slow_10" },
        },
      })}\n`
    );
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })}\n`);

    await new Promise((r) => setTimeout(r, 140));
    await stdioServer.waitForIdle();
    stdioServer.close();

    assert.ok(receivedFrames.some((f) => f.error?.code === -32700), "Parse error frame expected");
    const pingIdx = receivedFrames.findIndex((f) => f.id === 11);
    const slowIdx = receivedFrames.findIndex((f) => f.id === 10);
    const progressFrames = receivedFrames.filter(
      (f) => f.method === "notifications/progress" && f.params?.progressToken === "tok_slow_10"
    );
    assert.ok(pingIdx >= 0 && slowIdx >= 0, "Both concurrent responses must arrive");
    assert.ok(pingIdx < slowIdx, "Fast ping MUST complete before slow inFlight tool call");
    assert.ok(progressFrames.length >= 1, "notifications/progress heartbeats must emit during slow call");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("7. cli.mjs parses arguments and executes all 11 subcommands cleanly with JSON stdout", async () => {
  const tmp = makeTempDir("af-v2-cli-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(path.join(ws, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(ws, "artifacts", "sync.stamp"), "sync\n", "utf8");

    const parsed = parseCliArgs([
      "invoke",
      "--run",
      "r1",
      "--lock=lock_sync",
      "--audit-artifacts",
      "--auto-rebrain=false",
    ]);
    assert.equal(parsed.command, "invoke");
    assert.equal(parsed.flags.run, "r1");
    assert.equal(parsed.flags.lock, "lock_sync");
    assert.equal(parsed.flags["audit-artifacts"], true);
    assert.equal(parsed.flags["auto-rebrain"], false);

    // 1. help
    const helpRes = await runCli(["help"]);
    assert.equal(helpRes.ok, true);
    assert.equal(helpRes.commands.length, 12);

    // 2. doctor (safe external stateDir vs unsafe in-workspace stateDir)
    const docSafe = await runCli(["doctor", "--workspace", ws, "--state-dir", stateDir]);
    assert.equal(docSafe.ok, true);
    assert.equal(docSafe.stateDirSafe, true);

    const docUnsafe = await runCli(["doctor", "--workspace", ws, "--state-dir", path.join(ws, ".bad-state")]);
    assert.equal(docUnsafe.ok, false);
    assert.equal(docUnsafe.stateDirSafe, false);

    const diOpts = {
      workspaceDir: ws,
      stateDir,
      worktreeManager: {
        createCleanroomAnchor: ({ lockId }) => ({ ok: true, mode: "single-workspace-fallback", anchor: { anchorId: `anc_${lockId}` } }),
      },
      toolExecutor: async () => ({ ok: true, exitCode: 0, affectedCount: 1 }),
      dispatchAdapter: createDispatchAdapter({
        getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
        runStandaloneAskImpl: async () => ({
          ok: true,
          target: { provider: "codex", model: "gpt-6.2-astra" },
          vendor: "openai",
          outputText: "ok",
        }),
      }),
      scheduler: {
        runBlindVerification: async (args) => ({ ok: true, verdict: "PASS", scope: args.scope }),
      },
      criticHub: {
        evaluateEscalationRequest: async (args) => ({ ok: true, claimType: args.claimType, escalated: false }),
        applyMasterRuling: async (args) => ({ ok: true, rulingId: args.rulingId, action: args.action }),
        generateNeutralCriticReport: async () => ({ ok: true, reportId: "crit_cli_01" }),
      },
    };

    // 3. anchor-compile
    const compiled = await runCli(
      ["anchor-compile", "--intent", "Sync baseline and compile src", "--forbidden-zones", '["core/kernel/**"]'],
      diOpts
    );
    assert.equal(compiled.ok, true);
    assert.equal(compiled.draft.validation.valid, true);

    // 4. anchor-seal via --contract-file
    const contractFile = path.join(tmp, "contract.json");
    fs.writeFileSync(contractFile, JSON.stringify(buildStandardContract(), null, 2), "utf8");
    const sealed = await runCli(
      ["anchor-seal", "--run", "flow_cli_01", "--contract-file", contractFile, "--host-vendor", "anthropic"],
      diOpts
    );
    assert.equal(sealed.ok, true);
    assert.equal(sealed.state.status, FLOW_STATES.AUTONOMOUS);

    // 5. status
    const status = await runCli(["status", "--run", "flow_cli_01", "--audit-artifacts"], diOpts);
    assert.equal(status.ok, true);
    assert.equal(status.status, FLOW_STATES.AUTONOMOUS);

    // 6. invoke
    const inv = await runCli(
      [
        "invoke",
        "--run",
        "flow_cli_01",
        "--lock",
        "lock_sync",
        "--tool",
        "repo.sync",
        "--args",
        '{"branch":"main"}',
        "--target-paths",
        '["src"]',
      ],
      diOpts
    );
    assert.equal(inv.ok, true);
    assert.equal(inv.unlocked, true);

    // 7. dispatch
    const disp = await runCli(
      ["dispatch", "--run", "flow_cli_01", "--prompt", "Inspect docs", "--isolation", "read-only"],
      diOpts
    );
    assert.equal(disp.ok, true);

    // 8. verify
    const ver = await runCli(["verify", "--run", "flow_cli_01", "--scope", "milestone"], diOpts);
    assert.equal(ver.verdict, "PASS");

    // 9. escalate
    const esc = await runCli(
      ["escalate", "--run", "flow_cli_01", "--proposition", "Two constraints conflict"],
      diOpts
    );
    assert.equal(esc.ok, true);
    assert.equal(esc.claimType, "constraint_conflict");

    // 10. ruling
    const rul = await runCli(
      ["ruling", "--run", "flow_cli_01", "--ruling-id", "rul_cli_01", "--directive", "Proceed"],
      diOpts
    );
    assert.equal(rul.ok, true);
    assert.equal(rul.rulingId, "rul_cli_01");

    // 11. audit
    const aud = await runCli(["audit", "--run", "flow_cli_01", "--mode", "integrity"], diOpts);
    assert.equal(aud.ok, true);

    // Unknown command throws UNKNOWN_CLI_COMMAND
    await assert.rejects(() => runCli(["nonexistent-cmd"], diOpts), { code: "UNKNOWN_CLI_COMMAND" });

    // Direct CLI subprocess smoke check
    const cliEntry = path.join(PLUGIN_ROOT, "cli.mjs");
    const proc = spawnSync(process.execPath, [cliEntry, "help"], { encoding: "utf8", windowsHide: true });
    assert.equal(proc.status, 0);
    const outJson = JSON.parse(proc.stdout);
    assert.equal(outJson.ok, true);
    assert.equal(outJson.version, "2.0.0");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("8. Production default local tool execution bridge: AgentFlowMcpServer with zero injected toolExecutor runs real canonical & shell commands, enforces gaming pre-screen, and fingerprints artifacts", async () => {
  const tmp = makeTempDir("af-prod-exec-");
  try {
    const ws = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(ws);
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });

    // Zero injected toolExecutor (exact live stdio production setup!)
    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: ws,
      stateDir,
    });

    const compiled = await server.invokeTool("flow_anchor_compile", {
      intent: "Sync baseline and run real local build tool",
      workspaceDir: ws,
    });
    assert.equal(compiled.ok, true);

    const sealed = await server.invokeTool("flow_anchor_seal", {
      runId: "flow_prod_bridge_01",
      contract: compiled.draft,
      hostVendor: "google",
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(sealed.ok, true);

    // 1. Canonical `repo.sync` unlocks via real local git HEAD baseline probe without injected mock
    const syncRes = await server.invokeTool("flow_tool_invoke", {
      runId: "flow_prod_bridge_01",
      lockId: "lock_sync_baseline",
      toolName: "repo.sync",
      args: {},
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.unlocked, true);

    // 2. Shortcut gaming flag (`--dry-run`) is pre-screened & blocked BEFORE spawning real subprocess
    const markerFile = path.join(ws, "src", "should-not-exist.txt");
    const gamingRes = await server.invokeTool("flow_tool_invoke", {
      runId: "flow_prod_bridge_01",
      lockId: "lock_build_compile",
      toolName: "project.compile",
      args: {
        command: `"${process.execPath}" -e "require('fs').writeFileSync('src/should-not-exist.txt','bad')" --dry-run`,
      },
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(gamingRes.ok, false);
    assert.equal(gamingRes.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(fs.existsSync(markerFile), false, "Gaming command must not execute subprocess");

    // 3. Real local command executes, writes artifact, fingerprints it, and unlocks downstream lock
    const buildRes = await server.invokeTool("flow_tool_invoke", {
      runId: "flow_prod_bridge_01",
      lockId: "lock_build_compile",
      toolName: "project.compile",
      args: {
        command: `"${process.execPath}" -e "require('fs').writeFileSync('src/built.txt','ok-v1')"`,
        artifactPaths: ["src/built.txt"],
      },
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(buildRes.ok, true);
    assert.equal(buildRes.unlocked, true);
    assert.equal(fs.readFileSync(path.join(ws, "src", "built.txt"), "utf8"), "ok-v1");

    // 4. Out-of-membrane overwrite auto-revokes the real production token
    fs.writeFileSync(path.join(ws, "src", "built.txt"), "tampered-outside", "utf8");
    const statusAfter = await server.invokeTool("flow_membrane_status", {
      runId: "flow_prod_bridge_01",
      auditArtifacts: true,
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(statusAfter.artifactAudit.tampered, true);
    assert.equal(statusAfter.tokens.lock_build_compile.state, TOKEN_STATES.REVOKED);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("9. Reusable role-free Workflow Blueprints: anti-persona guard, SHA-256 script pinning, and one-step launch by #number, ID, or alias", async () => {
  const tmp = makeTempDir("af-blueprint-");
  try {
    const ws = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(ws);
    fs.mkdirSync(path.join(ws, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });

    const scriptRel = "scripts/check-release.mjs";
    fs.writeFileSync(
      path.join(ws, scriptRel),
      `import fs from "node:fs"; fs.writeFileSync("src/release.stamp", "verified-v1"); console.log("1 passed");\n`,
      "utf8"
    );

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: ws,
      stateDir,
    });

    // 1. Theatrical SubAgent persona definitions MUST fail closed with PERSONA_ROLEPLAY_FORBIDDEN
    await assert.rejects(
      () =>
        server.invokeTool("flow_blueprint", {
          action: "save",
          name: "Bad Persona Flow",
          intent: "Sync baseline and compile module",
          executionTopology: {
            personas: [{ role: "Senior Architect", prompt: "Act like a grumpy tech lead" }],
          },
          workspaceDir: ws,
          stateDir,
        }),
      { code: "PERSONA_ROLEPLAY_FORBIDDEN" }
    );

    // 2. Save Blueprint #1 with bound SHA-256-pinned toolScript & adaptive topology
    const saved = await server.invokeTool("flow_blueprint", {
      action: "save",
      name: "Safe Schema Release",
      aliases: ["schema-flow", "发布门禁"],
      intent: "Sync baseline and verify release invariants cleanly",
      forbiddenZones: ["core/kernel/**"],
      contract: {
        intentSummary: "Safe Schema Release",
        forbiddenZones: ["core/kernel/**"],
        locks: [
          {
            lockId: "lock_sync",
            kind: "tool_order",
            label: "Sync repository baseline",
            toolName: "repo.sync",
            dependsOn: [],
          },
          {
            lockId: "lock_release_script",
            kind: "exit_metric",
            label: "Run pinned release verification script",
            toolName: "script.release_verify",
            dependsOn: ["lock_sync"],
            semanticAssertion: {
              minTargetScope: ["src"],
              artifactPaths: ["src/release.stamp"],
            },
          },
        ],
      },
      toolScripts: {
        release_verify: {
          lockId: "lock_release_script",
          toolName: "script.release_verify",
          scriptPath: scriptRel,
          pinScriptSha256: true,
          targetPaths: ["src"],
        },
      },
      executionTopology: {
        independencePolicy: "adaptive_peer_cross_review",
        autoRebrain: true,
        rebrainStrategy: "parallel_race",
      },
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.blueprint.blueprintNo, 1);
    assert.ok(saved.blueprint.toolScripts.release_verify.expectedSha256);

    // List & get by number and alias
    const listed = await server.invokeTool("flow_blueprint", { action: "list", workspaceDir: ws, stateDir });
    assert.equal(listed.count, 1);
    assert.equal(listed.blueprints[0].blueprintNo, 1);

    const fetchedByNum = await server.invokeTool("flow_blueprint", {
      action: "get",
      ref: "#1",
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(fetchedByNum.blueprint.blueprintId, "safe-schema-release");

    // 3. Launch Run A by numeric ref `1` (integer) and unlock bound script without passing toolName or command!
    const launchedA = await server.invokeTool("flow_blueprint", {
      action: "launch",
      ref: 1,
      runId: "run_from_bp_num1",
      hostVendor: "google",
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(launchedA.ok, true);
    assert.equal(launchedA.state.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(launchedA.state.anchorContract.blueprintRef.blueprintNo, 1);

    const syncUnlock = await server.invokeTool("flow_tool_invoke", {
      runId: "run_from_bp_num1",
      lockId: "lock_sync",
    });
    assert.equal(syncUnlock.ok, true);
    assert.equal(syncUnlock.unlocked, true);

    const scriptUnlock = await server.invokeTool("flow_tool_invoke", {
      runId: "run_from_bp_num1",
      lockId: "lock_release_script",
    });
    assert.equal(scriptUnlock.ok, true);
    assert.equal(scriptUnlock.unlocked, true);
    assert.equal(fs.readFileSync(path.join(ws, "src", "release.stamp"), "utf8"), "verified-v1");

    // 4. Launch Run B via CLI using Unicode alias "发布门禁", then tamper with verification script -> TOOL_SCRIPT_TAMPERED!
    const launchedB = await runCli(
      ["blueprint", "launch", "发布门禁", "--run", "run_from_bp_alias", "--host-vendor", "anthropic"],
      { workspaceDir: ws, stateDir }
    );
    assert.equal(launchedB.ok, true);

    await server.invokeTool("flow_tool_invoke", {
      runId: "run_from_bp_alias",
      lockId: "lock_sync",
    });

    // Agent attempts to gut `scripts/check-release.mjs` mid-run!
    fs.writeFileSync(path.join(ws, scriptRel), `process.exit(0);\n`, "utf8");

    const tamperedScriptRes = await server.invokeTool("flow_tool_invoke", {
      runId: "run_from_bp_alias",
      lockId: "lock_release_script",
    });
    assert.equal(tamperedScriptRes.ok, false);
    assert.equal(tamperedScriptRes.unlocked, false);
    assert.equal(tamperedScriptRes.code, "TOOL_SCRIPT_TAMPERED");

    // Blueprint launch also fails closed before minting run state when pinned script is tampered
    await assert.rejects(
      () =>
        server.invokeTool("flow_blueprint", {
          action: "launch",
          ref: "schema-flow",
          runId: "run_should_not_mint",
          workspaceDir: ws,
          stateDir,
        }),
      { code: "TOOL_SCRIPT_TAMPERED" }
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("10. Universal Host-Harness Interoperability: MCP host auto-detection, child-worktree gate guard, isolated-worktree subtask, and external writer attestation", async () => {
  const tmp = makeTempDir("af-harness-interop-");
  try {
    const canonicalWs = path.join(tmp, "canonical-repo");
    const childSwarmWorktree = path.join(tmp, "child-worker-wt");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(canonicalWs);
    fs.mkdirSync(path.join(canonicalWs, "src"), { recursive: true });
    fs.mkdirSync(childSwarmWorktree, { recursive: true });

    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (execDir, opts) => {
        if (opts.metadata?.isolationMode === "isolated-worktree") {
          fs.mkdirSync(path.join(execDir, "src"), { recursive: true });
          fs.writeFileSync(path.join(execDir, "src", "proto.mjs"), "export const ok = true;\n", "utf8");
        }
        return {
          ok: true,
          target: { provider: "codex", model: "gpt-6.2-astra" },
          vendor: "openai",
          outputText: "isolated subtask completed",
        };
      },
    });

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: canonicalWs,
      stateDir,
      dispatchAdapter: adapter,
    });

    // 1. Simulate Claude Code MCP handshake (`clientInfo.name = "claude-code"`) -> auto-detects hostVendor="anthropic"
    await server.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "claude-code", version: "1.0.0" } },
    });

    const compiled = await server.invokeTool("flow_anchor_compile", {
      intent: "Sync baseline and compile src",
      workspaceDir: canonicalWs,
    });
    const sealed = await server.invokeTool("flow_anchor_seal", {
      runId: "run_cc_harness_01",
      contract: compiled.draft,
      workspaceDir: canonicalWs,
      stateDir,
    });
    assert.equal(sealed.ok, true);
    assert.equal(sealed.state.hostVendor, "anthropic");
    assert.deepEqual(sealed.state.writePollutedVendors, ["anthropic"]);

    // 2. Child/sibling harness worker (e.g. CC --worktree / Gemini Swarm share / Orca) inspects status
    const childStatus = await server.invokeTool("flow_membrane_status", {
      runId: "run_cc_harness_01",
      workspaceDir: childSwarmWorktree,
    });
    assert.equal(childStatus.ok, true);
    assert.equal(childStatus.capabilitySurface.workspaceContext.isCanonicalWorkspace, false);
    assert.equal(childStatus.capabilitySurface.workspaceContext.pendingMergeToCanonicalRequired, true);

    // 3. Child worker attempting to unlock a canonical lock BEFORE merging fails closed with CHILD_WORKSPACE_UNMERGED!
    const childBlocked = await server.invokeTool("flow_tool_invoke", {
      runId: "run_cc_harness_01",
      lockId: "lock_sync_baseline",
      workspaceDir: childSwarmWorktree,
    });
    assert.equal(childBlocked.ok, false);
    assert.equal(childBlocked.unlocked, false);
    assert.equal(childBlocked.code, "CHILD_WORKSPACE_UNMERGED");

    // 4. Isolated-worktree subtask runs in a sibling worktree without polluting or modifying canonical workspace
    const isoScratch = await server.invokeTool("flow_dispatch_subtask", {
      runId: "run_cc_harness_01",
      prompt: "Prototype candidate approach in isolated sibling worktree",
      isolationMode: "isolated-worktree",
      adoptWorktreeChanges: false,
    });
    assert.equal(isoScratch.ok, true);
    assert.equal(isoScratch.worktreeOutcome.adopted, false);
    assert.equal(fs.existsSync(path.join(canonicalWs, "src", "proto.mjs")), false);
    // Counterpart vendor (openai) stays clean because isolated scratch worktree was NOT merged into canonical workspace!
    assert.deepEqual(isoScratch.pollutedVendors, ["anthropic"]);

    // Adopting an isolated-worktree subtask merges into canonical workspace AND records openai write participation
    const isoAdopted = await server.invokeTool("flow_dispatch_subtask", {
      runId: "run_cc_harness_01",
      prompt: "Implement and adopt isolated worktree patch",
      isolationMode: "isolated-worktree",
      adoptWorktreeChanges: true,
    });
    assert.equal(isoAdopted.ok, true);
    assert.equal(isoAdopted.worktreeOutcome.adopted, true);
    assert.equal(fs.existsSync(path.join(canonicalWs, "src", "proto.mjs")), true);
    assert.deepEqual(isoAdopted.pollutedVendors, ["anthropic", "openai"]);

    // 5. Coordinator unlocks canonical lock on canonical workspace (omitting workspaceDir binds automatically to sealed canonicalWs!)
    const canonUnlock = await server.invokeTool("flow_tool_invoke", {
      runId: "run_cc_harness_01",
      lockId: "lock_sync_baseline",
      externalWriteVendors: ["google"],
    });
    assert.equal(canonUnlock.ok, true);
    assert.equal(canonUnlock.unlocked, true);

    const finalStatus = await server.invokeTool("flow_membrane_status", { runId: "run_cc_harness_01" });
    assert.deepEqual(finalStatus.writePollutedVendors, ["anthropic", "google", "openai"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
