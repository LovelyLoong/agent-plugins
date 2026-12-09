/**
 * End-to-End MCP Stdio JSON-RPC 2.0 Test Suite for `tools/unity-pool-mcp/mcp-server.mjs`.
 *
 * Covers:
 *  1. 10-tool MCP stdio lifecycle + caller-supplied hashIgnorePaths -> hashPolicyDigest parity + 0-error AttestationReceipt v1.0.0 schema validation + SHA-256 hash-chain
 *  2. Interactive acquire -> exec (incl. Android build_player_compile metrics & playmode_enter) -> release + mainPolicy attach-only & Windows case-alias protection
 *  3. True non-blocking detached worker `unity_pool_submit` (ping/status < 500ms while slow step runs) + REAL process kill on `unity_pool_cancel` + completed async job `unity_pool_get_receipt`
 *  4. Multi-repo EOF shutdown cleanup (releases leases owned across TWO distinct repos on stdin close)
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../broker/fs-lock.mjs";
import { computeWorkspaceHash } from "../broker/workspace-hash.mjs";
import { getTrustedReceiptDir, listRecentReceipts } from "../broker/receipt-store.mjs";
import { MockUnityDriver } from "../drivers/mock-driver.mjs";
import { validateByName } from "../../agent-dispatch/schemas/schema-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../mcp-server.mjs");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "upm-mcp-test-"));
let seq = 0;

function createTempUnityRepo(label = "u") {
  const id = `${label}${++seq}`;
  const base = path.join(TMP_ROOT, id);
  const repoDir = path.join(base, "g");
  const stateDir = path.join(base, "s");
  const receiptDir = path.join(base, "r");
  fs.mkdirSync(path.join(repoDir, "Assets", "Scripts"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "ProjectSettings"), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(receiptDir, { recursive: true });

  fs.writeFileSync(path.join(repoDir, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.0.1f1\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "Hero.cs"), "public class Hero { public int Hp = 10; }\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "/Temp/\n", "utf8");

  for (const args of [["init"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["add", "."], ["commit", "-m", "init"]]) {
    execFileSync("git", ["-C", repoDir, ...args], { stdio: "ignore" });
  }
  return { base, repoDir, stateDir, receiptDir };
}

class StdioMcpClient {
  constructor(args = [], envExtra = {}) {
    this.child = spawn(process.execPath, [SERVER_PATH, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...envExtra },
    });
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.stderrLogs = [];
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const t = line.trim();
      if (!t) return;
      const msg = JSON.parse(t);
      if (msg.id === undefined && typeof msg.method === "string") {
        this.notifications.push(msg);
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
    this.child.stderr.on("data", (c) => this.stderrLogs.push(c.toString("utf8")));
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout on ${method} (id=${id}). stderr=${this.stderrLogs.join("")}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callTool(name, args = {}, { progressToken = undefined } = {}) {
    const params =
      progressToken !== undefined
        ? { name, arguments: args, _meta: { progressToken } }
        : { name, arguments: args };
    const resp = await this.request("tools/call", params);
    assert.equal(resp.error, undefined, `Unexpected JSON-RPC error on ${name}: ${JSON.stringify(resp.error)}`);
    return { raw: resp.result, isError: Boolean(resp.result.isError), payload: resp.result.structuredContent };
  }

  async close() {
    this.child.stdin.end();
    await new Promise((r) => this.child.on("exit", r));
  }
}

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

test("1. MCP 10-tool lifecycle + caller hashIgnorePaths/hashPolicyDigest + 0-error AttestationReceipt v1.0.0 & SHA-256 chain", async () => {
  const { repoDir, stateDir, receiptDir } = createTempUnityRepo("life");
  fs.writeFileSync(path.join(repoDir, "Assets", "Scripts", "Hero.cs"), "public class Hero {\r\n  public int Hp = 99;\r\n}\r\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Doc change ignored by codeHashPolicy\n", "utf8");

  const hashPolicy = { ignorePaths: ["README.md", "docs/"], crlfTolerantPaths: ["ProjectSettings/ProjectSettings.asset"] };
  const expectedSnap = computeWorkspaceHash(repoDir, hashPolicy);

  const client = new StdioMcpClient([
    "--driver", "mock",
    "--repo", repoDir,
    "--state-dir", stateDir,
    "--receipt-dir", receiptDir,
    "--session-id", "mcp-life-1",
  ]);
  try {
    const init = await client.request("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.serverInfo.name, "unity-pool-mcp");
    client.notify("notifications/initialized");
    assert.deepEqual((await client.request("ping")).result, {});

    const tools = (await client.request("tools/list")).result.tools.map((t) => t.name).sort();
    assert.deepEqual(tools, [
      "unity_pool_acquire",
      "unity_pool_cancel",
      "unity_pool_doctor",
      "unity_pool_exec",
      "unity_pool_get_receipt",
      "unity_pool_job_status",
      "unity_pool_release",
      "unity_pool_run",
      "unity_pool_status",
      "unity_pool_submit",
    ]);

    const run = await client.callTool("unity_pool_run", {
      slot: "auto",
      mode: "headless",
      hashIgnorePaths: hashPolicy.ignorePaths,
      crlfTolerantPaths: hashPolicy.crlfTolerantPaths,
      slug: "hero-hp",
      steps: [
        { operation: "compile", checkId: "unity.compile", challengeId: "chg_hero_r1_aaaa1111" },
        { operation: "test_editmode", checkId: "unity.editmode", challengeId: "chg_hero_r1_bbbb2222", params: { groupNames: "HeroTests" } },
      ],
    });
    assert.equal(run.isError, false, JSON.stringify(run.payload));
    assert.equal(run.payload.receiptIds.length, 2);
    assert.equal(run.payload.workspaceHash, expectedSnap.hash);
    assert.equal(run.payload.hashPolicyDigest, expectedSnap.hashPolicyDigest);

    const storeDir = getTrustedReceiptDir(repoDir, receiptDir);
    const stored = listRecentReceipts(storeDir, 10);
    assert.equal(stored.length, 2);
    // Validate BOTH receipts against Draft 2020-12 attestation-receipt.schema.json with 0 errors!
    for (const rec of stored) {
      const v = validateByName("attestation-receipt", rec);
      assert.equal(v.valid, true, `Schema errors on ${rec.receiptId}: ${JSON.stringify(v.errors)}`);
      assert.equal(rec.workspaceSnapshot.hashPolicyDigest, expectedSnap.hashPolicyDigest);
      assert.equal(rec.workspaceSnapshot.sourceCodeHash, expectedSnap.hash);
    }
    // Verify SHA-256 hash-chain linkage
    assert.equal(stored[0].integrity.prevRecordSha256, null);
    assert.equal(stored[1].integrity.prevRecordSha256, stored[0].integrity.recordSha256);
    assert.equal(stored[1].outcome.metrics.executed, 5);
    assert.equal(stored[1].outcome.semantic.assertionsPassed, true);
  } finally {
    await client.close();
  }
});

test("2. Interactive acquire -> exec (Android build + PlayMode) -> release & mainPolicy attach-only / Windows case-alias guard", async () => {
  const { repoDir, stateDir, receiptDir } = createTempUnityRepo("inter");
  const client = new StdioMcpClient([
    "--driver", "mock",
    "--repo", repoDir,
    "--state-dir", stateDir,
    "--receipt-dir", receiptDir,
    "--session-id", "mcp-inter-1",
  ]);
  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    assert.equal((await client.callTool("unity_pool_exec", { operation: "compile" })).payload.code, "LEASE_REQUIRED");
    assert.equal((await client.callTool("unity_pool_acquire", { slot: "main", mode: "headless" })).payload.code, "POLICY_BLOCKED");

    const flipped = repoDir[0] === repoDir[0].toLowerCase() ? repoDir[0].toUpperCase() + repoDir.slice(1) : repoDir[0].toLowerCase() + repoDir.slice(1);
    assert.equal((await client.callTool("unity_pool_acquire", { slot: flipped, mode: "headless" })).payload.code, "POLICY_BLOCKED");

    new MockUnityDriver({ stateBaseDir: stateDir }).seedExternalProcess({ slotPath: repoDir, mode: "gui", pid: 444444, stateBaseDir: stateDir });
    const acq = await client.callTool("unity_pool_acquire", { slot: "auto", mode: "gui", label: "gui-check" });
    assert.equal(acq.isError, false);
    assert.equal(acq.payload.lease.slotId, "main");

    const buildRes = await client.callTool("unity_pool_exec", {
      operation: "build_player_compile",
      params: { target: "Android" },
      checkId: "unity.build_android",
      challengeId: "chg_android_111111",
    });
    assert.equal(buildRes.isError, false);
    assert.equal(buildRes.payload.metrics.assembliesCompiled, 20);
    assert.equal(buildRes.payload.semantic.actualTarget, "Android");
    const v = validateByName("attestation-receipt", buildRes.payload.receipt);
    assert.equal(v.valid, true, JSON.stringify(v.errors));

    const rel = await client.callTool("unity_pool_release");
    assert.equal(rel.isError, false);
    assert.deepEqual(rel.payload.released, ["main"]);
  } finally {
    await client.close();
  }
});

test("3. True non-blocking detached worker unity_pool_submit + phase transitions + fast ping while busy + REAL cancel process kill + completed job get_receipt", async () => {
  const { base, repoDir, stateDir, receiptDir } = createTempUnityRepo("async");
  const client = new StdioMcpClient([
    "--driver", "mock",
    "--repo", repoDir,
    "--state-dir", stateDir,
    "--receipt-dir", receiptDir,
    "--session-id", "mcp-async-1",
  ]);
  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    // 3a. Submit a SLOW 12000ms step in detached job-worker.mjs -> submit returns immediately!
    const t0 = Date.now();
    const slowSub = await client.callTool("unity_pool_submit", {
      steps: [{ operation: "compile", params: { delayMs: 12000 } }],
    });
    const submitMs = Date.now() - t0;
    assert.equal(slowSub.isError, false, JSON.stringify(slowSub.payload));
    assert.ok(slowSub.payload.workerPid > 0, "Expected real detached workerPid");
    assert.equal(slowSub.payload.status, "queued");
    assert.equal(slowSub.payload.phase, "queued");
    assert.ok(submitMs < 2000, `submit should return immediately without waiting for 12000ms step, took ${submitMs}ms`);

    // Wait until worker finishes acquire/worktree prep and enters phase === "executing" before cancelling
    let executingReached = false;
    let lastStatus = null;
    const waitExecDeadline = Date.now() + 20000;
    while (Date.now() < waitExecDeadline) {
      lastStatus = await client.callTool("unity_pool_job_status", { jobId: slowSub.payload.jobId });
      assert.notEqual(lastStatus.payload.status, "failed", `Job 1 failed unexpectedly: ${JSON.stringify(lastStatus.payload)}`);
      if (lastStatus.payload.status === "running" && lastStatus.payload.phase === "executing") {
        executingReached = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(
      executingReached,
      true,
      `Job 1 must reach status='running' and phase='executing' before cancel; last=${JSON.stringify(lastStatus?.payload)}`
    );

    // 3b. While detached worker is sleeping inside 12000ms step in phase='executing', stdio ping responds immediately!
    const tPing = Date.now();
    assert.deepEqual((await client.request("ping")).result, {});
    const pingMs = Date.now() - tPing;
    assert.ok(pingMs < 1000, `MCP stdio ping must not freeze during slow job, took ${pingMs}ms`);

    // 3c. Cancel -> worker process actually exits cleanly & slot lease is timely released!
    const cancelRes = await client.callTool("unity_pool_cancel", { jobId: slowSub.payload.jobId });
    assert.equal(cancelRes.isError, false, JSON.stringify(cancelRes.payload));
    assert.equal(cancelRes.payload.status, "cancelled");
    assert.equal(cancelRes.payload.phase, "cancelled");
    assert.equal(cancelRes.payload.workerAlive, false, "Detached worker PID must be dead after cancel");
    assert.equal(isPidAlive(slowSub.payload.workerPid), false);

    const statusAfterCancel = await client.callTool("unity_pool_status");
    assert.equal(statusAfterCancel.isError, false, JSON.stringify(statusAfterCancel.payload));
    assert.equal(statusAfterCancel.payload.queue.length, 0, "Queue must be empty after cancel");
    for (const s of statusAfterCancel.payload.slots) {
      assert.equal(s.lease, null, `Slot '${s.slotId}' lease must be released after cancel`);
      assert.equal(s.quarantined, false, `Slot '${s.slotId}' must not be quarantined after clean cancel`);
    }

    // 3d. Submit a normal fast job -> assert semantic correctness (no 65s stall, clean completion, valid receipt, zero EBUSY)
    const tFastStart = Date.now();
    const fastSub = await client.callTool("unity_pool_submit", {
      steps: [{ operation: "compile", checkId: "unity.compile", challengeId: "chg_async_ok_9999" }],
    });
    assert.equal(fastSub.isError, false, JSON.stringify(fastSub.payload));
    let st;
    const fastDeadline = Date.now() + 30000;
    while (Date.now() < fastDeadline) {
      st = await client.callTool("unity_pool_job_status", { jobId: fastSub.payload.jobId });
      if (st.payload.status === "completed" || st.payload.status === "failed" || st.payload.status === "cancelled") break;
      await new Promise((r) => setTimeout(r, 60));
    }
    const fastElapsedMs = Date.now() - tFastStart;
    assert.equal(st.payload.status, "completed", `Job 2 did not complete within ${fastElapsedMs}ms: ${JSON.stringify(st.payload)}`);
    assert.equal(st.payload.phase, "completed");
    assert.ok(fastElapsedMs < 30000, `Job 2 stalled after cancel: ${fastElapsedMs}ms`);

    const statusAfterJob2 = await client.callTool("unity_pool_status");
    for (const s of statusAfterJob2.payload.slots) {
      assert.equal(s.lease, null, `Slot '${s.slotId}' lease must be released after Job 2 completion`);
      assert.equal(s.quarantined, false, `Slot '${s.slotId}' must remain healthy after Job 2`);
    }

    const rcptRes = await client.callTool("unity_pool_get_receipt", { receiptId: st.payload.result.receiptIds[0] });
    assert.equal(rcptRes.isError, false);
    assert.equal(rcptRes.payload.receipt.correlation.challengeId, "chg_async_ok_9999");
    const v = validateByName("attestation-receipt", rcptRes.payload.receipt);
    assert.equal(v.valid, true, JSON.stringify(v.errors));
  } finally {
    await client.close();
  }
  fs.rmSync(base, { recursive: true, force: true });
  assert.equal(fs.existsSync(base), false, "Temp repo dir must remove cleanly with zero EBUSY after Test 3");
});

test("4. Multi-repo EOF shutdown automatically releases leases AND terminates detached job workers (zero EBUSY cleanup)", async () => {
  const repoA = createTempUnityRepo("eofA");
  const repoB = createTempUnityRepo("eofB");
  const repoC = createTempUnityRepo("eofJob");
  const sharedState = repoA.stateDir;

  const client = new StdioMcpClient([
    "--driver", "mock",
    "--repo", repoA.repoDir,
    "--state-dir", sharedState,
    "--receipt-dir", repoA.receiptDir,
    "--max-concurrent", "3",
    "--session-id", "mcp-multirepo-eof",
  ]);
  await client.request("initialize", { protocolVersion: "2024-11-05" });

  // Acquire lease on Repo A AND explicit Repo B, AND launch a slow detached job on Repo C
  const a1 = await client.callTool("unity_pool_acquire", { repo: repoA.repoDir, slot: "wt1", mode: "headless" });
  const b1 = await client.callTool("unity_pool_acquire", { repo: repoB.repoDir, slot: "wt1", mode: "headless" });
  const cJob = await client.callTool("unity_pool_submit", {
    repo: repoC.repoDir,
    steps: [{ operation: "compile", params: { delayMs: 8000 } }],
  });
  assert.equal(a1.isError, false, JSON.stringify(a1.payload));
  assert.equal(b1.isError, false, JSON.stringify(b1.payload));
  assert.equal(cJob.isError, false, JSON.stringify(cJob.payload));
  assert.ok(cJob.payload.workerPid > 0);

  // Give detached worker a moment to enter running state, then disconnect stdin WITHOUT releasing or cancelling!
  await new Promise((r) => setTimeout(r, 150));
  await client.close();

  // Detached job worker MUST already be dead on EOF and repoC directory MUST be removable immediately with zero EBUSY!
  assert.equal(isPidAlive(cJob.payload.workerPid), false, "Detached job worker must be terminated before MCP server exits");
  fs.rmSync(repoC.base, { recursive: true, force: true });
  assert.equal(fs.existsSync(repoC.base), false, "Temp repo dir must clean up immediately with zero EBUSY");

  // Verify via a fresh inspector client that BOTH Repo A and Repo B leases were released!
  const inspector = new StdioMcpClient([
    "--driver", "mock",
    "--state-dir", sharedState,
    "--receipt-dir", repoA.receiptDir,
    "--session-id", "mcp-inspector",
  ]);
  try {
    await inspector.request("initialize", { protocolVersion: "2024-11-05" });
    const stA = await inspector.callTool("unity_pool_status", { repo: repoA.repoDir });
    const stB = await inspector.callTool("unity_pool_status", { repo: repoB.repoDir });
    assert.equal(stA.payload.slots.find((s) => s.slotId === "wt1").lease, null, "Repo A lease must be released on EOF");
    assert.equal(stB.payload.slots.find((s) => s.slotId === "wt1").lease, null, "Repo B lease must be released on EOF");
  } finally {
    await inspector.close();
  }
});

test("5. Cancelling async job during phase='acquiring' reaps worker, lease, and queue cleanly with zero EBUSY and subsequent job succeeds", async () => {
  const { base, repoDir, stateDir, receiptDir } = createTempUnityRepo("acqcancel");

  // 5a. Cancel while job holds wt1 lease inside acquire() (openDelayMs keeps job deterministically in phase='acquiring')
  const slowOpenClient = new StdioMcpClient([
    "--driver", "mock",
    "--repo", repoDir,
    "--state-dir", stateDir,
    "--receipt-dir", receiptDir,
    "--session-id", "mcp-acq-cancel-1",
    "--mock-open-delay-ms", "10000",
  ]);
  try {
    await slowOpenClient.request("initialize", { protocolVersion: "2024-11-05" });
    const job1 = await slowOpenClient.callTool("unity_pool_submit", {
      slot: "wt1",
      steps: [{ operation: "compile" }],
    });
    assert.equal(job1.isError, false, JSON.stringify(job1.payload));
    assert.ok(job1.payload.workerPid > 0);

    let acquiringWithLease = false;
    let lastJobSt = null;
    const waitDeadline = Date.now() + 20000;
    while (Date.now() < waitDeadline) {
      lastJobSt = await slowOpenClient.callTool("unity_pool_job_status", { jobId: job1.payload.jobId });
      assert.notEqual(lastJobSt.payload.phase, "executing", "Job 1 should remain in phase='acquiring' during openDelayMs");
      assert.notEqual(lastJobSt.payload.status, "failed", `Job 1 failed unexpectedly: ${JSON.stringify(lastJobSt.payload)}`);
      if (lastJobSt.payload.status === "running" && lastJobSt.payload.phase === "acquiring") {
        const poolSt = await slowOpenClient.callTool("unity_pool_status");
        const wt1 = poolSt.payload.slots.find((s) => s.slotId === "wt1");
        if (wt1?.lease) {
          acquiringWithLease = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(
      acquiringWithLease,
      true,
      `Expected Job 1 in phase='acquiring' holding wt1 lease; last=${JSON.stringify(lastJobSt?.payload)}`
    );

    const preCancelSt = await slowOpenClient.callTool("unity_pool_job_status", { jobId: job1.payload.jobId });
    assert.equal(preCancelSt.payload.status, "running");
    assert.equal(preCancelSt.payload.phase, "acquiring");

    const cancel1 = await slowOpenClient.callTool("unity_pool_cancel", { jobId: job1.payload.jobId });
    assert.equal(cancel1.isError, false, JSON.stringify(cancel1.payload));
    assert.equal(cancel1.payload.status, "cancelled");
    assert.equal(cancel1.payload.phase, "cancelled");
    assert.equal(cancel1.payload.workerAlive, false, "Acquiring worker PID must be dead after cancel");
    assert.equal(isPidAlive(job1.payload.workerPid), false);

    const postCancelJob = await slowOpenClient.callTool("unity_pool_job_status", { jobId: job1.payload.jobId });
    assert.equal(postCancelJob.payload.status, "cancelled");
    assert.equal(postCancelJob.payload.phase, "cancelled");

    const postCancelPool = await slowOpenClient.callTool("unity_pool_status");
    const wt1After1 = postCancelPool.payload.slots.find((s) => s.slotId === "wt1");
    assert.equal(wt1After1.lease, null, "wt1 lease must be released after cancelling acquiring job");
    assert.equal(wt1After1.quarantined, false, "wt1 must not be quarantined after clean acquiring cancel");
    assert.equal(postCancelPool.payload.queue.length, 0, "Queue must be empty after acquiring cancel");
    assert.equal(
      Object.keys(postCancelPool.payload.globalActiveSlots || {}).length,
      0,
      `No global active slot may leak after acquiring cancel: ${JSON.stringify(postCancelPool.payload.globalActiveSlots)}`
    );
  } finally {
    await slowOpenClient.close();
  }

  // 5b. Cancel while queued in phase='acquiring' waiting on an occupied slot, then run subsequent job cleanly
  const holderClient = new StdioMcpClient([
    "--driver", "mock",
    "--repo", repoDir,
    "--state-dir", stateDir,
    "--receipt-dir", receiptDir,
    "--session-id", "mcp-acq-holder",
  ]);
  const waiterClient = new StdioMcpClient([
    "--driver", "mock",
    "--repo", repoDir,
    "--state-dir", stateDir,
    "--receipt-dir", receiptDir,
    "--session-id", "mcp-acq-waiter",
  ]);
  try {
    await holderClient.request("initialize", { protocolVersion: "2024-11-05" });
    await waiterClient.request("initialize", { protocolVersion: "2024-11-05" });

    const holderAcq = await holderClient.callTool("unity_pool_acquire", { slot: "wt1", mode: "headless" });
    assert.equal(holderAcq.isError, false, JSON.stringify(holderAcq.payload));

    const queuedJob = await waiterClient.callTool("unity_pool_submit", {
      slot: "wt1",
      steps: [{ operation: "compile" }],
    });
    assert.equal(queuedJob.isError, false, JSON.stringify(queuedJob.payload));

    let queuedInAcquiring = false;
    const queueDeadline = Date.now() + 15000;
    while (Date.now() < queueDeadline) {
      const qJobSt = await waiterClient.callTool("unity_pool_job_status", { jobId: queuedJob.payload.jobId });
      if (qJobSt.payload.status === "running" && qJobSt.payload.phase === "acquiring") {
        const poolSt = await waiterClient.callTool("unity_pool_status");
        if (poolSt.payload.queue.length >= 1) {
          queuedInAcquiring = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(queuedInAcquiring, true, "Blocked job must remain in phase='acquiring' with queue entry");

    const cancelQueued = await waiterClient.callTool("unity_pool_cancel", { jobId: queuedJob.payload.jobId });
    assert.equal(cancelQueued.isError, false, JSON.stringify(cancelQueued.payload));
    assert.equal(cancelQueued.payload.status, "cancelled");
    assert.equal(cancelQueued.payload.phase, "cancelled");
    assert.equal(cancelQueued.payload.workerAlive, false);
    assert.equal(isPidAlive(queuedJob.payload.workerPid), false);

    const statusAfterQueuedCancel = await holderClient.callTool("unity_pool_status");
    assert.equal(statusAfterQueuedCancel.payload.queue.length, 0, "Cancelled waiter must be removed from queue");
    assert.equal(
      statusAfterQueuedCancel.payload.slots.find((s) => s.slotId === "wt1").lease?.leaseId,
      holderAcq.payload.lease.leaseId,
      "Cancelling a queued waiter must not disturb the active holder lease"
    );

    const holderRel = await holderClient.callTool("unity_pool_release", { slot: "wt1", stop: true });
    assert.equal(holderRel.isError, false, JSON.stringify(holderRel.payload));

    // Subsequent job on wt1 MUST succeed cleanly with valid receipt!
    const followUp = await waiterClient.callTool("unity_pool_submit", {
      slot: "wt1",
      steps: [{ operation: "compile", checkId: "unity.compile", challengeId: "chg_after_acq_cancel_1" }],
    });
    assert.equal(followUp.isError, false, JSON.stringify(followUp.payload));

    let followSt;
    const followDeadline = Date.now() + 30000;
    while (Date.now() < followDeadline) {
      followSt = await waiterClient.callTool("unity_pool_job_status", { jobId: followUp.payload.jobId });
      if (["completed", "failed", "cancelled"].includes(followSt.payload.status)) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(followSt.payload.status, "completed", JSON.stringify(followSt.payload));
    assert.equal(followSt.payload.phase, "completed");
    assert.equal(followSt.payload.result.ok, true);

    const rcptRes = await waiterClient.callTool("unity_pool_get_receipt", { receiptId: followSt.payload.result.receiptIds[0] });
    assert.equal(rcptRes.isError, false);
    assert.equal(rcptRes.payload.receipt.correlation.challengeId, "chg_after_acq_cancel_1");
    const v = validateByName("attestation-receipt", rcptRes.payload.receipt);
    assert.equal(v.valid, true, JSON.stringify(v.errors));

    const finalPool = await waiterClient.callTool("unity_pool_status");
    assert.equal(finalPool.payload.slots.find((s) => s.slotId === "wt1").lease, null);
    assert.equal(finalPool.payload.slots.find((s) => s.slotId === "wt1").quarantined, false);
  } finally {
    await waiterClient.close();
    await holderClient.close();
  }

  fs.rmSync(base, { recursive: true, force: true });
  assert.equal(fs.existsSync(base), false, "Temp repo dir must remove cleanly with zero EBUSY after acquiring-cancel test");
});

test("6. MCP notifications/progress heartbeats emit only when _meta.progressToken is supplied and stop on completion", async () => {
  const { base, repoDir, stateDir, receiptDir } = createTempUnityRepo("prog");
  const client = new StdioMcpClient(
    [
      "--driver", "mock",
      "--mock-delay-ms", "450",
      "--repo", repoDir,
      "--state-dir", stateDir,
      "--receipt-dir", receiptDir,
    ],
    { UNITY_POOL_PROGRESS_INTERVAL_MS: "100" }
  );

  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    // 1. Without progressToken -> 0 progress notifications
    client.notifications.length = 0;
    const noTok = await client.callTool("unity_pool_run", { steps: [{ operation: "compile" }] });
    assert.equal(noTok.isError, false, JSON.stringify(noTok.payload));
    assert.equal(client.notifications.filter((n) => n.method === "notifications/progress").length, 0);

    // 2. With _meta.progressToken -> strictly incrementing notifications stopped on completion
    client.notifications.length = 0;
    const withTok = await client.callTool(
      "unity_pool_run",
      { steps: [{ operation: "compile" }] },
      { progressToken: "tok-up-1" }
    );
    assert.equal(withTok.isError, false, JSON.stringify(withTok.payload));
    const progs = client.notifications.filter((n) => n.method === "notifications/progress");
    assert.ok(progs.length >= 2, `expected >= 2 progress notifications, got ${progs.length}`);
    let prev = 0;
    for (const n of progs) {
      assert.equal(n.params.progressToken, "tok-up-1");
      assert.ok(n.params.progress > prev);
      prev = n.params.progress;
    }
    const countAtReturn = progs.length;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(client.notifications.filter((n) => n.method === "notifications/progress").length, countAtReturn);
  } finally {
    await client.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
