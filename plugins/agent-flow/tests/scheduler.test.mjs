/**
 * Wave 2B Unit & Real-Worktree Test Suite for Agent Flow v2:
 *   - plugins/agent-flow/worktree/anchor-manager.mjs
 *   - plugins/agent-flow/scheduler/heterogeneous-scheduler.mjs
 *
 * Proves:
 *   1. Cleanroom anchor creation, dirty-delta fidelity, concurrent main-vs-worktree
 *      zero disk tearing (Redline #3), blind-review snapshot isolation, cleanroom reset,
 *      ruling freeze protection, and zero-residue disposal in real Git repos.
 *   2. Non-Git & unborn-HEAD graceful degradation (`single-workspace-fallback`).
 *   3. Full-chain write-polluted vendor exclusion, post-unlock tamper audit & red-flag
 *      top-of-dossier alert banner, and fail-closed `NO_CLEAN_HETEROGENEOUS_VENDOR` ->
 *      `awaiting_ruling` escalation + Master override resume (Redline #4).
 *   4. 2-strike forced cold-start heterogeneous re-brain (old session terminated,
 *      cleanroom reset, 1-page distilled brief, new vendor reserving clean verifier)
 *      + strict monotonic blocking defect decrease hard circuit breaker (Redline #5).
 *   5. Deep-water dual-worktree heterogeneous parallel race with genuine concurrency,
 *      clean 3rd-vendor blind review, immediate loser abort, atomic net-delta adoption,
 *      and zero-residue teardown — plus both-fail zero-residue handling (Redline #6).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  computeArtifactFingerprints,
  computeSafeWorkspaceHash,
  createDispatchAdapter,
  execGitSync,
  normSlash,
} from "../core/dispatch-adapter.mjs";
import { listLinkedGitWorktrees, resolveRunPaths } from "../core/paths.mjs";
import {
  FLOW_STATES,
  FLOW_SUBPHASES,
  LOCK_KINDS,
  TOKEN_STATES,
  initializeRunState,
  injectMasterRulingAmendment,
  loadRunState,
  mutateRunState,
  recordWritePollutedVendor,
  sealAnchorContract,
  unlockCapabilityToken,
} from "../core/state-machine.mjs";
import {
  SPINE_EVENT_TYPES,
  auditLedgerIntegrity,
  readEvidenceDrawer,
  readSpine,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";
import { WorktreeAnchorManager } from "../worktree/anchor-manager.mjs";
import { HeterogeneousScheduler } from "../scheduler/heterogeneous-scheduler.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  execGitSync(["-C", repoDir, "init"]);
  execGitSync(["-C", repoDir, "config", "user.name", "Test Bot"]);
  execGitSync(["-C", repoDir, "config", "user.email", "test@users.noreply.github.com"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# demo repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "obsolete.js"), "export const legacy = true;\n", "utf8");
  execGitSync(["-C", repoDir, "add", "."]);
  execGitSync(["-C", repoDir, "commit", "-m", "init"]);
}

function getCommitCount(repoDir) {
  return Number(execGitSync(["-C", repoDir, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
}

function sampleContract() {
  return {
    intentSummary: "Deliver isolated scheduler and worktree control plane",
    forbiddenZones: ["core/kernel/**"],
    vendorConstraints: {},
    exitCriteria: [{ metricName: "blockingDefects", operator: "eq", threshold: 0 }],
    locks: [
      {
        lockId: "lock_sync",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Sync baseline repository",
        toolName: "repo.sync",
        gatedTools: ["repo.sync"],
        semanticAssertion: {
          minTargetScope: ["src"],
          artifactPaths: ["artifacts/sync.stamp"],
        },
      },
      {
        lockId: "lock_compile",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Compile project cleanly",
        dependsOn: ["lock_sync"],
        toolName: "project.compile",
        gatedTools: ["project.compile"],
        semanticAssertion: {
          minTargetScope: ["src"],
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

function threeVendorCaps() {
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
    activeCooldowns: {},
  };
}

function seedUnlockedRun({ tmpDir, runId, workspaceDir, hostVendor = "anthropic" }) {
  const stateDir = path.join(tmpDir, "external-state");
  fs.mkdirSync(path.join(workspaceDir, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "artifacts", "sync.stamp"), "sync-clean-v1\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "artifacts", "build.out"), "build-clean-v1\n", "utf8");

  const runPaths = resolveRunPaths({ runId, stateDir, workspaceDir });
  initializeRunState(runPaths, { hostVendor });
  sealAnchorContract(runPaths, sampleContract(), { hostVendor });

  const dSync = writeEvidenceDrawer(runPaths, {
    evidenceId: `ev_sync_${runId}`,
    kind: "tool_output",
    source: "membrane",
    summary: "Sync baseline succeeded",
    payload: { ok: true, tool: "repo.sync" },
  });
  unlockCapabilityToken(runPaths, "lock_sync", {
    evidenceId: dSync.evidenceId,
    receiptId: "rcpt_sync_01",
    artifactFingerprints: computeArtifactFingerprints(workspaceDir, ["artifacts/sync.stamp"]),
  });

  const dBuild = writeEvidenceDrawer(runPaths, {
    evidenceId: `ev_build_${runId}`,
    kind: "tool_output",
    source: "membrane",
    summary: "Compile succeeded",
    payload: { ok: true, tool: "project.compile" },
  });
  unlockCapabilityToken(runPaths, "lock_compile", {
    evidenceId: dBuild.evidenceId,
    receiptId: "rcpt_build_01",
    artifactFingerprints: computeArtifactFingerprints(workspaceDir, ["artifacts/build.out"]),
  });

  return runPaths;
}

function cleanupTempDir(tmpDir) {
  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (!fs.existsSync(tmpDir)) return;
    } catch {}
  }
}

test("1. WorktreeAnchorManager (Git): dirty-delta fidelity, Redline #3 concurrent zero tearing, blind-review isolation, reset & frozen ruling protection", async () => {
  const tmp = makeTempDir("af-v2-wt-git-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    initGitRepo(repoDir);
    const commitsBefore = getCommitCount(repoDir);

    // Dirty working tree: modified tracked file, untracked file, deleted tracked file
    fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const version = 2;\n", "utf8");
    fs.rmSync(path.join(repoDir, "src", "obsolete.js"));
    const runPaths = seedUnlockedRun({ tmpDir: tmp, runId: "wt_git_01", workspaceDir: repoDir });

    wtMgr = new WorktreeAnchorManager({ runPaths });
    const mode = wtMgr.detectMode();
    assert.equal(mode.isGitRepo, true);
    assert.equal(mode.mode, "git-worktree");
    assert.match(mode.headCommit, /^[0-9a-f]{40}$/);

    // 1a. Create cleanroom anchor -> faithful uncommitted snapshot without altering git commit history
    const cleanHashBefore = computeSafeWorkspaceHash(repoDir).hash;
    const cleanRes = wtMgr.createCleanroomAnchor({ lockId: "lock_compile", label: "after compile!" });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.mode, "git-worktree");
    assert.equal(cleanRes.anchor.kind, "cleanroom");
    assert.equal(cleanRes.anchor.workspaceHash, cleanHashBefore);
    assert.equal(getCommitCount(repoDir), commitsBefore, "Main repo commit history must remain untouched");

    const cleanDir = cleanRes.anchor.path;
    assert.equal(fs.readFileSync(path.join(cleanDir, "src", "app.js"), "utf8"), "export const version = 2;\n");
    assert.equal(fs.readFileSync(path.join(cleanDir, "artifacts", "sync.stamp"), "utf8"), "sync-clean-v1\n");
    assert.equal(fs.existsSync(path.join(cleanDir, "src", "obsolete.js")), false);

    // 1b. Redline #3: Concurrent heavy tool writes on main workspace vs exploration on sibling reset worktree
    const exploreRes = wtMgr.resetToCleanroomAnchor({ anchorId: cleanRes.anchor.anchorId });
    assert.equal(exploreRes.ok, true);
    assert.equal(exploreRes.sourceAnchorId, cleanRes.anchor.anchorId);
    const exploreDir = exploreRes.anchor.path;
    assert.notEqual(normSlash(exploreDir), normSlash(repoDir));
    assert.notEqual(normSlash(exploreDir), normSlash(cleanDir));

    await Promise.all([
      (async () => {
        for (let i = 0; i < 8; i++) {
          fs.writeFileSync(path.join(repoDir, "src", "app.js"), `export const mainHeavy = ${i};\n`, "utf8");
          fs.writeFileSync(path.join(repoDir, "src", "main-heavy.txt"), `pass-${i}\n`, "utf8");
          await new Promise((r) => setTimeout(r, 4));
        }
      })(),
      (async () => {
        for (let i = 0; i < 8; i++) {
          fs.writeFileSync(path.join(exploreDir, "src", "app.js"), `export const exploreBranch = ${i};\n`, "utf8");
          fs.writeFileSync(path.join(exploreDir, "src", "explore-only.txt"), `exp-${i}\n`, "utf8");
          await new Promise((r) => setTimeout(r, 4));
        }
      })(),
    ]);

    // Zero cross-contamination / disk tearing
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8"), "export const mainHeavy = 7;\n");
    assert.equal(fs.existsSync(path.join(repoDir, "src", "explore-only.txt")), false);
    assert.equal(fs.readFileSync(path.join(exploreDir, "src", "app.js"), "utf8"), "export const exploreBranch = 7;\n");
    assert.equal(fs.existsSync(path.join(exploreDir, "src", "main-heavy.txt")), false);

    // 1c. Blind-review snapshot isolation
    const blindRes = wtMgr.createBlindReviewAnchor({ label: "milestone_1" });
    assert.equal(blindRes.ok, true);
    assert.equal(blindRes.anchor.kind, "blind_review");
    assert.equal(
      fs.readFileSync(path.join(blindRes.anchor.path, "src", "app.js"), "utf8"),
      "export const mainHeavy = 7;\n"
    );
    // Subsequent writes to main workspace do NOT alter frozen blind-review snapshot
    fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const postBlindMutation = 99;\n", "utf8");
    assert.equal(
      fs.readFileSync(path.join(blindRes.anchor.path, "src", "app.js"), "utf8"),
      "export const mainHeavy = 7;\n"
    );

    // 1d. Cleanroom reset restores cleanroom baseline (excluding later dirty main edits)
    const resetRes = wtMgr.resetToCleanroomAnchor();
    assert.equal(resetRes.sourceAnchorId, cleanRes.anchor.anchorId);
    assert.equal(
      fs.readFileSync(path.join(resetRes.anchor.path, "src", "app.js"), "utf8"),
      "export const version = 2;\n"
    );
    assert.equal(fs.existsSync(path.join(resetRes.anchor.path, "src", "main-heavy.txt")), false);

    // 1e. Frozen ruling anchor protection
    const frozenRes = wtMgr.freezeRulingAnchor({ label: "conflict_deadlock" });
    assert.equal(frozenRes.ok, true);
    assert.equal(frozenRes.anchor.kind, "ruling_freeze");
    assert.equal(frozenRes.anchor.status, "frozen");

    const disposeKeep = wtMgr.disposeAllDisposableAnchors({ keepFrozen: true });
    assert.equal(disposeKeep.ok, true);
    assert.ok(!disposeKeep.disposedIds.includes(frozenRes.anchor.anchorId));
    assert.equal(fs.existsSync(frozenRes.anchor.path), true, "Frozen ruling anchor must survive keepFrozen cleanup");
    assert.equal(fs.existsSync(cleanDir), false);
    assert.equal(fs.existsSync(exploreDir), false);
    assert.equal(fs.existsSync(blindRes.anchor.path), false);
    assert.equal(fs.existsSync(resetRes.anchor.path), false);

    // Final cleanup with keepFrozen: false leaves ZERO linked worktrees
    const disposeAll = wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });
    assert.ok(disposeAll.disposedIds.includes(frozenRes.anchor.anchorId));
    assert.equal(fs.existsSync(frozenRes.anchor.path), false);

    const remainingWorktrees = listLinkedGitWorktrees(repoDir, { knownGitRepo: true });
    assert.equal(remainingWorktrees.length, 1, "Only main repo should remain in git worktree list");

    const integrity = auditLedgerIntegrity(runPaths);
    assert.equal(integrity.ok, true);
  } finally {
    if (wtMgr) {
      try {
        wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

test("2. WorktreeAnchorManager degrades gracefully in non-Git directories and unborn-HEAD Git repos without throwing", () => {
  const tmp = makeTempDir("af-v2-wt-nongit-");
  try {
    // 2a. Plain non-Git workspace
    const plainDir = path.join(tmp, "plain-ws");
    fs.mkdirSync(path.join(plainDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(plainDir, "src", "index.txt"), "initial-v1\n", "utf8");
    fs.writeFileSync(path.join(plainDir, "src", "remove-me.txt"), "bye\n", "utf8");

    const runPaths = seedUnlockedRun({ tmpDir: tmp, runId: "wt_nongit_01", workspaceDir: plainDir });
    const wtMgr = new WorktreeAnchorManager({ runPaths });

    const mode = wtMgr.detectMode();
    assert.equal(mode.isGitRepo, false);
    assert.equal(mode.mode, "single-workspace-fallback");
    assert.equal(mode.mainRepoRoot, null);
    assert.equal(mode.headCommit, null);

    const clean = wtMgr.createCleanroomAnchor({ lockId: "lock_sync" });
    assert.equal(clean.ok, true);
    assert.equal(clean.mode, "single-workspace-fallback");
    assert.equal(clean.serializedProtection, true);
    assert.ok(typeof clean.recoveryGuidance === "string" && clean.recoveryGuidance.length > 20);
    assert.equal(fs.readFileSync(path.join(clean.anchor.path, "src", "index.txt"), "utf8"), "initial-v1\n");

    const blind = wtMgr.createBlindReviewAnchor();
    assert.equal(blind.ok, true);
    assert.equal(blind.mode, "single-workspace-fallback");

    // Non-Git parallel race + atomic adoption
    const race = wtMgr.createParallelRaceWorktrees({
      sourceAnchorId: clean.anchor.anchorId,
      racers: [{ vendor: "openai" }, { vendor: "anthropic" }],
    });
    assert.equal(race.mode, "single-workspace-fallback");
    assert.equal(race.branches.length, 2);
    const winBranch = race.branches[0];
    const loseBranch = race.branches[1];
    fs.writeFileSync(path.join(winBranch.anchor.path, "src", "index.txt"), "winner-nongit-v2\n", "utf8");
    fs.writeFileSync(path.join(winBranch.anchor.path, "src", "added.txt"), "brand-new\n", "utf8");
    fs.rmSync(path.join(winBranch.anchor.path, "src", "remove-me.txt"));
    fs.writeFileSync(path.join(loseBranch.anchor.path, "src", "loser.txt"), "junk\n", "utf8");

    const adopted = wtMgr.adoptWinningBranch({
      winnerAnchorId: winBranch.anchor.anchorId,
      loserAnchorIds: [loseBranch.anchor.anchorId],
      targetWorkspaceDir: plainDir,
    });
    assert.equal(adopted.ok, true);
    assert.equal(adopted.mode, "single-workspace-fallback");
    assert.equal(fs.readFileSync(path.join(plainDir, "src", "index.txt"), "utf8"), "winner-nongit-v2\n");
    assert.equal(fs.readFileSync(path.join(plainDir, "src", "added.txt"), "utf8"), "brand-new\n");
    assert.equal(fs.existsSync(path.join(plainDir, "src", "remove-me.txt")), false);
    assert.equal(fs.existsSync(path.join(plainDir, "src", "loser.txt")), false);
    assert.equal(fs.existsSync(winBranch.anchor.path), false);
    assert.equal(fs.existsSync(loseBranch.anchor.path), false);
    assert.equal(adopted.postAdoptWorkspaceHash, computeSafeWorkspaceHash(plainDir).hash);

    wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });

    // 2b. Git repo with unborn HEAD (git init, zero commits)
    const unbornDir = path.join(tmp, "unborn-repo");
    fs.mkdirSync(unbornDir, { recursive: true });
    execGitSync(["-C", unbornDir, "init"]);
    fs.writeFileSync(path.join(unbornDir, "hello.txt"), "unborn\n", "utf8");
    const unbornRunPaths = resolveRunPaths({
      runId: "wt_unborn_01",
      stateDir: path.join(tmp, "external-state-unborn"),
      workspaceDir: unbornDir,
    });
    initializeRunState(unbornRunPaths, { hostVendor: "anthropic" });
    const unbornMgr = new WorktreeAnchorManager({ runPaths: unbornRunPaths });
    const unbornMode = unbornMgr.detectMode();
    assert.equal(unbornMode.isGitRepo, false);
    assert.equal(unbornMode.mode, "single-workspace-fallback");
    const unbornSnap = unbornMgr.createCleanroomAnchor();
    assert.equal(unbornSnap.ok, true);
    assert.equal(unbornSnap.mode, "single-workspace-fallback");
    unbornMgr.disposeAllDisposableAnchors({ keepFrozen: false });
  } finally {
    cleanupTempDir(tmp);
  }
});

test("3. HeterogeneousScheduler enforces post-unlock tamper detection, top-of-dossier red-flag banner, full-chain polluted-vendor exclusion & fail-closed NO_CLEAN_HETEROGENEOUS_VENDOR escalation (Redline #4)", async () => {
  const tmp = makeTempDir("af-v2-sched-r4-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    initGitRepo(repoDir);
    const runPaths = seedUnlockedRun({
      tmpDir: tmp,
      runId: "sched_r4_01",
      workspaceDir: repoDir,
      hostVendor: "anthropic",
    });

    wtMgr = new WorktreeAnchorManager({ runPaths });
    const verifierCalls = [];
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCaps(),
      runStandaloneAskImpl: async (ws, opts) => {
        verifierCalls.push({ ws, opts });
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          driver: "agy-cli",
          outputText: JSON.stringify({
            verdict: "PASS",
            blockingDefectCount: 0,
            blockingDefects: [],
            summary: "Verified clean on frozen snapshot.",
          }),
          durationMs: 15,
        };
      },
    });

    const scheduler = new HeterogeneousScheduler({
      runPaths,
      dispatchAdapter: adapter,
      worktreeManager: wtMgr,
    });

    // 3a. Post-unlock out-of-membrane tamper in default `revoke` mode blocks completion gate
    fs.writeFileSync(path.join(repoDir, "artifacts", "build.out"), "tampered-outside-membrane\n", "utf8");
    await assert.rejects(
      () => scheduler.runBlindVerification({ scope: "final", hostClaim: "All good!" }),
      { code: "LOCKS_NOT_UNLOCKED" }
    );
    assert.equal(loadRunState(runPaths).tokens.lock_compile.state, TOKEN_STATES.REVOKED);
    assert.equal(verifierCalls.length, 0);

    // Re-unlock lock_compile, tamper again, verify `red_flag` mode puts HIGH-SEVERITY banner at top of dossier
    unlockCapabilityToken(runPaths, "lock_compile", {
      evidenceId: `ev_build_sched_r4_01`,
      artifactFingerprints: computeArtifactFingerprints(repoDir, ["artifacts/build.out"]),
    });
    fs.writeFileSync(path.join(repoDir, "artifacts", "build.out"), "tampered-second-time\n", "utf8");

    // Also pollute openai so writePollutedVendors = ["anthropic", "openai"]
    recordWritePollutedVendor(runPaths, {
      vendor: "openai",
      provider: "codex",
      model: "gpt-6.2-astra",
      actorRole: "subtask",
      action: "shared_write",
    });

    const milestoneRes = await scheduler.runBlindVerification({
      scope: "milestone",
      hostClaim: "Claiming everything is spotless",
      auditMode: "red_flag",
    });
    assert.equal(milestoneRes.ok, true);
    assert.equal(milestoneRes.verdict, "PASS");
    assert.equal(milestoneRes.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(milestoneRes.verifierVendor, "google", "Must strictly exclude polluted [anthropic, openai] and route to clean google");
    assert.equal(milestoneRes.hasRedFlags, true);
    assert.equal(verifierCalls.length, 1);
    assert.equal(verifierCalls[0].opts.isolationMode, "read-only");
    assert.equal(verifierCalls[0].opts.fallback, "none");
    assert.notEqual(normSlash(verifierCalls[0].ws), normSlash(repoDir), "Blind verifier must run on frozen worktree, not live workspace");
    assert.ok(
      verifierCalls[0].opts.prompt.startsWith("========================================================================"),
      "Red flag banner must appear at very top (index 0) of verification dossier"
    );
    assert.match(verifierCalls[0].opts.prompt, /HIGH-SEVERITY RED FLAG ALERT/);
    assert.match(verifierCalls[0].opts.prompt, /UNTRUSTED_EXECUTION_CLAIM/);

    // Re-unlock cleanly so artifact fingerprint matches
    unlockCapabilityToken(runPaths, "lock_compile", {
      evidenceId: `ev_build_sched_r4_01`,
      artifactFingerprints: computeArtifactFingerprints(repoDir, ["artifacts/build.out"]),
    });

    // 3b. Pollute the 3rd vendor (google) -> ZERO clean vendors left -> FAIL CLOSED to awaiting_ruling (NEVER self-review!)
    recordWritePollutedVendor(runPaths, {
      vendor: "google",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      actorRole: "subtask",
      action: "shared_write",
    });

    const callsBeforeExhaustion = verifierCalls.length;
    const escalated = await scheduler.runBlindVerification({ scope: "final" });
    assert.equal(escalated.ok, false);
    assert.equal(escalated.verdict, "ESCALATED_NO_CLEAN_VERIFIER");
    assert.equal(escalated.code, "NO_CLEAN_HETEROGENEOUS_VENDOR");
    assert.equal(escalated.status, FLOW_STATES.AWAITING_RULING);
    assert.equal(verifierCalls.length, callsBeforeExhaustion, "Must NOT silently dispatch a polluted vendor");
    assert.ok(escalated.rulingId);
    assert.ok(escalated.frozenAnchorId);
    assert.equal(escalated.rulingCard.zeroComputeMode, true);
    assert.equal(escalated.rulingCard.timeoutMs, null);
    assert.doesNotMatch(JSON.stringify(escalated.rulingCard), /```/, "Master ruling card must be zero-code");

    const suspendedState = loadRunState(runPaths);
    assert.equal(suspendedState.status, FLOW_STATES.AWAITING_RULING);
    assert.equal(suspendedState.rulingSuspension.active, true);
    assert.equal(suspendedState.rulingSuspension.zeroComputeMode, true);
    assert.equal(
      fs.existsSync(suspendedState.worktreeAnchors.anchors[escalated.frozenAnchorId].path),
      true
    );

    // 3c. Master hot-injects explicit overrideAllowCleanSelfCheck: true -> resumes & delivers
    injectMasterRulingAmendment(runPaths, {
      amendmentId: "amd_override_01",
      rulingId: escalated.rulingId,
      selectedOptionId: "authorize_clean_override",
      masterDirective: "Authorized fresh-context override after reviewing evidence.",
      overrideAllowCleanSelfCheck: true,
    });

    const finalPass = await scheduler.runBlindVerification({ scope: "final" });
    assert.equal(finalPass.ok, true);
    assert.equal(finalPass.verdict, "PASS");
    assert.equal(finalPass.status, FLOW_STATES.DELIVERED);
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

test("4. HeterogeneousScheduler enforces 2-strike forced cold-start heterogeneous re-brain and non-monotonic blocking defect hard circuit breaker (Redline #5)", async () => {
  const tmp = makeTempDir("af-v2-sched-r5-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    initGitRepo(repoDir);
    const runPaths = seedUnlockedRun({
      tmpDir: tmp,
      runId: "sched_r5_01",
      workspaceDir: repoDir,
      hostVendor: "anthropic",
    });

    // Tag stuck host session ID
    mutateRunState(runPaths, (s) => {
      s.verification.activeBrainSessionId = "sess_stuck_claude_01";
      return s;
    });

    wtMgr = new WorktreeAnchorManager({ runPaths });
    const cleanAnchor = wtMgr.createCleanroomAnchor({ lockId: "lock_compile", label: "clean_v1" });

    // Stuck host introduces messy broken patch in main workspace
    fs.writeFileSync(path.join(repoDir, "src", "stuck-patch.js"), "throw new Error('bandaid');\n", "utf8");

    let verifierRound = 0;
    const rebrainCalls = [];
    const verifierVendorsUsed = [];
    const criticTriggerReasons = [];

    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCaps(),
      runStandaloneAskImpl: async (ws, opts) => {
        if (opts.metadata?.coldStart === true) {
          rebrainCalls.push({ ws, opts });
          return {
            ok: true,
            target: { provider: "codex", model: "gpt-6.2-astra" },
            vendor: "openai",
            driver: "codex-cli",
            outputText: "Cold-start rebuild completed cleanly from cleanroom baseline.",
            durationMs: 20,
          };
        }

        verifierRound += 1;
        verifierVendorsUsed.push(opts.targetOverride);
        // Round 1: 3 defects; Round 2: 3 defects (triggers 2-strike re-brain!);
        // Round 3 (post-rebrain): 3 defects -> violates strict monotonic decrease (3 >= 3) -> HALT!
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          driver: "agy-cli",
          outputText: JSON.stringify({
            verdict: "FAIL",
            blockingDefectCount: 3,
            blockingDefects: [
              { id: "D1", severity: "P0", summary: "Broken state invariant in reducer", location: "src/app.js" },
              { id: "D2", severity: "P0", summary: "Missing boundary check", location: "src/app.js" },
              { id: "D3", severity: "P1", summary: "Resource handle leak", location: "src/app.js" },
            ],
            summary: `Round ${verifierRound}: 3 blocking structural defects remain.`,
          }),
          durationMs: 10,
        };
      },
    });

    const mockCriticHub = {
      async generateNeutralCriticReport({ triggerReason }) {
        criticTriggerReasons.push(triggerReason);
        return { ok: true, triggerReason, reportId: "crit_mock_01" };
      },
    };

    const scheduler = new HeterogeneousScheduler({
      runPaths,
      dispatchAdapter: adapter,
      worktreeManager: wtMgr,
      criticHub: mockCriticHub,
    });

    // Premature re-brain before 2 strikes MUST fail closed
    await assert.rejects(() => scheduler.triggerForcedRebrain(), {
      code: "REJECTION_THRESHOLD_NOT_MET",
    });

    const terminatedCalls = [];
    const oldSessionTerminator = async (info) => {
      terminatedCalls.push(info);
      return { terminated: true, terminatedSessionId: info.sessionId };
    };

    // Strike 1: rejected (3 defects), preserves continuous host mind (no re-brain yet)
    const r1 = await scheduler.runBlindVerification({
      scope: "final",
      autoRebrain: true,
      oldSessionTerminator,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.verdict, "FAIL");
    assert.equal(r1.blockingDefectCount, 3);
    assert.equal(r1.rebrainRequired, false);
    assert.equal(r1.rebrainTriggered, false);
    assert.equal(r1.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(terminatedCalls.length, 0);

    // Strike 2: rejected (3 defects) -> triggers 2-strike forced cold-start heterogeneous re-brain!
    const r2 = await scheduler.runBlindVerification({
      scope: "final",
      autoRebrain: true,
      oldSessionTerminator,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.rebrainRequired, true);
    assert.equal(r2.rebrainTriggered, true);
    assert.equal(r2.status, FLOW_STATES.AUTONOMOUS);

    // Verify physical termination of stuck host session
    assert.equal(terminatedCalls.length, 1);
    assert.equal(terminatedCalls[0].sessionId, "sess_stuck_claude_01");
    assert.equal(terminatedCalls[0].vendor, "anthropic");
    assert.equal(r2.rebrainResult.terminatedOldSession, true);
    assert.equal(r2.rebrainResult.terminatedSessionId, "sess_stuck_claude_01");

    // Verify heterogeneous vendor switch (anthropic -> openai) preserving google as clean verifier!
    assert.equal(r2.rebrainResult.previousBrainVendor, "anthropic");
    assert.equal(r2.rebrainResult.newBrainVendor, "openai");
    assert.deepEqual(r2.rebrainResult.reservedCleanVendors, ["google"]);
    assert.equal(rebrainCalls.length, 1);

    // Verify cleanroom reset: messy stuck-patch.js from main workspace is ABSENT in reset worktree!
    const resetPath = r2.rebrainResult.cleanroomAnchor.path;
    assert.equal(r2.rebrainResult.sourceAnchorId, cleanAnchor.anchor.anchorId);
    assert.equal(normSlash(rebrainCalls[0].ws), normSlash(resetPath));
    assert.equal(fs.existsSync(path.join(resetPath, "src", "stuck-patch.js")), false);
    assert.equal(fs.existsSync(path.join(resetPath, "artifacts", "sync.stamp")), true);

    // Verify compact 1-page high-SNR handover brief
    assert.ok(r2.rebrainResult.handoverBriefLength <= 3500);
    assert.match(r2.rebrainResult.handoverBrief, /lock_compile/);
    assert.match(r2.rebrainResult.handoverBrief, /D1/);
    assert.match(r2.rebrainResult.handoverBrief, /Zero Prior Session History/);

    // Verify state tracking
    const postRebrainState = loadRunState(runPaths);
    assert.equal(postRebrainState.verification.rebrainCount, 1);
    assert.equal(postRebrainState.verification.priorBlockingDefectCount, 3);
    assert.equal(postRebrainState.verification.consecutiveRejections, 0);
    assert.equal(postRebrainState.verification.activeBrainVendor, "openai");
    assert.deepEqual(postRebrainState.writePollutedVendors, ["anthropic", "openai"]);

    // Strike 3 (post-rebrain): blocking defects 3 >= 3 -> NON_MONOTONIC_DEFECTS hard circuit breaker!
    const r3 = await scheduler.runBlindVerification({ scope: "final", autoRebrain: true });
    assert.equal(r3.ok, false);
    assert.equal(r3.code, "NON_MONOTONIC_DEFECTS");
    assert.equal(r3.circuitBreakerTripped, true);
    assert.equal(r3.status, FLOW_STATES.HALTED);
    assert.equal(r3.monotonicCheck.violated, true);
    assert.equal(r3.monotonicCheck.priorCount, 3);
    assert.equal(r3.monotonicCheck.currentCount, 3);
    assert.deepEqual(criticTriggerReasons, ["NON_MONOTONIC_DEFECTS"]);

    const haltedState = loadRunState(runPaths);
    assert.equal(haltedState.status, FLOW_STATES.HALTED);
    assert.equal(haltedState.haltReason, "NON_MONOTONIC_DEFECTS");

    const spine = readSpine(runPaths);
    assert.equal(spine.intact, true);
    assert.ok(spine.entries.some((e) => e.type === SPINE_EVENT_TYPES.REBRAIN_TRIGGERED));
    assert.ok(spine.entries.some((e) => e.type === SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED));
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

test("5. HeterogeneousScheduler executes concurrent dual-worktree parallel race, 3rd-vendor blind review, immediate loser abort, atomic winner merge & zero-residue teardown (Redline #6)", async () => {
  const tmp = makeTempDir("af-v2-sched-r6-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    initGitRepo(repoDir);
    const runPaths = seedUnlockedRun({
      tmpDir: tmp,
      runId: "sched_r6_01",
      workspaceDir: repoDir,
      hostVendor: "anthropic",
    });

    wtMgr = new WorktreeAnchorManager({ runPaths });
    const cleanAnchor = wtMgr.createCleanroomAnchor({ lockId: "lock_compile", label: "race_base" });

    // Unrelated file added to main workspace after cleanroom freeze (must survive adoption untouched!)
    fs.mkdirSync(path.join(repoDir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "notes", "keep-me.txt"), "do not overwrite\n", "utf8");

    let activeRacers = 0;
    let peakConcurrentRacers = 0;
    let loserAborted = false;
    const racerDispatches = [];
    const blindReviews = [];

    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCaps(),
      runStandaloneAskImpl: async (ws, opts) => {
        if (opts.metadata?.role === "parallel_racer") {
          activeRacers += 1;
          peakConcurrentRacers = Math.max(peakConcurrentRacers, activeRacers);
          racerDispatches.push({
            ws: normSlash(ws),
            targetOverride: opts.targetOverride,
            branchId: opts.metadata.branchId,
            isolationMode: opts.isolationMode,
          });

          try {
            // Confirm cleanroom uncommitted artifact was faithfully materialized into each racer worktree
            assert.equal(
              fs.readFileSync(path.join(ws, "artifacts", "sync.stamp"), "utf8"),
              "sync-clean-v1\n"
            );

            if (opts.targetOverride.startsWith("claude:")) {
              // Slow loser branch (anthropic): writes junk in its own isolated worktree and waits until aborted
              fs.writeFileSync(path.join(ws, "src", "loser-trash.js"), "export const trash = true;\n", "utf8");
              fs.writeFileSync(path.join(ws, "src", "app.js"), "export const version = 'broken-loser';\n", "utf8");
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, 2000);
                if (opts.abortSignal) {
                  if (opts.abortSignal.aborted) {
                    loserAborted = true;
                    clearTimeout(timer);
                    resolve();
                    return;
                  }
                  opts.abortSignal.addEventListener(
                    "abort",
                    () => {
                      loserAborted = true;
                      clearTimeout(timer);
                      resolve();
                    },
                    { once: true }
                  );
                }
              });
              return {
                ok: false,
                target: { provider: "claude", model: "claude-opus-5-5" },
                vendor: "anthropic",
                errorCode: "ABORTED",
                error: "Aborted by parallel race winner",
              };
            }

            // Fast winner branch (openai): small delay to guarantee genuine concurrent overlap with slow branch
            await new Promise((r) => setTimeout(r, 40));
            fs.writeFileSync(path.join(ws, "src", "app.js"), "export const version = 'winner-v3';\n", "utf8");
            fs.writeFileSync(path.join(ws, "src", "winner-feature.js"), "export const feature = 42;\n", "utf8");
            fs.rmSync(path.join(ws, "src", "obsolete.js"));
            return {
              ok: true,
              target: { provider: "codex", model: "gpt-6.2-astra" },
              vendor: "openai",
              driver: "codex-cli",
              outputText: "Implemented clean winner fix and removed obsolete module.",
              durationMs: 40,
            };
          } finally {
            activeRacers -= 1;
          }
        }

        if (opts.metadata?.role === "race_blind_verifier") {
          blindReviews.push({
            ws: normSlash(ws),
            targetOverride: opts.targetOverride,
            isolationMode: opts.isolationMode,
            fallback: opts.fallback,
          });
          // Must strictly route to 3rd clean vendor (google), NEVER anthropic or openai!
          assert.equal(opts.targetOverride, "antigravity:gemini-4-neon-high");
          assert.equal(opts.isolationMode, "read-only");
          assert.equal(opts.fallback, "none");
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            driver: "agy-cli",
            outputText: JSON.stringify({
              verdict: "PASS",
              blockingDefectCount: 0,
              blockingDefects: [],
              summary: "Independent 3rd-vendor blind review passed winner branch.",
            }),
            durationMs: 12,
          };
        }

        throw new Error(`Unexpected dispatch role: ${opts.metadata?.role}`);
      },
    });

    const scheduler = new HeterogeneousScheduler({
      runPaths,
      dispatchAdapter: adapter,
      worktreeManager: wtMgr,
    });

    const raceRes = await scheduler.runParallelRace({
      problemBrief: "Solve deep-water architectural bottleneck and remove src/obsolete.js.",
      sourceAnchorId: cleanAnchor.anchor.anchorId,
      objectiveToolCheck: async ({ worktreePath, vendor }) => {
        const appContent = fs.readFileSync(path.join(worktreePath, "src", "app.js"), "utf8");
        const ok = appContent.includes("winner-v3") && fs.existsSync(path.join(worktreePath, "src", "winner-feature.js"));
        return { ok, vendor, checkedPath: worktreePath };
      },
    });

    // Verify genuine concurrent execution of 2 distinct heterogeneous vendors on isolated worktrees
    assert.equal(raceRes.ok, true);
    assert.equal(peakConcurrentRacers, 2, "Both heterogeneous racers must execute concurrently");
    assert.equal(racerDispatches.length, 2);
    assert.notEqual(racerDispatches[0].ws, racerDispatches[1].ws);
    assert.notEqual(racerDispatches[0].ws, normSlash(repoDir));
    assert.notEqual(racerDispatches[1].ws, normSlash(repoDir));
    assert.equal(loserAborted, true, "Losing branch must be aborted immediately once winner succeeds");

    // Verify clean 3rd-party blind review
    assert.equal(blindReviews.length, 1);
    assert.equal(raceRes.winner.vendor, "openai");
    assert.equal(raceRes.winner.blindReviewVendor, "google");
    assert.equal(raceRes.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(raceRes.subPhase, FLOW_SUBPHASES.ORCHESTRATING);
    assert.equal(raceRes.parallelRaceCount, 1);

    // Verify exact atomic net-delta adoption into main workspace
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8"), "export const version = 'winner-v3';\n");
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "winner-feature.js"), "utf8"), "export const feature = 42;\n");
    assert.equal(fs.existsSync(path.join(repoDir, "src", "obsolete.js")), false);
    assert.equal(fs.readFileSync(path.join(repoDir, "artifacts", "sync.stamp"), "utf8"), "sync-clean-v1\n");
    assert.equal(fs.readFileSync(path.join(repoDir, "notes", "keep-me.txt"), "utf8"), "do not overwrite\n");
    assert.equal(fs.existsSync(path.join(repoDir, "src", "loser-trash.js")), false);
    assert.equal(raceRes.postAdoptWorkspaceHash, computeSafeWorkspaceHash(repoDir).hash);

    // Verify ZERO residue on disk and in `git worktree list`
    assert.equal(raceRes.cleanedAnchorIds.length, 2);
    for (const d of racerDispatches) {
      assert.equal(fs.existsSync(d.ws), false, `Race worktree '${d.ws}' must be completely removed`);
    }
    const worktreesAfterRace = listLinkedGitWorktrees(repoDir, { knownGitRepo: true });
    // Only main repo + cleanroom anchor should exist (zero race worktrees!)
    assert.equal(worktreesAfterRace.length, 2);

    // Verify writePollutedVendors recorded both write-participating racers while keeping google clean
    const finalState = loadRunState(runPaths);
    assert.deepEqual(finalState.writePollutedVendors, ["anthropic", "openai"]);

    // Verify Layer 1 Spine & Layer 2 Drawer integrity
    const drawerRead = readEvidenceDrawer(runPaths, raceRes.evidenceId);
    assert.equal(drawerRead.ok, true);
    assert.equal(drawerRead.drawer.payload.outcome, "winner_adopted");
    assert.equal(auditLedgerIntegrity(runPaths).ok, true);

    // 5b. Both-branches-fail parallel race cleans up ALL worktrees with ZERO residue
    const failAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCaps(),
      runStandaloneAskImpl: async (ws, opts) => ({
        ok: true,
        target: opts.targetOverride,
        vendor: opts.targetOverride.startsWith("claude:") ? "anthropic" : "openai",
        outputText: "Attempt failed objective checks.",
        durationMs: 5,
      }),
    });
    const failScheduler = new HeterogeneousScheduler({
      runPaths,
      dispatchAdapter: failAdapter,
      worktreeManager: wtMgr,
    });
    const failRace = await failScheduler.runParallelRace({
      problemBrief: "Impossible objective check test",
      sourceAnchorId: cleanAnchor.anchor.anchorId,
      objectiveToolCheck: async () => ({ ok: false, error: "tests failed" }),
    });
    assert.equal(failRace.ok, false);
    assert.equal(failRace.code, "PARALLEL_RACE_ALL_FAILED");
    assert.equal(failRace.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(failRace.cleanedAnchorIds.length, 2);
    for (const b of failRace.branches) {
      assert.equal(fs.existsSync(b.worktreePath), false, "Failed race worktree must leave zero residue");
    }
    assert.equal(listLinkedGitWorktrees(repoDir, { knownGitRepo: true }).length, 2);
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

test("6. Edge cases: injected membrane/criticHub hooks, preserveDiffs reset, strictly-decreasing post-rebrain pass, 2-polluted vendor reservation & parallel race fail-closed recovery", async () => {
  const tmp = makeTempDir("af-v2-sched-edge-");
  let wtMgr = null;
  try {
    const repoDir = path.join(tmp, "repo");
    initGitRepo(repoDir);
    const runPaths = seedUnlockedRun({
      tmpDir: tmp,
      runId: "sched_edge_01",
      workspaceDir: repoDir,
      hostVendor: "anthropic",
    });

    wtMgr = new WorktreeAnchorManager({ runPaths });
    const cleanAnchor = wtMgr.createCleanroomAnchor({ lockId: "lock_compile" });

    // Unknown anchorId throws UNKNOWN_ANCHOR_ID
    assert.throws(() => wtMgr.resetToCleanroomAnchor({ anchorId: "nonexistent_anchor" }), {
      code: "UNKNOWN_ANCHOR_ID",
    });

    // preserveDiffs: true overlays current workspace delta on top of cleanroom snapshot
    fs.writeFileSync(path.join(repoDir, "src", "incremental.js"), "export const keep = true;\n", "utf8");
    const preserved = wtMgr.resetToCleanroomAnchor({
      anchorId: cleanAnchor.anchor.anchorId,
      preserveDiffs: true,
    });
    assert.equal(fs.existsSync(path.join(preserved.anchor.path, "src", "incremental.js")), true);
    wtMgr.disposeAnchor(preserved.anchor.anchorId);

    // Pre-pollute openai too so writePollutedVendors = ["anthropic", "openai"] with only "google" clean
    recordWritePollutedVendor(runPaths, {
      vendor: "openai",
      provider: "codex",
      model: "gpt-6.2-astra",
      actorRole: "subtask",
    });

    let membraneAuditCalls = 0;
    const mockMembrane = {
      auditPostUnlockArtifacts() {
        membraneAuditCalls += 1;
        return { tampered: false, affectedLockIds: [], redFlags: [] };
      },
    };

    let verifySeq = 0;
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => threeVendorCaps(),
      runStandaloneAskImpl: async (ws, opts) => {
        if (opts.metadata?.coldStart === true) {
          return {
            ok: true,
            target: { provider: "codex", model: "gpt-6.2-astra" },
            vendor: "openai",
            outputText: "Fixed 1 of 3 defects cleanly.",
            durationMs: 10,
          };
        }
        verifySeq += 1;
        // Rounds 1 & 2: 3 defects -> triggers re-brain; Round 3: 2 defects (strictly decreased! 2 < 3 -> stays autonomous); Round 4: PASS -> delivered!
        if (verifySeq <= 2) {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              verdict: "FAIL",
              blockingDefectCount: 3,
              blockingDefects: [{ id: "D1", severity: "P0", summary: "Defect A" }],
              summary: "3 defects",
            }),
          };
        }
        if (verifySeq === 3) {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              verdict: "FAIL",
              blockingDefectCount: 2,
              blockingDefects: [{ id: "D2", severity: "P1", summary: "Remaining defect" }],
              summary: "Strictly decreased to 2 defects",
            }),
          };
        }
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          outputText: JSON.stringify({
            verdict: "PASS",
            blockingDefectCount: 0,
            blockingDefects: [],
            summary: "All blocking defects resolved.",
          }),
        };
      },
    });

    const scheduler = new HeterogeneousScheduler({
      runPaths,
      dispatchAdapter: adapter,
      worktreeManager: wtMgr,
      membrane: mockMembrane,
    });

    // Strike 1 & Strike 2 -> re-brain MUST pick openai (!== anthropic) while preserving google as clean verifier!
    await scheduler.runBlindVerification({ scope: "final", autoRebrain: true });
    const strike2 = await scheduler.runBlindVerification({ scope: "final", autoRebrain: true });
    assert.equal(membraneAuditCalls, 2);
    assert.equal(strike2.rebrainTriggered, true);
    assert.equal(strike2.rebrainResult.newBrainVendor, "openai");
    assert.deepEqual(strike2.rebrainResult.reservedCleanVendors, ["google"]);

    // Post-rebrain Round 3: 3 -> 2 strictly decreases -> NOT halted, stays autonomous!
    const round3 = await scheduler.runBlindVerification({ scope: "final", autoRebrain: false });
    assert.equal(round3.ok, false);
    assert.equal(round3.circuitBreakerTripped, false);
    assert.equal(round3.monotonicCheck.applicable, true);
    assert.equal(round3.monotonicCheck.violated, false);
    assert.equal(round3.status, FLOW_STATES.AUTONOMOUS);

    // Round 4: PASS -> delivered!
    const round4 = await scheduler.runBlindVerification({ scope: "final" });
    assert.equal(round4.ok, true);
    assert.equal(round4.status, FLOW_STATES.DELIVERED);

    // Separate run: verify injected criticHub.escalateNoCleanVerifier + parallel race fail-closed state recovery
    const runPaths2 = seedUnlockedRun({
      tmpDir: tmp,
      runId: "sched_edge_02",
      workspaceDir: repoDir,
      hostVendor: "anthropic",
    });
    recordWritePollutedVendor(runPaths2, { vendor: "openai" });
    recordWritePollutedVendor(runPaths2, { vendor: "google" });

    const wtMgr2 = new WorktreeAnchorManager({ runPaths: runPaths2 });
    const hubEscalations = [];
    const mockCriticHub = {
      async escalateNoCleanVerifier(info) {
        hubEscalations.push(info);
        return {
          ok: false,
          rulingId: "rul_hub_01",
          rulingCard: { title: "Hub escalated no clean verifier", zeroComputeMode: true },
        };
      },
    };
    const sched2 = new HeterogeneousScheduler({
      runPaths: runPaths2,
      dispatchAdapter: adapter,
      worktreeManager: wtMgr2,
      criticHub: mockCriticHub,
    });

    // Parallel race fails closed with NO_CLEAN_HETEROGENEOUS_VENDOR and restores subPhase=orchestrating (never stranded in rebraining!)
    await assert.rejects(
      () =>
        sched2.runParallelRace({
          problemBrief: "Cannot run without clean 3rd verifier",
          objectiveToolCheck: async () => ({ ok: true }),
          reserveCleanVerifier: true,
        }),
      { code: "NO_CLEAN_HETEROGENEOUS_VENDOR" }
    );
    const afterFailedRace = loadRunState(runPaths2);
    assert.equal(afterFailedRace.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(afterFailedRace.subPhase, FLOW_SUBPHASES.ORCHESTRATING);

    // Blind verification delegates to criticHub.escalateNoCleanVerifier & transitions cleanly to awaiting_ruling
    const esc = await sched2.runBlindVerification({ scope: "final" });
    assert.equal(hubEscalations.length, 1);
    assert.equal(esc.verdict, "ESCALATED_NO_CLEAN_VERIFIER");
    assert.equal(esc.status, FLOW_STATES.AWAITING_RULING);
    assert.equal(loadRunState(runPaths2).status, FLOW_STATES.AWAITING_RULING);

    wtMgr2.disposeAllDisposableAnchors({ keepFrozen: false });
  } finally {
    if (wtMgr) {
      try {
        wtMgr.disposeAllDisposableAnchors({ keepFrozen: false });
      } catch {}
    }
    cleanupTempDir(tmp);
  }
});

test("6. 2-Vendor (Antigravity + Codex) peer cross-review parallel race via flow_verify_gate MCP entrypoint", async () => {
  const tmp = makeTempDir("af-2vendor-race-");
  try {
    const repoDir = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "external-state");
    initGitRepo(repoDir);

    const { AgentFlowMcpServer } = await import("../mcp-server.mjs");
    const reviewCalls = [];

    const twoVendorAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => ({
        drivers: [
          { driverId: "agy-cli", available: true, supportsProviders: ["antigravity"] },
          { driverId: "codex-cli", available: true, supportsProviders: ["codex"] },
        ],
        candidates: [
          { provider: "antigravity", model: "gemini-4-neon-high", vendor: "google" },
          { provider: "codex", model: "gpt-6.2-astra", vendor: "openai" },
        ],
      }),
      runStandaloneAskImpl: async (cwd, opts) => {
        if (opts.metadata?.role === "parallel_racer") {
          const isOpenAi = String(opts.targetOverride || "").startsWith("codex:");
          fs.writeFileSync(
            path.join(cwd, "src", "solution.mjs"),
            isOpenAi ? "export const winner = 'codex';\n" : "export const winner = 'agy';\n",
            "utf8"
          );
          return {
            ok: true,
            target: { provider: isOpenAi ? "codex" : "antigravity", model: isOpenAi ? "gpt-6.2-astra" : "gemini-4-neon-high" },
            vendor: isOpenAi ? "openai" : "google",
            outputText: "Implemented candidate fix in isolated worktree.",
          };
        }
        if (opts.metadata?.role === "race_blind_verifier") {
          const reviewerIsOpenAi = String(opts.targetOverride || "").startsWith("codex:");
          const reviewerVendor = reviewerIsOpenAi ? "openai" : "google";
          reviewCalls.push({ branchId: opts.metadata.branchId, reviewerVendor });
          return {
            ok: true,
            target: { provider: reviewerIsOpenAi ? "codex" : "antigravity", model: reviewerIsOpenAi ? "gpt-6.2-astra" : "gemini-4-neon-high" },
            vendor: reviewerVendor,
            parsedOutput: { verdict: "PASS", blockingDefectCount: 0, blockingDefects: [], summary: "Cross-peer verified." },
            outputText: '{"verdict":"PASS","blockingDefectCount":0,"blockingDefects":[],"summary":"Cross-peer verified."}',
          };
        }
        return { ok: false, error: "Unexpected call" };
      },
    });

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: repoDir,
      stateDir,
      dispatchAdapter: twoVendorAdapter,
    });

    const compiled = await server.invokeTool("flow_anchor_compile", {
      intent: "Sync baseline and resolve deep-water bottleneck",
      workspaceDir: repoDir,
    });
    await server.invokeTool("flow_anchor_seal", {
      runId: "flow_2vendor_race_01",
      contract: compiled.draft,
      hostVendor: "google",
      workspaceDir: repoDir,
      stateDir,
    });

    const raceOut = await server.invokeTool("flow_verify_gate", {
      runId: "flow_2vendor_race_01",
      triggerParallelRace: true,
      allowPeerCrossReview: true,
      raceProblemBrief: "Solve tricky bottleneck in parallel across Antigravity and Codex",
      raceCheckCommand: `"${process.execPath}" -e "process.exit(require('fs').existsSync('src/solution.mjs') ? 0 : 1)"`,
      workspaceDir: repoDir,
      stateDir,
    });

    assert.equal(raceOut.ok, true);
    assert.ok(raceOut.winner);
    // Strict cross-vendor guarantee: winner vendor MUST NOT equal its blind reviewer vendor!
    assert.notEqual(raceOut.winner.vendor, raceOut.winner.blindReviewVendor);
    assert.equal(fs.existsSync(path.join(repoDir, "src", "solution.mjs")), true);
    for (const rc of reviewCalls) {
      if (rc.branchId.endsWith("_google")) assert.equal(rc.reviewerVendor, "openai");
      if (rc.branchId.endsWith("_openai")) assert.equal(rc.reviewerVendor, "google");
    }
  } finally {
    cleanupTempDir(tmp);
  }
});

test("7. Universal Harness & Solo-Subscription Topologies: child-worktree verify block, solo 1-vendor cleanroom opt-in vs 2-vendor full-pollution fail-closed", async () => {
  const tmp = makeTempDir("af-v2-solo-and-child-");
  try {
    const repoDir = path.join(tmp, "repo");
    const childDir = path.join(tmp, "child-wt");
    const stateDir = path.join(tmp, "state");
    initGitRepo(repoDir);
    fs.mkdirSync(childDir, { recursive: true });
    const { AgentFlowMcpServer } = await import("../mcp-server.mjs");

    // A. True 1-vendor solo-subscription machine (e.g. developer only has Claude Code installed)
    const soloCapabilities = () => ({
      drivers: [{ id: "claude-cli", available: true, supportsProviders: ["claude"] }],
      candidates: [{ provider: "claude", model: "claude-opus-4-6", vendor: "anthropic" }],
      roles: [],
      tierDefaults: {},
    });

    const soloAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: soloCapabilities,
      runStandaloneAskImpl: async () => ({
        ok: true,
        target: { provider: "claude", model: "claude-opus-4-6" },
        vendor: "anthropic",
        parsedOutput: { verdict: "PASS", blockingDefectCount: 0, blockingDefects: [], summary: "Solo cleanroom verified." },
        outputText: '{"verdict":"PASS","blockingDefectCount":0,"blockingDefects":[],"summary":"Solo cleanroom verified."}',
      }),
    });

    const soloServer = new AgentFlowMcpServer({
      defaultWorkspaceDir: repoDir,
      stateDir,
      dispatchAdapter: soloAdapter,
    });

    await soloServer.invokeTool("flow_blueprint", {
      action: "save",
      name: "Solo CC Workflow",
      contract: {
        intentSummary: "Solo developer workflow",
        locks: [
          { lockId: "lock_sync", kind: "tool_order", label: "Sync", toolName: "repo.sync", dependsOn: [] },
          { lockId: "lock_base", kind: "exit_metric", label: "Baseline", toolName: "workspace.baseline", dependsOn: ["lock_sync"] },
        ],
      },
      executionTopology: {
        independencePolicy: "single_vendor_cleanroom_fallback",
      },
      workspaceDir: repoDir,
      stateDir,
    });

    const soloLaunch = await soloServer.invokeTool("flow_blueprint", {
      action: "launch",
      ref: "Solo CC Workflow",
      runId: "run_solo_cc_01",
      hostVendor: "anthropic",
      workspaceDir: repoDir,
      stateDir,
    });
    assert.equal(soloLaunch.ok, true);

    await soloServer.invokeTool("flow_tool_invoke", { runId: "run_solo_cc_01", lockId: "lock_sync" });
    await soloServer.invokeTool("flow_tool_invoke", { runId: "run_solo_cc_01", lockId: "lock_base" });

    // Child worktree verification request MUST fail closed with CHILD_WORKSPACE_UNMERGED
    const childVer = await soloServer.invokeTool("flow_verify_gate", {
      runId: "run_solo_cc_01",
      scope: "final",
      workspaceDir: childDir,
    });
    assert.equal(childVer.ok, false);
    assert.equal(childVer.code, "CHILD_WORKSPACE_UNMERGED");

    // Canonical verification succeeds in isolated cleanroom session on 1-vendor machine
    const soloVer = await soloServer.invokeTool("flow_verify_gate", {
      runId: "run_solo_cc_01",
      scope: "final",
    });
    assert.equal(soloVer.ok, true);
    assert.equal(soloVer.verdict, "PASS");
    assert.equal(soloVer.status, FLOW_STATES.DELIVERED);

    // B. Multi-vendor machine (anthropic + openai) where BOTH vendors are polluted MUST STILL fail closed (Redline #4)!
    const twoVendorCaps = () => ({
      drivers: [
        { id: "claude-cli", available: true, supportsProviders: ["claude"] },
        { id: "codex-cli", available: true, supportsProviders: ["codex"] },
      ],
      candidates: [
        { provider: "claude", model: "claude-opus-4-6", vendor: "anthropic" },
        { provider: "codex", model: "gpt-6.2-astra", vendor: "openai" },
      ],
      roles: [],
      tierDefaults: {},
    });
    const twoVendorServer = new AgentFlowMcpServer({
      defaultWorkspaceDir: repoDir,
      stateDir,
      dispatchAdapter: createDispatchAdapter({
        getDispatchCapabilitiesImpl: twoVendorCaps,
        runStandaloneAskImpl: async () => ({
          ok: true,
          target: { provider: "claude", model: "claude-opus-4-6" },
          vendor: "anthropic",
          outputText: '{"verdict":"PASS","blockingDefectCount":0}',
        }),
      }),
    });

    await twoVendorServer.invokeTool("flow_blueprint", {
      action: "launch",
      ref: "Solo CC Workflow",
      runId: "run_2v_both_polluted",
      hostVendor: "anthropic",
      externalWriteVendors: ["openai"],
      workspaceDir: repoDir,
      stateDir,
    });
    await twoVendorServer.invokeTool("flow_tool_invoke", { runId: "run_2v_both_polluted", lockId: "lock_sync" });
    await twoVendorServer.invokeTool("flow_tool_invoke", { runId: "run_2v_both_polluted", lockId: "lock_base" });

    const blockedTwoVendor = await twoVendorServer.invokeTool("flow_verify_gate", {
      runId: "run_2v_both_polluted",
      scope: "final",
    });
    assert.equal(blockedTwoVendor.ok, false);
    assert.equal(blockedTwoVendor.code, "NO_CLEAN_HETEROGENEOUS_VENDOR");
    assert.equal(blockedTwoVendor.status, FLOW_STATES.AWAITING_RULING);
  } finally {
    cleanupTempDir(tmp);
  }
});
