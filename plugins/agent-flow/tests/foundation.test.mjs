/**
 * Wave 1 Foundation Test Suite for Agent Flow v2.
 *
 * Verifies:
 *   1. External state directory resolution & fail-closed repo/worktree isolation (core/paths.mjs)
 *   2. Global 5-state lifecycle state machine, transition table & token ledger (core/state-machine.mjs)
 *   3. Immutable Two-Layer Causal Evidence Ledger integrity & bounded drawer retrieval (core/ledger-store.mjs)
 *   4. Cross-base adapter, polluted-vendor exclusion & receipt bridge (core/dispatch-adapter.mjs)
 *   5. Clean-room v2 guardrails, zero reverse deps, §4.2 Self-Explanation Contract & v2 shells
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
  computeArtifactFingerprints,
  computeRepoKey,
  computeSafeWorkspaceHash,
  countDistinctAvailableVendors,
  createDispatchAdapter,
  detectActiveHostVendor,
  execGitSync,
  findReceiptAcrossStores,
  normSlash,
  normalizeVendor,
  resolveCleanVendorCandidates,
  resolveTargetVendor,
  selectCleanHeterogeneousTarget,
  selectDistinctHeterogeneousPair,
  sha256Digest,
} from "../core/dispatch-adapter.mjs";
import {
  assertSafeId,
  assertStateDirOutsideWorkspace,
  peekSealedRunWorkspaceDir,
  resolveBlueprintStorePaths,
  resolveRunPaths,
  resolveStateBaseDir,
} from "../core/paths.mjs";
import * as blueprintRegistry from "../membrane/blueprint-registry.mjs";
import {
  FLOW_STATES,
  FLOW_SUBPHASES,
  LOCK_KINDS,
  TOKEN_STATES,
  checkStrictMonotonicDecrease,
  deductEntropyBudget,
  initializeRunState,
  injectMasterRulingAmendment,
  loadRunState,
  mutateRunState,
  recordOutOfMembraneRedFlag,
  recordVerificationOutcome,
  recordWritePollutedVendor,
  registerWorktreeAnchor,
  revokeCapabilityToken,
  sealAnchorContract,
  suspendForMasterRuling,
  transitionRunState,
  unlockCapabilityToken,
  updateWorktreeAnchorStatus,
} from "../core/state-machine.mjs";
import {
  SPINE_EVENT_TYPES,
  SPINE_GENESIS_HASH,
  appendSpineEvent,
  auditLedgerIntegrity,
  openTargetedDrawers,
  readEvidenceDrawer,
  readSpine,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";
import { runCli } from "../cli.mjs";
import { AgentFlowMcpServer, SERVER_INFO, TOOL_DEFINITIONS } from "../mcp-server.mjs";
import * as anchorCompilerStub from "../membrane/anchor-compiler.mjs";
import { CapabilityMembrane } from "../membrane/capability-membrane.mjs";
import { WorktreeAnchorManager } from "../worktree/anchor-manager.mjs";
import { HeterogeneousScheduler } from "../scheduler/heterogeneous-scheduler.mjs";
import { CausalLedgerService } from "../governance/causal-ledger.mjs";
import { RulingCriticHub, validateZeroCodePayload } from "../governance/ruling-critic-hub.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..");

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

function sampleContract() {
  return {
    intentSummary: "Implement capability membrane refactor safely",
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
          forbiddenArgs: ["--dry-run"],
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
        semanticAssertion: {
          minTargetScope: ["src"],
          forbiddenArgs: ["--skip-build"],
          artifactPaths: ["artifacts/build.out"],
        },
      },
      {
        lockId: "lock_no_kernel_touch",
        kind: LOCK_KINDS.FORBIDDEN_ZONE,
        label: "Keep kernel directory immutable",
        forbiddenGlobs: ["core/kernel/**"],
      },
    ],
  };
}

function mockThreeVendorCapabilities({ cooldowns = {} } = {}) {
  return {
    ok: true,
    drivers: [
      { id: "claude-cli", available: true, supportsProviders: ["claude"] },
      { id: "codex-cli", available: true, supportsProviders: ["codex"] },
      { id: "agy-cli", available: true, supportsProviders: ["antigravity"] },
    ],
    roles: [
      {
        id: "reviewer",
        resolved: {
          target: { provider: "claude", model: "claude-opus-5-5" },
          fallbackTargets: [
            { provider: "codex", model: "gpt-6.2-astra" },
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
    ],
    tierDefaults: {
      fast: { provider: "antigravity", model: "gemini-4-neon-high" },
    },
    activeCooldowns: cooldowns,
  };
}

test("1. core/paths.mjs resolves state dir precedence and fails closed inside repo & linked Git worktrees", () => {
  const tmp = makeTempDir("af-v2-paths-");
  try {
    const fakeHome = path.join(tmp, "home");
    const customState = path.join(tmp, "explicit-state");
    const envState = path.join(tmp, "env-state");
    const envHome = path.join(tmp, "env-home");

    // Precedence: explicit > AGENT_FLOW_STATE_DIR > AGENT_FLOW_HOME/state > OS local app data
    assert.equal(
      resolveStateBaseDir({
        stateDir: customState,
        homeDir: fakeHome,
        env: { AGENT_FLOW_STATE_DIR: envState, AGENT_FLOW_HOME: envHome },
      }),
      path.resolve(customState)
    );
    assert.equal(
      resolveStateBaseDir({
        homeDir: fakeHome,
        env: { AGENT_FLOW_STATE_DIR: envState, AGENT_FLOW_HOME: envHome },
      }),
      path.resolve(envState)
    );
    assert.equal(
      resolveStateBaseDir({
        homeDir: fakeHome,
        env: { AGENT_FLOW_HOME: envHome },
      }),
      path.join(path.resolve(envHome), "state")
    );
    const defaultDir = resolveStateBaseDir({ homeDir: fakeHome, env: {} });
    assert.ok(defaultDir.endsWith(path.join("agent-flow", "state")));

    // Safe ID validation
    assert.equal(assertSafeId("flow_run-01.ok"), "flow_run-01.ok");
    assert.throws(() => assertSafeId("../escape", "runId"), { code: "INVALID_IDENTIFIER" });
    assert.throws(() => assertSafeId("a/b", "runId"), { code: "INVALID_IDENTIFIER" });

    // Repo + linked worktree fail-closed isolation
    const repoDir = path.join(tmp, "repo");
    const linkedWtDir = path.join(tmp, "linked-wt");
    const safeExternalState = path.join(tmp, "safe-state");
    initGitRepo(repoDir);
    execGitSync(["-C", repoDir, "worktree", "add", "--detach", linkedWtDir, "HEAD"]);

    assert.throws(
      () => assertStateDirOutsideWorkspace(path.join(repoDir, ".af-state"), repoDir),
      { code: "UNTRUSTED_STATE_DIR" }
    );
    assert.throws(
      () => assertStateDirOutsideWorkspace(path.join(linkedWtDir, ".af-state"), repoDir),
      { code: "UNTRUSTED_STATE_DIR" }
    );
    assert.throws(
      () => assertStateDirOutsideWorkspace(path.join(repoDir, ".af-state"), linkedWtDir),
      { code: "UNTRUSTED_STATE_DIR" }
    );

    const runPaths = resolveRunPaths({
      runId: "flow_001",
      stateDir: safeExternalState,
      workspaceDir: linkedWtDir,
    });
    assert.equal(runPaths.runId, "flow_001");
    assert.equal(runPaths.gitRoots.isGitRepo, true);
    assert.ok(runPaths.statePath.endsWith(path.join("runs", "flow_001", "state.json")));

    // Clean worktree before removing tmp
    execGitSync(["-C", repoDir, "worktree", "remove", "--force", linkedWtDir]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. core/state-machine.mjs enforces 5-state transitions, 2-5 lock bounds, token fingerprints, 2-strike/monotonic breakers & zero-compute ruling hot-inject", () => {
  const tmp = makeTempDir("af-v2-sm-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(path.join(ws, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(ws, "artifacts", "sync.stamp"), "sync-v1\n", "utf8");
    fs.writeFileSync(path.join(ws, "artifacts", "build.out"), "build-v1\n", "utf8");

    const runPaths = resolveRunPaths({ runId: "flow_sm_01", stateDir, workspaceDir: ws });
    const init = initializeRunState(runPaths, { hostVendor: "Claude" });
    assert.equal(init.status, FLOW_STATES.ANCHORING);
    assert.deepEqual(init.writePollutedVendors, ["anthropic"]);
    assert.throws(() => initializeRunState(runPaths, {}), { code: "RUN_ALREADY_EXISTS" });

    // Reject <2 or >5 locks and cyclic dependencies
    assert.throws(
      () => sealAnchorContract(runPaths, { locks: [{ lockId: "only_one", kind: LOCK_KINDS.TOOL_ORDER }] }),
      { code: "INVALID_ANCHOR_LOCK_COUNT" }
    );
    assert.throws(
      () =>
        sealAnchorContract(runPaths, {
          locks: [1, 2, 3, 4, 5, 6].map((i) => ({ lockId: `l_${i}`, kind: LOCK_KINDS.TOOL_ORDER })),
        }),
      { code: "INVALID_ANCHOR_LOCK_COUNT" }
    );
    assert.throws(
      () =>
        sealAnchorContract(runPaths, {
          locks: [
            { lockId: "a", kind: LOCK_KINDS.TOOL_ORDER, dependsOn: ["b"] },
            { lockId: "b", kind: LOCK_KINDS.TOOL_ORDER, dependsOn: ["a"] },
          ],
        }),
      { code: "INVALID_ANCHOR_CONTRACT" }
    );

    // Seal valid 3-lock contract -> autonomous(orchestrating)
    const sealed = sealAnchorContract(runPaths, sampleContract());
    assert.equal(sealed.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(sealed.subPhase, FLOW_SUBPHASES.ORCHESTRATING);
    assert.equal(sealed.tokens.lock_sync.state, TOKEN_STATES.LOCKED);
    assert.equal(sealed.tokens.lock_compile.state, TOKEN_STATES.LOCKED);
    assert.equal(sealed.tokens.lock_no_kernel_touch.state, TOKEN_STATES.UNLOCKED);

    // Cannot enter final verification while required locks are still locked
    assert.throws(
      () => transitionRunState(runPaths, "request_verification", { context: { scope: "final" } }),
      { code: "LOCKS_NOT_UNLOCKED" }
    );

    // Unlock requires evidenceId
    assert.throws(() => unlockCapabilityToken(runPaths, "lock_sync", {}), {
      code: "MISSING_EVIDENCE_REF",
    });

    // Unlock both tool_order locks with real artifact fingerprints
    transitionRunState(runPaths, "begin_tool_check");
    const fpSync = computeArtifactFingerprints(ws, ["artifacts/sync.stamp"]);
    unlockCapabilityToken(runPaths, "lock_sync", {
      evidenceId: "ev_sync_1",
      artifactFingerprints: fpSync,
    });
    transitionRunState(runPaths, "complete_tool_check");

    const fpBuild = computeArtifactFingerprints(ws, ["artifacts/build.out"]);
    unlockCapabilityToken(runPaths, "lock_compile", {
      evidenceId: "ev_build_1",
      artifactFingerprints: fpBuild,
    });

    // Out-of-membrane overwrite detection & token revocation immediately re-blocks final gate
    fs.writeFileSync(path.join(ws, "artifacts", "build.out"), "tampered-outside\n", "utf8");
    const fpAfter = computeArtifactFingerprints(ws, ["artifacts/build.out"]);
    assert.notEqual(fpAfter["artifacts/build.out"].sha256, fpBuild["artifacts/build.out"].sha256);
    revokeCapabilityToken(runPaths, "lock_compile", {
      reason: "OUT_OF_MEMBRANE_OVERWRITE",
      redFlag: {
        path: "artifacts/build.out",
        expectedSha256: fpBuild["artifacts/build.out"].sha256,
        actualSha256: fpAfter["artifacts/build.out"].sha256,
      },
    });
    assert.throws(
      () => transitionRunState(runPaths, "request_verification", { context: { scope: "final" } }),
      { code: "LOCKS_NOT_UNLOCKED" }
    );

    // Record red flag & re-unlock lock_compile
    recordOutOfMembraneRedFlag(runPaths, "lock_sync", { path: "artifacts/sync.stamp", detail: "audit" });
    unlockCapabilityToken(runPaths, "lock_compile", {
      evidenceId: "ev_build_2",
      artifactFingerprints: fpAfter,
    });

    // Entropy halving penalty
    const pen1 = deductEntropyBudget(runPaths, {
      fractionOfRemaining: 0.5,
      code: "SEMANTIC_ASSERTION_GAMING",
      reason: "narrowed flags",
    });
    assert.equal(pen1.entropyBudget.remaining, 50);
    assert.equal(pen1.exhausted, false);

    // Polluted vendor accumulation + worktree anchor registry
    const pv = recordWritePollutedVendor(runPaths, {
      vendor: "codex",
      provider: "codex",
      model: "gpt-6.2-astra",
      actorRole: "subtask",
    });
    assert.deepEqual(pv.writePollutedVendors, ["anthropic", "openai"]);

    registerWorktreeAnchor(
      runPaths,
      { anchorId: "anc_clean_1", kind: "cleanroom", path: path.join(tmp, "wt1"), workspaceHash: "sha256:abc" },
      { setLatestCleanroom: true }
    );
    updateWorktreeAnchorStatus(runPaths, "anc_clean_1", { status: "frozen" });

    // Refutation probe flow -> false conflict returns to orchestrating; true conflict suspends zero-compute
    transitionRunState(runPaths, "start_refutation_probe");
    assert.equal(loadRunState(runPaths).subPhase, FLOW_SUBPHASES.REFUTATION_PROBING);
    transitionRunState(runPaths, "probe_refuted");
    assert.equal(loadRunState(runPaths).subPhase, FLOW_SUBPHASES.ORCHESTRATING);

    transitionRunState(runPaths, "start_refutation_probe");
    const suspended = suspendForMasterRuling(runPaths, {
      rulingId: "rul_01",
      reason: "GENUINE_CONSTRAINT_CONFLICT",
      frozenAnchorId: "anc_clean_1",
      rulingCard: { title: "Conflict", options: [{ optionId: "opt_a", label: "Waive lock" }] },
    });
    assert.equal(suspended.status, FLOW_STATES.AWAITING_RULING);
    assert.equal(suspended.rulingSuspension.zeroComputeMode, true);
    assert.equal(suspended.rulingSuspension.active, true);

    // Mismatched rulingId rejected; matching amendment hot-injects & preserves unlocked tokens
    assert.throws(
      () =>
        injectMasterRulingAmendment(runPaths, {
          amendmentId: "amd_bad",
          rulingId: "rul_wrong",
          masterDirective: "Proceed",
        }),
      { code: "RULING_MISMATCH" }
    );
    const resumed = injectMasterRulingAmendment(runPaths, {
      amendmentId: "amd_01",
      rulingId: "rul_01",
      selectedOptionId: "opt_a",
      masterDirective: "Proceed with option A and keep lock_sync unlocked.",
    });
    assert.equal(resumed.state.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(resumed.state.rulingSuspension.active, false);
    assert.equal(resumed.state.tokens.lock_sync.state, TOKEN_STATES.UNLOCKED);
    assert.equal(resumed.state.tokens.lock_compile.state, TOKEN_STATES.UNLOCKED);

    // Verification 2-strike re-brain & strict monotonic decrease
    assert.throws(() => transitionRunState(runPaths, "trigger_rebrain"), {
      code: "REJECTION_THRESHOLD_NOT_MET",
    });

    // Strike 1 (blockingDefectCount = 3)
    transitionRunState(runPaths, "request_verification", { context: { scope: "final" } });
    const v1 = recordVerificationOutcome(runPaths, {
      verifierVendor: "google",
      verifierTarget: "antigravity:gemini-4-neon-high",
      verdict: "FAIL",
      blockingDefectCount: 3,
      evidenceId: "ev_v1",
    });
    assert.equal(v1.rebrainRequired, false);
    transitionRunState(runPaths, "verification_rejected");

    // Strike 2 (blockingDefectCount = 3) -> rebrainRequired = true
    transitionRunState(runPaths, "request_verification", { context: { scope: "final" } });
    const v2 = recordVerificationOutcome(runPaths, {
      verifierVendor: "google",
      verifierTarget: "antigravity:gemini-4-neon-high",
      verdict: "FAIL",
      blockingDefectCount: 3,
      evidenceId: "ev_v2",
    });
    assert.equal(v2.rebrainRequired, true);
    transitionRunState(runPaths, "verification_rejected");

    // Trigger forced re-brain -> lock priorBlockingDefectCount = 3
    transitionRunState(runPaths, "trigger_rebrain");
    mutateRunState(runPaths, (s) => {
      s.verification.rebrainCount += 1;
      s.verification.priorBlockingDefectCount = s.verification.lastBlockingDefectCount;
      s.verification.consecutiveRejections = 0;
      return s;
    });
    transitionRunState(runPaths, "complete_rebrain");

    // Monotonic check: 3 -> 2 passes, 3 -> 3 violates!
    const curState = loadRunState(runPaths);
    assert.equal(checkStrictMonotonicDecrease(curState, 2).violated, false);
    assert.equal(checkStrictMonotonicDecrease(curState, 3).violated, true);

    // Post-rebrain non-monotonic -> circuit_break to terminal HALTED
    transitionRunState(runPaths, "request_verification", { context: { scope: "final" } });
    const v3 = recordVerificationOutcome(runPaths, {
      verifierVendor: "google",
      verifierTarget: "antigravity:gemini-4-neon-high",
      verdict: "FAIL",
      blockingDefectCount: 3,
      evidenceId: "ev_v3",
    });
    assert.equal(v3.monotonicCheck.violated, true);
    const halted = transitionRunState(runPaths, "circuit_break", {
      reason: "NON_MONOTONIC_DEFECTS",
    });
    assert.equal(halted.status, FLOW_STATES.HALTED);
    assert.equal(halted.haltReason, "NON_MONOTONIC_DEFECTS");

    // Terminal state forbids ALL outgoing transitions
    assert.throws(() => transitionRunState(runPaths, "seal_anchors"), {
      code: "INVALID_STATE_TRANSITION",
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. core/ledger-store.mjs enforces hash-chained bounded Spine, write-once Drawers, tamper detection & anti-bulk-dump cap", () => {
  const tmp = makeTempDir("af-v2-ledger-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(ws, { recursive: true });
    const runPaths = resolveRunPaths({ runId: "flow_ledger_01", stateDir, workspaceDir: ws });

    // Write Layer 2 Drawer (write-once immutable)
    const d1 = writeEvidenceDrawer(runPaths, {
      evidenceId: "ev_step_06",
      kind: "hypothesis_evidence",
      source: "host",
      summary: "Selected custom serializer over platform schema",
      payload: { decision: "custom-serializer", stdout: "long raw output safely in Layer 2" },
    });
    assert.equal(d1.evidenceId, "ev_step_06");
    assert.throws(
      () => writeEvidenceDrawer(runPaths, { evidenceId: "ev_step_06", kind: "overwrite", payload: {} }),
      { code: "DRAWER_IMMUTABLE_CONFLICT" }
    );

    // Layer 1 Spine forbids raw log fields and oversized payloads
    assert.throws(
      () =>
        appendSpineEvent(runPaths, {
          type: SPINE_EVENT_TYPES.HYPOTHESIS_DECLARED,
          summary: "Bad attempt with raw log",
          meta: { stdout: "raw stdout dump forbidden in Spine" },
        }),
      { code: "SPINE_RAW_PAYLOAD_FORBIDDEN" }
    );
    assert.throws(
      () =>
        appendSpineEvent(runPaths, {
          type: SPINE_EVENT_TYPES.HYPOTHESIS_DECLARED,
          summary: "x".repeat(600),
        }),
      { code: "SPINE_ENTRY_OVERSIZED" }
    );
    assert.throws(
      () =>
        appendSpineEvent(runPaths, {
          type: "made_up_event",
          summary: "Unknown type",
        }),
      { code: "INVALID_SPINE_EVENT_TYPE" }
    );

    // Append hash-chained Spine records
    const s1 = appendSpineEvent(runPaths, {
      type: SPINE_EVENT_TYPES.ANCHOR_SEALED,
      summary: "Sealed 3 locks",
    });
    assert.equal(s1.seq, 1);
    assert.equal(s1.prevSha256, SPINE_GENESIS_HASH);

    const s2 = appendSpineEvent(runPaths, {
      type: SPINE_EVENT_TYPES.HYPOTHESIS_DECLARED,
      actorRole: "host",
      actorVendor: "claude",
      stepRef: "step-6",
      summary: "Chose custom serializer instead of native codec",
      hypothesis: "Custom serializer will handle binary payloads faster",
      evidenceRefs: ["ev_step_06"],
    });
    assert.equal(s2.seq, 2);
    assert.equal(s2.prevSha256, s1.recordSha256);
    assert.equal(s2.actorVendor, "anthropic");

    // Targeted drawer opening enforces maxDrawers anti-bulk-dump cap
    const opened = openTargetedDrawers(runPaths, ["ev_step_06"], { maxDrawers: 2 });
    assert.equal(opened.count, 1);
    assert.equal(opened.drawers.ev_step_06.payload.decision, "custom-serializer");
    assert.throws(
      () => openTargetedDrawers(runPaths, ["a", "b", "c"], { maxDrawers: 2 }),
      { code: "DRAWER_BULK_DUMP_FORBIDDEN" }
    );

    // Full integrity audit passes on intact ledger
    const auditOk = auditLedgerIntegrity(runPaths);
    assert.equal(auditOk.ok, true);
    assert.equal(auditOk.spineIntact, true);
    assert.equal(auditOk.drawersIntact, true);
    assert.equal(auditOk.spineCount, 2);
    assert.equal(auditOk.drawerCount, 1);

    // Tampering Layer 2 Drawer triggers EVIDENCE_DRAWER_TAMPERED
    const drawerFile = path.join(runPaths.drawersDir, "ev_step_06.json");
    const tamperedDrawer = JSON.parse(fs.readFileSync(drawerFile, "utf8"));
    tamperedDrawer.payload.decision = "rewritten-history";
    fs.writeFileSync(drawerFile, JSON.stringify(tamperedDrawer, null, 2), "utf8");
    assert.throws(() => readEvidenceDrawer(runPaths, "ev_step_06"), {
      code: "EVIDENCE_DRAWER_TAMPERED",
    });
    const auditTamperedDrawer = auditLedgerIntegrity(runPaths);
    assert.equal(auditTamperedDrawer.ok, false);
    assert.equal(auditTamperedDrawer.drawersIntact, false);

    // Tampering Layer 1 Spine breaks chain integrity
    const spineText = fs.readFileSync(runPaths.spinePath, "utf8");
    fs.writeFileSync(
      runPaths.spinePath,
      spineText.replace("Sealed 3 locks", "Sealed 99 locks"),
      "utf8"
    );
    const spineRes = readSpine(runPaths);
    assert.equal(spineRes.intact, false);
    assert.ok(spineRes.violations.some((v) => v.code === "SPINE_RECORD_TAMPERED"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("4. core/dispatch-adapter.mjs enforces strict write-polluted vendor exclusion, fail-closed routing, parallel race pairs & receipt bridge", async () => {
  const tmp = makeTempDir("af-v2-adapter-");
  try {
    const repoDir = path.join(tmp, "repo");
    const receiptStoreDir = path.join(tmp, "receipt-store");
    initGitRepo(repoDir);

    assert.equal(normalizeVendor("Claude-Code"), "anthropic");
    assert.equal(normalizeVendor("codex"), "openai");
    assert.equal(normalizeVendor("agy"), "google");
    assert.equal(normalizeVendor("unknown"), null);
    assert.equal(resolveTargetVendor("antigravity:gemini-4-neon-high"), "google");

    const caps = mockThreeVendorCapabilities();

    // Polluted [anthropic, openai] -> strictly routes to clean google!
    const clean = selectCleanHeterogeneousTarget({
      workspaceDir: repoDir,
      roleId: "reviewer",
      writePollutedVendors: ["anthropic", "openai"],
      capabilities: caps,
    });
    assert.equal(clean.vendor, "google");
    assert.equal(clean.target.target, "antigravity:gemini-4-neon-high");
    assert.equal(clean.rejectedCandidates.length, 2);

    // Cooldown skips cooled-down vendor cleanly
    const cooledCaps = mockThreeVendorCapabilities({
      cooldowns: { "antigravity:gemini-4-neon-high": { reason: "quota", remainingSec: 60 } },
    });
    const cleanCheck = resolveCleanVendorCandidates({
      workspaceDir: repoDir,
      writePollutedVendors: ["anthropic", "openai"],
      capabilities: cooledCaps,
    });
    assert.equal(cleanCheck.ok, false);

    // All 3 vendors write-polluted -> FAIL CLOSED (NEVER self-review!)
    assert.throws(
      () =>
        selectCleanHeterogeneousTarget({
          workspaceDir: repoDir,
          roleId: "reviewer",
          writePollutedVendors: ["anthropic", "openai", "google"],
          capabilities: caps,
        }),
      { code: "NO_CLEAN_HETEROGENEOUS_VENDOR" }
    );

    // Parallel race selects 2 distinct vendors and reserves 3rd clean verifier
    const raceSel = selectDistinctHeterogeneousPair({
      workspaceDir: repoDir,
      roleId: "implementer",
      capabilities: caps,
      reserveCleanCount: 1,
      strictReserveClean: true,
    });
    assert.equal(raceSel.pair.length, 2);
    assert.notEqual(raceSel.pair[0].vendor, raceSel.pair[1].vendor);
    assert.equal(raceSel.reservedCleanVendors.length, 1);
    assert.notEqual(raceSel.reservedCleanVendors[0], raceSel.pair[0].vendor);
    assert.notEqual(raceSel.reservedCleanVendors[0], raceSel.pair[1].vendor);

    // Insufficient distinct vendors fails closed
    assert.throws(
      () =>
        selectDistinctHeterogeneousPair({
          workspaceDir: repoDir,
          excludeVendors: ["anthropic", "openai"],
          capabilities: caps,
        }),
      { code: "INSUFFICIENT_HETEROGENEOUS_VENDORS" }
    );

    // Dependency-injected dispatchAdapter enforces clean fallback:"none" & rejects polluted targetOverride
    const capturedCalls = [];
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => caps,
      runStandaloneAskImpl: async (ws, opts) => {
        capturedCalls.push({ ws, opts });
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          driver: "agy-cli",
          outputText: '{"verdict":"PASS"}',
          durationMs: 12,
        };
      },
    });

    const dispatched = await adapter.dispatchIsolatedAgent(repoDir, {
      prompt: "Verify changes",
      roleId: "reviewer",
      isolationMode: "read-only",
      requireCleanVendor: true,
      writePollutedVendors: ["anthropic", "openai"],
    });
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.vendor, "google");
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0].opts.targetOverride, "antigravity:gemini-4-neon-high");
    assert.equal(capturedCalls[0].opts.fallback, "none");

    await assert.rejects(
      () =>
        adapter.dispatchIsolatedAgent(repoDir, {
          prompt: "Sneaky self-review",
          roleId: "reviewer",
          requireCleanVendor: true,
          writePollutedVendors: ["anthropic"],
          targetOverride: "claude:claude-opus-5-5",
        }),
      { code: "POLLUTED_VENDOR_DISPATCH_FORBIDDEN" }
    );

    // Shared ws-hash/v1 + AttestationReceipt store round-trip
    const wsHash = computeSafeWorkspaceHash(repoDir);
    assert.equal(wsHash.isGitRepo, true);
    assert.match(wsHash.hash, /^sha256:[0-9a-f]{64}$/);

    const rcptId = "rcpt_flow_v2_test_01";
    const normRepo = normSlash(repoDir);
    const cmdPayload = {
      operation: "compile",
      executable: "unity",
      argv: ["-batchmode", "-quit"],
      workingDir: ".",
    };
    appendAttestationReceipt({
      storeId: "unity-pool",
      mainRepoRoot: repoDir,
      storeDirs: { "unity-pool": receiptStoreDir },
      receiptWithoutIntegrity: {
        schemaVersion: "1.0.0",
        receiptId: rcptId,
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
          sessionId: "sess_foundation_01",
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
        correlation: { challengeId: "chg_foundation01" },
        outcome: {
          status: "pass",
          exitCode: 0,
          durationMs: 50,
          outputSnippet: "Compiled 0 errors.",
          metrics: { errors: 0 },
        },
      },
    });
    const found = findReceiptAcrossStores(rcptId, ["unity-pool"], repoDir, {
      storeDirs: { "unity-pool": receiptStoreDir },
    });
    assert.equal(found.found, true);
    assert.equal(found.integrityValid, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. Clean-room v2 guardrails: zero v1 baggage, single cross-base adapter, zero reverse deps, §4.2 Self-Explanation Contract & v2 shells", async () => {
  // 5a. Complete v1 removal
  for (const legacyDir of ["builtin", "gateway", "policies", "transports", "schemas"]) {
    assert.equal(
      fs.existsSync(path.join(PLUGIN_ROOT, legacyDir)),
      false,
      `Legacy v1 directory '${legacyDir}' must be deleted.`
    );
  }
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "ARCHITECTURE.md")), true);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "CONTRACTS.md")), true);

  // 5b. Single cross-base adapter + §4.2 Module Contract Card & anti-regression comments
  const walkMjs = (dir, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMjs(full, out);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
    }
    return out;
  };

  const flowModules = walkMjs(PLUGIN_ROOT);
  for (const modPath of flowModules) {
    const rel = path.relative(PLUGIN_ROOT, modPath).replace(/\\/g, "/");
    const text = fs.readFileSync(modPath, "utf8");
    if (rel !== "core/dispatch-adapter.mjs") {
      assert.doesNotMatch(
        text,
        /from\s+["'][^"']*agent-dispatch/,
        `Only core/dispatch-adapter.mjs may import from agent-dispatch (violation in ${rel}).`
      );
    }
    if (!rel.startsWith("tests/")) {
      assert.match(text, /MODULE CONTRACT CARD/, `${rel} missing §4.2 MODULE CONTRACT CARD`);
      assert.match(text, /Sole State Sovereignty:/, `${rel} missing Sole State Sovereignty`);
      assert.match(text, /Strict Non-Goals:/, `${rel} missing Strict Non-Goals`);
      assert.match(text, /Linked Pre-Mortem Breakers:/, `${rel} missing Linked Pre-Mortem Breakers`);
      assert.match(text, /防退化因果说明/, `${rel} missing 防退化因果说明 anti-regression comment`);
    }
  }

  // 5c. 100% Zero reverse dependencies from agent-dispatch & unity-pool
  for (const basePlugin of ["agent-dispatch", "unity-pool"]) {
    const baseFiles = walkMjs(path.join(REPO_ROOT, "plugins", basePlugin));
    for (const file of baseFiles) {
      const text = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(
        text,
        /\bagent-flow\b/,
        `Reverse dependency to agent-flow found in ${path.relative(REPO_ROOT, file)}.`
      );
    }
  }

  // 5d. All 6 Wave 2 modules are genuinely implemented, export locked CONTRACTS.md symbols, and have zero NOT_IMPLEMENTED_WAVE2 throws
  const runtimeModules = flowModules.filter(
    (p) => !path.relative(PLUGIN_ROOT, p).replace(/\\/g, "/").startsWith("tests/")
  );
  assert.equal(runtimeModules.length, 13, "Expected all 13 v2 runtime modules under plugins/agent-flow/");
  for (const modPath of runtimeModules) {
    const rel = path.relative(PLUGIN_ROOT, modPath).replace(/\\/g, "/");
    const text = fs.readFileSync(modPath, "utf8");
    assert.doesNotMatch(
      text,
      /(?:throw\s+[^\n]*|code\s*=\s*|createCodedError\s*\(\s*["'])NOT_IMPLEMENTED_WAVE2/,
      `Runtime module ${rel} must not throw NOT_IMPLEMENTED_WAVE2 after Wave 2 implementation.`
    );
  }

  for (const fnName of [
    "assertZeroPersonaRoleplay",
    "normalizeToolScripts",
    "verifyPinnedToolScripts",
    "normalizeExecutionTopology",
    "saveWorkflowBlueprint",
    "listWorkflowBlueprints",
    "resolveWorkflowBlueprint",
    "deleteWorkflowBlueprint",
    "launchWorkflowBlueprint",
  ]) {
    assert.equal(
      typeof blueprintRegistry[fnName],
      "function",
      `membrane/blueprint-registry.mjs must export function '${fnName}'`
    );
  }
  assert.equal(detectActiveHostVendor({ mcpClientName: "claude-code", env: {} }), "anthropic");
  assert.equal(detectActiveHostVendor({ mcpClientName: "codex-cli", env: {} }), "openai");
  assert.equal(detectActiveHostVendor({ mcpClientName: "antigravity", env: {} }), "google");
  assert.equal(detectActiveHostVendor({ mcpClientName: "cursor", env: {} }), null);
  assert.equal(typeof countDistinctAvailableVendors, "function");
  assert.equal(typeof resolveBlueprintStorePaths, "function");
  assert.equal(typeof peekSealedRunWorkspaceDir, "function");

  for (const fnName of [
    "compileAnchorDraft",
    "reviseAnchorDraft",
    "compileMinimumSemanticAssertion",
    "validateAnchorContract",
    "sealAnchorContractToRun",
  ]) {
    assert.equal(
      typeof anchorCompilerStub[fnName],
      "function",
      `membrane/anchor-compiler.mjs must export function '${fnName}'`
    );
  }
  const compiledSmoke = anchorCompilerStub.compileAnchorDraft({
    intent: "Sync baseline and compile module cleanly",
  });
  assert.equal(compiledSmoke.validation.valid, true);
  assert.ok(compiledSmoke.locks.length >= 2 && compiledSmoke.locks.length <= 5);

  for (const methodName of [
    "getCapabilitySurface",
    "checkToolAccess",
    "evaluateSemanticAssertion",
    "invokeManagedTool",
    "dispatchAutonomousSubtask",
    "auditPostUnlockArtifacts",
    "checkCompletionGateReadiness",
  ]) {
    assert.equal(
      typeof CapabilityMembrane.prototype[methodName],
      "function",
      `CapabilityMembrane must implement '${methodName}()'`
    );
  }
  assert.throws(() => new CapabilityMembrane({}).getCapabilitySurface(), {
    code: "RUN_NOT_FOUND",
  });

  for (const methodName of [
    "detectMode",
    "createCleanroomAnchor",
    "createBlindReviewAnchor",
    "resetToCleanroomAnchor",
    "createParallelRaceWorktrees",
    "adoptWinningBranch",
    "freezeRulingAnchor",
    "disposeAnchor",
    "disposeAllDisposableAnchors",
  ]) {
    assert.equal(
      typeof WorktreeAnchorManager.prototype[methodName],
      "function",
      `WorktreeAnchorManager must implement '${methodName}()'`
    );
  }
  const tmpNonGit = makeTempDir("af-v2-5d-nongit-");
  try {
    const modeRes = new WorktreeAnchorManager({ workspaceDir: tmpNonGit }).detectMode();
    assert.equal(modeRes.isGitRepo, false);
    assert.equal(modeRes.mode, "single-workspace-fallback");
  } finally {
    fs.rmSync(tmpNonGit, { recursive: true, force: true });
  }

  for (const methodName of [
    "buildVerificationDossier",
    "runBlindVerification",
    "triggerForcedRebrain",
    "runParallelRace",
  ]) {
    assert.equal(
      typeof HeterogeneousScheduler.prototype[methodName],
      "function",
      `HeterogeneousScheduler must implement '${methodName}()'`
    );
  }
  assert.throws(() => new HeterogeneousScheduler({}).buildVerificationDossier({}), {
    code: "MISSING_RUN_PATHS",
  });

  for (const methodName of [
    "recordHypothesis",
    "recordInflection",
    "buildSpineProjection",
    "fetchTargetedEvidence",
    "verifyIntegrity",
    "traceFirstDivergenceCandidates",
  ]) {
    assert.equal(
      typeof CausalLedgerService.prototype[methodName],
      "function",
      `CausalLedgerService must implement '${methodName}()'`
    );
  }
  assert.throws(() => new CausalLedgerService({}).verifyIntegrity(), {
    code: "MISSING_RUN_PATHS",
  });

  assert.equal(typeof validateZeroCodePayload, "function");
  assert.equal(validateZeroCodePayload("Clean architectural ruling summary.").valid, true);
  assert.equal(validateZeroCodePayload("```js\nconst leak = 1;\n```").valid, false);
  for (const methodName of [
    "evaluateEscalationRequest",
    "escalateNoCleanVerifier",
    "applyMasterRuling",
    "generateNeutralCriticReport",
  ]) {
    assert.equal(
      typeof RulingCriticHub.prototype[methodName],
      "function",
      `RulingCriticHub must implement '${methodName}()'`
    );
  }
  await assert.rejects(() => new RulingCriticHub({}).evaluateEscalationRequest({}), {
    code: "MISSING_RUN_PATHS",
  });

  // 5e. v2 MCP server & CLI outer shells smoke test
  const tmp = makeTempDir("af-v2-shell-");
  try {
    const ws = path.join(tmp, "ws");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(ws, { recursive: true });

    const doc = await runCli(["doctor", "--workspace", ws, "--state-dir", stateDir]);
    assert.equal(doc.ok, true);
    assert.equal(doc.version, "2.0.0");
    assert.equal(doc.stateDirSafe, true);

    const help = await runCli(["help"]);
    assert.equal(help.ok, true);
    assert.equal(help.version, "2.0.0");

    const server = new AgentFlowMcpServer({ defaultWorkspaceDir: ws, stateDir });
    const initResp = await server.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    assert.equal(initResp.result.serverInfo.name, SERVER_INFO.name);
    assert.equal(initResp.result.serverInfo.version, "2.0.0");

    const listResp = await server.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    assert.equal(listResp.result.tools.length, TOOL_DEFINITIONS.length);
    assert.equal(listResp.result.tools.length, 10);

    // Seed a run and query via MCP flow_membrane_status & flow_audit_ledger
    const runPaths = resolveRunPaths({ runId: "flow_mcp_smoke", stateDir, workspaceDir: ws });
    initializeRunState(runPaths, { hostVendor: "anthropic" });
    appendSpineEvent(runPaths, { type: SPINE_EVENT_TYPES.ANCHOR_SEALED, summary: "Smoke" });

    const statusResp = await server.invokeTool("flow_membrane_status", {
      runId: "flow_mcp_smoke",
    });
    assert.equal(statusResp.ok, true);
    assert.equal(statusResp.status, FLOW_STATES.ANCHORING);

    const auditResp = await server.invokeTool("flow_audit_ledger", {
      runId: "flow_mcp_smoke",
      mode: "integrity",
    });
    assert.equal(auditResp.ok, true);
    assert.equal(auditResp.spineCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
