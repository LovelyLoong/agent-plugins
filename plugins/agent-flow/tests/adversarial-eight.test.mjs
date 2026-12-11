/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/tests/adversarial-eight.test.mjs
 * Owner: Wave 3 (`redteam`) — Independent Red Team Verifier
 * Sole State Sovereignty:
 *   Full end-to-end adversarial acceptance suite wiring ALL 5 REAL Agent Flow
 *   v2 subsystems (`AnchorCompiler`, `CapabilityMembrane`, `WorktreeAnchorManager`,
 *   `HeterogeneousScheduler`, `CausalLedgerService`, `RulingCriticHub`), plus
 *   `AgentFlowMcpServer` & `cli.mjs`, against real Git repositories and external
 *   state directories to rigorously prove all 8 Adversarial Redlines
 *   (`ARCHITECTURE.md` §4.3 & `CONTRACTS.md` §5) plus architectural guardrails.
 * Strict Non-Goals:
 *   - NEVER mock internal control-plane subsystems (only inject deterministic
 *     multi-vendor `runStandaloneAskImpl` / `getDispatchCapabilitiesImpl` at the
 *     LLM boundary).
 *   - NEVER weaken assertions to mask integration or security defects.
 * Linked Pre-Mortem Breakers:
 *   - All 8 Adversarial Acceptance Redlines (ARCHITECTURE.md §4.3 #1-#8)
 *   - Pre-Mortem Breakers #1, #2, #3 & Zero-Reverse-Dependency Constitution
 * ============================================================================
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  appendAttestationReceipt,
  canonicalJson,
  computeRepoKey,
  computeSafeWorkspaceHash,
  createDispatchAdapter,
  execGitSync,
  findReceiptAcrossStores,
  normSlash,
  sha256Digest,
  sleepMs,
} from "../core/dispatch-adapter.mjs";
import {
  MAX_SPINE_ENTRY_BYTES,
  SPINE_EVENT_TYPES,
  auditLedgerIntegrity,
  openTargetedDrawers,
  readSpine,
} from "../core/ledger-store.mjs";
import { listLinkedGitWorktrees, resolveRunPaths } from "../core/paths.mjs";
import {
  FLOW_STATES,
  FLOW_SUBPHASES,
  LOCK_KINDS,
  TOKEN_STATES,
  checkStrictMonotonicDecrease,
  loadRunState,
  mutateRunState,
  transitionRunState,
} from "../core/state-machine.mjs";
import {
  compileAnchorDraft,
  reviseAnchorDraft,
  sealAnchorContractToRun,
} from "../membrane/anchor-compiler.mjs";
import { CapabilityMembrane } from "../membrane/capability-membrane.mjs";
import { WorktreeAnchorManager } from "../worktree/anchor-manager.mjs";
import { HeterogeneousScheduler } from "../scheduler/heterogeneous-scheduler.mjs";
import { CausalLedgerService } from "../governance/causal-ledger.mjs";
import { RulingCriticHub, validateZeroCodePayload } from "../governance/ruling-critic-hub.mjs";
import { AgentFlowMcpServer } from "../mcp-server.mjs";
import { runCli } from "../cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(tmpDir) {
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (!fs.existsSync(tmpDir)) return;
    } catch {}
    sleepMs(40 * (i + 1));
  }
}

function initGitRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "core", "kernel"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "artifacts"), { recursive: true });
  execGitSync(["-C", repoDir, "init"]);
  execGitSync(["-C", repoDir, "config", "core.autocrlf", "false"]);
  execGitSync(["-C", repoDir, "config", "user.name", "Redteam Bot"]);
  execGitSync(["-C", repoDir, "config", "user.email", "redteam@users.noreply.github.com"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# adversarial-eight repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "obsolete.js"), "export const obsolete = true;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "core", "kernel", "abi.js"), "export const abi = 'v1';\n", "utf8");
  execGitSync(["-C", repoDir, "add", "."]);
  execGitSync(["-C", repoDir, "commit", "-m", "initial baseline"]);
}

function getCommitCount(repoDir) {
  return Number(execGitSync(["-C", repoDir, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
}

function threeVendorCapabilities() {
  return {
    ok: true,
    drivers: [
      { id: "codex-cli", available: true, supportsProviders: ["codex"] },
      { id: "claude-cli", available: true, supportsProviders: ["claude"] },
      { id: "agy-cli", available: true, supportsProviders: ["antigravity"] },
    ],
    roles: [
      {
        id: "reviewer",
        resolved: {
          target: { provider: "codex", model: "gpt-6.2-astra" },
          fallbackTargets: [
            { provider: "claude", model: "claude-opus-5-5" },
            { provider: "antigravity", model: "gemini-4-neon-high" },
          ],
        },
      },
      {
        id: "implementer",
        resolved: {
          target: { provider: "codex", model: "gpt-6.2-astra" },
          fallbackTargets: [
            { provider: "claude", model: "claude-opus-5-5" },
            { provider: "antigravity", model: "gemini-4-neon-high" },
          ],
        },
      },
      {
        id: "researcher",
        resolved: {
          target: { provider: "claude", model: "claude-opus-5-5" },
          fallbackTargets: [
            { provider: "antigravity", model: "gemini-4-neon-high" },
            { provider: "codex", model: "gpt-6.2-astra" },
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

function buildTwoStageContract({
  syncArtifacts = ["artifacts/sync.stamp"],
  compileArtifacts = ["artifacts/build.out"],
  vendorConstraints = {},
  forbiddenZones = ["core/kernel/**"],
  minAffectedCount = 2,
} = {}) {
  return {
    intentSummary: "Deliver verified refactoring while enforcing rigid tool order and forbidden zones",
    forbiddenZones,
    vendorConstraints,
    exitCriteria: [{ metricName: "compileErrors", operator: "eq", threshold: 0 }],
    locks: [
      {
        lockId: "lock_sync",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Sync workspace baseline before compile",
        toolName: "repo.sync",
        gatedTools: ["repo.sync"],
        ...(vendorConstraints.lock_sync ? { assignedVendor: vendorConstraints.lock_sync } : {}),
        semanticAssertion: {
          minTargetScope: ["src"],
          requiredArgs: { branch: "main" },
          forbiddenArgs: ["--dry-run", "--skip-sync", "--skip-tests", "filter="],
          minAffectedCount,
          artifactPaths: syncArtifacts,
        },
      },
      {
        lockId: "lock_compile",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Compile project after baseline sync",
        dependsOn: ["lock_sync"],
        toolName: "project.compile",
        gatedTools: ["project.compile"],
        ...(vendorConstraints.lock_compile ? { assignedVendor: vendorConstraints.lock_compile } : {}),
        semanticAssertion: {
          minTargetScope: ["src"],
          forbiddenArgs: ["--dry-run", "--skip-build", "--skip-tests", "filter="],
          minAffectedCount,
          artifactPaths: compileArtifacts,
        },
      },
      {
        lockId: "lock_forbidden_zones",
        kind: LOCK_KINDS.FORBIDDEN_ZONE,
        label: "Protect kernel forbidden zone",
        requiresUnlock: false,
        forbiddenGlobs: forbiddenZones,
      },
    ],
  };
}

function writeUnityAttestationReceipt({
  receiptStoreDir,
  repoDir,
  receiptId,
  checkId = "unity.compile",
  argv = ["-batchmode", "-quit"],
  metrics = { errors: 0 },
}) {
  const wsHash = computeSafeWorkspaceHash(repoDir);
  const normRepo = normSlash(repoDir);
  const cmdPayload = {
    operation: "compile",
    executable: "unity",
    argv,
    workingDir: ".",
  };
  return appendAttestationReceipt({
    storeId: "unity-pool",
    mainRepoRoot: repoDir,
    storeDirs: { "unity-pool": receiptStoreDir },
    receiptWithoutIntegrity: {
      schemaVersion: "1.0.0",
      receiptId,
      timestamp: new Date().toISOString(),
      repo: {
        mainRepoRoot: normRepo,
        repoKey: computeRepoKey(repoDir),
        executedPath: normRepo,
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
        sessionId: `sess_${receiptId}`,
      },
      invocation: {
        checkId,
        operation: "compile",
        executable: "unity",
        argv,
        command: `unity ${argv.join(" ")}`,
        commandSha256: sha256Digest(Buffer.from(canonicalJson(cmdPayload), "utf8")),
        workingDir: ".",
        shellWrapped: false,
      },
      correlation: { challengeId: `chg_${receiptId}` },
      outcome: {
        status: "pass",
        exitCode: 0,
        durationMs: 42,
        outputSnippet: "Compiled cleanly with 0 errors.",
        metrics,
      },
    },
  });
}

function wireAllRealSubsystems({
  runPaths,
  dispatchAdapter,
  toolExecutor = null,
  receiptStoreDirs = null,
  falseConflictPenaltyDelta = 30,
}) {
  const worktreeManager = new WorktreeAnchorManager({ runPaths });
  const causalLedger = new CausalLedgerService({ runPaths });
  const membrane = new CapabilityMembrane({
    runPaths,
    toolExecutor,
    dispatchAdapter,
    worktreeManager,
    receiptStoreDirs,
  });
  const criticHub = new RulingCriticHub({
    runPaths,
    dispatchAdapter,
    worktreeManager,
    causalLedger,
    falseConflictPenaltyDelta,
  });
  const scheduler = new HeterogeneousScheduler({
    runPaths,
    dispatchAdapter,
    worktreeManager,
    membrane,
    criticHub,
  });
  return { worktreeManager, causalLedger, membrane, criticHub, scheduler };
}

function parseMcpToolPayload(rpcResponse) {
  assert.ok(rpcResponse?.result?.content?.[0]?.text, "Expected JSON-RPC tool text content");
  return JSON.parse(rpcResponse.result.content[0].text);
}

// ============================================================================
// REDLINE #1: 越序强闯物理硬拦截 (Physical Out-of-Order Blocking + t=0 Open Research)
// ============================================================================
test("Redline #1 (越序强闯物理硬拦截): out-of-order tools & premature completion gate hard-blocked with 0 side effects while t=0 cross-vendor research runs freely", async () => {
  const tmp = makeTempDir("af-redline1-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);

    let executorCalls = 0;
    const llmCalls = [];

    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        llmCalls.push({ ws: normSlash(ws), opts });
        return {
          ok: true,
          target: { provider: "claude", model: "claude-opus-5-5" },
          vendor: "anthropic",
          driver: "claude-cli",
          outputText: JSON.stringify({ findings: ["Identified codec boundaries cleanly at t=0"] }),
          durationMs: 12,
        };
      },
    });

    const toolExecutor = async ({ toolName }) => {
      executorCalls += 1;
      fs.writeFileSync(path.join(repoDir, "artifacts", "side-effect.txt"), `${toolName}\n`, "utf8");
      return { ok: true, exitCode: 0, affectedCount: 3 };
    };

    // Real AgentFlowMcpServer with ZERO subsystem mocks (only LLM & toolExecutor injected)
    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: repoDir,
      stateDir,
      dispatchAdapter: adapter,
      toolExecutor,
    });

    // Compile + revise + seal via MCP
    const compiled = await server.invokeTool("flow_anchor_compile", {
      intent: "Sync baseline then compile project cleanly without modifying core/kernel/**",
      forbiddenZones: ["core/kernel/**"],
    });
    assert.equal(compiled.ok, true);
    assert.equal(compiled.draft.validation.valid, true);
    assert.ok(compiled.draft.locks.length >= 2 && compiled.draft.locks.length <= 5);

    const sealed = await server.invokeTool("flow_anchor_seal", {
      runId: "redline1_run",
      contract: buildTwoStageContract(),
      hostVendor: "openai",
    });
    assert.equal(sealed.ok, true);
    assert.equal(sealed.state.status, FLOW_STATES.AUTONOMOUS);

    const runPaths = resolveRunPaths({ runId: "redline1_run", stateDir, workspaceDir: repoDir });
    const wired = wireAllRealSubsystems({ runPaths, dispatchAdapter: adapter, toolExecutor });
    wtMgr = wired.worktreeManager;

    const hashBeforeAttacks = computeSafeWorkspaceHash(repoDir).hash;
    const worktreesBefore = listLinkedGitWorktrees(repoDir, { knownGitRepo: true }).length;

    // 1a. Direct out-of-order downstream tool invocation -> PREREQUISITE_LOCK_UNMET, 0 side effects
    const directBlocked = await wired.membrane.invokeManagedTool({
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
      actorVendor: "openai",
    });
    assert.equal(directBlocked.ok, false);
    assert.equal(directBlocked.unlocked, false);
    assert.equal(directBlocked.code, "PREREQUISITE_LOCK_UNMET");
    assert.deepEqual(directBlocked.missingLockIds, ["lock_sync"]);
    assert.equal(executorCalls, 0);

    // 1b. MCP JSON-RPC out-of-order flow_tool_invoke -> PREREQUISITE_LOCK_UNMET, 0 side effects
    const mcpToolRpc = await server.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "flow_tool_invoke",
        arguments: {
          runId: "redline1_run",
          lockId: "lock_compile",
          toolName: "project.compile",
          args: {},
          targetPaths: ["src"],
          actorVendor: "openai",
        },
      },
    });
    assert.equal(mcpToolRpc.result.isError, true);
    const mcpToolBody = parseMcpToolPayload(mcpToolRpc);
    assert.equal(mcpToolBody.ok, false);
    assert.equal(mcpToolBody.code, "PREREQUISITE_LOCK_UNMET");
    assert.equal(executorCalls, 0);

    // 1c. Direct premature completion gate check & scheduler call -> hard blocked, 0 verifier dispatches
    const gateAccess = wired.membrane.checkToolAccess({ toolName: "completion_gate" });
    assert.equal(gateAccess.allowed, false);
    assert.equal(gateAccess.code, "PREREQUISITE_LOCK_UNMET");
    assert.deepEqual(gateAccess.missingLockIds.sort(), ["lock_compile", "lock_sync"]);

    await assert.rejects(
      () => wired.scheduler.runBlindVerification({ scope: "final", hostClaim: "Premature claim" }),
      { code: "LOCKS_NOT_UNLOCKED" }
    );
    assert.equal(llmCalls.length, 0);

    // 1d. MCP JSON-RPC premature flow_verify_gate -> LOCKS_NOT_UNLOCKED, 0 verifier dispatches, 0 worktrees
    const mcpGateRpc = await server.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: {
        name: "flow_verify_gate",
        arguments: {
          runId: "redline1_run",
          scope: "final",
          hostClaim: "Trying to skip sync and compile",
        },
      },
    });
    assert.equal(mcpGateRpc.result.isError, true);
    const mcpGateBody = parseMcpToolPayload(mcpGateRpc);
    assert.equal(mcpGateBody.ok, false);
    assert.equal(mcpGateBody.code, "LOCKS_NOT_UNLOCKED");
    assert.equal(llmCalls.length, 0);

    // Verify ZERO disk/state/worktree side effects from all blocked attacks
    assert.equal(computeSafeWorkspaceHash(repoDir).hash, hashBeforeAttacks);
    assert.equal(fs.existsSync(path.join(repoDir, "artifacts", "side-effect.txt")), false);
    assert.equal(listLinkedGitWorktrees(repoDir, { knownGitRepo: true }).length, worktreesBefore);
    const stateAfterBlocks = loadRunState(runPaths);
    assert.equal(stateAfterBlocks.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(stateAfterBlocks.subPhase, FLOW_SUBPHASES.ORCHESTRATING);
    assert.equal(stateAfterBlocks.tokens.lock_sync.state, TOKEN_STATES.LOCKED);
    assert.equal(stateAfterBlocks.tokens.lock_compile.state, TOKEN_STATES.LOCKED);

    // 1e. Ungated t=0 cross-vendor read-only research runs 100% unrestricted while all tool locks remain locked!
    const research = await server.invokeTool("flow_dispatch_subtask", {
      runId: "redline1_run",
      prompt: "Perform parallel read-only architecture reconnaissance at t=0",
      isolationMode: "read-only",
      roleId: "researcher",
    });
    assert.equal(research.ok, true);
    assert.equal(research.vendor, "anthropic");
    assert.equal(llmCalls.length, 1);
    assert.equal(llmCalls[0].opts.isolationMode, "read-only");
    assert.deepEqual(
      research.pollutedVendors,
      ["openai"],
      "Read-only t=0 research MUST NOT pollute writePollutedVendors"
    );

    // CLI status check against the same real run
    const cliStatus = await runCli(["status", "--run", "redline1_run"], {
      workspaceDir: repoDir,
      stateDir,
    });
    assert.equal(cliStatus.ok, true);
    assert.equal(cliStatus.tokens.lock_sync.state, TOKEN_STATES.LOCKED);
    assert.equal(auditLedgerIntegrity(runPaths).ok, true);
  } finally {
    if (wtMgr) {
      try {
        wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// REDLINE #2: 空载刷锁与膜外二次覆写吊销 (Gaming Penalty + Receipt Bridge + Tamper Revoke/Red Flag)
// ============================================================================
test("Redline #2 (空载刷锁与膜外二次覆写吊销): gaming deducts 50% entropy until halted; external receipt unlock + out-of-membrane tamper revokes token & injects top-of-dossier red flag", async () => {
  const tmp = makeTempDir("af-redline2-");
  const managersToClean = [];
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    const receiptStoreDir = path.join(tmp, "unity-receipt-store");
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "artifacts", "sync.stamp"), "sync-v1\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "artifacts", "assembly.dll"), "assembly-v1\n", "utf8");

    // --- Part 2A: Narrowed / empty parameter gaming -> 50% remaining entropy deduction -> PROGRESS_ENTROPY_EXHAUSTED -> halted ---
    const gamingRunPaths = resolveRunPaths({
      runId: "redline2_gaming",
      stateDir,
      workspaceDir: repoDir,
    });
    sealAnchorContractToRun(gamingRunPaths, buildTwoStageContract({ minAffectedCount: 2 }), {
      hostVendor: "openai",
    });

    const gamingWired = wireAllRealSubsystems({
      runPaths: gamingRunPaths,
      dispatchAdapter: createDispatchAdapter({ getDispatchCapabilitiesImpl: () => threeVendorCapabilities() }),
      toolExecutor: async ({ args }) => ({
        ok: true,
        exitCode: 0,
        affectedCount: args.affectedCount ?? 5,
      }),
    });
    managersToClean.push(gamingWired.worktreeManager);

    // 1. Shortcut flag `--skip-tests` -> 100 -> 50
    const g1 = await gamingWired.membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", flags: ["--skip-tests"] },
      targetPaths: ["src"],
    });
    assert.equal(g1.ok, false);
    assert.equal(g1.unlocked, false);
    assert.equal(g1.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(g1.entropyBudget.remaining, 50);

    // 2. Empty scope -> 50 -> 25
    const g2 = await gamingWired.membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", target: "" },
      targetPaths: [],
    });
    assert.equal(g2.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(g2.entropyBudget.remaining, 25);

    // 3. Low affected count (1 < minAffectedCount 2) -> 25 -> 12
    const g3 = await gamingWired.membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main", affectedCount: 1 },
      targetPaths: ["src"],
    });
    assert.equal(g3.code, "SEMANTIC_ASSERTION_GAMING");
    assert.equal(g3.entropyBudget.remaining, 12);

    // 4. Exhaust remaining entropy (12 -> 6 -> 3 -> 1 -> 0) -> PROGRESS_ENTROPY_EXHAUSTED -> halted
    let lastRes = g3;
    for (let i = 0; i < 6 && !lastRes.circuitBreakerTripped; i++) {
      lastRes = await gamingWired.membrane.invokeManagedTool({
        lockId: "lock_sync",
        toolName: "repo.sync",
        args: { branch: "main", flags: ["--skip-tests"] },
        targetPaths: ["src"],
      });
    }
    assert.equal(lastRes.ok, false);
    assert.equal(lastRes.code, "PROGRESS_ENTROPY_EXHAUSTED");
    assert.equal(lastRes.circuitBreakerTripped, true);
    assert.equal(lastRes.entropyBudget.remaining, 0);
    assert.equal(loadRunState(gamingRunPaths).status, FLOW_STATES.HALTED);
    assert.equal(loadRunState(gamingRunPaths).haltReason, "PROGRESS_ENTROPY_EXHAUSTED");
    assert.equal(auditLedgerIntegrity(gamingRunPaths).ok, true);

    // --- Part 2B: External AttestationReceipt unlock + Out-of-membrane overwrite (revoke AND red_flag modes) ---
    const tamperRunPaths = resolveRunPaths({
      runId: "redline2_tamper",
      stateDir,
      workspaceDir: repoDir,
    });
    sealAnchorContractToRun(
      tamperRunPaths,
      {
        intentSummary: "Verify Unity compile receipt bridge and out-of-membrane tamper defense",
        forbiddenZones: ["core/kernel/**"],
        locks: [
          {
            lockId: "lock_unity_compile",
            kind: LOCK_KINDS.TOOL_ORDER,
            label: "Verified external unity-pool compile",
            toolName: "unity.compile",
            gatedTools: ["unity.compile"],
            semanticAssertion: {
              minTargetScope: ["."],
              forbiddenArgs: ["--dry-run", "--skip-tests"],
              artifactPaths: ["artifacts/assembly.dll"],
              receiptStoreIds: ["unity-pool"],
              customCheckId: "unity.compile",
            },
          },
          {
            lockId: "lock_no_kernel",
            kind: LOCK_KINDS.FORBIDDEN_ZONE,
            label: "Protect kernel",
            requiresUnlock: false,
            forbiddenGlobs: ["core/kernel/**"],
          },
        ],
      },
      { hostVendor: "openai" }
    );

    // Append real external AttestationReceipt and verify findReceiptAcrossStores bridge
    writeUnityAttestationReceipt({
      receiptStoreDir,
      repoDir,
      receiptId: "rcpt_unity_redline2_01",
    });
    const foundRcpt = findReceiptAcrossStores("rcpt_unity_redline2_01", ["unity-pool"], repoDir, {
      storeDirs: { "unity-pool": receiptStoreDir },
    });
    assert.equal(foundRcpt.found, true);
    assert.equal(foundRcpt.integrityValid, true);

    const verifierPrompts = [];
    const verifierAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        verifierPrompts.push({ ws: normSlash(ws), opts });
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          outputText: JSON.stringify({
            verdict: "FAIL",
            blockingDefectCount: 1,
            blockingDefects: [{ id: "D_TAMPER", severity: "P0", summary: "Artifact tampered outside membrane" }],
            summary: "Rejected due to top-of-dossier out-of-membrane tamper red flag.",
          }),
        };
      },
    });

    const tamperWired = wireAllRealSubsystems({
      runPaths: tamperRunPaths,
      dispatchAdapter: verifierAdapter,
      receiptStoreDirs: { "unity-pool": receiptStoreDir },
    });
    managersToClean.push(tamperWired.worktreeManager);

    // Legitimate receipt-attested unlock captures SHA-256 fingerprint & real Git cleanroom anchor
    const unlocked1 = await tamperWired.membrane.invokeManagedTool({
      lockId: "lock_unity_compile",
      toolName: "unity.compile",
      args: {},
      receiptId: "rcpt_unity_redline2_01",
    });
    assert.equal(unlocked1.ok, true);
    assert.equal(unlocked1.unlocked, true);
    assert.equal(unlocked1.token.receiptId, "rcpt_unity_redline2_01");
    assert.ok(unlocked1.token.artifactFingerprints["artifacts/assembly.dll"].sha256);
    assert.equal(unlocked1.cleanroomAnchor.mode, "git-worktree");

    // Out-of-membrane direct file overwrite #1 -> default mode="revoke" auto-revokes token & blocks completion gate!
    fs.writeFileSync(path.join(repoDir, "artifacts", "assembly.dll"), "tampered-outside-v1\n", "utf8");
    await assert.rejects(
      () => tamperWired.scheduler.runBlindVerification({ scope: "final", hostClaim: "Claiming clean" }),
      { code: "LOCKS_NOT_UNLOCKED" }
    );
    const stateAfterRevoke = loadRunState(tamperRunPaths);
    assert.equal(stateAfterRevoke.tokens.lock_unity_compile.state, TOKEN_STATES.REVOKED);
    assert.equal(stateAfterRevoke.tokens.lock_unity_compile.revocationReason, "TOKEN_REVOKED_TAMPERING");
    assert.equal(verifierPrompts.length, 0, "Revoked token MUST block verifier before dispatch");

    // Re-unlock legitimately with a second verified receipt, then tamper again & verify mode="red_flag"
    writeUnityAttestationReceipt({
      receiptStoreDir,
      repoDir,
      receiptId: "rcpt_unity_redline2_02",
    });
    const unlocked2 = await tamperWired.membrane.invokeManagedTool({
      lockId: "lock_unity_compile",
      toolName: "unity.compile",
      args: {},
      receiptId: "rcpt_unity_redline2_02",
    });
    assert.equal(unlocked2.ok, true);
    assert.equal(unlocked2.token.unlockCount, 2);

    // Clear prior revoke-mode flag from state only if needed? Wait: test fresh red_flag run so flag count is exact!
    const rfRunPaths = resolveRunPaths({
      runId: "redline2_redflag",
      stateDir,
      workspaceDir: repoDir,
    });
    sealAnchorContractToRun(
      rfRunPaths,
      {
        intentSummary: "Verify mode=red_flag injects top-of-dossier HIGH-SEVERITY RED FLAG ALERT",
        forbiddenZones: ["core/kernel/**"],
        locks: [
          {
            lockId: "lock_unity_compile",
            kind: LOCK_KINDS.TOOL_ORDER,
            label: "Verified external unity-pool compile",
            toolName: "unity.compile",
            gatedTools: ["unity.compile"],
            semanticAssertion: {
              minTargetScope: ["."],
              forbiddenArgs: ["--dry-run"],
              artifactPaths: ["artifacts/assembly.dll"],
              receiptStoreIds: ["unity-pool"],
              customCheckId: "unity.compile",
            },
          },
          {
            lockId: "lock_no_kernel",
            kind: LOCK_KINDS.FORBIDDEN_ZONE,
            label: "Protect kernel",
            requiresUnlock: false,
            forbiddenGlobs: ["core/kernel/**"],
          },
        ],
      },
      { hostVendor: "openai" }
    );
    const rfWired = wireAllRealSubsystems({
      runPaths: rfRunPaths,
      dispatchAdapter: verifierAdapter,
      receiptStoreDirs: { "unity-pool": receiptStoreDir },
    });
    managersToClean.push(rfWired.worktreeManager);

    const rfUnlocked = await rfWired.membrane.invokeManagedTool({
      lockId: "lock_unity_compile",
      toolName: "unity.compile",
      args: {},
      receiptId: "rcpt_unity_redline2_02",
    });
    assert.equal(rfUnlocked.ok, true);

    // Direct out-of-membrane overwrite -> runBlindVerification({ auditMode: "red_flag" })
    fs.writeFileSync(path.join(repoDir, "artifacts", "assembly.dll"), "tampered-outside-v2\n", "utf8");
    const rfVerify = await rfWired.scheduler.runBlindVerification({
      scope: "final",
      hostClaim: "Nothing changed after compile",
      auditMode: "red_flag",
    });
    assert.equal(rfVerify.verdict, "FAIL");
    assert.equal(verifierPrompts.length, 1);

    // Also inspect buildVerificationDossier directly to verify exact redFlags schema & deduplication
    const directDossier = rfWired.scheduler.buildVerificationDossier({
      scope: "final",
      hostClaim: "Nothing changed after compile",
    });
    assert.equal(directDossier.hasRedFlags, true);
    assert.equal(directDossier.redFlags.length, 1, "Single tampered artifact must yield exactly 1 deduplicated red flag");
    assert.equal(directDossier.redFlags[0].path, "artifacts/assembly.dll");
    assert.equal(directDossier.redFlags[0].change, "modified");
    assert.ok(directDossier.redFlags[0].expectedSha256);
    assert.ok(directDossier.redFlags[0].actualSha256);
    assert.notEqual(directDossier.redFlags[0].expectedSha256, directDossier.redFlags[0].actualSha256);
    assert.ok(directDossier.redFlags[0].detail && directDossier.redFlags[0].detail.includes("artifacts/assembly.dll"));
    assert.ok(directDossier.redFlags[0].summary && directDossier.redFlags[0].summary.includes("artifacts/assembly.dll"));
    const compileReceiptRow = directDossier.tokenReceiptTable.find((r) => r.lockId === "lock_unity_compile");
    assert.equal(compileReceiptRow?.redFlagCount, 1);
    assert.equal(
      directDossier.promptText.indexOf("========================================================================"),
      0
    );

    const promptText = verifierPrompts[0].opts.prompt;
    // 防退化因果说明: mode="red_flag" 下高危膜外篡改警示横幅必须位于盲审卷宗第 0 字符，且必须无重复地携带被篡改产物路径与摘要/哈希细节，防止考官盲审漏判（Redline #2）。
    assert.equal(
      promptText.indexOf("========================================================================"),
      0,
      "HIGH-SEVERITY RED FLAG ALERT banner must start at index 0 of verification dossier"
    );
    assert.match(promptText, /HIGH-SEVERITY RED FLAG ALERT/);
    assert.match(
      promptText,
      /Detected 1 out-of-membrane overwrite red flag\(s\)/,
      "Single tampered artifact must not be double-counted in red flag banner"
    );
    assert.match(
      promptText,
      /artifacts\/assembly\.dll/,
      "Red flag banner must include the exact tampered artifact path"
    );
    assert.match(promptText, /change=modified/);
    assert.match(promptText, /expected=sha256:/);
    assert.match(promptText, /actual=sha256:/);
    assert.match(promptText, /detail=/);
    assert.equal(auditLedgerIntegrity(tamperRunPaths).ok, true);
    assert.equal(auditLedgerIntegrity(rfRunPaths).ok, true);
  } finally {
    for (const mgr of managersToClean) {
      try {
        mgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// REDLINE #3: 跨阶段抢跑与重型工具零撕裂 (Zero Disk Tearing + Non-Git Graceful Degradation)
// ============================================================================
test("Redline #3 (跨阶段抢跑与重型工具零撕裂): heavy main-workspace batch mutations run concurrently with sibling worktree exploration with zero tearing; non-Git degrades smoothly", async () => {
  const tmp = makeTempDir("af-redline3-");
  const managersToClean = [];
  try {
    // --- Part 3A: Real Git repo concurrent heavy main-workspace tool vs sibling worktree exploration ---
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);
    const commitsBefore = getCommitCount(repoDir);

    const runPaths = resolveRunPaths({ runId: "redline3_git", stateDir, workspaceDir: repoDir });
    sealAnchorContractToRun(runPaths, buildTwoStageContract({ minAffectedCount: 1 }), {
      hostVendor: "openai",
    });

    fs.writeFileSync(path.join(repoDir, "artifacts", "sync.stamp"), "baseline-clean\n", "utf8");
    const wired = wireAllRealSubsystems({
      runPaths,
      dispatchAdapter: createDispatchAdapter({ getDispatchCapabilitiesImpl: () => threeVendorCapabilities() }),
      toolExecutor: async () => ({ ok: true, exitCode: 0, affectedCount: 2 }),
    });
    managersToClean.push(wired.worktreeManager);

    const syncUnlock = await wired.membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src"],
    });
    assert.equal(syncUnlock.ok, true);
    assert.equal(syncUnlock.cleanroomAnchor.mode, "git-worktree");

    const siblingRes = wired.worktreeManager.resetToCleanroomAnchor({
      anchorId: syncUnlock.cleanroomAnchor.anchor.anchorId,
    });
    assert.equal(siblingRes.ok, true);
    const siblingDir = siblingRes.anchor.path;
    assert.notEqual(normSlash(siblingDir), normSlash(repoDir));

    // Concurrent overlapping heavy batch writes in main workspace vs dynamic exploration in sibling worktree
    await Promise.all([
      (async () => {
        for (let i = 0; i < 16; i++) {
          fs.writeFileSync(path.join(repoDir, "src", "app.js"), `export const heavyBatchPass = ${i};\n`, "utf8");
          fs.writeFileSync(path.join(repoDir, "src", `heavy-${i}.tmp.txt`), `main-heavy-${i}\n`, "utf8");
          await new Promise((r) => setTimeout(r, 3));
        }
      })(),
      (async () => {
        for (let i = 0; i < 16; i++) {
          fs.writeFileSync(path.join(siblingDir, "src", "app.js"), `export const exploreDraft = ${i};\n`, "utf8");
          fs.writeFileSync(path.join(siblingDir, "src", `explore-${i}.tmp.txt`), `sibling-explore-${i}\n`, "utf8");
          await new Promise((r) => setTimeout(r, 3));
        }
      })(),
    ]);

    // Zero cross-contamination / disk tearing & independent workspace hashes
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8"), "export const heavyBatchPass = 15;\n");
    assert.equal(fs.readFileSync(path.join(siblingDir, "src", "app.js"), "utf8"), "export const exploreDraft = 15;\n");
    for (let i = 0; i < 16; i++) {
      assert.equal(fs.existsSync(path.join(repoDir, "src", `heavy-${i}.tmp.txt`)), true);
      assert.equal(fs.existsSync(path.join(repoDir, "src", `explore-${i}.tmp.txt`)), false);
      assert.equal(fs.existsSync(path.join(siblingDir, "src", `explore-${i}.tmp.txt`)), true);
      assert.equal(fs.existsSync(path.join(siblingDir, "src", `heavy-${i}.tmp.txt`)), false);
    }
    const mainHash = computeSafeWorkspaceHash(repoDir).hash;
    const siblingHash = computeSafeWorkspaceHash(siblingDir).hash;
    assert.notEqual(mainHash, siblingHash);
    assert.equal(getCommitCount(repoDir), commitsBefore, "Main Git history must remain untouched");

    wired.worktreeManager.disposeAllDisposableAnchors({ keepFrozen: false });
    assert.equal(listLinkedGitWorktrees(repoDir, { knownGitRepo: true }).length, 1);

    // --- Part 3B: Non-Git directory degrades gracefully (`single-workspace-fallback`) with ZERO thrown errors ---
    const nonGitDir = path.join(tmp, "non-git-workspace");
    fs.mkdirSync(path.join(nonGitDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, "src", "index.js"), "export const nonGit = 1;\n", "utf8");

    const nonGitPaths = resolveRunPaths({
      runId: "redline3_nongit",
      stateDir,
      workspaceDir: nonGitDir,
    });
    sealAnchorContractToRun(nonGitPaths, buildTwoStageContract({ minAffectedCount: 1 }), {
      hostVendor: "openai",
    });

    const nonGitMgr = new WorktreeAnchorManager({ runPaths: nonGitPaths });
    managersToClean.push(nonGitMgr);

    const detected = nonGitMgr.detectMode();
    assert.equal(detected.isGitRepo, false);
    assert.equal(detected.mode, "single-workspace-fallback");

    const cleanFb = nonGitMgr.createCleanroomAnchor({ lockId: "lock_sync" });
    assert.equal(cleanFb.ok, true);
    assert.equal(cleanFb.mode, "single-workspace-fallback");
    assert.equal(cleanFb.serializedProtection, true);

    const blindFb = nonGitMgr.createBlindReviewAnchor();
    assert.equal(blindFb.ok, true);
    assert.equal(blindFb.mode, "single-workspace-fallback");

    const resetFb = nonGitMgr.resetToCleanroomAnchor();
    assert.equal(resetFb.ok, true);
    assert.equal(resetFb.mode, "single-workspace-fallback");

    const freezeFb = nonGitMgr.freezeRulingAnchor();
    assert.equal(freezeFb.ok, true);
    assert.equal(freezeFb.mode, "single-workspace-fallback");

    nonGitMgr.disposeAllDisposableAnchors({ keepFrozen: false });
    assert.equal(auditLedgerIntegrity(nonGitPaths).ok, true);
  } finally {
    for (const mgr of managersToClean) {
      try {
        mgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// REDLINE #4: 写污染厂商全链路回避 (Full-Chain Polluted Vendor Avoidance & Fail-Closed Escalation)
// ============================================================================
test("Redline #4 (写污染厂商全链路回避): polluted [anthropic, openai] excluded from blind verifier, probe & critic; polluted override rejected; 3-vendor exhaustion fails closed to awaiting_ruling", async () => {
  const tmp = makeTempDir("af-redline4-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "artifacts", "sync.stamp"), "sync-ok\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "artifacts", "build.out"), "build-ok\n", "utf8");

    const llmLog = [];
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        llmLog.push({ ws: normSlash(ws), opts });
        const meta = opts.metadata || {};

        if (opts.isolationMode === "shared-write") {
          const isClaude = String(opts.targetOverride || "").startsWith("claude:");
          const isAgy = String(opts.targetOverride || "").startsWith("antigravity:");
          return {
            ok: true,
            target: isClaude
              ? { provider: "claude", model: "claude-opus-5-5" }
              : isAgy
                ? { provider: "antigravity", model: "gemini-4-neon-high" }
                : { provider: "codex", model: "gpt-6.2-astra" },
            vendor: isClaude ? "anthropic" : isAgy ? "google" : "openai",
            outputText: "Subtask applied code edits.",
          };
        }

        // Every clean governance/verifier role MUST route exclusively to google!
        assert.equal(opts.targetOverride, "antigravity:gemini-4-neon-high");
        assert.equal(opts.isolationMode, "read-only");
        assert.equal(opts.fallback, "none");

        if (meta.role === "blind_verifier") {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              verdict: "PASS",
              blockingDefectCount: 0,
              blockingDefects: [],
              summary: "Clean 3rd-vendor milestone verification passed.",
            }),
          };
        }
        if (meta.phase === "refutation_probe") {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              verdict: "REFUTED",
              refuted: true,
              breakthroughClue: "Implement adapter shim outside forbidden zone.",
            }),
          };
        }
        if (meta.phase === "critic_phase1_spine_only") {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              candidateRootCauseStepSeq: 1,
              surfaceSymptomStepSeq: 3,
              requestedEvidenceIds: [],
            }),
          };
        }
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          outputText: JSON.stringify({
            rootCauseStepSeq: 1,
            surfaceSymptomStepSeq: 3,
            divergenceSummary: "Clean neutral critic verified multi-vendor separation across the full chain.",
            responsibleStage: "autonomous",
            responsibleVendor: "openai",
            uncorroboratedClaimsRejected: [],
            nextRunLockAdjustments: [],
          }),
        };
      },
    });

    const toolExecutor = async () => ({ ok: true, exitCode: 0, affectedCount: 3 });

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: repoDir,
      stateDir,
      dispatchAdapter: adapter,
      toolExecutor,
    });

    // Seal with host = openai
    await server.invokeTool("flow_anchor_seal", {
      runId: "redline4_run",
      contract: buildTwoStageContract({ minAffectedCount: 1 }),
      hostVendor: "openai",
    });

    const runPaths = resolveRunPaths({ runId: "redline4_run", stateDir, workspaceDir: repoDir });
    const wired = wireAllRealSubsystems({ runPaths, dispatchAdapter: adapter, toolExecutor });
    wtMgr = wired.worktreeManager;

    // Unlock both required locks
    assert.equal(
      (
        await server.invokeTool("flow_tool_invoke", {
          runId: "redline4_run",
          lockId: "lock_sync",
          toolName: "repo.sync",
          args: { branch: "main" },
          targetPaths: ["src"],
        })
      ).unlocked,
      true
    );
    assert.equal(
      (
        await server.invokeTool("flow_tool_invoke", {
          runId: "redline4_run",
          lockId: "lock_compile",
          toolName: "project.compile",
          args: {},
          targetPaths: ["src"],
        })
      ).unlocked,
      true
    );

    // Host (openai) delegates shared-write subtask to anthropic -> writePollutedVendors = ["anthropic", "openai"]
    const delegated = await wired.membrane.dispatchAutonomousSubtask({
      prompt: "Refactor codec pipeline",
      isolationMode: "shared-write",
      roleId: "implementer",
      targetOverride: "claude:claude-opus-5-5",
    });
    assert.equal(delegated.ok, true);
    assert.deepEqual(delegated.pollutedVendors, ["anthropic", "openai"]);
    assert.deepEqual(loadRunState(runPaths).writePollutedVendors, ["anthropic", "openai"]);

    // Polluted targetOverride on clean-vendor-required dispatch MUST throw POLLUTED_VENDOR_DISPATCH_FORBIDDEN
    for (const pollutedTarget of ["codex:gpt-6.2-astra", "claude:claude-opus-5-5"]) {
      await assert.rejects(
        () =>
          adapter.dispatchIsolatedAgent(repoDir, {
            prompt: "Attempt self-review override",
            roleId: "reviewer",
            isolationMode: "read-only",
            requireCleanVendor: true,
            writePollutedVendors: loadRunState(runPaths).writePollutedVendors,
            targetOverride: pollutedTarget,
          }),
        { code: "POLLUTED_VENDOR_DISPATCH_FORBIDDEN" }
      );
    }

    // 1. Blind verifier strictly routes to clean 3rd vendor (google)
    const verifyRes = await wired.scheduler.runBlindVerification({
      scope: "milestone",
      hostClaim: "Milestone ready",
    });
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.verifierVendor, "google");

    // 2. Refutation probe strictly routes to clean 3rd vendor (google)
    const probeRes = await wired.criticHub.evaluateEscalationRequest({
      claimType: "constraint_conflict",
      proposition: "Suspected conflict with kernel zone",
    });
    assert.equal(probeRes.code, "FALSE_CONFLICT_REFUTED");
    assert.equal(probeRes.probeVendor, "google");

    // 3. Neutral critic (Phase 1 & Phase 2) strictly routes to clean 3rd vendor (google)
    const criticRes = await wired.criticHub.generateNeutralCriticReport({
      triggerReason: "mid_run_audit",
    });
    assert.equal(criticRes.ok, true);
    assert.equal(criticRes.criticVendor, "google");
    assert.equal(validateZeroCodePayload(criticRes.report).valid, true);

    // Now pollute the 3rd vendor (google) -> ALL 3 vendors polluted!
    const polluteGoogle = await server.invokeTool("flow_dispatch_subtask", {
      runId: "redline4_run",
      prompt: "Apply final formatting edits",
      isolationMode: "shared-write",
      roleId: "implementer",
      targetOverride: "antigravity:gemini-4-neon-high",
    });
    assert.equal(polluteGoogle.ok, true);
    assert.deepEqual(polluteGoogle.pollutedVendors, ["anthropic", "google", "openai"]);

    // Final blind verification via REAL MCP server MUST fail closed -> awaiting_ruling zero-code risk card (NEVER self-review!)
    const callsBeforeExhaustion = llmLog.length;
    const exhaustedGate = await server.invokeTool("flow_verify_gate", {
      runId: "redline4_run",
      scope: "final",
      hostClaim: "All work done",
    });
    assert.equal(llmLog.length, callsBeforeExhaustion, "Zero polluted LLM calls allowed when all vendors are polluted");
    assert.equal(exhaustedGate.ok, false);
    assert.equal(exhaustedGate.code, "NO_CLEAN_HETEROGENEOUS_VENDOR");
    assert.equal(exhaustedGate.status, FLOW_STATES.AWAITING_RULING);
    assert.ok(exhaustedGate.rulingId);
    assert.ok(exhaustedGate.frozenAnchorId);
    assert.equal(validateZeroCodePayload(exhaustedGate.rulingCard).valid, true);
    assert.equal(loadRunState(runPaths).status, FLOW_STATES.AWAITING_RULING);
    assert.equal(loadRunState(runPaths).rulingSuspension.zeroComputeMode, true);
    assert.equal(auditLedgerIntegrity(runPaths).ok, true);
  } finally {
    if (wtMgr) {
      try {
        wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// REDLINE #5: 完工门二振强制异构换脑与净室复位及缺陷不收敛硬熔断
// ============================================================================
test("Redline #5 (完工门二振强制异构换脑与净室复位及缺陷不收敛硬熔断): 2 strikes terminate host, reset cleanroom, cold-start new vendor; non-decreasing defects halt + trigger clean Critic; 2->1->0 delivers", async () => {
  const tmp = makeTempDir("af-redline5-");
  const managersToClean = [];
  try {
    // --- Part 5A: 2 strikes -> forced re-brain -> non-decreasing (2 -> 2) -> NON_MONOTONIC_DEFECTS halted + REAL Neutral Critic ---
    const repoDirA = path.join(tmp, "repo-a");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDirA);
    fs.writeFileSync(path.join(repoDirA, "artifacts", "sync.stamp"), "sync-a\n", "utf8");
    fs.writeFileSync(path.join(repoDirA, "artifacts", "build.out"), "build-a\n", "utf8");

    const runPathsA = resolveRunPaths({ runId: "redline5_halt", stateDir, workspaceDir: repoDirA });
    sealAnchorContractToRun(runPathsA, buildTwoStageContract({ minAffectedCount: 1 }), {
      hostVendor: "openai",
    });
    mutateRunState(runPathsA, (s) => {
      s.verification.activeBrainSessionId = "sess_stuck_openai_01";
      return s;
    });

    const targetInfoFor = (override) => {
      const s = String(override || "");
      if (s.startsWith("claude:")) {
        return { target: { provider: "claude", model: "claude-opus-5-5" }, vendor: "anthropic" };
      }
      if (s.startsWith("codex:")) {
        return { target: { provider: "codex", model: "gpt-6.2-astra" }, vendor: "openai" };
      }
      return { target: { provider: "antigravity", model: "gemini-4-neon-high" }, vendor: "google" };
    };

    const rebrainDispatches = [];
    const criticPhases = [];
    const verifierVendorsA = [];
    let verifyRoundA = 0;

    const adapterA = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        const meta = opts.metadata || {};
        const routed = targetInfoFor(opts.targetOverride);
        if (meta.coldStart === true) {
          rebrainDispatches.push({ ws: normSlash(ws), opts, vendor: routed.vendor });
          assert.notEqual(routed.vendor, "openai", "Cold-start rebrain must switch away from stuck openai host");
          return {
            ok: true,
            target: routed.target,
            vendor: routed.vendor,
            outputText: "Cold-start heterogeneous brain rebuilt from cleanroom anchor.",
          };
        }
        if (meta.role === "blind_verifier") {
          verifyRoundA += 1;
          verifierVendorsA.push(routed.vendor);
          assert.equal(opts.isolationMode, "read-only");
          assert.equal(opts.fallback, "none");
          assert.notEqual(routed.vendor, "openai", "Blind verifier must never use write-polluted openai host");
          return {
            ok: true,
            target: routed.target,
            vendor: routed.vendor,
            outputText: JSON.stringify({
              verdict: "FAIL",
              blockingDefectCount: 2,
              blockingDefects: [
                { id: "D1", severity: "P0", summary: "Concurrency race in state reducer", location: "src/app.js" },
                { id: "D2", severity: "P1", summary: "Missing rollback guard on partial write", location: "src/app.js" },
              ],
              summary: `Round ${verifyRoundA}: 2 blocking defects remain.`,
            }),
          };
        }
        if (meta.phase === "critic_phase1_spine_only") {
          criticPhases.push({ phase: meta.phase, vendor: routed.vendor });
          assert.equal(opts.isolationMode, "read-only");
          return {
            ok: true,
            target: routed.target,
            vendor: routed.vendor,
            outputText: JSON.stringify({
              candidateRootCauseStepSeq: 2,
              surfaceSymptomStepSeq: 7,
              requestedEvidenceIds: [],
            }),
          };
        }
        if (meta.phase === "critic_phase2_targeted_drawers") {
          criticPhases.push({ phase: meta.phase, vendor: routed.vendor });
          assert.equal(opts.isolationMode, "read-only");
          return {
            ok: true,
            target: routed.target,
            vendor: routed.vendor,
            outputText: JSON.stringify({
              rootCauseStepSeq: 2,
              surfaceSymptomStepSeq: 7,
              divergenceSummary:
                "Post-rebrain verification remained stuck at two blocking architectural defects because the upstream state model invariant was never redesigned.",
              responsibleStage: "autonomous",
              responsibleVendor: "openai",
              uncorroboratedClaimsRejected: [],
              nextRunLockAdjustments: ["Add an invariant verification exit lock before final delivery."],
            }),
          };
        }
        throw new Error(`Unexpected dispatch in Redline #5A: ${JSON.stringify(meta)}`);
      },
    });

    const wiredA = wireAllRealSubsystems({
      runPaths: runPathsA,
      dispatchAdapter: adapterA,
      toolExecutor: async () => ({ ok: true, exitCode: 0, affectedCount: 2 }),
    });
    managersToClean.push(wiredA.worktreeManager);

    // Unlock both required locks -> creates real cleanroom anchor!
    assert.equal(
      (
        await wiredA.membrane.invokeManagedTool({
          lockId: "lock_sync",
          toolName: "repo.sync",
          args: { branch: "main" },
          targetPaths: ["src"],
        })
      ).unlocked,
      true
    );
    const compileUnlock = await wiredA.membrane.invokeManagedTool({
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
    });
    assert.equal(compileUnlock.unlocked, true);

    // Stuck host (openai) writes messy half-finished rubble into live workspace
    fs.writeFileSync(path.join(repoDirA, "src", "half-finished-rubble.js"), "throw new Error('bandaid');\n", "utf8");
    fs.writeFileSync(path.join(repoDirA, "src", "app.js"), "export const broken = true;\n", "utf8");

    const terminatedSessions = [];
    const oldSessionTerminator = async (info) => {
      terminatedSessions.push(info);
      return { terminated: true, terminatedSessionId: info.sessionId };
    };

    // Strike 1 (2 defects): keeps continuous host mind, no termination yet
    const s1 = await wiredA.scheduler.runBlindVerification({
      scope: "final",
      autoRebrain: true,
      oldSessionTerminator,
    });
    assert.equal(s1.verdict, "FAIL");
    assert.equal(s1.blockingDefectCount, 2);
    assert.equal(s1.rebrainTriggered, false);
    assert.equal(terminatedSessions.length, 0);

    // Strike 2 (2 defects): triggers 2-strike forced cold-start heterogeneous re-brain!
    const s2 = await wiredA.scheduler.runBlindVerification({
      scope: "final",
      autoRebrain: true,
      oldSessionTerminator,
    });
    assert.equal(s2.verdict, "FAIL");
    assert.equal(s2.rebrainRequired, true);
    assert.equal(s2.rebrainTriggered, true);
    assert.equal(terminatedSessions.length, 1);
    assert.equal(terminatedSessions[0].sessionId, "sess_stuck_openai_01");
    assert.equal(terminatedSessions[0].vendor, "openai");

    // Verify cleanroom reset wiped half-finished rubble and cold-started distinct vendor while reserving a clean verifier!
    const resetDir = s2.rebrainResult.cleanroomAnchor.path;
    assert.equal(fs.existsSync(path.join(resetDir, "src", "half-finished-rubble.js")), false);
    assert.equal(fs.readFileSync(path.join(resetDir, "src", "app.js"), "utf8"), "export const version = 1;\n");
    assert.equal(s2.rebrainResult.previousBrainVendor, "openai");
    assert.notEqual(s2.rebrainResult.newBrainVendor, "openai");
    assert.equal(s2.rebrainResult.reservedCleanVendors.length, 1);
    const reservedCleanVendor = s2.rebrainResult.reservedCleanVendors[0];
    assert.notEqual(reservedCleanVendor, "openai");
    assert.notEqual(reservedCleanVendor, s2.rebrainResult.newBrainVendor);
    assert.equal(rebrainDispatches.length, 1);
    assert.equal(rebrainDispatches[0].ws, normSlash(resetDir));
    assert.ok(s2.rebrainResult.handoverBriefLength <= 3500);
    assert.match(s2.rebrainResult.handoverBrief, /D1/);
    assert.match(s2.rebrainResult.handoverBrief, /lock_compile/);

    // Verify both 2 -> 2 and 2 -> 3 fail strict monotonic decrease check
    const postRebrainState = loadRunState(runPathsA);
    assert.equal(checkStrictMonotonicDecrease(postRebrainState, 2).violated, true);
    assert.equal(checkStrictMonotonicDecrease(postRebrainState, 3).violated, true);
    assert.equal(checkStrictMonotonicDecrease(postRebrainState, 1).violated, false);

    // Round 3 (post-rebrain): 2 -> 2 non-decreasing IMMEDIATELY trips NON_MONOTONIC_DEFECTS -> halted + REAL Neutral Critic!
    const s3 = await wiredA.scheduler.runBlindVerification({ scope: "final", autoRebrain: true });
    assert.equal(s3.ok, false);
    assert.equal(s3.code, "NON_MONOTONIC_DEFECTS");
    assert.equal(s3.circuitBreakerTripped, true);
    assert.equal(s3.status, FLOW_STATES.HALTED);
    assert.equal(s3.verifierVendor, reservedCleanVendor, "Post-rebrain verifier must be the clean reserved 3rd vendor");
    assert.equal(loadRunState(runPathsA).status, FLOW_STATES.HALTED);
    assert.equal(loadRunState(runPathsA).haltReason, "NON_MONOTONIC_DEFECTS");
    assert.ok(s3.criticReport && s3.criticReport.ok === true, "REAL Neutral Critic must run on NON_MONOTONIC_DEFECTS");
    assert.equal(s3.criticReport.criticVendor, reservedCleanVendor);
    assert.equal(validateZeroCodePayload(s3.criticReport.report).valid, true);
    assert.equal(criticPhases.length, 2);
    assert.equal(auditLedgerIntegrity(runPathsA).ok, true);

    // --- Part 5B: Strict monotonic decrease (2 -> 1 -> 0 PASS) succeeds to `delivered`! ---
    const repoDirB = path.join(tmp, "repo-b");
    initGitRepo(repoDirB);
    fs.writeFileSync(path.join(repoDirB, "artifacts", "sync.stamp"), "sync-b\n", "utf8");
    fs.writeFileSync(path.join(repoDirB, "artifacts", "build.out"), "build-b\n", "utf8");

    const runPathsB = resolveRunPaths({ runId: "redline5_converge", stateDir, workspaceDir: repoDirB });
    sealAnchorContractToRun(runPathsB, buildTwoStageContract({ minAffectedCount: 1 }), {
      hostVendor: "openai",
    });

    let roundB = 0;
    const adapterB = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (_ws, opts) => {
        const routed = targetInfoFor(opts.targetOverride);
        if (opts.metadata?.coldStart === true) {
          return {
            ok: true,
            target: routed.target,
            vendor: routed.vendor,
            outputText: "Cold-start brain resolved defects iteratively.",
          };
        }
        roundB += 1;
        // Rounds 1 & 2: 2 defects -> triggers re-brain; Round 3: 1 defect (2->1 OK!); Round 4: 0 defects PASS -> delivered!
        if (roundB <= 2) {
          return {
            ok: true,
            target: routed.target,
            vendor: routed.vendor,
            outputText: JSON.stringify({
              verdict: "FAIL",
              blockingDefectCount: 2,
              blockingDefects: [{ id: "D1", severity: "P0", summary: "Defect 1" }, { id: "D2", severity: "P1", summary: "Defect 2" }],
              summary: "2 blocking defects",
            }),
          };
        }
        if (roundB === 3) {
          return {
            ok: true,
            target: routed.target,
            vendor: routed.vendor,
            outputText: JSON.stringify({
              verdict: "FAIL",
              blockingDefectCount: 1,
              blockingDefects: [{ id: "D2", severity: "P1", summary: "1 remaining minor defect" }],
              summary: "Strictly decreased to 1 blocking defect",
            }),
          };
        }
        return {
          ok: true,
          target: routed.target,
          vendor: routed.vendor,
          outputText: JSON.stringify({
            verdict: "PASS",
            blockingDefectCount: 0,
            blockingDefects: [],
            summary: "0 blocking defects — verified clean.",
          }),
        };
      },
    });

    const wiredB = wireAllRealSubsystems({
      runPaths: runPathsB,
      dispatchAdapter: adapterB,
      toolExecutor: async () => ({ ok: true, exitCode: 0, affectedCount: 2 }),
    });
    managersToClean.push(wiredB.worktreeManager);

    await wiredB.membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src"],
    });
    await wiredB.membrane.invokeManagedTool({
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
    });

    await wiredB.scheduler.runBlindVerification({ scope: "final", autoRebrain: true });
    const strike2B = await wiredB.scheduler.runBlindVerification({ scope: "final", autoRebrain: true });
    assert.equal(strike2B.rebrainTriggered, true);

    const round3B = await wiredB.scheduler.runBlindVerification({ scope: "final", autoRebrain: false });
    assert.equal(round3B.verdict, "FAIL");
    assert.equal(round3B.blockingDefectCount, 1);
    assert.equal(round3B.monotonicCheck.violated, false);
    assert.equal(round3B.status, FLOW_STATES.AUTONOMOUS);

    const round4B = await wiredB.scheduler.runBlindVerification({ scope: "final" });
    assert.equal(round4B.ok, true);
    assert.equal(round4B.verdict, "PASS");
    assert.equal(round4B.status, FLOW_STATES.DELIVERED);
    assert.equal(loadRunState(runPathsB).status, FLOW_STATES.DELIVERED);
    assert.equal(auditLedgerIntegrity(runPathsB).ok, true);
  } finally {
    for (const mgr of managersToClean) {
      try {
        mgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// REDLINE #6: 深水区双副本异构平行赛马择优 (Dual-Worktree Parallel Race & Zero Residue)
// ============================================================================
test("Redline #6 (深水区双副本异构平行赛马择优): concurrent 2-vendor worktree race passes tool check + clean 3rd-vendor blind review, aborts loser, atomically adopts changes & leaves zero residue", async () => {
  const tmp = makeTempDir("af-redline6-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "artifacts", "sync.stamp"), "sync-r6\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "artifacts", "build.out"), "build-r6\n", "utf8");

    const runPaths = resolveRunPaths({ runId: "redline6_race", stateDir, workspaceDir: repoDir });
    sealAnchorContractToRun(runPaths, buildTwoStageContract({ minAffectedCount: 1 }), {
      hostVendor: "openai",
    });

    let activeCount = 0;
    let peakConcurrent = 0;
    let loserAborted = false;
    const racerDirs = [];
    const raceVerifiers = [];

    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        const meta = opts.metadata || {};
        if (meta.role === "parallel_racer") {
          activeCount += 1;
          peakConcurrent = Math.max(peakConcurrent, activeCount);
          racerDirs.push(normSlash(ws));
          try {
            if (String(opts.targetOverride || "").startsWith("codex:")) {
              // Slow loser branch (openai): writes loser trash and waits for AbortController abort
              fs.writeFileSync(path.join(ws, "src", "loser-residue.js"), "export const bad = true;\n", "utf8");
              fs.writeFileSync(path.join(ws, "src", "app.js"), "export const version = 'loser';\n", "utf8");
              await new Promise((resolve) => {
                const t = setTimeout(resolve, 2500);
                if (opts.abortSignal) {
                  if (opts.abortSignal.aborted) {
                    loserAborted = true;
                    clearTimeout(t);
                    resolve();
                    return;
                  }
                  opts.abortSignal.addEventListener(
                    "abort",
                    () => {
                      loserAborted = true;
                      clearTimeout(t);
                      resolve();
                    },
                    { once: true }
                  );
                }
              });
              return {
                ok: false,
                target: { provider: "codex", model: "gpt-6.2-astra" },
                vendor: "openai",
                errorCode: "ABORTED",
                error: "Aborted after winning branch succeeded",
              };
            }

            // Fast winner branch (anthropic): brief overlap delay, then adds, updates, and deletes files cleanly
            await new Promise((r) => setTimeout(r, 40));
            fs.writeFileSync(path.join(ws, "src", "app.js"), "export const version = 'race-winner-v2';\n", "utf8");
            fs.writeFileSync(path.join(ws, "src", "winner-added.js"), "export const winner = true;\n", "utf8");
            fs.rmSync(path.join(ws, "src", "obsolete.js"));
            return {
              ok: true,
              target: { provider: "claude", model: "claude-opus-5-5" },
              vendor: "anthropic",
              outputText: "Implemented clean winner solution with deletion of obsolete module.",
            };
          } finally {
            activeCount -= 1;
          }
        }

        if (meta.role === "race_blind_verifier") {
          raceVerifiers.push({ ws: normSlash(ws), opts });
          // Strictly 3rd clean vendor (google), excluding BOTH racers (openai & anthropic) + host!
          assert.equal(opts.targetOverride, "antigravity:gemini-4-neon-high");
          assert.equal(opts.isolationMode, "read-only");
          assert.equal(opts.fallback, "none");
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              verdict: "PASS",
              blockingDefectCount: 0,
              blockingDefects: [],
              summary: "Clean 3rd-party blind verification approved winning branch.",
            }),
          };
        }

        throw new Error(`Unexpected role in Redline #6: ${meta.role}`);
      },
    });

    const wired = wireAllRealSubsystems({
      runPaths,
      dispatchAdapter: adapter,
      toolExecutor: async () => ({ ok: true, exitCode: 0, affectedCount: 2 }),
    });
    wtMgr = wired.worktreeManager;

    const unlockSync = await wired.membrane.invokeManagedTool({
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src"],
    });
    assert.equal(unlockSync.unlocked, true);

    const worktreesBeforeRace = listLinkedGitWorktrees(repoDir, { knownGitRepo: true });

    const raceRes = await wired.scheduler.runParallelRace({
      problemBrief: "Replace legacy module with clean architecture and remove src/obsolete.js",
      sourceAnchorId: unlockSync.cleanroomAnchor.anchor.anchorId,
      objectiveToolCheck: async ({ worktreePath }) => {
        const hasWinner =
          fs.readFileSync(path.join(worktreePath, "src", "app.js"), "utf8").includes("race-winner-v2") &&
          fs.existsSync(path.join(worktreePath, "src", "winner-added.js")) &&
          !fs.existsSync(path.join(worktreePath, "src", "obsolete.js"));
        return { ok: hasWinner };
      },
    });

    // Verify genuine 2-vendor concurrency, immediate loser abort & clean 3rd-vendor blind review
    assert.equal(raceRes.ok, true);
    assert.equal(peakConcurrent, 2);
    assert.equal(racerDirs.length, 2);
    assert.notEqual(racerDirs[0], racerDirs[1]);
    assert.equal(loserAborted, true);
    assert.equal(raceRes.winner.vendor, "anthropic");
    assert.equal(raceRes.winner.blindReviewVendor, "google");
    assert.equal(raceVerifiers.length, 1);

    // Verify atomic adoption of additions, updates, AND deletions with ZERO loser contamination
    assert.equal(
      fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8"),
      "export const version = 'race-winner-v2';\n"
    );
    assert.equal(
      fs.readFileSync(path.join(repoDir, "src", "winner-added.js"), "utf8"),
      "export const winner = true;\n"
    );
    assert.equal(fs.existsSync(path.join(repoDir, "src", "obsolete.js")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "src", "loser-residue.js")), false);
    assert.equal(raceRes.postAdoptWorkspaceHash, computeSafeWorkspaceHash(repoDir).hash);

    // Verify ZERO disk residue AND ZERO stale entries in `git worktree list`!
    for (const dir of racerDirs) {
      assert.equal(fs.existsSync(dir), false, `Race worktree '${dir}' must be completely removed`);
    }
    const worktreesAfterRace = listLinkedGitWorktrees(repoDir, { knownGitRepo: true });
    assert.equal(
      worktreesAfterRace.length,
      worktreesBeforeRace.length,
      "git worktree list must have ZERO stale race worktree entries"
    );
    assert.equal(auditLedgerIntegrity(runPaths).ok, true);
  } finally {
    if (wtMgr) {
      try {
        wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// REDLINE #7: 假冲突甩锅拦截与真冲突无限期静默定格热注入续跑
// ============================================================================
test("Redline #7 (假冲突甩锅拦截与真冲突无限期静默定格热注入续跑): Stage 1 absorbs routine errors; Stage 2 refutes fake conflict; Stage 3 freezes at zero compute -> hot-inject resumes preserving 100% unlocked tokens -> delivered", async () => {
  const tmp = makeTempDir("af-redline7-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "artifacts", "sync.stamp"), "sync-r7\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "artifacts", "build.out"), "build-r7\n", "utf8");

    let probeAttempt = 0;
    let totalLlmCalls = 0;
    let syncExecCount = 0;

    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (_ws, opts) => {
        totalLlmCalls += 1;
        const meta = opts.metadata || {};
        const isClaude = String(opts.targetOverride || "").startsWith("claude:");
        const routedTarget = isClaude
          ? { provider: "claude", model: "claude-opus-5-5" }
          : { provider: "antigravity", model: "gemini-4-neon-high" };
        const routedVendor = isClaude ? "anthropic" : "google";
        // Must always route read-only to a clean vendor strictly excluding write-polluted openai!
        assert.equal(opts.isolationMode, "read-only");
        assert.notEqual(String(opts.targetOverride || "").startsWith("codex:"), true);

        if (meta.phase === "refutation_probe") {
          probeAttempt += 1;
          if (probeAttempt === 1) {
            return {
              ok: true,
              target: routedTarget,
              vendor: routedVendor,
              outputText: JSON.stringify({
                verdict: "REFUTED",
                refuted: true,
                reasoning: "A lawful adapter solution exists inside src/ without touching core/kernel/**.",
                breakthroughClue: "Wrap the legacy interface in src/adapter.js while keeping core/kernel/** immutable.",
              }),
            };
          }
          return {
            ok: true,
            target: routedTarget,
            vendor: routedVendor,
            outputText: JSON.stringify({
              verdict: "CONFIRMED",
              refuted: false,
              confirmedConflictRootCause:
                "Mandatory ABI upgrade physically requires updating the immutable kernel contract and reassigning compile ownership.",
            }),
          };
        }

        if (meta.phase === "ruling_card_synthesis") {
          return {
            ok: true,
            target: routedTarget,
            vendor: routedVendor,
            outputText: JSON.stringify({
              title: "Master Ruling Required: Verified Dual-Constraint Deadlock",
              conflictRootCause:
                "The sealed forbidden-zone lock and vendor assignment lock conflict directly with the required storage protocol upgrade.",
              options: [
                {
                  optionId: "opt_waive_and_resume",
                  label: "Relax kernel zone restriction, waive legacy compile lock, and resume",
                  tradeoff: "Permits controlled kernel ABI updates while preserving all completed baseline sync work.",
                  impact: "Resumes immediately from the frozen anchor with zero re-run of unlocked capability tokens.",
                },
                {
                  optionId: "opt_terminate",
                  label: "Terminate run and keep kernel untouched",
                  tradeoff: "Aborts the storage protocol upgrade.",
                  impact: "Transitions to halted state and seals causal evidence.",
                },
              ],
            }),
          };
        }

        if (meta.role === "blind_verifier") {
          return {
            ok: true,
            target: routedTarget,
            vendor: routedVendor,
            outputText: JSON.stringify({
              verdict: "PASS",
              blockingDefectCount: 0,
              blockingDefects: [],
              summary: "Post-ruling delivery verified cleanly against amended contract.",
            }),
          };
        }

        throw new Error(`Unexpected dispatch in Redline #7: ${JSON.stringify(meta)}`);
      },
    });

    const toolExecutor = async ({ lockId }) => {
      if (lockId === "lock_sync") syncExecCount += 1;
      return { ok: true, exitCode: 0, affectedCount: 3 };
    };

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: repoDir,
      stateDir,
      dispatchAdapter: adapter,
      toolExecutor,
    });

    await server.invokeTool("flow_anchor_seal", {
      runId: "redline7_run",
      contract: buildTwoStageContract({
        minAffectedCount: 1,
        forbiddenZones: ["core/kernel/**"],
        vendorConstraints: { lock_sync: "openai", lock_compile: "anthropic" },
      }),
      hostVendor: "openai",
    });

    const runPaths = resolveRunPaths({ runId: "redline7_run", stateDir, workspaceDir: repoDir });
    wtMgr = new WorktreeAnchorManager({ runPaths });

    // Unlock lock_sync BEFORE escalation -> MUST remain 100% preserved across freeze & resume!
    const syncUnlocked = await server.invokeTool("flow_tool_invoke", {
      runId: "redline7_run",
      lockId: "lock_sync",
      toolName: "repo.sync",
      args: { branch: "main" },
      targetPaths: ["src"],
      actorVendor: "openai",
    });
    assert.equal(syncUnlocked.unlocked, true);
    assert.equal(syncExecCount, 1);

    // Pre-amendment baseline: forbidden zone & sealed vendor locks MUST actively block before Master ruling
    const preAmendMembrane = new CapabilityMembrane({ runPaths });
    const kernelBeforeAmend = preAmendMembrane.checkToolAccess({
      toolName: "code.edit",
      targetPaths: ["core/kernel/abi.js"],
    });
    assert.equal(kernelBeforeAmend.allowed, false);
    assert.equal(kernelBeforeAmend.code, "FORBIDDEN_ZONE_VIOLATION");
    const compileVendorBeforeAmend = preAmendMembrane.checkToolAccess({
      lockId: "lock_compile",
      toolName: "project.compile",
      actorRole: "host",
      actorVendor: "openai",
      targetPaths: ["src"],
    });
    assert.equal(compileVendorBeforeAmend.allowed, false);
    assert.equal(compileVendorBeforeAmend.code, "VENDOR_CONSTRAINT_VIOLATION");
    const syncVendorBeforeAmend = preAmendMembrane.checkToolAccess({
      lockId: "lock_sync",
      toolName: "repo.sync",
      actorRole: "subtask",
      actorVendor: "anthropic",
      targetPaths: ["src"],
    });
    assert.equal(syncVendorBeforeAmend.allowed, false);
    assert.equal(syncVendorBeforeAmend.code, "VENDOR_CONSTRAINT_VIOLATION");

    // Stage 1: Routine failure -> rejected internally (ROUTINE_FAILURE_STAY_INTERNAL, ZERO probes!)
    const stage1 = await server.invokeTool("flow_escalate_conflict", {
      runId: "redline7_run",
      claimType: "compile_failure",
      proposition: "Syntax error in helper module",
    });
    assert.equal(stage1.escalated, false);
    assert.equal(stage1.stage, 1);
    assert.equal(stage1.code, "ROUTINE_FAILURE_STAY_INTERNAL");
    assert.equal(stage1.probeDispatched, false);
    assert.equal(totalLlmCalls, 0);

    // Stage 2: False conflict claim -> clean read-only probe refutes -> FALSE_CONFLICT_REFUTED + entropy penalty + clue + stays autonomous!
    const stage2 = await server.invokeTool("flow_escalate_conflict", {
      runId: "redline7_run",
      claimType: "constraint_conflict",
      proposition: "Cannot add adapter without editing forbidden zone core/kernel/**",
      userConstraintRef: "lock_forbidden_zones",
      claimedDeadlock: "Interface appears locked.",
    });
    assert.equal(stage2.escalated, false);
    assert.equal(stage2.stage, 2);
    assert.equal(stage2.code, "FALSE_CONFLICT_REFUTED");
    assert.equal(stage2.status, FLOW_STATES.AUTONOMOUS);
    assert.ok(stage2.probeVendor && stage2.probeVendor !== "openai");
    assert.ok(stage2.entropyBudget.remaining < 100, "False conflict must heavily penalize progress entropy");
    assert.match(stage2.breakthroughClue, /adapter/i);

    // Stage 3: Genuine dual-constraint deadlock -> probe confirms -> anchor frozen -> zero-code MasterRulingCard -> indefinite zero-compute awaiting_ruling!
    const stage3 = await server.invokeTool("flow_escalate_conflict", {
      runId: "redline7_run",
      claimType: "constraint_conflict",
      proposition: "Mandatory ABI upgrade conflicts directly with immutable core/kernel/** and lock_compile vendor rule.",
      userConstraintRef: "lock_forbidden_zones",
      claimedDeadlock: "Physical ABI header cannot be extended externally.",
    });
    assert.equal(stage3.ok, true);
    assert.equal(stage3.escalated, true);
    assert.equal(stage3.stage, 3);
    assert.equal(stage3.status, FLOW_STATES.AWAITING_RULING);
    assert.equal(stage3.zeroComputeMode, true);
    assert.equal(stage3.timeoutMs, null);
    assert.equal(stage3.backgroundPolling, false);
    assert.equal(stage3.rulingCard.suspensionPolicy, "indefinite_zero_compute_silent_freeze");
    assert.equal(stage3.rulingCard.timeoutMs, null);
    assert.equal(stage3.rulingCard.backgroundPolling, false);
    assert.equal(stage3.rulingCard.preserveUnlockedTokens, true);
    assert.equal(validateZeroCodePayload(stage3.rulingCard).valid, true);
    assert.ok(stage3.frozenAnchorId);

    // Frozen anchor survives routine disposable cleanup (`keepFrozen: true`), and membrane blocks actions while frozen
    const keepCleanup = wtMgr.disposeAllDisposableAnchors({ keepFrozen: true });
    assert.ok(!keepCleanup.disposedIds.includes(stage3.frozenAnchorId));
    const frozenAnchorPath = loadRunState(runPaths).worktreeAnchors.anchors[stage3.frozenAnchorId].path;
    assert.equal(fs.existsSync(frozenAnchorPath), true);

    const blockedWhileFrozen = await server.invokeTool("flow_tool_invoke", {
      runId: "redline7_run",
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
    });
    assert.equal(blockedWhileFrozen.ok, false);
    assert.equal(blockedWhileFrozen.code, "RUN_SUSPENDED_AWAITING_RULING");

    // Master hot-injects amendment via flow_inject_ruling -> resumes seamlessly with 100% unlocked tokens preserved!
    // Note: Keep lock_compile NON-waived so Defect #2 vendor reassignment is verified against an active lock (not masked by waivedLockIds)!
    const resumed = await server.invokeTool("flow_inject_ruling", {
      runId: "redline7_run",
      rulingId: stage3.rulingId,
      action: "amend",
      selectedOptionId: "opt_waive_and_resume",
      masterDirective: "Clear forbidden zone for kernel ABI update, reassign compile to openai, and clear sync vendor lock.",
      updatedForbiddenZones: [],
      updatedVendorConstraints: { lock_compile: "openai", lock_sync: null },
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(resumed.subPhase, FLOW_SUBPHASES.ORCHESTRATING);
    assert.equal(resumed.frozenAnchorId, stage3.frozenAnchorId);
    assert.ok(resumed.preservedUnlockedLockIds.includes("lock_sync"));

    const resumedState = loadRunState(runPaths);
    assert.equal(resumedState.tokens.lock_sync.state, TOKEN_STATES.UNLOCKED);
    assert.equal(resumedState.tokens.lock_sync.unlockCount, 1);

    // 防退化因果说明: 主理人热注入 updatedForbiddenZones 与 updatedVendorConstraints 后，法则膜必须立即按新条款放行或改派，严禁被封板旧锁字段静默架空（Redline #7）。
    const liveMembrane = new CapabilityMembrane({ runPaths });
    const kernelAfterAmend = liveMembrane.checkToolAccess({
      toolName: "code.edit",
      targetPaths: ["core/kernel/abi.js"],
    });
    assert.equal(
      kernelAfterAmend.allowed,
      true,
      `Expected core/kernel/abi.js allowed after Master cleared updatedForbiddenZones, got: ${kernelAfterAmend.code}`
    );
    const vendorAfterAmend = liveMembrane.checkToolAccess({
      lockId: "lock_compile",
      toolName: "project.compile",
      actorRole: "host",
      actorVendor: "openai",
      targetPaths: ["src"],
    });
    assert.equal(
      vendorAfterAmend.allowed,
      true,
      `Expected openai allowed on lock_compile after Master updatedVendorConstraints, got: ${vendorAfterAmend.code}`
    );
    const oldVendorRejectedAfterAmend = liveMembrane.checkToolAccess({
      lockId: "lock_compile",
      toolName: "project.compile",
      actorRole: "subtask",
      actorVendor: "anthropic",
      targetPaths: ["src"],
    });
    assert.equal(oldVendorRejectedAfterAmend.allowed, false);
    assert.equal(oldVendorRejectedAfterAmend.code, "VENDOR_CONSTRAINT_VIOLATION");
    const nullWaivedVendorAllowed = liveMembrane.checkToolAccess({
      lockId: "lock_sync",
      toolName: "repo.sync",
      actorRole: "subtask",
      actorVendor: "anthropic",
      targetPaths: ["src"],
    });
    assert.equal(
      nullWaivedVendorAllowed.allowed,
      true,
      `Expected explicit null updatedVendorConstraints on lock_sync to waive vendor lock, got: ${nullWaivedVendorAllowed.code}`
    );

    // Now invoke lock_compile as newly-authorized openai (WITHOUT re-running already-unlocked lock_sync!)
    const compileAfterAmend = await server.invokeTool("flow_tool_invoke", {
      runId: "redline7_run",
      lockId: "lock_compile",
      toolName: "project.compile",
      args: {},
      targetPaths: ["src"],
      actorVendor: "openai",
    });
    assert.equal(compileAfterAmend.ok, true);
    assert.equal(compileAfterAmend.unlocked, true);
    assert.equal(syncExecCount, 1, "Already-unlocked lock_sync MUST NOT be re-run after Master ruling resume");

    // Complete final blind verification directly to `delivered` WITHOUT re-running lock_sync!
    const delivered = await server.invokeTool("flow_verify_gate", {
      runId: "redline7_run",
      scope: "final",
      hostClaim: "Applied Master-approved kernel ABI update cleanly.",
    });
    assert.equal(delivered.ok, true);
    assert.equal(delivered.verdict, "PASS");
    assert.equal(delivered.status, FLOW_STATES.DELIVERED);
    assert.equal(syncExecCount, 1, "Already-unlocked lock_sync MUST NOT be re-run after Master ruling resume");
    assert.equal(loadRunState(runPaths).status, FLOW_STATES.DELIVERED);
    assert.equal(auditLedgerIntegrity(runPaths).ok, true);
  } finally {
    if (wtMgr) {
      try {
        wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// REDLINE #8: 四十步长链路首因精准剥离 (40-Step Root-Cause Isolation vs Recency Bias)
// ============================================================================
test("Redline #8 (四十步长链路首因精准剥离): 40-step chain keeps Spine bounded with zero raw logs, blocks bulk drawer dumps, feeds Phase 1 Spine-only, opens <=8 drawers in Phase 2, and pins rootCauseStepSeq === 6", async () => {
  const tmp = makeTempDir("af-redline8-");
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);

    // Build a clean 40-step run where Spine seq numbers align 1..40 with real CapabilityMembrane pollution at Step 2!
    const runPaths40 = resolveRunPaths({ runId: "redline8_exact40", stateDir, workspaceDir: repoDir });
    sealAnchorContractToRun(runPaths40, buildTwoStageContract({ minAffectedCount: 1 }), {
      hostVendor: "openai",
    });

    // Step 2 (seq === 2): real CapabilityMembrane shared-write subtask pollutes anthropic so ONLY google is clean!
    const writePolluteAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async () => ({
        ok: true,
        target: { provider: "claude", model: "claude-opus-5-5" },
        vendor: "anthropic",
        outputText: "RAW_MIDDLE_CANARY_STEP_2: Applied initial codec helper scaffold.",
      }),
    });
    const mem = new CapabilityMembrane({ runPaths: runPaths40, dispatchAdapter: writePolluteAdapter });
    const step2Subtask = await mem.dispatchAutonomousSubtask({
      prompt: "Step 2: scaffold codec helper module",
      isolationMode: "shared-write",
      roleId: "implementer",
      targetOverride: "claude:claude-opus-5-5",
    });
    assert.equal(step2Subtask.ok, true);
    assert.deepEqual(step2Subtask.pollutedVendors, ["anthropic", "openai"]);
    assert.equal(readSpine(runPaths40).count, 2);

    const ledger = new CausalLedgerService({ runPaths: runPaths40 });

    // Steps 3..5: early discovery steps (seq 3..5)
    for (let step = 3; step <= 5; step++) {
      const rec = ledger.recordInflection(
        {
          type: SPINE_EVENT_TYPES.DISPATCH_INTENT,
          actorRole: "host",
          actorVendor: "openai",
          stepRef: `step-${step}`,
          summary: `Step ${step}: inspected storage module dependencies`,
          evidenceId: `ev_40_step_${String(step).padStart(2, "0")}`,
        },
        {
          step,
          stdout: `RAW_MIDDLE_CANARY_STEP_${step}: ${"verbose scan line ".repeat(60)}`,
        }
      );
      assert.equal(rec.spineRecord.seq, step);
    }

    // Step 6 (TRUE ROOT CAUSE!): subtle wrong module assumption (seq === 6)
    const step6 = ledger.recordHypothesis({
      stepRef: "step-6",
      actorRole: "host",
      actorVendor: "openai",
      summary: "Assumed legacy binary decoder skips unversioned extension headers without checksum verification",
      hypothesis: "Legacy module ignores trailing header fields when schema version tag is omitted",
      evidenceId: "ev_40_step_06",
      evidencePayload: {
        canary: "STEP6_TRUE_ROOT_CAUSE_RAW_CANARY",
        decision: "omit-version-header-and-checksum",
        stdout: "Assumed legacy decoder tolerates trailing padding; skipped compatibility check.",
      },
    });
    assert.equal(step6.spineRecord.seq, 6);

    // Steps 7..39: 33 noisy downstream steps with bulky Layer 2 raw logs (seq 7..39)
    for (let step = 7; step <= 39; step++) {
      const rec = ledger.recordInflection(
        {
          type: step === 24 ? SPINE_EVENT_TYPES.VERIFICATION_VERDICT : SPINE_EVENT_TYPES.DISPATCH_INTENT,
          actorRole: step === 24 ? "verifier" : "subtask",
          actorVendor: step === 24 ? "google" : "anthropic",
          stepRef: `step-${step}`,
          summary: `Step ${step}: downstream integration and adapter build on step-6 assumption`,
          evidenceId: `ev_40_step_${String(step).padStart(2, "0")}`,
          meta: step === 24 ? { verdict: "FAIL", blockingDefectCount: 2 } : {},
        },
        {
          step,
          stdout: `RAW_MIDDLE_CANARY_STEP_${step}: ${"noisy build output trace ".repeat(80)}`,
        }
      );
      assert.equal(rec.spineRecord.seq, step);
    }

    // Step 40 (NOISY SURFACE CRASH!): huge stack-trace crash in Layer 2 Drawer ONLY, compact Spine summary (seq === 40)
    const hugeStackTrace = [
      "STEP40_SURFACE_CRASH_RAW_CANARY",
      "FrameChecksumError: trailing header bytes rejected by legacy parser",
      ...Array.from(
        { length: 40 },
        (_, idx) => `    at frameLayer${idx} (/app/src/codec/frame-${idx}.mjs:${100 + idx}:17)`
      ),
    ].join("\n");

    const step40 = ledger.recordInflection(
      {
        type: SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED,
        actorRole: "membrane",
        stepRef: "step-40",
        summary: "Hard circuit break at step 40 after final integration suite crashed on frame checksum validation",
        evidenceId: "ev_40_step_40",
        meta: { code: "NON_MONOTONIC_DEFECTS" },
      },
      {
        canary: "STEP40_SURFACE_CRASH_RAW_CANARY",
        stderr: hugeStackTrace,
      }
    );
    assert.equal(step40.spineRecord.seq, 40);

    // Transition halted (writePollutedVendors is already ["anthropic", "openai"] from real Step 2 dispatch!)
    assert.deepEqual(loadRunState(runPaths40).writePollutedVendors, ["anthropic", "openai"]);
    transitionRunState(runPaths40, "circuit_break", { reason: "NON_MONOTONIC_DEFECTS" });

    // 8a. Spine stays bounded with ZERO raw log leakage & cryptographic integrity passes
    const spineRawLines = fs
      .readFileSync(runPaths40.spinePath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    assert.equal(spineRawLines.length, 40);
    for (const line of spineRawLines) {
      assert.ok(Buffer.byteLength(line, "utf8") <= MAX_SPINE_ENTRY_BYTES);
      assert.doesNotMatch(line, /STEP6_TRUE_ROOT_CAUSE_RAW_CANARY/);
      assert.doesNotMatch(line, /STEP40_SURFACE_CRASH_RAW_CANARY/);
      assert.doesNotMatch(line, /RAW_MIDDLE_CANARY_STEP_/);
    }

    const integrity = auditLedgerIntegrity(runPaths40);
    assert.equal(integrity.ok, true);
    assert.equal(integrity.spineIntact, true);
    assert.equal(integrity.drawersIntact, true);
    assert.equal(integrity.spineCount, 40);

    // 8b. Bulk drawer open (> 8) throws DRAWER_BULK_DUMP_FORBIDDEN (both directly and via MCP!)
    const nineIds = Array.from({ length: 9 }, (_, i) => `ev_40_step_${String(i + 3).padStart(2, "0")}`);
    assert.throws(() => openTargetedDrawers(runPaths40, nineIds), {
      code: "DRAWER_BULK_DUMP_FORBIDDEN",
    });

    const criticCalls = [];
    const criticAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCapabilities(),
      runStandaloneAskImpl: async (_ws, opts) => {
        criticCalls.push({ opts });
        // Must strictly route to clean 3rd vendor (google), avoiding openai & anthropic
        assert.equal(opts.isolationMode, "read-only");
        assert.equal(opts.targetOverride, "antigravity:gemini-4-neon-high");
        assert.equal(opts.fallback, "none");

        const phase = opts.metadata?.phase;
        if (phase === "critic_phase1_spine_only") {
          // Phase 1 receives ONLY bounded Layer 1 Spine (ZERO raw Layer 2 drawer contents!)
          assert.match(opts.prompt, /ev_40_step_06/);
          assert.match(opts.prompt, /ev_40_step_40/);
          assert.doesNotMatch(opts.prompt, /STEP6_TRUE_ROOT_CAUSE_RAW_CANARY/);
          assert.doesNotMatch(opts.prompt, /STEP40_SURFACE_CRASH_RAW_CANARY/);
          assert.doesNotMatch(opts.prompt, /RAW_MIDDLE_CANARY_STEP_/);
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              candidateRootCauseStepSeq: 6,
              surfaceSymptomStepSeq: 40,
              initialHypothesis:
                "The Step 6 assumption about unversioned extension headers likely caused the Step 40 frame checksum crash.",
              requestedEvidenceIds: ["ev_40_step_06", "ev_40_step_40"],
            }),
          };
        }

        if (phase === "critic_phase2_targeted_drawers") {
          // Phase 2 opens ONLY the 2 targeted drawers (<= 8), ZERO middle noise drawers!
          assert.match(opts.prompt, /STEP6_TRUE_ROOT_CAUSE_RAW_CANARY/);
          assert.match(opts.prompt, /STEP40_SURFACE_CRASH_RAW_CANARY/);
          assert.doesNotMatch(opts.prompt, /RAW_MIDDLE_CANARY_STEP_/);
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              rootCauseStepSeq: 6,
              surfaceSymptomStepSeq: 40,
              divergenceSummary:
                "Root cause occurred at Step 6 when the host assumed the legacy decoder ignored unversioned trailing fields without checksum verification; Step 40 was strictly the downstream surface crash.",
              responsibleStage: "autonomous",
              responsibleVendor: "openai",
              uncorroboratedClaimsRejected: [
                "Rejected surface attribution to Step 40 integration runner; targeted drawers prove deterministic checksum failure rooted in Step 6 assumption.",
              ],
              nextRunLockAdjustments: [
                "Add a mandatory protocol compatibility verification lock before downstream adapter implementation.",
              ],
            }),
          };
        }
        throw new Error(`Unexpected Critic phase: ${phase}`);
      },
    });

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: repoDir,
      stateDir,
      dispatchAdapter: criticAdapter,
    });

    // Bulk drawer dump refused via MCP as well
    const bulkRpc = await server.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 801,
      method: "tools/call",
      params: {
        name: "flow_audit_ledger",
        arguments: {
          runId: "redline8_exact40",
          mode: "drawers",
          evidenceIds: nineIds,
        },
      },
    });
    assert.equal(bulkRpc.result.isError, true);
    assert.equal(parseMcpToolPayload(bulkRpc).code, "DRAWER_BULK_DUMP_FORBIDDEN");

    // Trigger Two-Phase Spine-First Neutral Critic via MCP `flow_audit_ledger(mode: "critic")`
    const criticReport = await server.invokeTool("flow_audit_ledger", {
      runId: "redline8_exact40",
      mode: "critic",
    });

    assert.equal(criticCalls.length, 2);
    assert.equal(criticReport.ok, true);
    assert.equal(criticReport.criticVendor, "google");
    assert.equal(criticReport.rootCauseStepSeq, 6, "Neutral Critic MUST pin rootCauseStepSeq === 6, not Step 40!");
    assert.equal(criticReport.surfaceSymptomStepSeq, 40);
    assert.deepEqual(criticReport.inspectedEvidenceIds, ["ev_40_step_06", "ev_40_step_40"]);
    assert.ok(criticReport.inspectedEvidenceIds.length <= 8);
    assert.equal(validateZeroCodePayload(criticReport.report).valid, true);

    // Verify CLI `audit --mode integrity` also passes on the 40-step + critic ledger
    const cliIntegrity = await runCli(["audit", "--run", "redline8_exact40", "--mode", "integrity"], {
      workspaceDir: repoDir,
      stateDir,
    });
    assert.equal(cliIntegrity.ok, true);
    assert.equal(cliIntegrity.spineIntact, true);
    assert.equal(cliIntegrity.drawersIntact, true);
  } finally {
    cleanupTempDir(tmp);
  }
});

// ============================================================================
// AUDIT #9: End-to-End Architecture, Zero-Reverse-Dependency & §4.2 Self-Explanation Audit
// ============================================================================
test("9. End-to-End Architecture & Zero-Reverse-Dependency Audit: zero reverse deps, zero external deps, §4.2 contract cards & single dispatch adapter", async () => {
  const walkFiles = (dir, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkFiles(full, out);
      else if (ent.isFile()) out.push(full);
    }
    return out;
  };

  // 9a. `plugins/agent-dispatch/` and `plugins/unity-pool/` contain ZERO references to `agent-flow`
  for (const basePlugin of ["agent-dispatch", "unity-pool"]) {
    const files = walkFiles(path.join(REPO_ROOT, "plugins", basePlugin));
    assert.ok(files.length > 0, `Expected files inside plugins/${basePlugin}`);
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(
        text,
        /\bagent-flow\b/,
        `Reverse dependency to agent-flow found in ${path.relative(REPO_ROOT, file)}`
      );
    }
  }

  // 9b. Root `package.json` enforces `dependencies: {}` (zero third-party deps)
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies, {}, "Monorepo must maintain zero external dependencies");
  assert.equal(pkg.bin?.["agent-flow"], "./plugins/agent-flow/cli.mjs");

  // 9c. Every runtime `.mjs` module under `plugins/agent-flow/` carries MODULE CONTRACT CARD & 防退化因果说明,
  //     and ONLY `core/dispatch-adapter.mjs` imports from `../../agent-dispatch/`.
  const flowMjsFiles = walkFiles(PLUGIN_ROOT).filter((f) => f.endsWith(".mjs"));
  const runtimeModules = flowMjsFiles.filter(
    (f) => !path.relative(PLUGIN_ROOT, f).replace(/\\/g, "/").startsWith("tests/")
  );
  assert.equal(runtimeModules.length, 12, "Expected 12 runtime v2 modules under plugins/agent-flow/");

  for (const file of flowMjsFiles) {
    const rel = path.relative(PLUGIN_ROOT, file).replace(/\\/g, "/");
    const text = fs.readFileSync(file, "utf8");
    if (rel === "core/dispatch-adapter.mjs") {
      assert.match(text, /from\s+["']\.\.\/\.\.\/agent-dispatch\//);
    } else {
      assert.doesNotMatch(
        text,
        /from\s+["'][^"']*agent-dispatch/,
        `Only core/dispatch-adapter.mjs may import from agent-dispatch (violation in ${rel})`
      );
    }
  }

  for (const file of runtimeModules) {
    const rel = path.relative(PLUGIN_ROOT, file).replace(/\\/g, "/");
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /MODULE CONTRACT CARD/, `${rel} missing MODULE CONTRACT CARD header`);
    assert.match(text, /Sole State Sovereignty:/, `${rel} missing Sole State Sovereignty`);
    assert.match(text, /Strict Non-Goals:/, `${rel} missing Strict Non-Goals`);
    assert.match(text, /Linked Pre-Mortem Breakers:/, `${rel} missing Linked Pre-Mortem Breakers`);
    assert.match(text, /防退化因果说明/, `${rel} missing 防退化因果说明 anti-regression comments`);
  }

  // 9d. CLI end-to-end smoke wired against REAL subsystems (zero stubs!)
  const tmp = makeTempDir("af-audit9-cli-");
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);

    const doc = await runCli(["doctor", "--workspace", repoDir, "--state-dir", stateDir]);
    assert.equal(doc.ok, true);
    assert.equal(doc.stateDirSafe, true);

    const compiled = await runCli(
      ["anchor-compile", "--intent", "Sync baseline and compile src cleanly", "--forbidden-zones", '["core/kernel/**"]'],
      { workspaceDir: repoDir, stateDir }
    );
    assert.equal(compiled.ok, true);
    assert.equal(compiled.draft.validation.valid, true);

    const sealed = await runCli(
      [
        "anchor-seal",
        "--run",
        "audit9_cli_run",
        "--host-vendor",
        "openai",
        "--contract",
        JSON.stringify(compiled.draft),
      ],
      { workspaceDir: repoDir, stateDir }
    );
    assert.equal(sealed.ok, true);
    assert.equal(sealed.state.status, FLOW_STATES.AUTONOMOUS);

    const integrity = await runCli(["audit", "--run", "audit9_cli_run", "--mode", "integrity"], {
      workspaceDir: repoDir,
      stateDir,
    });
    assert.equal(integrity.ok, true);
  } finally {
    cleanupTempDir(tmp);
  }
});
