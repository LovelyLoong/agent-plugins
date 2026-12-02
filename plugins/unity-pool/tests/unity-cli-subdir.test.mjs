/**
 * Unity project in a repo subdirectory (git root != Unity project root) and the official-CLI
 * UnityCliDriver (driven through a fake `unity` CLI that mirrors the real JSON contract).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BROKER_CODES, PoolBroker } from "../broker/pool-broker.mjs";
import { resolveUnityProjectSubdir } from "../broker/slots.mjs";
import { ensurePoolWorktreeInitialized, syncWorkingTreeToSlot } from "../broker/sync.mjs";
import { normKey } from "../broker/process-scan.mjs";
import { MockUnityDriver } from "../drivers/mock-driver.mjs";
import {
  UnityCliDriver,
  discoverUnityCliExe,
  parseCliEnvelope,
  parseCompileLog,
  redactEditorSecrets,
} from "../drivers/unity-cli-driver.mjs";
import { createDriverByName } from "../drivers/index.mjs";
import { DEFAULT_STEP_TIMEOUT_MS, normalizeStep } from "../drivers/driver-interface.mjs";
import { parseStepTimeoutMs } from "../cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = path.join(__dirname, "fixtures", "fake-unity-cli.mjs");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "upm-subdir-"));
let seq = 0;

function git(dir, ...args) {
  execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
}

function writeUnityProject(dir) {
  fs.mkdirSync(path.join(dir, "Assets", "Scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "ProjectSettings"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.21f1\n", "utf8");
  fs.writeFileSync(path.join(dir, "Assets", "Scripts", "Game.cs"), "public class Game {}\n", "utf8");
}

/** Git repo whose Unity project lives in the given subdirectories (like Aquarium/Project). */
function createRepo(projectDirs = ["Project"], extraFiles = {}) {
  const base = path.join(TMP_ROOT, `r${++seq}`);
  const repoDir = path.join(base, "repo");
  const stateDir = path.join(base, "state");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  for (const d of projectDirs) writeUnityProject(path.join(repoDir, d));
  fs.writeFileSync(path.join(repoDir, "README.md"), "docs\n", "utf8");
  for (const [rel, body] of Object.entries(extraFiles)) fs.writeFileSync(path.join(repoDir, rel), body, "utf8");
  for (const args of [["init"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["add", "."], ["commit", "-m", "init"]]) {
    git(repoDir, ...args);
  }
  return { base, repoDir, stateDir };
}

const posix = (p) => p.replace(/\\/g, "/");

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

test("1. resolveUnityProjectSubdir: root project, single subdir, repo-arg hint, config, ambiguity", () => {
  const { repoDir: rootRepo } = createRepo(["."]);
  assert.deepEqual(resolveUnityProjectSubdir({ mainRepoRoot: rootRepo }), { subdir: "", source: "root" });

  const { repoDir } = createRepo(["Project"]);
  assert.deepEqual(resolveUnityProjectSubdir({ mainRepoRoot: repoDir }), { subdir: "Project", source: "scan" });
  assert.deepEqual(
    resolveUnityProjectSubdir({ mainRepoRoot: repoDir, hintDir: path.join(repoDir, "Project", "Assets") }),
    { subdir: "Project", source: "repo-arg" }
  );
  // A sibling folder that merely shares the repo name as a prefix is not inside the repo.
  assert.equal(resolveUnityProjectSubdir({ mainRepoRoot: repoDir, hintDir: `${repoDir}_wt1` }).source, "scan");

  const { repoDir: twoRepo } = createRepo(["Client", "Tools/Sandbox"]);
  assert.throws(() => resolveUnityProjectSubdir({ mainRepoRoot: twoRepo }), (e) => e.code === "POLICY_BLOCKED" && /2 Unity projects/.test(e.message));
  assert.equal(resolveUnityProjectSubdir({ mainRepoRoot: twoRepo, hintDir: path.join(twoRepo, "Tools", "Sandbox") }).subdir, "Tools/Sandbox");
  assert.equal(resolveUnityProjectSubdir({ mainRepoRoot: twoRepo, configured: "Client" }).subdir, "Client");
  assert.throws(() => resolveUnityProjectSubdir({ mainRepoRoot: twoRepo, configured: "Nope" }), (e) => e.code === "POLICY_BLOCKED");
});

test("2. Broker keeps git ops on the worktree root but points Unity at <worktree>/Project", async () => {
  const { repoDir, stateDir } = createRepo(["Project"]);
  const driver = new MockUnityDriver({ stateBaseDir: stateDir, simulatedDelayMs: 1 });
  const broker = new PoolBroker({ driver, stateBaseDir: stateDir, sessionId: "sess-subdir" });

  const st = await broker.status({ repo: repoDir });
  const main = st.slots.find((s) => s.slotId === "main");
  const wt1 = st.slots.find((s) => s.slotId === "wt1");
  assert.equal(normKey(main.path), normKey(repoDir));
  assert.equal(normKey(main.projectPath), normKey(path.join(repoDir, "Project")));
  assert.equal(normKey(wt1.projectPath), normKey(`${repoDir}_wt1/Project`));

  // Passing the Unity project folder itself as `repo` resolves to the same layout.
  const stViaProject = await broker.status({ repo: path.join(repoDir, "Project") });
  assert.equal(normKey(stViaProject.slots.find((s) => s.slotId === "wt1").projectPath), normKey(wt1.projectPath));

  const acq = await broker.acquire({ repo: repoDir, slot: "wt1", mode: "headless" });
  assert.equal(normKey(acq.lease.slotPath), normKey(`${repoDir}_wt1`));
  assert.equal(normKey(acq.lease.projectPath), normKey(`${repoDir}_wt1/Project`));
  assert.ok(fs.existsSync(path.join(`${repoDir}_wt1`, "Project", "ProjectSettings", "ProjectVersion.txt")), "worktree must contain the Unity project");

  // The (mock) Unity process reports the project path, and the slot must still be recognized as running.
  const procs = await driver.discoverProcesses();
  assert.ok(procs.some((p) => normKey(p.projectPath) === normKey(`${repoDir}_wt1/Project`)));
  const during = await broker.status({ repo: repoDir });
  assert.equal(during.slots.find((s) => s.slotId === "wt1").unityRunning, true);

  const exec = await broker.exec({ repo: repoDir, leaseId: acq.lease.leaseId, step: "compile" });
  assert.equal(exec.ok, true);
  await broker.release({ repo: repoDir, slot: "wt1", leaseId: acq.lease.leaseId, stop: true });
  const after = await broker.status({ repo: repoDir });
  assert.equal(after.slots.find((s) => s.slotId === "wt1").unityRunning, false);
});

test("3. Two Unity projects without a hint are refused instead of guessed; .unity-pool.json projectSubdir picks one", async () => {
  const { repoDir, stateDir } = createRepo(["Client", "Server"]);
  const broker = new PoolBroker({ driver: new MockUnityDriver({ stateBaseDir: stateDir }), stateBaseDir: stateDir });
  await assert.rejects(broker.status({ repo: repoDir }), (e) => e.code === BROKER_CODES.POLICY_BLOCKED);
  const viaHint = await broker.status({ repo: path.join(repoDir, "Server") });
  assert.equal(normKey(viaHint.slots.find((s) => s.slotId === "main").projectPath), normKey(path.join(repoDir, "Server")));

  const { repoDir: cfgRepo, stateDir: cfgState } = createRepo(["Client", "Server"], {
    ".unity-pool.json": JSON.stringify({ projectSubdir: "Client" }),
  });
  const cfgBroker = new PoolBroker({ driver: new MockUnityDriver({ stateBaseDir: cfgState }), stateBaseDir: cfgState });
  const st = await cfgBroker.status({ repo: cfgRepo });
  assert.equal(normKey(st.slots.find((s) => s.slotId === "main").projectPath), normKey(path.join(cfgRepo, "Client")));
});

test("3b. Background submit keeps the Unity project folder the caller chose (two projects, no config file)", async () => {
  const { repoDir, stateDir } = createRepo(["Client", "Server"]);
  const broker = new PoolBroker({
    driver: new MockUnityDriver({ stateBaseDir: stateDir, simulatedDelayMs: 1 }),
    driverInitOpts: { stateBaseDir: stateDir, simulatedDelayMs: 1 },
    stateBaseDir: stateDir,
    sessionId: "sess-submit-subdir",
  });
  const serverDir = path.join(repoDir, "Server");
  const sub = await broker.submit({ repo: serverDir, slot: "auto", mode: "headless", steps: ["compile"] });
  assert.equal(sub.ok, true);
  let st = null;
  for (let i = 0; i < 300; i++) {
    st = await broker.jobStatus({ repo: serverDir, jobId: sub.jobId });
    if (["completed", "failed", "cancelled"].includes(st.status)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  // Before the fix the worker re-resolved the bare repo root and failed with "Found 2 Unity projects".
  assert.equal(st.status, "completed", JSON.stringify(st.error || st.result));
  assert.equal(st.result.ok, true);
  // The mock driver names its endpoint after the opened project folder.
  assert.match(String(st.result.receipts[0].extensions.mockEndpoint), /-server$/i);
});

test("3c. Subfolder projects: slot safety checks use the project key, Library warm-copies from <repo>/<project>/Library, and postSyncHook sees the fully synced tree", () => {
  const { repoDir } = createRepo(["Project"]);
  const slotPath = `${repoDir}_wt1`;
  const slotKey = normKey(path.join(slotPath, "Project"));
  const cfg = { sideEffectRules: [], syncExcludePaths: [], postSyncHook: null, postInitHook: null };
  const hashPolicy = { ignorePaths: [], crlfTolerantPaths: [] };

  // Library is ignored by Git in real projects; it lives beside the Unity project, not at the repo root.
  fs.mkdirSync(path.join(repoDir, "Project", "Library"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "Project", "Library", "ArtifactDB"), "cache", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "Library/\n", "utf8");
  git(repoDir, "add", ".gitignore");
  git(repoDir, "commit", "-m", "ignore Library");

  const init = ensurePoolWorktreeInitialized(repoDir, slotPath, cfg, [], { projectSubdir: "Project" });
  assert.equal(init.created, true);
  if (process.platform === "win32") {
    assert.ok(fs.existsSync(path.join(slotPath, "Project", "Library", "ArtifactDB")), "Library must be warm-copied into <slot>/Project");
  }

  // An Editor that the pool does not manage, running on <slot>/Project, must block the sync.
  const externalEditor = [{ pid: 4242, projectKey: slotKey, external: true }];
  assert.throws(
    () => syncWorkingTreeToSlot(repoDir, slotPath, { state: { managedUnity: {}, taintedSlots: {} }, runningProcs: externalEditor, cfg, hashPolicy, slotKey }),
    (e) => e.code === "DIRTY_SLOT_PROTECTED"
  );

  if (process.platform === "win32") {
    // The hook records which files exist when it runs: the untracked source file must already be there.
    fs.writeFileSync(path.join(repoDir, "Project", "Assets", "Scripts", "New.cs"), "public class New {}\n", "utf8");
    const hook = path.join(path.dirname(repoDir), "post-sync.ps1");
    fs.writeFileSync(
      hook,
      "param([string]$Slot)\nTest-Path (Join-Path $Slot 'Project/Assets/Scripts/New.cs') | Out-File -Encoding ascii (Join-Path $Slot '../hook-saw-new-file.txt')\n",
      "utf8"
    );
    syncWorkingTreeToSlot(repoDir, slotPath, {
      state: { managedUnity: {}, taintedSlots: {} },
      runningProcs: [],
      cfg: { ...cfg, postSyncHook: { windowsPowershell: hook, args: ["{{slotPath}}"] } },
      hashPolicy,
      slotKey,
    });
    const saw = fs.readFileSync(path.join(path.dirname(repoDir), "hook-saw-new-file.txt"), "utf8").trim();
    assert.equal(saw, "True", "postSyncHook must run after untracked files are copied");
  }
});

test("3d. Per-step timeout: string steps honor stepTimeoutMs / --step-timeout; a step's own timeoutMs wins", () => {
  assert.equal(normalizeStep("Compile").timeoutMs, DEFAULT_STEP_TIMEOUT_MS);
  assert.equal(normalizeStep("Compile", { defaultTimeoutMs: 3_600_000 }).timeoutMs, 3_600_000);
  assert.equal(normalizeStep({ operation: "compile" }, { defaultTimeoutMs: 3_600_000 }).timeoutMs, 3_600_000);
  assert.equal(normalizeStep({ operation: "compile", timeoutMs: 5_000 }, { defaultTimeoutMs: 3_600_000 }).timeoutMs, 5_000);
  assert.equal(normalizeStep("Compile", { defaultTimeoutMs: undefined }).timeoutMs, DEFAULT_STEP_TIMEOUT_MS);
  assert.equal(parseStepTimeoutMs("3600"), 3_600_000);
  assert.equal(parseStepTimeoutMs(undefined), undefined);
  assert.throws(() => parseStepTimeoutMs("soon"));
});

test("4. Unity CLI discovery honors UNITY_CLI_EXE and never mistakes an Editor's Unity.exe for the CLI", () => {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "cli-"));
  const editorDir = path.join(dir, "Hub", "Editor", "6000.3.21f1", "Editor");
  fs.mkdirSync(path.join(editorDir, "Data"), { recursive: true });
  const exeName = process.platform === "win32" ? "unity.exe" : "unity";
  fs.writeFileSync(path.join(editorDir, exeName), "");
  const empty = path.join(dir, "empty");
  fs.mkdirSync(empty);
  const env = { PATH: editorDir, LOCALAPPDATA: empty, UNITY_CLI_HOME: empty };
  assert.equal(discoverUnityCliExe(null, env), null, "Editor binary must not be treated as the CLI");
  assert.equal(discoverUnityCliExe(null, { ...env, UNITY_CLI_EXE: FAKE_CLI }), FAKE_CLI);

  const cliDir = path.join(dir, "cli", "bin");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, exeName), "");
  assert.equal(discoverUnityCliExe(null, { ...env, UNITY_CLI_HOME: path.join(dir, "cli") }), path.join(cliDir, exeName));

  assert.equal(createDriverByName("auto", { unityCliExe: FAKE_CLI }).id, "unity-cli");
  assert.equal(createDriverByName("unity-cli", { unityCliExe: FAKE_CLI }).id, "unity-cli");
});

test("5. Envelope and compile-log parsing: duplicate diagnostics count once", () => {
  assert.deepEqual(parseCliEnvelope('notice line\n{ "success": true, "data": { "a": 1 } }\n'), { success: true, data: { a: 1 } });
  assert.equal(parseCliEnvelope("no json here"), null);
  const line = "Assets\\X.cs(1,1): error CS0029: bad";
  const parsed = parseCompileLog(`${line}\n${line}\n${line}\nScripts have compiler errors.\n`, 1);
  assert.equal(parsed.metrics.errors, 1);
  assert.equal(parsed.semantic.assertionsPassed, false);
  assert.equal(parseCompileLog("Exiting batchmode successfully now!\n", 0).semantic.assertionsPassed, true);
  // The Editor echoes its command line, including the CLI's -accessToken, at the top of the log.
  const header = "COMMAND LINE ARGUMENTS:\n-batchmode\n-accessToken\nabcDEF123_secret\n-projectPath\nX\n";
  assert.equal(redactEditorSecrets(header).includes("abcDEF123_secret"), false);
  assert.match(redactEditorSecrets(header), /-accessToken\n\[redacted\]/);
  assert.equal(redactEditorSecrets('-accessToken "a b"'), "-accessToken [redacted]");
});

function withFakeCli(envPatch, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(envPatch)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function readRecord(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

test("6. UnityCliDriver headless compile/test through the broker on a subdir project (official CLI contract)", async () => {
  const { base, repoDir, stateDir } = createRepo(["Project"]);
  const record = path.join(base, "cli-record.jsonl");
  await withFakeCli({ FAKE_UNITY_RECORD: record, FAKE_UNITY_MODE: "ok", FAKE_UNITY_EDITORS: undefined }, async () => {
    const driver = new UnityCliDriver({ unityCliExe: FAKE_CLI });
    const broker = new PoolBroker({ driver, stateBaseDir: stateDir, sessionId: "sess-cli" });
    const res = await broker.run({ repo: repoDir, slot: "auto", mode: "headless", steps: ["compile", "test_editmode"] });
    assert.equal(res.ok, true, JSON.stringify(res.steps));
    assert.equal(res.driver, "unity-cli");
    assert.equal(res.steps[0].metrics.errors, 0);
    assert.deepEqual(res.steps[1].metrics, { executed: 2, passed: 2, failed: 0, skipped: 0 });
    assert.equal(JSON.stringify(res.receipts).includes("FAKE_SECRET_TOKEN"), false, "receipts must not carry the Editor access token");

    const calls = readRecord(record);
    const runCall = calls.find((c) => c.argv[0] === "run");
    const testCall = calls.find((c) => c.argv[0] === "test");
    const wtProject = `${repoDir}_wt1/Project`;
    assert.equal(normKey(runCall.argv[1]), normKey(wtProject), "compile must target <worktree>/Project");
    assert.equal(normKey(testCall.argv[1]), normKey(wtProject));
    assert.ok(runCall.argv.includes("--format") && runCall.argv.includes("json"));
    assert.ok(!runCall.argv.includes("-quit"), "the CLI manages -quit itself");
    assert.deepEqual(testCall.argv.slice(2, 4), ["--mode", "EditMode"]);
    // The Editor log lands under the pool state dir so the reaper recognizes the process as pool-managed.
    const logArg = runCall.argv[runCall.argv.indexOf("--log-file") + 1];
    assert.ok(normKey(logArg).startsWith(normKey(stateDir)), logArg);
    assert.match(posix(logArg), /\/logs\/unity-[^/]+\.log$/);
  });
});

test("7. UnityCliDriver reports compile errors and failing tests as failures", async () => {
  const { base, repoDir, stateDir } = createRepo(["Project"]);
  const record = path.join(base, "cli-record.jsonl");
  const driver = new UnityCliDriver({ unityCliExe: FAKE_CLI });
  const broker = new PoolBroker({ driver, stateBaseDir: stateDir, sessionId: "sess-cli-fail" });

  await withFakeCli({ FAKE_UNITY_RECORD: record, FAKE_UNITY_MODE: "compile-error" }, async () => {
    const res = await broker.run({ repo: repoDir, slot: "auto", mode: "headless", steps: ["compile"] });
    assert.equal(res.ok, false);
    assert.equal(res.steps[0].metrics.errors, 1);
    assert.equal(res.steps[0].semantic.assertionsPassed, false);
  });
  await withFakeCli({ FAKE_UNITY_RECORD: record, FAKE_UNITY_MODE: "tests-fail" }, async () => {
    const res = await broker.run({ repo: repoDir, slot: "auto", mode: "headless", steps: ["test_editmode"] });
    assert.equal(res.ok, false);
    assert.deepEqual(res.steps[0].metrics, { executed: 2, passed: 1, failed: 1, skipped: 0 });
  });
  // A run that executed zero tests exits 0, but its own parser says the assertions failed: not a pass.
  await withFakeCli({ FAKE_UNITY_RECORD: record, FAKE_UNITY_MODE: "no-tests" }, async () => {
    const res = await broker.run({ repo: repoDir, slot: "auto", mode: "headless", steps: ["test_editmode"] });
    assert.equal(res.ok, false);
    assert.equal(res.steps[0].status, "fail");
    assert.equal(res.steps[0].semantic.assertionsPassed, false);
  });
});

test("7b. A step that changes the worktree fails with the exact drifted paths", async () => {
  const { repoDir, stateDir } = createRepo(["Project"]);
  const broker = new PoolBroker({ driver: new UnityCliDriver({ unityCliExe: FAKE_CLI }), stateBaseDir: stateDir, sessionId: "sess-drift" });
  await withFakeCli({ FAKE_UNITY_MODE: "drift", FAKE_UNITY_RECORD: undefined }, async () => {
    const res = await broker.run({ repo: repoDir, slot: "auto", mode: "headless", steps: ["compile"] });
    assert.equal(res.ok, false);
    assert.equal(res.steps[0].drifted, true);
    assert.deepEqual(res.steps[0].driftedPaths, ["Project/ProjectSettings/Generated.asset"]);
    assert.equal(res.steps[0].metrics.errors, 0, "the compile itself succeeded");
  });
});

test("8. UnityCliDriver GUI mode attaches only to an Editor the CLI can reach, and recompiles through it", async () => {
  const { repoDir } = createRepo(["Project"]);
  const projectPath = path.join(repoDir, "Project");
  const driver = new UnityCliDriver({ unityCliExe: FAKE_CLI });
  const slot = { slotId: "main", kind: "main", path: repoDir, projectPath };

  await withFakeCli({ FAKE_UNITY_EDITORS: undefined, FAKE_UNITY_MODE: "ok" }, async () => {
    await assert.rejects(driver.open(slot, null, "gui", {}), (e) => e.code === "POLICY_BLOCKED" && /pipeline/i.test(e.message));
  });
  await withFakeCli({ FAKE_UNITY_EDITORS: "1", FAKE_UNITY_MODE: "ok" }, async () => {
    const handle = await driver.open(slot, null, "gui", {});
    assert.equal(handle.external, true);
    assert.equal(handle.pid, 4242);
    const res = await driver.run(handle, "compile", {}, { deadlineMs: 60000 });
    assert.equal(res.status, "pass");
    assert.equal(res.argv[0], "recompile");
    assert.deepEqual(res.metrics, { errors: 0, warnings: 2 });
    const enter = await driver.run(handle, "playmode_enter", {}, { deadlineMs: 60000 });
    assert.deepEqual(enter.argv.slice(0, 1), ["command"]);
    assert.ok(enter.argv.includes("eval"));
    assert.equal(enter.semantic.assertionsPassed, true);
    assert.deepEqual(await driver.close(handle, "release"), { clean: true });
  });
});
