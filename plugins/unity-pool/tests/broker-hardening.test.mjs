/**
 * Broker Hardening, Zero-Coupling, Cross-Repo Warm-Idle Eviction, Fail-Closed Process Scan,
 * Slot Quarantine, BatchExecuteMethodDriver NUnit Flattening, & Reverse-Scan >600 Receipt Tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BROKER_CODES, PoolBroker } from "../broker/pool-broker.mjs";
import { appendAttestationReceipt, findReceiptById, getTrustedReceiptDir, listRecentReceipts } from "../broker/receipt-store.mjs";
import { cleanSideEffects, inspectSlotBorrowSafety, listKnownWorktrees, loadRepoPoolJson, loadRepoState, saveRepoState } from "../broker/slots.mjs";
import { isPoolManagedCommandLine, normKey, resolveGitRoots } from "../broker/process-scan.mjs";
import { ensurePoolWorktreeInitialized, syncWorkingTreeToSlot } from "../broker/sync.mjs";
import { canonicalizeHashPolicy, computeWorkspaceHash } from "../broker/workspace-hash.mjs";
import { loadGlobalActive, stopReservedSlotOutsideLock } from "../broker/reaper.mjs";
import { MockUnityDriver } from "../drivers/mock-driver.mjs";
import { BatchExecuteMethodDriver, parseBatchCompileLog, parseNUnitXml } from "../drivers/batch-execute-driver.mjs";
import { UniCliDriver, computeUniCliPipe, parseUniCliResult } from "../drivers/unicli-driver.mjs";
import { assertValidDriver } from "../drivers/driver-interface.mjs";
import { validateByName } from "../../agent-dispatch/schemas/schema-validator.mjs";
import { computeRecordSha256 } from "../../agent-dispatch/core/receipt-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(__dirname, "../../..");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "upm-harden-"));
let seq = 0;

function createTempRepo(prefix = "h") {
  const base = path.join(TMP_ROOT, `${prefix}${++seq}`);
  const repoDir = path.join(base, "r");
  const stateDir = path.join(base, "s");
  const receiptDir = path.join(base, "c");
  fs.mkdirSync(path.join(repoDir, "Assets", "Scripts"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "ProjectSettings"), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(receiptDir, { recursive: true });

  fs.writeFileSync(path.join(repoDir, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.0.1f1\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "Game.cs"), "public class Game {}\n", "utf8");
  for (const args of [["init"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["add", "."], ["commit", "-m", "init"]]) {
    execFileSync("git", ["-C", repoDir, ...args], { stdio: "ignore" });
  }
  return { base, repoDir, stateDir, receiptDir };
}

function collectProductionMjsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "tests") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectProductionMjsFiles(full));
    else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

test("1. Static zero-coupling scan: ZERO forbidden workflow/project references in plugins/unity-pool production code", () => {
  const forbidden = [/agent-wf/i, /agent-dispatch/i, /docs\/wiki/i, /AGENTS\.md/i];
  const files = collectProductionMjsFiles(PKG_ROOT);
  assert.ok(files.length >= 12, `Expected >=12 production .mjs files, found ${files.length}`);
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    for (const re of forbidden) {
      assert.equal(re.test(src), false, `Forbidden token ${re} found in ${path.relative(PKG_ROOT, f)}`);
    }
  }
});

test("2. Cross-repo machine-wide quota tracks warm-idle Unity editors & evicts warm-idle across repos under global->repo lock", async () => {
  const repoA = createTempRepo("qA");
  const repoB = createTempRepo("qB");
  const sharedState = repoA.stateDir;

  const brokerA = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: sharedState }),
    stateBaseDir: sharedState,
    receiptBaseDir: repoA.receiptDir,
    sessionId: "sess-repo-A",
    globalConfigOverrides: { maxConcurrentUnity: 1 },
  });
  const brokerB = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: sharedState }),
    stateBaseDir: sharedState,
    receiptBaseDir: repoB.receiptDir,
    sessionId: "sess-repo-B",
    globalConfigOverrides: { maxConcurrentUnity: 1 },
  });

  // Repo A acquires the single global slot -> Repo B (waitSec=0) MUST fail with QUEUE_TIMEOUT
  const acqA = await brokerA.acquire({ repo: repoA.repoDir, slot: "wt1", mode: "headless" });
  assert.equal(acqA.ok, true);
  await assert.rejects(
    () => brokerB.acquire({ repo: repoB.repoDir, slot: "wt1", mode: "headless", waitSec: 0 }),
    (err) => err.code === BROKER_CODES.QUEUE_TIMEOUT
  );

  // Repo A releases WITHOUT stopping Unity -> _mq/active.json MUST retain slot as 'warm-idle'!
  await brokerA.release({ repo: repoA.repoDir, slot: "wt1", stop: false });
  const quotaDir = path.join(sharedState, "_mq");
  const gaAfterRel = loadGlobalActive(quotaDir);
  const warmEntries = Object.values(gaAfterRel.slots).filter((s) => s.state === "warm-idle");
  assert.equal(warmEntries.length, 1, `Expected warm-idle entry in _mq/active.json, got ${JSON.stringify(gaAfterRel)}`);

  // Repo B now acquires with maxConcurrentUnity=1 -> evicts Repo A's warm-idle Unity across repos and succeeds!
  const acqB = await brokerB.acquire({ repo: repoB.repoDir, slot: "wt1", mode: "headless", waitSec: 0 });
  assert.equal(acqB.ok, true);
  const gaAfterB = loadGlobalActive(quotaDir);
  assert.equal(Object.keys(gaAfterB.slots).length, 1);
  assert.equal(Object.values(gaAfterB.slots)[0].repoRoot, acqB.lease.syncedFrom);
  await brokerB.release({ repo: repoB.repoDir, slot: "wt1", stop: true });
});

test("3. Fail-closed discoverProcesses(): PROCESS_SCAN_UNAVAILABLE blocks status, acquire, and doctor (never fakes 0 editors)", async () => {
  const { repoDir, stateDir, receiptDir } = createTempRepo("failclosed");
  const brokenDriver = new MockUnityDriver({ stateBaseDir: stateDir, failProcessScan: true });
  const broker = new PoolBroker({ driver: brokenDriver, stateBaseDir: stateDir, receiptBaseDir: receiptDir });

  await assert.rejects(() => broker.status({ repo: repoDir }), (e) => e.code === BROKER_CODES.PROCESS_SCAN_UNAVAILABLE);
  await assert.rejects(() => broker.acquire({ repo: repoDir, slot: "wt1" }), (e) => e.code === BROKER_CODES.PROCESS_SCAN_UNAVAILABLE);
  await assert.rejects(() => broker.doctor({ repo: repoDir }), (e) => e.code === BROKER_CODES.PROCESS_SCAN_UNAVAILABLE);
});

test("4. taintedSlots quarantine enforced on EXPLICIT slot requests and recoverable via doctor(clearTainted=true)", async () => {
  const { repoDir, stateDir, receiptDir } = createTempRepo("taint");
  // Inject unclean close() on release to quarantine wt1
  const flakyDriver = new MockUnityDriver({ stateBaseDir: stateDir });
  const origClose = flakyDriver.close.bind(flakyDriver);
  flakyDriver.close = async (handle, disp) => {
    if (disp === "release") return { clean: false, error: "Simulated PlayMode.Exit hang" };
    return origClose(handle, disp);
  };

  const broker = new PoolBroker({ driver: flakyDriver, stateBaseDir: stateDir, receiptBaseDir: receiptDir, sessionId: "sess-taint" });
  await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  const rel = await broker.release({ repo: repoDir, slot: "wt1", stop: false });
  assert.equal(rel.details[0].tainted, true);

  // Switch back to healthy driver; EXPLICIT request for quarantined wt1 MUST fail with SLOT_QUARANTINED!
  const healthyBroker = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: stateDir }),
    stateBaseDir: stateDir,
    receiptBaseDir: receiptDir,
    sessionId: "sess-taint-2",
  });
  await assert.rejects(
    () => healthyBroker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );

  // Stop the warm Unity on wt1, then inspect via doctor (without clearTainted) -> still quarantined
  await healthyBroker.stopManaged({ repo: repoDir, slot: "wt1" });
  const docInspect = await healthyBroker.doctor({ repo: repoDir, fix: true, clearTainted: false });
  assert.ok(docInspect.actions.some((a) => a.issue === "quarantined_slot" && a.fixed === false));

  // Clear quarantine via doctor(clearTainted=true) -> wt1 is borrowable again!
  const docClear = await healthyBroker.doctor({ repo: repoDir, fix: true, clearTainted: true });
  assert.ok(docClear.actions.some((a) => a.issue === "quarantined_slot" && a.fixed === true));
  const acqOk = await healthyBroker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  assert.equal(acqOk.ok, true);
  await healthyBroker.release({ repo: repoDir, slot: "wt1", stop: true });
});

test("5. BatchExecuteMethodDriver & UniCliDriver 6-method contracts + flat NUnit metrics -> 0-error AttestationReceipt v1.0.0", () => {
  const batch = assertValidDriver(new BatchExecuteMethodDriver());
  const unicli = assertValidDriver(new UniCliDriver());
  assert.equal(batch.capabilities().headlessOneShot, true);
  assert.equal(batch.capabilities().requiresPlugin, false);
  assert.equal(unicli.capabilities().persistentEditor, true);
  assert.match(computeUniCliPipe("D:/Sample/Game"), /^unicli-[0-9a-f]{8}$/);

  const argv = batch.buildBatchArgv("C:/proj", "test_editmode", { groupNames: "CoreTests" }, { logPath: "u.log", resultsXmlPath: "n.xml" });
  assert.ok(argv.includes("-runTests") && argv.includes("EditMode") && argv.includes("-testFilter") && argv.includes("CoreTests"));

  // NUnit XML flattening (normal pass, zero tests, and all-skipped must report executed=0!)
  const nunitPass = parseNUnitXml('<test-run id="2" total="12" passed="12" failed="0" skipped="0">', "EditMode");
  assert.deepEqual(nunitPass.metrics, { executed: 12, passed: 12, failed: 0, skipped: 0 });
  assert.equal(nunitPass.semantic.assertionsPassed, true);

  const nunitZero = parseNUnitXml('<test-run id="2" total="0" passed="0" failed="0" skipped="0">', "EditMode");
  assert.equal(nunitZero.metrics.executed, 0);
  assert.equal(nunitZero.semantic.assertionsPassed, false);

  const nunitAllSkipped = parseNUnitXml('<test-run id="2" total="5" passed="0" failed="0" skipped="5">', "EditMode");
  assert.deepEqual(nunitAllSkipped.metrics, { executed: 0, passed: 0, failed: 0, skipped: 5 });
  assert.equal(nunitAllSkipped.semantic.assertionsPassed, false);

  const compileFail = parseBatchCompileLog("Assets/Foo.cs(10,2): error CS1002: ; expected\nScripts have compiler errors.", 1);
  assert.equal(compileFail.metrics.errors, 1);
  assert.equal(compileFail.semantic.assertionsPassed, false);

  // Verbatim real UniCLI build_player_compile & test_editmode log strings (from #47 audit)
  const buildFailWin = parseUniCliResult(
    "build_player_compile",
    1,
    "Player compilation failed for StandaloneWindows64 (20 errors, 3 warnings)",
    "",
    { target: "Android" }
  );
  assert.equal(buildFailWin.semantic.actualTarget, "StandaloneWindows64");
  assert.equal(buildFailWin.metrics.errors, 20);
  assert.equal(buildFailWin.metrics.warnings, 3);
  assert.equal(buildFailWin.semantic.assertionsPassed, false);

  const buildZeroAsm = parseUniCliResult(
    "build_player_compile",
    0,
    "Player compilation succeeded for Android (0 errors, 0 warnings, 0 assemblies)",
    "",
    { target: "Android" }
  );
  assert.equal(buildZeroAsm.semantic.actualTarget, "Android");
  assert.equal(buildZeroAsm.metrics.assembliesCompiled, 0);
  assert.equal(buildZeroAsm.semantic.assertionsPassed, false);

  const buildOkAndroid = parseUniCliResult(
    "build_player_compile",
    0,
    "Player compilation succeeded for Android (0 errors, 0 warnings, 20 assemblies)",
    "",
    { target: "Android" }
  );
  assert.equal(buildOkAndroid.semantic.actualTarget, "Android");
  assert.equal(buildOkAndroid.metrics.assembliesCompiled, 20);
  assert.equal(buildOkAndroid.semantic.assertionsPassed, true);

  // Missing target in output MUST fail closed (never echo params.target!)
  const buildMissingTarget = parseUniCliResult("build_player_compile", 0, "Compilation finished (0 errors, 20 assemblies)", "", {
    target: "Android",
  });
  assert.equal(buildMissingTarget.semantic.actualTarget, undefined);
  assert.equal(buildMissingTarget.semantic.assertionsPassed, false);

  const editFailedReal = parseUniCliResult(
    "test_editmode",
    1,
    "Tests failed: 141 passed, 2 failed, 0 skipped (143 total)",
    ""
  );
  assert.deepEqual(editFailedReal.metrics, { executed: 143, passed: 141, failed: 2, skipped: 0 });
  assert.equal(editFailedReal.semantic.assertionsPassed, false);

  const editZeroReal = parseUniCliResult("test_editmode", 0, "Tests passed: 0 passed, 0 failed, 0 skipped (0 total)", "");
  assert.deepEqual(editZeroReal.metrics, { executed: 0, passed: 0, failed: 0, skipped: 0 });
  assert.equal(editZeroReal.semantic.assertionsPassed, false);

  const editSkippedReal = parseUniCliResult("test_editmode", 0, "Tests passed: 0 passed, 0 failed, 5 skipped (5 total)", "");
  assert.deepEqual(editSkippedReal.metrics, { executed: 0, passed: 0, failed: 0, skipped: 5 });
  assert.equal(editSkippedReal.semantic.assertionsPassed, false);

  // Verify trailing /** -> / hashPolicy normalization parity
  assert.equal(
    canonicalizeHashPolicy({ ignorePaths: ["docs/wiki/**"] }).digest,
    canonicalizeHashPolicy({ ignorePaths: ["docs/wiki/"] }).digest
  );

  // Verify flattened BatchExecuteMethodDriver output writes a 0-error AttestationReceipt v1.0.0
  // AND its integrity.recordSha256 matches agent-wf/core/receipt-store.mjs computeRecordSha256 bit-for-bit!
  const { repoDir, receiptDir } = createTempRepo("batchrcpt");
  const snap = computeWorkspaceHash(repoDir, { ignorePaths: [], crlfTolerantPaths: [] });
  const rcpt = appendAttestationReceipt(receiptDir, {
    driverId: batch.id,
    sessionId: "batch-test",
    mode: "headless",
    mainRepoRoot: repoDir,
    executedPath: repoDir,
    headCommit: snap.headCommit,
    hashPolicyDigest: snap.hashPolicyDigest,
    preExecCodeHash: snap.hash,
    postExecCodeHash: snap.hash,
    drifted: false,
    checkId: "unity.editmode",
    challengeId: "chg_batch_123456",
    operation: "test_editmode",
    executable: "Unity.exe",
    argv,
    command: `Unity.exe ${argv.join(" ")}`,
    exitCode: 0,
    status: "pass",
    durationMs: 120,
    rawOutput: "NUnit pass",
    metrics: nunitPass.metrics,
    semantic: nunitPass.semantic,
  });
  const v = validateByName("attestation-receipt", rcpt);
  assert.equal(v.valid, true, JSON.stringify(v.errors));
  assert.equal(rcpt.outcome.metrics.executed, 12);
  assert.equal(rcpt.outcome.semantic.assertionsPassed, true);
  assert.equal(
    rcpt.integrity.recordSha256,
    computeRecordSha256(rcpt),
    "recordSha256 MUST match agent-wf/core/receipt-store.mjs canonicalJson digest bit-for-bit!"
  );
});

test("6. Full reverse-scan lookup finds genesis receipt #1 out of 620 receipts (NO slice(-500) cliff) + intact SHA-256 chain", () => {
  const { repoDir, receiptDir } = createTempRepo("revscan");
  const snap = computeWorkspaceHash(repoDir, { ignorePaths: [], crlfTolerantPaths: [] });
  const ids = [];
  let prevSha = null;

  for (let i = 0; i < 620; i++) {
    const r = appendAttestationReceipt(receiptDir, {
      driverId: "mock",
      sessionId: "chain-test",
      mainRepoRoot: repoDir,
      executedPath: repoDir,
      headCommit: snap.headCommit,
      hashPolicyDigest: snap.hashPolicyDigest,
      preExecCodeHash: snap.hash,
      postExecCodeHash: snap.hash,
      drifted: false,
      operation: "compile",
      executable: "mock-unity",
      argv: ["compile", String(i)],
      command: `mock-unity compile ${i}`,
      exitCode: 0,
      status: "pass",
      durationMs: 1,
      rawOutput: `ok ${i}`,
    });
    assert.equal(r.integrity.prevRecordSha256, prevSha);
    prevSha = r.integrity.recordSha256;
    ids.push(r.receiptId);
  }

  const first = findReceiptById(receiptDir, ids[0]);
  const mid = findReceiptById(receiptDir, ids[310]);
  const last = findReceiptById(receiptDir, ids[619]);
  assert.ok(first, "Genesis receipt #1 MUST be found past 600+ entries!");
  assert.equal(first.integrity.prevRecordSha256, null);
  assert.ok(mid);
  assert.ok(last);
  assert.equal(last.integrity.recordSha256, prevSha);
});

test("7. Declarative .unity-pool.json dry-run load verifies sideEffectRules & hooks without hardcoding", () => {
  const { repoDir } = createTempRepo("poolcfg");
  fs.writeFileSync(
    path.join(repoDir, ".unity-pool.json"),
    JSON.stringify(
      {
        schemaVersion: "1.0.0",
        driver: "unicli",
        mainPolicy: "attach-only",
        sideEffectRules: [
          { path: "ProjectSettings/ProjectSettings.asset", action: "restore-if-crlf-only" },
          { path: "ProjectSettings/ShaderGraphSettings.asset", action: "restore-if-crlf-only" },
          { path: "vendor/platform.txt", action: "restore-if-modified" },
        ],
        syncExcludePaths: [".agents/workspace/"],
        postInitHook: { windowsPowershell: "Write-Output 'post-init'" },
        postSyncHook: { windowsPowershell: "Write-Output 'post-sync'" },
      },
      null,
      2
    ),
    "utf8"
  );
  const cfg = loadRepoPoolJson(repoDir);
  assert.equal(cfg.schemaVersion, "1.0.0");
  assert.equal(cfg.driver, "unicli");
  assert.equal(cfg.mainPolicy, "attach-only");
  assert.ok(Array.isArray(cfg.sideEffectRules) && cfg.sideEffectRules.length >= 3);
  assert.ok(Array.isArray(cfg.syncExcludePaths) && cfg.syncExcludePaths.length >= 1);
  assert.ok(cfg.postInitHook?.windowsPowershell);
  assert.ok(cfg.postSyncHook?.windowsPowershell);
});

test("8. Overlapping exec + release serializes cleanly via executingOp, and mid-exec lease revocation throws LEASE_LOST with 0 receipts", async () => {
  const { repoDir, stateDir, receiptDir } = createTempRepo("conc");
  const broker = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: stateDir, simulatedDelayMs: 5 }),
    stateBaseDir: stateDir,
    receiptBaseDir: receiptDir,
    sessionId: "sess-conc-1",
  });
  const adminBroker = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: stateDir, simulatedDelayMs: 5 }),
    stateBaseDir: stateDir,
    receiptBaseDir: receiptDir,
    sessionId: "sess-admin-1",
  });

  // 8a. Concurrent exec + release on same lease serializes cleanly (release waits until exec finishes!)
  const acq1 = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  let execFinishedAt = 0;
  let releaseFinishedAt = 0;

  const execP = broker
    .exec({
      repo: repoDir,
      leaseId: acq1.lease.leaseId,
      operation: "compile",
      params: { delayMs: 280 },
      checkId: "unity.compile",
    })
    .then((res) => {
      execFinishedAt = Date.now();
      return res;
    });

  await new Promise((r) => setTimeout(r, 60));

  // Overlapping second exec MUST reject immediately with LEASE_BUSY
  await assert.rejects(
    () => broker.exec({ repo: repoDir, leaseId: acq1.lease.leaseId, operation: "compile" }),
    (err) => err.code === BROKER_CODES.LEASE_BUSY
  );

  // Non-waiting release (waitExecMs=0) MUST reject with LEASE_BUSY instead of tearing down slot mid-exec!
  await assert.rejects(
    () => broker.release({ repo: repoDir, slot: "wt1", leaseId: acq1.lease.leaseId, waitExecMs: 0 }),
    (err) => err.code === BROKER_CODES.LEASE_BUSY
  );

  // Normal release waits for executingOp to clear, then releases cleanly AFTER exec completes
  const relP = broker
    .release({ repo: repoDir, slot: "wt1", leaseId: acq1.lease.leaseId, waitExecMs: 5000 })
    .then((res) => {
      releaseFinishedAt = Date.now();
      return res;
    });

  const [execRes, relRes] = await Promise.all([execP, relP]);
  assert.equal(execRes.ok, true);
  assert.ok(execRes.receiptId, "Serialized exec must emit a valid receipt");
  assert.deepEqual(relRes.released, ["wt1"]);
  assert.ok(releaseFinishedAt >= execFinishedAt, `release (${releaseFinishedAt}) must finish after exec (${execFinishedAt})`);

  // 8b. Force-revoked lease mid-exec MUST fail with LEASE_LOST and emit ZERO AttestationReceipts!
  const storeDir = getTrustedReceiptDir(repoDir, receiptDir);
  const beforeCount = listRecentReceipts(storeDir, 0).length;

  const acq2 = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  const doomedExecP = broker.exec({
    repo: repoDir,
    leaseId: acq2.lease.leaseId,
    operation: "compile",
    params: { delayMs: 300 },
    checkId: "unity.compile",
  });

  await new Promise((r) => setTimeout(r, 60));
  const forceRel = await adminBroker.release({ repo: repoDir, slot: "wt1", force: true, stop: true });
  assert.deepEqual(forceRel.released, ["wt1"]);

  await assert.rejects(() => doomedExecP, (err) => err.code === BROKER_CODES.LEASE_LOST);
  const afterCount = listRecentReceipts(storeDir, 0).length;
  assert.equal(afterCount, beforeCount, "Lost-lease exec MUST NOT emit any AttestationReceipt!");
});

test("9. cleanSideEffects failure on release & real Git sync+rollback failure on acquire both quarantine taintedSlots", async () => {
  // 9a. cleanSideEffects failure on release (noSync: true) -> taintedSlots populated -> blocks subsequent acquire()
  const r1 = createTempRepo("sefail");
  const seCfg = { sideEffectRules: [{ path: "Assets/Generated/blocker.txt", mode: "restore-or-delete" }] };
  const broker1 = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: r1.stateDir }),
    stateBaseDir: r1.stateDir,
    receiptBaseDir: r1.receiptDir,
    sessionId: "sess-sefail-1",
    repoConfigOverrides: seCfg,
  });

  const acq1 = await broker1.acquire({ repo: r1.repoDir, slot: "wt1", mode: "headless", noSync: true });
  const blockerDir = path.join(acq1.lease.slotPath, "Assets", "Generated", "blocker.txt");
  fs.mkdirSync(blockerDir, { recursive: true });
  fs.writeFileSync(path.join(blockerDir, "nested.txt"), "cannot unlink dir via non-recursive rmSync\n", "utf8");

  const directSe = cleanSideEffects(acq1.lease.slotPath, seCfg);
  assert.equal(directSe.ok, false, "cleanSideEffects MUST report ok=false when unlink fails");
  assert.equal(directSe.errors.length, 1);

  const rel1 = await broker1.release({ repo: r1.repoDir, slot: "wt1", stop: true });
  assert.equal(rel1.details[0].tainted, true, JSON.stringify(rel1));
  assert.match(rel1.details[0].taintReason, /side_effect_cleanup_failed/);

  await assert.rejects(
    () => broker1.acquire({ repo: r1.repoDir, slot: "wt1", mode: "headless", noSync: true }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );

  // 9b. Real Git sync + rollback failure on acquire() -> taintedSlots populated BEFORE lease removed!
  const r2 = createTempRepo("syncfail");
  const broker2 = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: r2.stateDir }),
    stateBaseDir: r2.stateDir,
    receiptBaseDir: r2.receiptDir,
    sessionId: "sess-syncfail-1",
  });

  // First acquire+release initializes wt1 cleanly
  const initAcq = await broker2.acquire({ repo: r2.repoDir, slot: "wt1", mode: "headless" });
  const wt1Path = initAcq.lease.slotPath;
  await broker2.release({ repo: r2.repoDir, slot: "wt1", stop: true });

  // Modify main repo AND lock wt1's git index so BOTH syncWorkingTreeToSlot and its resetBorrowedSlot rollback fail!
  fs.writeFileSync(path.join(r2.repoDir, "Assets", "Scripts", "Game.cs"), "public class Game { int x = 1; }\n", "utf8");
  const wt1GitDir = execFileSync("git", ["--no-optional-locks", "-C", wt1Path, "rev-parse", "--path-format=absolute", "--git-dir"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const indexLockPath = path.join(wt1GitDir, "index.lock");
  fs.writeFileSync(indexLockPath, "locked\n", "utf8");

  try {
    await assert.rejects(
      () => broker2.acquire({ repo: r2.repoDir, slot: "wt1", mode: "headless", syncFrom: r2.repoDir }),
      (err) => Boolean(err.rollbackFailed)
    );
  } finally {
    fs.rmSync(indexLockPath, { force: true });
  }

  // Even after index.lock is removed, wt1 MUST remain quarantined in taintedSlots until doctor clears it!
  await assert.rejects(
    () => broker2.acquire({ repo: r2.repoDir, slot: "wt1", mode: "headless" }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );
});

test("10. Rollback failure on reused lease unconditionally revokes lease & global occupancy; taintedSlots double-gated in _pickCandidateSlot and _beginExecOnLease", async () => {
  const { repoDir, stateDir, receiptDir } = createTempRepo("reusetaint");
  const broker = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: stateDir }),
    stateBaseDir: stateDir,
    receiptBaseDir: receiptDir,
    sessionId: "sess-reuse-taint",
  });

  // 10a. Acquire wt1 cleanly and keep the lease alive (so the next acquire hits reused === true)
  const acq1 = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  const wt1Path = acq1.lease.slotPath;
  const wt1Key = normKey(wt1Path);
  const ctx = broker.createContext(repoDir);

  assert.equal(loadRepoState(ctx.dataDir, ctx.mainRepoRoot).leases[wt1Key]?.leaseId, acq1.lease.leaseId);
  assert.equal(loadGlobalActive(ctx.quotaDir).slots[wt1Key]?.state, "leased");

  // Mutate main repo + lock wt1's git index so forceSync on the REUSED lease fails both sync AND rollback
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "Game.cs"), "public class Game { int y = 2; }\n", "utf8");
  const wt1GitDir = execFileSync("git", ["--no-optional-locks", "-C", wt1Path, "rev-parse", "--path-format=absolute", "--git-dir"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const indexLockPath = path.join(wt1GitDir, "index.lock");
  fs.writeFileSync(indexLockPath, "locked\n", "utf8");

  try {
    await assert.rejects(
      () => broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless", forceSync: true }),
      (err) => Boolean(err.rollbackFailed)
    );
  } finally {
    fs.rmSync(indexLockPath, { force: true });
  }

  // Must mark taintedSlots AND unconditionally revoke slot lease, managedUnity, ownedLeases, and global occupancy!
  const stAfterFail = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
  const gaAfterFail = loadGlobalActive(ctx.quotaDir);
  assert.ok(stAfterFail.taintedSlots[wt1Key], "wt1 must be marked tainted after rollback failure on reused lease");
  assert.match(stAfterFail.taintedSlots[wt1Key].reason, /sync_rollback_failed/);
  assert.equal(stAfterFail.leases[wt1Key], undefined, "Reused lease MUST be unconditionally revoked on rollback failure");
  assert.equal(stAfterFail.managedUnity[wt1Key], undefined, "Managed Unity entry on quarantined slot must be cleared");
  assert.equal(gaAfterFail.slots[wt1Key], undefined, "Global occupancy (_mq/active.json) MUST be revoked on rollback failure");
  assert.equal(broker.ownedLeases.has(acq1.lease.leaseId), false, "ownedLeases must drop revoked lease");

  await assert.rejects(
    () => broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );
  await assert.rejects(
    () => broker.exec({ repo: repoDir, leaseId: acq1.lease.leaseId, operation: "compile" }),
    (err) => err.code === BROKER_CODES.LEASE_REQUIRED
  );

  // 10b. Double-gate defense-in-depth: even if a lease coexists with taintedSlots[wt1Key], BOTH _pickCandidateSlot
  //      (including its reuse branch) AND _beginExecOnLease MUST reject with SLOT_QUARANTINED!
  const cleared = await broker.doctor({ repo: repoDir, fix: true, clearTainted: true });
  assert.ok(cleared.actions.some((a) => a.issue === "quarantined_slot" && a.fixed === true));

  const acq2 = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  const stWithTaint = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
  stWithTaint.taintedSlots[wt1Key] = {
    slotId: "wt1",
    slotPath: wt1Path,
    reason: "injected_quarantine_double_gate",
    taintedAt: new Date().toISOString(),
  };
  saveRepoState(ctx.dataDir, stWithTaint);

  // _pickCandidateSlot reuse branch (auto and explicit wt1) MUST throw SLOT_QUARANTINED
  assert.throws(
    () =>
      broker._pickCandidateSlot({
        requestedSlot: "auto",
        mode: "headless",
        willSync: true,
        ctx,
        repoState: loadRepoState(ctx.dataDir, ctx.mainRepoRoot),
        runningProcs: [],
      }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );
  assert.throws(
    () =>
      broker._pickCandidateSlot({
        requestedSlot: "wt1",
        mode: "headless",
        willSync: true,
        ctx,
        repoState: loadRepoState(ctx.dataDir, ctx.mainRepoRoot),
        runningProcs: [],
      }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );
  await assert.rejects(
    () => broker.acquire({ repo: repoDir, slot: "auto", mode: "headless" }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );
  await assert.rejects(
    () => broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );

  // _beginExecOnLease and exec() entry MUST reject with SLOT_QUARANTINED
  await assert.rejects(
    () => broker._beginExecOnLease(ctx, acq2.lease.leaseId, "compile"),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );
  await assert.rejects(
    () => broker.exec({ repo: repoDir, leaseId: acq2.lease.leaseId, operation: "compile" }),
    (err) => err.code === BROKER_CODES.SLOT_QUARANTINED
  );

  await broker.release({ repo: repoDir, slot: "wt1", force: true, stop: true });
});

test("11. Fresh worktree skips redundant reset/clean/checkout and read-only broker/slot git calls never modify .git/index mtime", async () => {
  const { repoDir, stateDir, receiptDir } = createTempRepo("freshro");
  const broker = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: stateDir }),
    stateBaseDir: stateDir,
    receiptBaseDir: receiptDir,
    sessionId: "sess-fresh-ro",
  });

  // 11a. Fresh worktree creation skips redundant reset/clean/checkout while still mirroring tracked + untracked edits
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "Game.cs"), "public class Game { int fresh = 1; }\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "NewHelper.cs"), "public class NewHelper {}\n", "utf8");

  const acqFresh = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  const wt1Path = acqFresh.lease.slotPath;
  assert.equal(acqFresh.ok, true);
  assert.equal(acqFresh.syncInfo.synced, true);
  assert.equal(acqFresh.syncInfo.skippedReset, true, "Brand-new worktree should skip redundant reset/clean/checkout");
  assert.equal(
    fs.readFileSync(path.join(wt1Path, "Assets", "Scripts", "Game.cs"), "utf8").replace(/\r\n/g, "\n"),
    "public class Game { int fresh = 1; }\n"
  );
  assert.equal(
    fs.readFileSync(path.join(wt1Path, "Assets", "Scripts", "NewHelper.cs"), "utf8").replace(/\r\n/g, "\n"),
    "public class NewHelper {}\n"
  );
  assert.equal(acqFresh.syncInfo.slotCodeHash, computeWorkspaceHash(repoDir, acqFresh.lease.hashPolicy).hash);
  await broker.release({ repo: repoDir, slot: "wt1", stop: true });

  // Re-acquiring an already-existing worktree MUST run the full reset/clean/checkout path (skippedReset === false)
  const acqExisting = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  assert.equal(acqExisting.syncInfo.synced, true);
  assert.equal(acqExisting.syncInfo.skippedReset, false, "Existing worktree must not skip reset/clean/checkout");
  await broker.release({ repo: repoDir, slot: "wt1", stop: true });

  // 11b. Read-only git operations across broker/slots/workspace-hash must NEVER refresh .git/index mtime
  execFileSync("git", ["-C", repoDir, "checkout", "--", "Assets/Scripts/Game.cs"], { stdio: "ignore" });
  fs.rmSync(path.join(repoDir, "Assets", "Scripts", "NewHelper.cs"), { force: true });

  const mainTracked = path.join(repoDir, "Assets", "Scripts", "Game.cs");
  const mainIndex = path.join(repoDir, ".git", "index");
  const wt1Tracked = path.join(wt1Path, "Assets", "Scripts", "Game.cs");
  const wt1GitDir = execFileSync("git", ["--no-optional-locks", "-C", wt1Path, "rev-parse", "--path-format=absolute", "--git-dir"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const wt1Index = path.join(wt1GitDir, "index");

  const touchedFileTime = new Date(Date.now() - 10000);
  const pastIndexTime = new Date(Date.now() - 5000);
  fs.utimesSync(mainTracked, touchedFileTime, touchedFileTime);
  fs.utimesSync(mainIndex, pastIndexTime, pastIndexTime);
  fs.utimesSync(wt1Tracked, touchedFileTime, touchedFileTime);
  fs.utimesSync(wt1Index, pastIndexTime, pastIndexTime);

  const mainIndexBefore = fs.statSync(mainIndex).mtimeMs;
  const wt1IndexBefore = fs.statSync(wt1Index).mtimeMs;

  resolveGitRoots(repoDir);
  listKnownWorktrees(repoDir, { maxWorktrees: 2 });
  computeWorkspaceHash(repoDir, { ignorePaths: [], crlfTolerantPaths: ["Assets/Scripts/Game.cs"] });
  computeWorkspaceHash(wt1Path, { ignorePaths: [], crlfTolerantPaths: ["Assets/Scripts/Game.cs"] });
  const safetyRes = inspectSlotBorrowSafety(
    { path: wt1Path, key: normKey(wt1Path), exists: true },
    { managedUnity: {}, taintedSlots: {} },
    [],
    { sideEffectRules: [{ path: "Assets/Scripts/Game.cs", mode: "restore-if-crlf-only" }] }
  );
  assert.equal(safetyRes.safe, true);
  const seClean = cleanSideEffects(repoDir, {
    sideEffectRules: [
      { path: "Assets/Scripts/Game.cs", mode: "restore-if-crlf-only" },
      { path: "Assets/Scripts/Game.cs", mode: "restore-or-delete" },
    ],
  });
  assert.equal(seClean.ok, true);
  assert.deepEqual(seClean.cleaned, []);
  await broker.status({ repo: repoDir });
  await broker.doctor({ repo: repoDir, fix: false });

  assert.equal(fs.statSync(mainIndex).mtimeMs, mainIndexBefore, "Read-only operations must not refresh main .git/index mtime");
  assert.equal(fs.statSync(wt1Index).mtimeMs, wt1IndexBefore, "Read-only operations must not refresh worktree .git/index mtime");

  // Positive control: plain git status WITHOUT --no-optional-locks (and without ambient GIT_OPTIONAL_LOCKS) DOES rewrite .git/index mtime
  const plainGitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^git_optional_locks$/i.test(k))
  );
  execFileSync("git", ["-C", repoDir, "status", "--porcelain=v1"], { env: plainGitEnv, stdio: "ignore" });
  execFileSync("git", ["-C", wt1Path, "status", "--porcelain=v1"], { env: plainGitEnv, stdio: "ignore" });
  assert.ok(fs.statSync(mainIndex).mtimeMs > mainIndexBefore, "Positive control: plain git status should update main .git/index mtime");
  assert.ok(fs.statSync(wt1Index).mtimeMs > wt1IndexBefore, "Positive control: plain git status should update wt1 .git/index mtime");

  // Also verify the diff HEAD --ignore-cr-at-eol branch (non-CRLF edit -> no checkout) keeps .git/index mtime strictly unchanged
  const pastIndexTime2 = new Date(Date.now() - 5000);
  fs.utimesSync(mainIndex, pastIndexTime2, pastIndexTime2);
  const mainIndexBeforeDiff = fs.statSync(mainIndex).mtimeMs;
  fs.writeFileSync(mainTracked, "public class Game { int nonCrlfEdit = 2; }\n", "utf8");
  computeWorkspaceHash(repoDir, { ignorePaths: [], crlfTolerantPaths: ["Assets/Scripts/Game.cs"] });
  const seNonCrlf = cleanSideEffects(repoDir, {
    sideEffectRules: [{ path: "Assets/Scripts/Game.cs", mode: "restore-if-crlf-only" }],
  });
  assert.equal(seNonCrlf.ok, true);
  assert.deepEqual(seNonCrlf.cleaned, []);
  assert.equal(
    fs.statSync(mainIndex).mtimeMs,
    mainIndexBeforeDiff,
    "diff HEAD --ignore-cr-at-eol read-only path must not refresh .git/index mtime"
  );
});

test("12. syncWorkingTreeToSlot skips fresh-worktree shortcut when source HEAD advances after worktree add and syncs consistently to new HEAD", () => {
  const { repoDir } = createTempRepo("headadv");
  const commitA = execFileSync("git", ["--no-optional-locks", "-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

  const wt1Path = path.join(path.dirname(repoDir), `${path.basename(repoDir)}_wt1`);
  const initRes = ensurePoolWorktreeInitialized(repoDir, wt1Path, { postInitHook: null }, []);
  assert.equal(initRes.created, true);
  assert.equal(initRes.headSha, commitA);

  // Advance source HEAD from commitA -> commitB AFTER worktree add, plus add an uncommitted edit on top of commitB
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "Game.cs"), "public class Game { int commitB = 2; }\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "Assets/Scripts/Game.cs"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "commitB"], { stdio: "ignore" });
  const commitB = execFileSync("git", ["--no-optional-locks", "-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  assert.notEqual(commitB, commitA);

  const dirtyOnB = "public class Game { int commitB = 2; int dirtyOnB = 3; }\n";
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "Game.cs"), dirtyOnB, "utf8");

  const hashPolicy = { ignorePaths: [], crlfTolerantPaths: [] };
  const syncRes = syncWorkingTreeToSlot(repoDir, wt1Path, {
    state: { managedUnity: {}, taintedSlots: {} },
    runningProcs: [],
    cfg: { sideEffectRules: [], syncExcludePaths: [], postSyncHook: null },
    hashPolicy,
    freshlyCreated: true,
    freshHeadSha: commitA,
  });

  assert.equal(syncRes.synced, true);
  assert.equal(syncRes.skippedReset, false, "Stale freshHeadSha !== srcHead MUST disable fresh-worktree reset shortcut");
  assert.equal(syncRes.headCommit, commitB);
  const dstHead = execFileSync("git", ["--no-optional-locks", "-C", wt1Path, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  assert.equal(dstHead, commitB, "Destination worktree must check out commitB");
  assert.equal(
    fs.readFileSync(path.join(wt1Path, "Assets", "Scripts", "Game.cs"), "utf8").replace(/\r\n/g, "\n"),
    dirtyOnB
  );
  assert.equal(syncRes.slotCodeHash, computeWorkspaceHash(repoDir, hashPolicy).hash);
});

test("13. Staged substantive edit to restore-if-crlf-only file with HEAD working tree is rejected by inspectSlotBorrowSafety, untouched by cleanSideEffects, and preserves .git/index mtime", () => {
  const { repoDir } = createTempRepo("stagedcrlf");
  const wt1Path = path.join(path.dirname(repoDir), `${path.basename(repoDir)}_wt1`);
  ensurePoolWorktreeInitialized(repoDir, wt1Path, { postInitHook: null }, []);

  const wt1File = path.join(wt1Path, "Assets", "Scripts", "Game.cs");
  const origContent = fs.readFileSync(wt1File, "utf8");
  const stagedContent = "public class Game { public int StagedImportant = 42; }\n";

  // Stage a substantive edit, then restore the working tree back to HEAD so `diff HEAD --ignore-cr-at-eol` is empty!
  fs.writeFileSync(wt1File, stagedContent, "utf8");
  execFileSync("git", ["-C", wt1Path, "add", "Assets/Scripts/Game.cs"], { stdio: "ignore" });
  fs.writeFileSync(wt1File, origContent, "utf8");

  const wt1GitDir = execFileSync("git", ["--no-optional-locks", "-C", wt1Path, "rev-parse", "--path-format=absolute", "--git-dir"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const wt1Index = path.join(wt1GitDir, "index");
  const pastIndexTime = new Date(Date.now() - 5000);
  fs.utimesSync(wt1Index, pastIndexTime, pastIndexTime);
  const wt1IndexBefore = fs.statSync(wt1Index).mtimeMs;

  const crlfCfg = { sideEffectRules: [{ path: "Assets/Scripts/Game.cs", mode: "restore-if-crlf-only" }] };

  // (a) inspectSlotBorrowSafety MUST reject the slot as dirty (cannot allow reset --hard to wipe staged edit!)
  const safety = inspectSlotBorrowSafety(
    { path: wt1Path, key: normKey(wt1Path), exists: true },
    { managedUnity: {}, taintedSlots: {} },
    [],
    crlfCfg
  );
  assert.equal(safety.safe, false, `Expected dirty_worktree rejection for staged edit, got ${JSON.stringify(safety)}`);
  assert.match(safety.reason, /dirty_worktree/);

  // (b) cleanSideEffects MUST NOT checkout/overwrite the file and must preserve both staged edit and working tree
  const se = cleanSideEffects(wt1Path, crlfCfg);
  assert.equal(se.ok, true);
  assert.deepEqual(se.cleaned, []);
  assert.equal(fs.readFileSync(wt1File, "utf8"), origContent, "Working tree must remain unchanged");
  const stagedBlob = execFileSync("git", ["--no-optional-locks", "-C", wt1Path, "show", ":Assets/Scripts/Game.cs"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\r\n/g, "\n");
  assert.equal(stagedBlob, stagedContent, "Staged index content must remain intact");

  // (c) Neither operation may refresh .git/index mtime
  assert.equal(
    fs.statSync(wt1Index).mtimeMs,
    wt1IndexBefore,
    "inspectSlotBorrowSafety and cleanSideEffects must not refresh .git/index mtime"
  );

  // Positive verification: strictly unstaged CRLF-only change (XY === " M") IS still tolerated & cleaned
  execFileSync("git", ["-C", wt1Path, "config", "core.autocrlf", "false"], { stdio: "ignore" });
  execFileSync("git", ["-C", wt1Path, "reset", "--hard"], { stdio: "ignore" });
  fs.writeFileSync(wt1File, "public class Game {}\r\n", "utf8");
  const crlfStatus = execFileSync("git", ["--no-optional-locks", "-C", wt1Path, "status", "--porcelain=v1", "--", "Assets/Scripts/Game.cs"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(crlfStatus.slice(0, 2), " M");
  const safeCrlf = inspectSlotBorrowSafety(
    { path: wt1Path, key: normKey(wt1Path), exists: true },
    { managedUnity: {}, taintedSlots: {} },
    [],
    crlfCfg
  );
  assert.equal(safeCrlf.safe, true, `Genuine unstaged CRLF-only diff should be safe: ${JSON.stringify(safeCrlf)}`);
  const cleanedCrlf = cleanSideEffects(wt1Path, crlfCfg);
  assert.equal(cleanedCrlf.ok, true);
  assert.deepEqual(cleanedCrlf.cleaned, ["Assets/Scripts/Game.cs (CRLF-only)"]);
});

test("14. Reusing a warm-idle managed Unity across multiple tasks keeps external=false, preserves _mq/active.json, and allows immediate quota eviction", async () => {
  const { repoDir, stateDir } = createTempRepo("warmreuse");
  const { repoDir: repoB } = createTempRepo("warmreuseB");

  // Simulate UniCliDriver behavior where discoverProcesses() returns OS procs WITHOUT an `external` boolean,
  // relying on policy.isManagedPid / policy.stateBaseDir commandLine matching to distinguish managed vs human Unity.
  class OsLikeManagedDriver extends MockUnityDriver {
    async open(slot, snapshot, mode = "headless", policy = {}) {
      const procs = await this.discoverProcesses();
      const existing = procs.find((p) => p.projectKey === slot.key);
      if (existing) {
        const isManagedExisting = Boolean(
          (typeof policy.isManagedPid === "function" && policy.isManagedPid(existing.pid, existing)) ||
            (policy.stateBaseDir && isPoolManagedCommandLine(existing.commandLine, policy.stateBaseDir))
        );
        return {
          slotId: slot.slotId,
          slotPath: slot.path,
          pid: existing.pid,
          mode: existing.mode,
          driverId: this.id,
          endpoint: existing.endpoint,
          persistent: true,
          external: !isManagedExisting,
          meta: { attached: true },
        };
      }
      return super.open(slot, snapshot, mode, policy);
    }
  }

  const driver = new OsLikeManagedDriver({ stateBaseDir: stateDir, simulatedDelayMs: 5 });
  const broker1 = new PoolBroker({
    driver,
    stateBaseDir: stateDir,
    sessionId: "sess-reuse-1",
    globalConfigOverrides: { maxConcurrentUnity: 1 },
    repoConfigOverrides: { idleKeepaliveSeconds: 240 },
  });
  const broker2 = new PoolBroker({
    driver,
    stateBaseDir: stateDir,
    sessionId: "sess-reuse-2",
    globalConfigOverrides: { maxConcurrentUnity: 1 },
    repoConfigOverrides: { idleKeepaliveSeconds: 240 },
  });
  const brokerB = new PoolBroker({
    driver,
    stateBaseDir: stateDir,
    sessionId: "sess-repoB",
    globalConfigOverrides: { maxConcurrentUnity: 1 },
    repoConfigOverrides: { idleKeepaliveSeconds: 240 },
  });

  // Task 1 starts wt1 and releases -> warm-idle
  const run1 = await broker1.run({ repo: repoDir, slot: "wt1", mode: "headless", steps: ["compile"] });
  assert.equal(run1.ok, true);

  // Task 2 reuses the warm-idle wt1 and releases -> MUST NOT flip to external=true or wipe _mq/active.json!
  const run2 = await broker2.run({ repo: repoDir, slot: "wt1", mode: "headless", steps: ["compile"] });
  assert.equal(run2.ok, true);

  const gaAfterReuse = loadGlobalActive(path.join(stateDir, "_mq"));
  const warmAfterReuse = Object.values(gaAfterReuse.slots).filter((s) => s.state === "warm-idle");
  assert.equal(
    warmAfterReuse.length,
    1,
    `Warm-idle managed slot must survive 2nd reuse in _mq/active.json, got ${JSON.stringify(gaAfterReuse)}`
  );

  // Task 3 in Repo B with maxConcurrentUnity=1 MUST immediately evict wt1 instead of blocking forever!
  const runB = await brokerB.run({ repo: repoB, slot: "wt1", mode: "headless", waitSec: 5, steps: ["compile"] });
  assert.equal(runB.ok, true);
  await brokerB.stopManaged({ repo: repoB, slot: "all" });
});

test("15. Orphaned pool-spawned Unity processes are adopted as warm-idle (evictable & idle-reaped) while human GUI Unity is untouched", async () => {
  const { repoDir, stateDir } = createTempRepo("orphanadopt");
  const wt1Path = path.join(path.dirname(repoDir), `${path.basename(repoDir)}_wt1`);
  ensurePoolWorktreeInitialized(repoDir, wt1Path, { postInitHook: null }, []);

  // Verify isPoolManagedCommandLine strictly matches <stateBaseDir>/<anyRepo>/logs/unity-*.log and rejects human Unity
  const legacyLogPath = path.join(stateDir, "legacy_repo_name-12345678", "logs", "unity-wt1.log");
  const orphanCmd = `"C:\\Unity.exe" -projectPath "${wt1Path}" -logFile "${legacyLogPath}" -batchmode -nographics`;
  const humanCmd = `"C:\\Unity.exe" -projectPath "${repoDir}" -buildTarget Win64`;
  assert.equal(isPoolManagedCommandLine(orphanCmd, stateDir), true);
  assert.equal(isPoolManagedCommandLine(humanCmd, stateDir), false);

  const driver = new MockUnityDriver({ stateBaseDir: stateDir, simulatedDelayMs: 5 });
  const now = Date.now();

  // Seed 2 untracked OS processes (neither in state.json nor _mq/active.json):
  // (a) Human GUI Unity on main (external, NO pool -logFile)
  // (b) Recent orphaned pool-spawned headless Unity on wt1 (started 5s ago, has pool -logFile)
  driver._withProcLock(stateDir, () => {
    driver._saveProcs(
      [
        {
          pid: 510001,
          projectPath: repoDir.replace(/\\/g, "/"),
          projectKey: normKey(repoDir),
          mode: "gui",
          endpoint: "mock-main",
          ready: true,
          external: true,
          alive: true,
          commandLine: humanCmd,
          startedAtMs: now - 3600_000,
        },
        {
          pid: process.pid,
          projectPath: wt1Path.replace(/\\/g, "/"),
          projectKey: normKey(wt1Path),
          mode: "headless",
          endpoint: "mock-wt1",
          ready: true,
          external: false,
          alive: true,
          commandLine: orphanCmd,
          startedAtMs: now - 5_000,
        },
      ],
      stateDir
    );
  });

  // maxConcurrentUnity = 2 (currently full: main + orphaned wt1).
  // A task requesting wt2 MUST adopt orphaned wt1 as warm-idle and immediately evict it, leaving human main untouched!
  const broker = new PoolBroker({
    driver,
    stateBaseDir: stateDir,
    sessionId: "sess-adopt-evict",
    globalConfigOverrides: { maxConcurrentUnity: 2 },
    repoConfigOverrides: { idleKeepaliveSeconds: 240 },
  });

  const stBefore = await broker.status({ repo: repoDir });
  const wt1Slot = stBefore.slots.find((s) => s.slotId === "wt1");
  assert.equal(wt1Slot.borrowSafe, true, `Adopted pool orphan wt1 should be borrowSafe, got ${JSON.stringify(wt1Slot)}`);
  assert.equal(stBefore.globalActiveSlots[normKey(wt1Path)]?.state, "warm-idle");
  assert.equal(stBefore.globalActiveSlots[normKey(repoDir)], undefined, "Human main Unity must NEVER be adopted");

  const runWt2 = await broker.run({ repo: repoDir, slot: "wt2", mode: "headless", waitSec: 5, steps: ["compile"] });
  assert.equal(runWt2.ok, true);

  // Verify human main is still running and untouched
  const procsAfterEvict = await driver.discoverProcesses();
  assert.ok(procsAfterEvict.some((p) => p.projectKey === normKey(repoDir)), "Human main Unity must remain running");
  assert.ok(!procsAfterEvict.some((p) => p.projectKey === normKey(wt1Path)), "Adopted orphan wt1 should have been evicted");
  await broker.stopManaged({ repo: repoDir, slot: "all" });

  // Now seed a 2-hour-old expired pool orphan on wt1 -> status() MUST auto-reap it while keeping human main alive!
  driver._withProcLock(stateDir, () => {
    const procs = driver._loadProcs(stateDir);
    procs.push({
      pid: process.pid,
      projectPath: wt1Path.replace(/\\/g, "/"),
      projectKey: normKey(wt1Path),
      mode: "headless",
      endpoint: "mock-wt1-old",
      ready: true,
      external: false,
      alive: true,
      commandLine: orphanCmd,
      startedAtMs: Date.now() - 7200_000,
    });
    driver._saveProcs(procs, stateDir);
  });

  const stReaped = await broker.status({ repo: repoDir });
  assert.equal(stReaped.activeUnityCount, 1, "Expired 2h-old pool orphan must be auto-reaped on status()");
  assert.equal(stReaped.slots.find((s) => s.slotId === "main")?.unityRunning, true, "Human main Unity must remain alive");
  assert.equal(stReaped.slots.find((s) => s.slotId === "wt1")?.unityRunning, false, "Expired pool orphan wt1 must be stopped");
});

test("16. Failed driver.close('stop') preserves warm-idle tracking in _mq/active.json and managedUnity instead of leaking an untracked zombie", async () => {
  const { repoDir, stateDir } = createTempRepo("stopfail");
  let failStop = true;
  class StubbornStopDriver extends MockUnityDriver {
    async close(handle, disposition = "release") {
      if ((disposition === "stop" || disposition === "abort") && failStop) {
        return { clean: false, error: "simulated stubborn process" };
      }
      return super.close(handle, disposition);
    }
  }

  const driver = new StubbornStopDriver({ stateBaseDir: stateDir, simulatedDelayMs: 5 });
  const broker = new PoolBroker({
    driver,
    stateBaseDir: stateDir,
    sessionId: "sess-stopfail",
    globalConfigOverrides: { maxConcurrentUnity: 2 },
    repoConfigOverrides: { idleKeepaliveSeconds: 240 },
  });

  const acq = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  const wt1Key = normKey(acq.lease.slotPath);

  // release(stop=true) when driver.close returns clean=false MUST retain warm-idle tracking!
  await broker.release({ repo: repoDir, slot: "wt1", leaseId: acq.lease.leaseId, stop: true });
  const gaAfterFailedRelStop = loadGlobalActive(path.join(stateDir, "_mq"));
  assert.equal(
    gaAfterFailedRelStop.slots[wt1Key]?.state,
    "warm-idle",
    `Failed release(stop=true) must retain warm-idle tracking, got ${JSON.stringify(gaAfterFailedRelStop)}`
  );

  // stopReservedSlotOutsideLock when driver.close returns clean=false MUST revert 'stopping' -> 'warm-idle'!
  const stopRes = await stopReservedSlotOutsideLock(driver, path.join(stateDir, "_mq"), {
    slotKey: wt1Key,
    slotId: "wt1",
    slotPath: acq.lease.slotPath,
    unityPid: acq.lease.unityPid,
    repoRoot: repoDir,
    repoDataDir: broker.createContext(repoDir).dataDir,
  });
  assert.equal(stopRes.stopped, false);
  const gaAfterFailedEvict = loadGlobalActive(path.join(stateDir, "_mq"));
  assert.equal(gaAfterFailedEvict.slots[wt1Key]?.state, "warm-idle");

  // Once driver.close succeeds, stopManaged cleans it completely.
  failStop = false;
  await broker.stopManaged({ repo: repoDir, slot: "all" });
  const gaFinal = loadGlobalActive(path.join(stateDir, "_mq"));
  assert.equal(gaFinal.slots[wt1Key], undefined);
});
