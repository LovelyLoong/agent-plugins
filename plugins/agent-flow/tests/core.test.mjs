import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  HASH_SPEC_VERSION,
  computeSafeWorkspaceHash,
  validateAgainstSchema,
} from "../core/dispatch-bridge.mjs";
import {
  assertRunsDirOutsideWorkspace,
  resolveBuiltinDir,
  resolveProjectFlowDir,
  resolveRunsBaseDir,
  resolveSchemasDir,
  resolveUserFlowHome,
} from "../core/paths.mjs";
import { ArtifactBlackboard } from "../core/blackboard.mjs";
import {
  appendRunEvent,
  loadRunEvents,
  readRunMeta,
  replayRunState,
  writeRunMeta,
} from "../core/event-log.mjs";
import { CAPSULE_MAX_BYTES, CAPSULE_SCHEMA_VERSION, buildHandoffCapsule } from "../core/capsule.mjs";
import { LayeredRegistry, createDefaultRegistry } from "../core/registry.mjs";
import { validateAction, validateWorkflow } from "../core/validator.mjs";

function makeTempDir(prefix = "agent-flow-core-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

test("paths: resolveUserFlowHome, resolveProjectFlowDir, resolveRunsBaseDir, and $AGENT_FLOW_HOME precedence", () => {
  const tmp = makeTempDir("af-paths-");
  try {
    const fakeHome = path.join(tmp, "home");
    const customFlowHome = path.join(tmp, "custom-flow-home");
    const xdgCfg = path.join(tmp, "xdg-cfg");
    const customState = path.join(tmp, "custom-state");
    const explicitRuns = path.join(tmp, "explicit-runs");
    const ws = path.join(tmp, "ws");

    assert.equal(
      resolveUserFlowHome({ homeDir: fakeHome, env: { AGENT_FLOW_HOME: customFlowHome, XDG_CONFIG_HOME: xdgCfg } }),
      path.resolve(customFlowHome)
    );
    assert.equal(
      resolveUserFlowHome({ homeDir: fakeHome, env: { XDG_CONFIG_HOME: xdgCfg } }),
      path.resolve(xdgCfg, "agent-flow")
    );
    assert.equal(
      resolveUserFlowHome({ homeDir: fakeHome, env: {} }),
      path.join(path.resolve(fakeHome), ".config", "agent-flow")
    );

    assert.equal(resolveProjectFlowDir(ws), path.join(path.resolve(ws), ".agent-flow"));
    assert.ok(resolveBuiltinDir().endsWith(path.join("agent-flow", "builtin")));

    assert.equal(
      resolveRunsBaseDir({ runsDir: explicitRuns, homeDir: fakeHome, env: { AGENT_FLOW_STATE_DIR: customState } }),
      path.resolve(explicitRuns)
    );
    assert.equal(
      resolveRunsBaseDir({ homeDir: fakeHome, env: { AGENT_FLOW_STATE_DIR: customState } }),
      path.resolve(customState)
    );

    const platformDefault = resolveRunsBaseDir({ homeDir: fakeHome, env: {} });
    assert.ok(platformDefault.endsWith(path.join("agent-flow", "runs")));
  } finally {
    cleanupDir(tmp);
  }
});

test("paths: assertRunsDirOutsideWorkspace rejects dirs inside workspace or git root (UNTRUSTED_STATE_DIR)", () => {
  const tmp = makeTempDir("af-iso-");
  try {
    const repo = path.join(tmp, "repo");
    const subWs = path.join(repo, "packages", "app");
    const outside = path.join(tmp, "external-runs");
    fs.mkdirSync(subWs, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    // Non-git workspace checks
    assert.doesNotThrow(() => assertRunsDirOutsideWorkspace(outside, subWs));
    assert.throws(
      () => assertRunsDirOutsideWorkspace(path.join(subWs, ".runs"), subWs),
      (err) => err && err.code === "UNTRUSTED_STATE_DIR"
    );
    assert.throws(
      () => assertRunsDirOutsideWorkspace(subWs, subWs),
      (err) => err && err.code === "UNTRUSTED_STATE_DIR"
    );

    // Initialize a real git repo at `repo` and verify runs dir in sibling dir inside `repo` is rejected
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@users.noreply.github.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    assert.throws(
      () => assertRunsDirOutsideWorkspace(path.join(repo, "other-runs"), subWs),
      (err) => err && err.code === "UNTRUSTED_STATE_DIR"
    );
    assert.doesNotThrow(() => assertRunsDirOutsideWorkspace(outside, subWs));
  } finally {
    cleanupDir(tmp);
  }
});

test("dispatch-bridge: computeSafeWorkspaceHash works in both non-Git and Git workspaces", () => {
  const tmp = makeTempDir("af-hash-");
  try {
    const nonGit = path.join(tmp, "non-git");
    fs.mkdirSync(path.join(nonGit, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(nonGit, "a.txt"), "line1\r\nline2\r\n", "utf8");
    fs.writeFileSync(path.join(nonGit, "node_modules", "ignored.js"), "skip", "utf8");

    const h1 = computeSafeWorkspaceHash(nonGit);
    assert.equal(h1.isGitRepo, false);
    assert.equal(h1.hashSpecVersion, HASH_SPEC_VERSION);
    assert.equal(h1.entryCount, 1);

    // LF normalization yields identical hash
    fs.writeFileSync(path.join(nonGit, "a.txt"), "line1\nline2\n", "utf8");
    const h2 = computeSafeWorkspaceHash(nonGit);
    assert.equal(h2.hash, h1.hash);

    // Content change yields different hash
    fs.writeFileSync(path.join(nonGit, "a.txt"), "changed\n", "utf8");
    const h3 = computeSafeWorkspaceHash(nonGit);
    assert.notEqual(h3.hash, h1.hash);

    // Git repo path uses ws-hash/v1 directly
    const gitDir = path.join(tmp, "git-ws");
    fs.mkdirSync(gitDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: gitDir });
    execFileSync("git", ["config", "user.email", "test@users.noreply.github.com"], { cwd: gitDir });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: gitDir });
    fs.writeFileSync(path.join(gitDir, "file.txt"), "v1\n", "utf8");
    execFileSync("git", ["add", "file.txt"], { cwd: gitDir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: gitDir });

    const g1 = computeSafeWorkspaceHash(gitDir);
    assert.equal(g1.isGitRepo, true);
    assert.ok(g1.headCommit && g1.headCommit.length === 40);

    fs.writeFileSync(path.join(gitDir, "file.txt"), "v2\n", "utf8");
    const g2 = computeSafeWorkspaceHash(gitDir);
    assert.notEqual(g2.hash, g1.hash);
  } finally {
    cleanupDir(tmp);
  }
});

test("blackboard: content-addressing, deduplication, readByUri traversal guard, and concurrent writes", async () => {
  const tmp = makeTempDir("af-bb-");
  try {
    const bb = new ArtifactBlackboard(tmp);

    const ref1 = bb.put("plan-a", { title: "Alpha", score: 1 }, { producer: "step-1" });
    const ref2 = bb.put("plan-b", { title: "Alpha", score: 1 }, { producer: "step-2" });
    const textRef = bb.put("notes", "hello world", { mime: "text/plain" });
    const binRef = bb.put("blob", Buffer.from([0, 1, 2, 3]), { mime: "application/octet-stream" });

    assert.match(ref1.uri, /^artifact:\/\/[0-9a-f]{16}\.json$/);
    assert.equal(ref1.uri, ref2.uri); // content-addressed deduplication
    assert.equal(ref1.sha256, ref2.sha256);
    assert.deepEqual(bb.readContent("plan-a"), { title: "Alpha", score: 1 });
    assert.deepEqual(bb.readByUri(ref1.uri), { title: "Alpha", score: 1 });
    assert.equal(bb.readContent("notes"), "hello world");
    assert.equal(bb.readByUri(textRef.uri), "hello world");
    assert.deepEqual(bb.readContent("blob"), Buffer.from([0, 1, 2, 3]));
    assert.deepEqual(bb.readByUri(binRef.uri), Buffer.from([0, 1, 2, 3]));

    // Traversal attempts must return null
    assert.equal(bb.readByUri("artifact://../blackboard.json"), null);
    assert.equal(bb.readByUri("artifact://..\\blackboard.json"), null);
    assert.equal(bb.readByUri("file:///etc/passwd"), null);

    // Concurrent fan-out writes preserve every entry
    const total = 24;
    await Promise.all(
      Array.from({ length: total }, (_, idx) =>
        Promise.resolve().then(() => {
          const r = bb.put(`branch-${idx}`, { idx, payload: `val-${idx}` }, { producer: `fanout[${idx}]` });
          assert.equal(r.key, `branch-${idx}`);
        })
      )
    );

    const refs = bb.listRefs();
    assert.equal(refs.length, 4 + total);
    assert.equal(Object.keys(bb.entries).length, 4 + total);
    for (let i = 0; i < total; i++) {
      assert.deepEqual(bb.readContent(`branch-${i}`), { idx: i, payload: `val-${i}` });
    }
  } finally {
    cleanupDir(tmp);
  }
});

test("event-log: append, load, meta persistence, and deterministic CAS replayRunState", () => {
  const tmp = makeTempDir("af-ev-");
  try {
    const meta = { runId: "run-123", workflowId: "wf-demo", params: { target: "demo" } };
    writeRunMeta(tmp, meta);
    assert.deepEqual(readRunMeta(tmp), meta);

    appendRunEvent(tmp, { type: "run_started", runId: "run-123", workflowId: "wf-demo" });
    appendRunEvent(tmp, {
      type: "step_completed",
      stepId: "s1",
      stepKey: "s1",
      ok: true,
      outcome: "pass",
      receipt: { stepId: "s1", actionId: "act.a", outcome: "pass" },
    });
    appendRunEvent(tmp, {
      type: "step_failed",
      stepId: "s2",
      stepKey: "s2",
      ok: false,
      outcome: "fail",
      receipt: { stepId: "s2", actionId: "act.b", outcome: "fail" },
    });
    appendRunEvent(tmp, { type: "run_suspended", pausedAtStep: "gate-1" });

    // Append a torn trailing line to verify resilient reader AND newline recovery on next append (#19)
    fs.appendFileSync(path.join(tmp, "events.jsonl"), '{"type":"torn_line', "utf8");
    const eventsBefore = loadRunEvents(tmp);
    assert.equal(eventsBefore.length, 4);

    appendRunEvent(tmp, { type: "after_torn", note: "recovered" });
    const events = loadRunEvents(tmp);
    assert.equal(events.length, 5);
    assert.equal(events[4].type, "after_torn");
    assert.equal(events[4].note, "recovered");
    assert.ok(events.every((e) => typeof e.ts === "string" && e.ts.length > 0));

    const suspendedState = replayRunState(eventsBefore);
    assert.equal(suspendedState.status, "suspended");
    assert.equal(suspendedState.pausedAtStep, "gate-1");
    assert.equal(suspendedState.completed.has("s1"), true);
    assert.equal(suspendedState.completed.has("s2"), false); // failed step NOT marked completed
    assert.equal(suspendedState.receipts.s1.outcome, "pass");
    assert.equal(suspendedState.receipts.s2.outcome, "fail");

    // Simulate resume -> complete
    const resumedState = replayRunState([
      ...events,
      { type: "run_resumed", harness: "other-harness" },
      { type: "suspend_resumed", stepId: "gate-1", stepKey: "gate-1" },
      { type: "step_completed", stepId: "s3", stepKey: "s3", outcome: "pass" },
      { type: "run_completed" },
    ]);
    assert.equal(resumedState.status, "completed");
    assert.equal(resumedState.pausedAtStep, null);
    assert.equal(resumedState.completed.has("gate-1"), true);
    assert.equal(resumedState.completed.has("s3"), true);
  } finally {
    cleanupDir(tmp);
  }
});

test("capsule: HandoffCapsule v1 stays strictly <= 2048 UTF-8 bytes even under extreme payloads", () => {
  const capsuleSchema = JSON.parse(
    fs.readFileSync(path.join(resolveSchemasDir(), "handoff-capsule.schema.json"), "utf8")
  );

  // Normal small capsule
  const small = buildHandoffCapsule({
    runId: "run-small-01",
    workflowId: "wf-multi-plan",
    pausedAtStep: "human-select",
    question: "Which proposal do you prefer?",
    options: ["Proposal A", "Proposal B"],
    blackboard: [{ key: "proposals", uri: "artifact://1234567890abcdef.json", summary: "Anonymized plans" }],
    receipts: { plan: { stepId: "plan", actionId: "agent.call", outcome: "pass" } },
  });
  assert.equal(small.capsule.schemaVersion, CAPSULE_SCHEMA_VERSION);
  assert.ok(small.bytes <= CAPSULE_MAX_BYTES);
  assert.equal(Buffer.byteLength(small.json, "utf8"), small.bytes);
  assert.equal(validateAgainstSchema(capsuleSchema, small.capsule).valid, true);

  // Extreme payload: huge multi-byte Unicode question + 50 artifacts + 50 receipts + 30 options
  const hugeArtifacts = Array.from({ length: 50 }, (_, i) => ({
    key: `very-long-artifact-key-${i}-${"x".repeat(40)}`,
    uri: `artifact://${String(i).padStart(16, "a")}.json`,
    summary: `Summary with multi-byte chars: 方案评审记录🚀✨ ${"长摘要内容".repeat(40)}`,
  }));
  const hugeReceipts = {};
  for (let i = 0; i < 50; i++) {
    hugeReceipts[`step-with-long-identifier-${i}`] = {
      stepId: `step-with-long-identifier-${i}`,
      actionId: `org.team.action.number.${i}`,
      outcome: "pass",
      receiptId: `rcpt_${"f".repeat(32)}_${i}`,
    };
  }
  const hugeOptions = Array.from({ length: 30 }, (_, i) => `Option ${i}: ${"候选方案描述🔥".repeat(20)}`);
  const hugeQuestion = `Please choose carefully:\n${"这是一个非常长的问题说明包含多字节字符🚀💡".repeat(300)}`;

  const extreme = buildHandoffCapsule({
    runId: "run-extreme-999",
    workflowId: "wf-extreme-test",
    pausedAtStep: "approval-gate",
    question: hugeQuestion,
    options: hugeOptions,
    blackboard: hugeArtifacts,
    receipts: hugeReceipts,
    nextCommand: `agent-flow resume run-extreme-999 --signal '${"a".repeat(500)}'`,
  });

  assert.equal(extreme.bytes, Buffer.byteLength(extreme.json, "utf8"));
  assert.ok(extreme.bytes <= CAPSULE_MAX_BYTES, `Expected <= ${CAPSULE_MAX_BYTES} bytes, got ${extreme.bytes}`);
  assert.equal(extreme.capsule.truncated, true);
  assert.deepEqual(JSON.parse(extreme.json), extreme.capsule);
  assert.equal(validateAgainstSchema(capsuleSchema, extreme.capsule).valid, true);

  // Regression: Stage 3 final rung (maxEv: 0) must yield [] instead of slice(-0) returning all evidence
  const longRunId = `run-${"a".repeat(1550)}`;
  const stage3ZeroEv = buildHandoffCapsule({
    runId: longRunId,
    workflowId: "wf-stage3-zero-ev",
    pausedAtStep: "gate",
    question: "Q".repeat(500),
    options: hugeOptions,
    blackboard: hugeArtifacts,
    receipts: hugeReceipts,
    nextCommand: "agent-flow resume",
  });
  assert.equal(stage3ZeroEv.bytes, Buffer.byteLength(stage3ZeroEv.json, "utf8"));
  assert.ok(stage3ZeroEv.bytes <= CAPSULE_MAX_BYTES, `Stage 3 zero-ev exceeded limit: ${stage3ZeroEv.bytes}`);
  assert.equal(stage3ZeroEv.capsule.verifiedEvidence.length, 0);
  assert.equal(stage3ZeroEv.capsule.artifacts.length, 0);
  assert.equal(stage3ZeroEv.capsule.runId, longRunId);
  assert.equal(typeof stage3ZeroEv.capsule.createdAt, "string");
  assert.equal(validateAgainstSchema(capsuleSchema, stage3ZeroEv.capsule).valid, true);

  // Adversarial floor: even multi-KB runId/workflowId/pausedAtStep stays <= 2048B
  const adversarial = buildHandoffCapsule({
    runId: `run-${"r".repeat(3000)}`,
    workflowId: `wf-${"w".repeat(3000)}`,
    pausedAtStep: `step-${"s".repeat(3000)}`,
    question: "🚀".repeat(2000),
    blackboard: hugeArtifacts,
    receipts: hugeReceipts,
  });
  assert.equal(adversarial.bytes, Buffer.byteLength(adversarial.json, "utf8"));
  assert.ok(adversarial.bytes <= CAPSULE_MAX_BYTES, `Adversarial capsule exceeded limit: ${adversarial.bytes}`);
  assert.equal(validateAgainstSchema(capsuleSchema, adversarial.capsule).valid, true);
});

test("registry: 3-tier overlay precedence, MCP server resolution, and atomic save with security guards", () => {
  const tmp = makeTempDir("af-reg-");
  try {
    const builtinDir = path.join(tmp, "builtin");
    const userDir = path.join(tmp, "user");
    const projectDir = path.join(tmp, "project");
    for (const d of [builtinDir, userDir, projectDir]) {
      fs.mkdirSync(path.join(d, "actions"), { recursive: true });
      fs.mkdirSync(path.join(d, "workflows"), { recursive: true });
      fs.mkdirSync(path.join(d, "servers"), { recursive: true });
    }

    // Seed builtin, user, project layers
    fs.writeFileSync(
      path.join(builtinDir, "actions", "tool.echo.json"),
      JSON.stringify({ id: "tool.echo", transport: "cli", sideEffect: "read-only", bin: "echo", description: "builtin" })
    );
    fs.writeFileSync(
      path.join(userDir, "actions", "tool.echo.json"),
      JSON.stringify({ id: "tool.echo", transport: "cli", sideEffect: "read-only", bin: "echo", description: "user" })
    );
    fs.writeFileSync(
      path.join(projectDir, "actions", "tool.echo.json"),
      JSON.stringify({ id: "tool.echo", transport: "cli", sideEffect: "read-only", bin: "echo", description: "project" })
    );
    fs.writeFileSync(
      path.join(builtinDir, "actions", "only.builtin.json"),
      JSON.stringify({ id: "only.builtin", transport: "agent", sideEffect: "read-only" })
    );

    // MCP server configs across layers
    fs.writeFileSync(
      path.join(builtinDir, "mcp-servers.json"),
      JSON.stringify({
        srvA: { command: "node", args: ["builtin-a.mjs"] },
        srvB: { command: "node", args: ["builtin-b.mjs"] },
      })
    );
    fs.writeFileSync(
      path.join(userDir, "servers", "srvA.json"),
      JSON.stringify({ command: "node", args: ["user-a.mjs"], env: { MODE: "user" } })
    );
    fs.writeFileSync(
      path.join(projectDir, "mcp-servers.json"),
      JSON.stringify({ srvA: { command: "node", args: ["project-a.mjs"], cwd: "." } })
    );

    const reg = new LayeredRegistry([
      { scope: "builtin", dir: builtinDir },
      { scope: "user", dir: userDir },
      { scope: "project", dir: projectDir },
    ]);

    // Precedence check: project > user > builtin
    const echo = reg.getAction("tool.echo");
    assert.equal(echo.description, "project");
    assert.equal(echo._scope, "project");
    assert.equal(reg.getAction("only.builtin")._scope, "builtin");
    assert.equal(reg.listActions().length, 2);

    // MCP server precedence: project > user > builtin
    const srvA = reg.getMcpServerConfig("srvA");
    assert.deepEqual(srvA.args, ["project-a.mjs"]);
    assert.equal(srvA._scope, "project");
    assert.equal(srvA.cwd, ".");
    assert.ok(srvA._source.endsWith("/mcp-servers.json"));

    const srvB = reg.getMcpServerConfig("srvB");
    assert.deepEqual(srvB.args, ["builtin-b.mjs"]);
    assert.equal(srvB._scope, "builtin");

    // User layer server wins when project doesn't define it
    fs.writeFileSync(
      path.join(userDir, "servers", "srvC.json"),
      JSON.stringify({ command: "node", args: ["user-c.mjs"], env: { TOKEN_REF: "placeholder" } })
    );
    const srvC = reg.getMcpServerConfig("srvC");
    assert.deepEqual(srvC.args, ["user-c.mjs"]);
    assert.equal(srvC._scope, "user");
    assert.equal(srvC.env.TOKEN_REF, "placeholder");
    assert.equal(reg.getMcpServerConfig("nonexistent"), null);

    // saveAction: refuses builtin scope
    assert.throws(
      () => reg.saveAction({ id: "new.act", transport: "agent", sideEffect: "read-only" }, { scope: "builtin" }),
      (err) => err && err.code === "READ_ONLY_SCOPE"
    );

    // saveAction: rejects path-traversal IDs
    for (const badId of ["../escape", "a/b", "a\\b", "..", ".hidden", "foo..bar"]) {
      assert.throws(
        () => reg.saveAction({ id: badId, transport: "agent", sideEffect: "read-only" }, { scope: "user" }),
        (err) => err && err.code === "INVALID_ID",
        `Expected INVALID_ID for '${badId}'`
      );
    }

    // saveAction: rejects schema-invalid action
    assert.throws(
      () => reg.saveAction({ id: "bad.http", transport: "http", sideEffect: "read-only" }, { scope: "user" }),
      (err) => err && err.code === "VALIDATION_FAILED"
    );

    // saveAction: succeeds into user scope and blocks accidental overwrite
    const savedAct = reg.saveAction(
      { id: "custom.http", transport: "http", sideEffect: "read-only", url: "http://127.0.0.1:9999/health" },
      { scope: "user" }
    );
    assert.equal(savedAct.scope, "user");
    assert.equal(savedAct.id, "custom.http");
    assert.equal(reg.getAction("custom.http").url, "http://127.0.0.1:9999/health");

    assert.throws(
      () =>
        reg.saveAction(
          { id: "custom.http", transport: "http", sideEffect: "read-only", url: "http://127.0.0.1:9999/v2" },
          { scope: "user" }
        ),
      (err) => err && err.code === "ALREADY_EXISTS"
    );
    reg.saveAction(
      { id: "custom.http", transport: "http", sideEffect: "read-only", url: "http://127.0.0.1:9999/v2" },
      { scope: "user", overwrite: true }
    );
    assert.equal(reg.getAction("custom.http").url, "http://127.0.0.1:9999/v2");

    // saveWorkflow: validates against registry & saves into project scope
    assert.throws(
      () =>
        reg.saveWorkflow(
          { id: "wf-bad", steps: [{ id: "s1", uses: "missing.action" }] },
          { scope: "project" }
        ),
      (err) => err && err.code === "VALIDATION_FAILED"
    );

    const savedWf = reg.saveWorkflow(
      { id: "wf-good", steps: [{ id: "s1", uses: "custom.http" }] },
      { scope: "project" }
    );
    assert.equal(savedWf.scope, "project");
    assert.equal(reg.getWorkflow("wf-good")._scope, "project");
    assert.equal(reg.listWorkflows().length, 1);

    // createDefaultRegistry honors AGENT_FLOW_HOME
    const defaultUserHome = path.join(tmp, "env-home");
    const wsDir = path.join(tmp, "workspace");
    const defReg = createDefaultRegistry({ workspaceDir: wsDir, env: { AGENT_FLOW_HOME: defaultUserHome } });
    const savedViaDefault = defReg.saveAction(
      { id: "env.act", transport: "agent", sideEffect: "read-only" },
      { scope: "user" }
    );
    assert.ok(savedViaDefault.path.includes("env-home"));
  } finally {
    cleanupDir(tmp);
  }
});

test("validator: action schema, DAG topo-sort, duplicate step, dangling needs, cycle, composite recursion, inputSchema", () => {
  const tmp = makeTempDir("af-val-");
  try {
    const dir = path.join(tmp, "layer");
    fs.mkdirSync(path.join(dir, "actions"), { recursive: true });
    fs.mkdirSync(path.join(dir, "workflows"), { recursive: true });

    const reg = new LayeredRegistry([{ scope: "user", dir }]);
    reg.saveAction({
      id: "act.strict",
      transport: "agent",
      sideEffect: "read-only",
      inputSchema: {
        type: "object",
        required: ["topic", "retries"],
        additionalProperties: false,
        properties: {
          topic: { type: "string", minLength: 1 },
          retries: { type: "integer", minimum: 0 },
        },
      },
    });
    reg.saveAction({ id: "act.fix", transport: "agent", sideEffect: "workspace-write" });
    reg.saveAction({ id: "act.sub.a", transport: "composite", sideEffect: "read-only", workflow: "wf-sub-a" });
    reg.saveAction({ id: "act.sub.b", transport: "composite", sideEffect: "read-only", workflow: "wf-sub-b" });
    reg.saveAction({ id: "act.leaf", transport: "composite", sideEffect: "read-only", workflow: "wf-leaf" });

    // Action validation
    assert.equal(validateAction({ id: "ok.cli", transport: "cli", sideEffect: "read-only", bin: "node" }).valid, true);
    assert.equal(validateAction({ id: "bad.cli", transport: "cli", sideEffect: "read-only" }).valid, false);
    assert.equal(validateAction({ id: "bad.mcp", transport: "mcp", sideEffect: "read-only", serverRef: "x" }).valid, false);

    // Valid DAG + deterministic topoOrder + dynamic expression bypass on inputSchema
    const goodWf = {
      id: "wf-valid",
      steps: [
        { id: "final", uses: "act.strict", needs: ["b", "c"], with: { topic: "$artifact.b", retries: 2 } },
        { id: "a", uses: "act.strict", with: { topic: "$params.topic", retries: "$params.retries" } },
        { id: "b", uses: "act.strict", needs: ["a"], with: { topic: "literal-b", retries: 1 } },
        { id: "c", kind: "suspend", needs: ["a"], question: "Approve?" },
      ],
    };
    const goodRes = validateWorkflow(goodWf, reg);
    assert.equal(goodRes.valid, true, `Unexpected errors: ${goodRes.errors.join("; ")}`);
    assert.deepEqual(goodRes.topoOrder, ["a", "b", "c", "final"]);

    // Unknown action
    const unkRes = validateWorkflow(
      { id: "wf-unk", steps: [{ id: "s1", uses: "does.not.exist" }] },
      reg
    );
    assert.equal(unkRes.valid, false);
    assert.ok(unkRes.errors.some((e) => e.includes("Unknown action 'does.not.exist'")));

    // Duplicate step id
    const dupRes = validateWorkflow(
      {
        id: "wf-dup",
        steps: [
          { id: "s1", uses: "act.fix" },
          { id: "s1", uses: "act.fix" },
        ],
      },
      reg
    );
    assert.equal(dupRes.valid, false);
    assert.ok(dupRes.errors.some((e) => e.includes("Duplicate step id 's1'")));

    // Dangling needs
    const dangRes = validateWorkflow(
      { id: "wf-dangling", steps: [{ id: "s1", uses: "act.fix", needs: ["ghost"] }] },
      reg
    );
    assert.equal(dangRes.valid, false);
    assert.ok(dangRes.errors.some((e) => e.includes("unknown dependency 'ghost'")));

    // DAG cycle
    const cycRes = validateWorkflow(
      {
        id: "wf-cycle",
        steps: [
          { id: "s1", uses: "act.fix", needs: ["s3"] },
          { id: "s2", uses: "act.fix", needs: ["s1"] },
          { id: "s3", uses: "act.fix", needs: ["s2"] },
        ],
      },
      reg
    );
    assert.equal(cycRes.valid, false);
    assert.ok(cycRes.errors.some((e) => e.includes("DAG cycle detected")));

    // inputSchema literal check: missing required + type mismatch + unexpected property
    const badInputRes = validateWorkflow(
      {
        id: "wf-bad-in",
        steps: [
          { id: "s1", uses: "act.strict", with: { retries: "not-an-int", extra: true } },
        ],
      },
      reg
    );
    assert.equal(badInputRes.valid, false);
    assert.ok(badInputRes.errors.some((e) => e.includes("missing required input 'topic'")));
    assert.ok(badInputRes.errors.some((e) => e.includes("input 'retries'")));
    assert.ok(badInputRes.errors.some((e) => e.includes("unexpected input 'extra'")));

    // Composite recursion (wf-sub-a -> wf-sub-b -> wf-sub-a)
    fs.writeFileSync(
      path.join(dir, "workflows", "wf-sub-a.json"),
      JSON.stringify({ id: "wf-sub-a", steps: [{ id: "call-b", uses: "act.sub.b" }] })
    );
    fs.writeFileSync(
      path.join(dir, "workflows", "wf-sub-b.json"),
      JSON.stringify({ id: "wf-sub-b", steps: [{ id: "call-a", uses: "act.sub.a" }] })
    );
    const recRes = validateWorkflow(reg.getWorkflow("wf-sub-a"), reg);
    assert.equal(recRes.valid, false);
    assert.ok(recRes.errors.some((e) => e.includes("Composite workflow recursion detected")));

    // Diamond composite reuse (valid — NOT a cycle)
    fs.writeFileSync(
      path.join(dir, "workflows", "wf-leaf.json"),
      JSON.stringify({ id: "wf-leaf", steps: [{ id: "leaf-step", uses: "act.fix" }] })
    );
    const diamondRes = validateWorkflow(
      {
        id: "wf-diamond",
        steps: [
          { id: "left", uses: "act.leaf" },
          { id: "right", uses: "act.leaf" },
        ],
      },
      reg
    );
    assert.equal(diamondRes.valid, true, `Diamond composite should be valid: ${diamondRes.errors.join("; ")}`);

    // maxCompositeDepth check
    const depthRes = validateWorkflow(
      { id: "wf-depth", steps: [{ id: "call-leaf", uses: "act.leaf" }] },
      reg,
      { maxCompositeDepth: 0 }
    );
    assert.equal(depthRes.valid, false);
    assert.ok(depthRes.errors.some((e) => e.includes("maxCompositeDepth")));

    // Unknown policy rejected statically (#17)
    const badPolRes = validateWorkflow(
      {
        id: "wf-bad-policy",
        policies: ["nonexistent-gate"],
        steps: [{ id: "s1", uses: "act.fix", policies: ["typo-guard"] }],
      },
      reg
    );
    assert.equal(badPolRes.valid, false);
    assert.ok(badPolRes.errors.some((e) => e.includes("Unknown policy 'nonexistent-gate'")));
    assert.ok(badPolRes.errors.some((e) => e.includes("Unknown policy 'typo-guard'")));

    // Known custom policy accepted when provided via knownPolicies
    const customPolRes = validateWorkflow(
      {
        id: "wf-custom-policy",
        policies: ["my-custom-hook"],
        steps: [{ id: "s1", uses: "act.fix", policies: ["read-only-guard"] }],
      },
      reg,
      { knownPolicies: ["my-custom-hook"] }
    );
    assert.equal(customPolRes.valid, true, customPolRes.errors.join("; "));

    // Action schema supports reviewReceipt, enforceVerdict, hostVendor, and forwardOutputMeta (boolean | string[])
    assert.equal(
      validateAction({
        id: "act.review",
        transport: "agent",
        sideEffect: "read-only",
        reviewReceipt: true,
        enforceVerdict: true,
        hostVendor: "anthropic",
      }).valid,
      true
    );
    assert.equal(
      validateAction({
        id: "act.cli-meta-bool",
        transport: "cli",
        sideEffect: "read-only",
        bin: "node",
        forwardOutputMeta: true,
      }).valid,
      true
    );
    assert.equal(
      validateAction({
        id: "act.cli-meta-arr",
        transport: "cli",
        sideEffect: "read-only",
        bin: "node",
        forwardOutputMeta: ["diffHash", "crossVendor"],
      }).valid,
      true
    );
    assert.equal(
      validateAction({
        id: "act.cli-meta-bad",
        transport: "cli",
        sideEffect: "read-only",
        bin: "node",
        forwardOutputMeta: "yes",
      }).valid,
      false
    );

    // Loop checkPolicies / fixPolicies / checkAllowedTools / fixAllowedTools validation
    const validLoopPol = validateWorkflow(
      {
        id: "wf-loop-pol-ok",
        steps: [
          {
            id: "lp",
            kind: "loop",
            checkUses: "act.fix",
            fixUses: "act.fix",
            checkPolicies: ["read-only-guard", "require-provenance:compile"],
            fixPolicies: ["external-write-gate"],
            checkAllowedTools: ["act.fix"],
            fixAllowedTools: ["act.fix"],
          },
        ],
      },
      reg
    );
    assert.equal(validLoopPol.valid, true, validLoopPol.errors.join("; "));

    const badLoopPol = validateWorkflow(
      {
        id: "wf-loop-pol-bad",
        steps: [
          {
            id: "lp",
            kind: "loop",
            checkUses: "act.fix",
            fixUses: "act.fix",
            checkPolicies: ["bogus-check-policy"],
            fixPolicies: ["bogus-fix-policy"],
            checkAllowedTools: ["missing.check-tool"],
            fixAllowedTools: ["missing.fix-tool"],
          },
        ],
      },
      reg
    );
    assert.equal(badLoopPol.valid, false);
    assert.ok(badLoopPol.errors.some((e) => e.includes("Unknown policy 'bogus-check-policy'")));
    assert.ok(badLoopPol.errors.some((e) => e.includes("Unknown policy 'bogus-fix-policy'")));
    assert.ok(badLoopPol.errors.some((e) => e.includes("missing.check-tool")));
    assert.ok(badLoopPol.errors.some((e) => e.includes("missing.fix-tool")));
  } finally {
    cleanupDir(tmp);
  }
});

test("registry symlink/junction escape guard (#16) and blackboard restoreRef (#20)", () => {
  const tmp = makeTempDir("af-sym-");
  try {
    const layerDir = path.join(tmp, "layer");
    const outsideDir = path.join(tmp, "outside");
    fs.mkdirSync(layerDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Create a junction/symlink at layer/actions pointing outside layerDir
    const actionsLink = path.join(layerDir, "actions");
    fs.symlinkSync(outsideDir, actionsLink, process.platform === "win32" ? "junction" : "dir");

    const reg = new LayeredRegistry([{ scope: "user", dir: layerDir }]);
    assert.throws(
      () => reg.saveAction({ id: "evil.act", transport: "agent", sideEffect: "read-only" }, { scope: "user" }),
      (err) => err && err.code === "SYMLINK_ESCAPE"
    );
    assert.equal(fs.existsSync(path.join(outsideDir, "evil.act.json")), false);

    // Blackboard restoreRef restores older ref A after B overwrote key (#20)
    const bbDir = path.join(tmp, "bb");
    const bb = new ArtifactBlackboard(bbDir);
    const refA = bb.put("slot", { version: "A" });
    bb.put("slot", { version: "B" });
    assert.deepEqual(bb.readContent("slot"), { version: "B" });
    assert.equal(bb.restoreRef("slot", refA), true);
    assert.deepEqual(bb.readContent("slot"), { version: "A" });
    assert.equal(bb.restoreRef("slot", { uri: "artifact://0000000000000000.json" }), false);

    // #16: hasRefBlob verifies SHA-256 and byte length (rejects tampered artifact blob)
    const refAFile = path.join(bbDir, refA.file);
    fs.writeFileSync(refAFile, JSON.stringify({ version: "TAMPERED" }), "utf8");
    assert.equal(bb.hasRefBlob(refA), false);
    assert.equal(bb.restoreRef("slot", refA), false);

    // #10a: project-scope save anchored to workspaceDir rejects junction at <ws>/.agent-flow
    const ws = path.join(tmp, "ws-anchor");
    const extTarget = path.join(tmp, "ext-anchor");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(extTarget, { recursive: true });
    fs.symlinkSync(extTarget, path.join(ws, ".agent-flow"), process.platform === "win32" ? "junction" : "dir");
    const projReg = createDefaultRegistry({
      workspaceDir: ws,
      homeDir: tmp,
      env: { AGENT_FLOW_HOME: path.join(tmp, "user-h") },
    });
    assert.throws(
      () => projReg.saveAction({ id: "proj.evil", transport: "agent", sideEffect: "read-only" }, { scope: "project" }),
      (err) => err && err.code === "SYMLINK_ESCAPE"
    );
    // Pass-3 #10: registry reads also ignore files reachable only through escaping symlink/junction
    fs.mkdirSync(path.join(extTarget, "actions"), { recursive: true });
    fs.writeFileSync(
      path.join(extTarget, "actions", "ext.escaped.json"),
      JSON.stringify({ id: "ext.escaped", transport: "agent", sideEffect: "read-only" }),
      "utf8"
    );
    assert.equal(projReg.getAction("ext.escaped"), null);

    // #14: empty/unknown when predicates rejected by validateWorkflow
    const emptyWhen = validateWorkflow(
      { id: "wf-w1", steps: [{ id: "s1", uses: "agent.call", when: {} }] },
      projReg
    );
    assert.equal(emptyWhen.valid, false);
    const unknownWhen = validateWorkflow(
      { id: "wf-w2", steps: [{ id: "s1", uses: "agent.call", when: { bogusKey: true } }] },
      projReg
    );
    assert.equal(unknownWhen.valid, false);
  } finally {
    cleanupDir(tmp);
  }
});
