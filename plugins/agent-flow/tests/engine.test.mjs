import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { FlowEngine } from "../core/engine.mjs";
import { runMockWorkflow } from "../core/mock-runner.mjs";
import { LayeredRegistry } from "../core/registry.mjs";
import { loadRunEvents } from "../core/event-log.mjs";
import { resolveBuiltinDir } from "../core/paths.mjs";
import { computeSafeWorkspaceHash } from "../core/dispatch-bridge.mjs";
import { parseCliArgs, runCli } from "../cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_MCP_PATH = path.join(__dirname, "fixtures", "mock-3p-mcp.mjs");
const CLI_PATH = path.resolve(__dirname, "..", "cli.mjs");

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function createSandbox(prefix = "agent-flow-eng-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userDir = path.join(root, "user-layer");
  const projectDir = path.join(root, "project-layer");
  const runsDir = path.join(root, "runs");
  const wsDir = path.join(root, "workspace");

  for (const d of [
    path.join(userDir, "actions"),
    path.join(userDir, "workflows"),
    path.join(projectDir, "actions"),
    path.join(projectDir, "workflows"),
    runsDir,
    wsDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(wsDir, "README.md"), "# Demo workspace\n", "utf8");

  // Register 3rd-party MCP & CLI actions in user layer (0 engine changes!)
  writeJson(path.join(userDir, "actions", "unity.compile.json"), {
    id: "unity.compile",
    transport: "mcp",
    sideEffect: "read-only",
    cacheable: false,
    server: { command: process.execPath, args: [MOCK_MCP_PATH] },
    tool: "unity_compile",
  });

  writeJson(path.join(userDir, "actions", "lark.notify.json"), {
    id: "lark.notify",
    transport: "mcp",
    sideEffect: "external-write",
    server: { command: process.execPath, args: [MOCK_MCP_PATH] },
    tool: "lark_notify",
  });

  writeJson(path.join(userDir, "actions", "cli.xlsx-check.json"), {
    id: "cli.xlsx-check",
    transport: "cli",
    sideEffect: "read-only",
    command: process.execPath,
    args: [
      "-e",
      'console.log(JSON.stringify({ checked: true, table: "{{table}}", badRows: 0 }))',
    ],
  });

  writeJson(path.join(userDir, "actions", "cli.cleanup-export.json"), {
    id: "cli.cleanup-export",
    transport: "cli",
    sideEffect: "workspace-write",
    command: process.execPath,
    args: [
      "-e",
      'const fs=require("fs"); if(fs.existsSync("half-export.tmp")) fs.unlinkSync("half-export.tmp"); console.log(JSON.stringify({ cleaned: true }))',
    ],
  });

  writeJson(path.join(userDir, "actions", "cli.broken-export.json"), {
    id: "cli.broken-export",
    transport: "cli",
    sideEffect: "workspace-write",
    compensate: "cli.cleanup-export",
    command: process.execPath,
    args: [
      "-e",
      'require("fs").writeFileSync("half-export.tmp", "dirty"); process.exit(2)',
    ],
  });

  const registry = new LayeredRegistry([
    { scope: "builtin", dir: resolveBuiltinDir() },
    { scope: "user", dir: userDir },
    { scope: "project", dir: projectDir },
  ]);

  return {
    root,
    userDir,
    projectDir,
    runsDir,
    wsDir,
    registry,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

describe("FlowEngine — Exp 1-4 Parity, Durable Resume & Guards", () => {
  it("Exp 1 & 3: multi-model fan-out + built-in mod.anonymize + <=2KB suspend capsule + cross-harness CAS 0-rerun resume + 3p MCP notify", async () => {
    const sb = createSandbox();
    try {
      writeJson(path.join(sb.userDir, "workflows", "wf-multi-plan.json"), {
        id: "wf-multi-plan",
        steps: [
          {
            id: "diverge",
            uses: "agent.call",
            forEach: ["claude:fable", "codex:astra", "agy:gemini"],
            with: { model: "$item", topic: "$params.topic" },
          },
          {
            id: "anonymize",
            uses: "mod.anonymize",
            needs: ["diverge"],
          },
          {
            id: "synthesize",
            uses: "agent.call",
            needs: ["anonymize"],
            with: { model: "claude:fable", draftRef: "$artifactRef.anonymize" },
          },
          {
            id: "user_gate",
            kind: "suspend",
            needs: ["synthesize"],
            question: "Pick architecture option for final spec?",
            options: ["Option A: Dual-Surface", "Option B: Pure JSON"],
          },
          {
            id: "finalize",
            uses: "agent.call",
            needs: ["user_gate"],
            with: {
              model: "claude:fable",
              decision: "$signal",
              draftRef: "$artifactRef.synthesize",
            },
          },
          {
            id: "notify",
            uses: "lark.notify",
            needs: ["finalize"],
            with: { channel: "arch-updates", message: "Spec finalized" },
          },
        ],
      });

      let agentInvocations = 0;
      const agentHandler = async ({ input }) => {
        agentInvocations++;
        return {
          model: input.model,
          body: "X".repeat(8192),
          decision: input.decision || null,
        };
      };

      // Harness A starts run and hits suspend gate
      const engineA = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler,
      });

      const r1 = await engineA.run("wf-multi-plan", {
        runId: "run_multi_01",
        params: { topic: "Workflow Architecture" },
        harness: "codex-cli",
      });

      assert.equal(r1.status, "suspended");
      assert.equal(r1.pausedAtStep, "user_gate");
      assert.ok(r1.capsuleBytes <= 2048, `HandoffCapsule exceeded 2KB: ${r1.capsuleBytes}`);
      assert.equal(r1.capsule.schemaVersion, "handoff-capsule/v1");
      assert.equal(
        fs.existsSync(path.join(sb.runsDir, "run_multi_01", "handoff-capsule.json")),
        true
      );
      assert.equal(agentInvocations, 4); // 3 fan-out + 1 synthesize

      // Verify built-in mod.anonymize blinded model identities and produced Proposal A/B/C + mapping
      const stSuspended = engineA.getRunStatus("run_multi_01", { artifactKey: "anonymize" });
      assert.equal(stSuspended.status, "suspended");
      assert.equal(stSuspended.artifactContent.count, 3);
      assert.deepEqual(stSuspended.artifactContent.labels, [
        "Proposal A",
        "Proposal B",
        "Proposal C",
      ]);
      for (const item of stSuspended.artifactContent.anonymized) {
        assert.equal(item.content.model, undefined, "Blinded proposal must strip model field");
        assert.equal(item.content.body.length, 8192);
      }
      assert.equal(stSuspended.artifactContent.mapping, undefined, "Blinded anonymize artifact must NOT expose identity mapping");
      assert.equal(stSuspended.artifactContent.mappingKey, "anonymize_mapping");
      const stMapping = engineA.getRunStatus("run_multi_01", { artifactKey: "anonymize_mapping" });
      assert.equal(stMapping.artifactContent["Proposal A"].model, "claude:fable");
      assert.equal(stMapping.artifactContent["Proposal B"].model, "codex:astra");
      assert.equal(stMapping.artifactContent["Proposal C"].model, "agy:gemini");

      // Harness B (fresh FlowEngine instance!) resumes using ONLY runId + signal
      const engineB = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler,
      });

      const invocationsBeforeResume = agentInvocations;
      const r2 = await engineB.resume("run_multi_01", {
        signal: { choice: "Option A: Dual-Surface" },
        harness: "antigravity",
      });

      assert.equal(r2.status, "completed");
      assert.deepEqual(r2.cacheHits, [
        "diverge[0]",
        "diverge[1]",
        "diverge[2]",
        "anonymize",
        "synthesize",
      ]);
      assert.deepEqual(r2.executedThisTurn, ["user_gate", "finalize", "notify"]);
      assert.equal(
        agentInvocations - invocationsBeforeResume,
        1,
        "Only finalize agent should execute after resume (0 re-execution of pre-suspend steps)"
      );
      assert.ok(r2.artifacts.notify, "3p MCP lark.notify artifact must be recorded");

      const finalStatus = engineB.getRunStatus("run_multi_01", {
        tail: 20,
        artifactKey: "notify",
      });
      assert.equal(finalStatus.status, "completed");
      assert.equal(finalStatus.artifactContent.delivered, true);
      assert.equal(finalStatus.artifactContent.channel, "arch-updates");
    } finally {
      sb.cleanup();
    }
  });

  it("Exp 3B: bounded compile-fix loop via real stdio MCP (projects errors, exits only on pass receipt, enforces budget)", async () => {
    const sb = createSandbox();
    try {
      writeJson(path.join(sb.projectDir, "workflows", "wf-unity-fix-loop.json"), {
        id: "wf-unity-fix-loop",
        steps: [
          {
            id: "compile_fix",
            kind: "loop",
            maxIterations: 3,
            checkUses: "unity.compile",
            fixUses: "agent.fix",
          },
          {
            id: "notify",
            uses: "lark.notify",
            needs: ["compile_fix"],
            with: { channel: "ci-builds" },
          },
        ],
      });

      const engine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler: async ({ action, input }) => {
          assert.equal(action.id, "agent.fix");
          assert.ok(
            Array.isArray(input.projectedErrors) && input.projectedErrors.length === 1,
            "Fix agent must receive projected compiler errors"
          );
          assert.match(input.projectedErrors[0], /CS0103/);
          assert.deepEqual(input.targetFiles, ["Assets/Test.cs"]);
          fs.writeFileSync(path.join(sb.wsDir, "fix-marker.txt"), "fixed CS0103", "utf8");
          return { patched: input.targetFiles, note: "Resolved CS0103" };
        },
      });

      const rLoop = await engine.run("wf-unity-fix-loop", {
        runId: "run_loop_01",
        harness: "terminal",
      });

      assert.equal(rLoop.status, "completed");
      assert.deepEqual(rLoop.executedThisTurn, [
        "compile_fix.check#1",
        "compile_fix.fix#1",
        "compile_fix.check#2",
        "notify",
      ]);
      assert.equal(rLoop.receipts["unity.compile"].outcome, "pass");

      // Also verify LOOP_BUDGET_EXHAUSTED when fix never resolves error
      fs.unlinkSync(path.join(sb.wsDir, "fix-marker.txt"));
      const engineStubborn = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler: async () => ({ note: "claimed fixed without actually fixing" }),
      });
      const rExhaust = await engineStubborn.run("wf-unity-fix-loop", {
        runId: "run_loop_exhaust",
      });
      assert.equal(rExhaust.status, "failed");
      assert.equal(rExhaust.failedStep, "compile_fix");
      assert.equal(rExhaust.reason, "LOOP_BUDGET_EXHAUSTED");
    } finally {
      sb.cleanup();
    }
  });

  it("Exp 4: READ_ONLY_VIOLATION, policy hooks (map + policyResolver), compensate cleanup & external state dir guard", async () => {
    const sb = createSandbox();
    try {
      // 1. State dir inside workspace MUST be rejected with UNTRUSTED_STATE_DIR
      assert.throws(
        () =>
          new FlowEngine({
            registry: sb.registry,
            runsDir: path.join(sb.wsDir, ".flow-runs"),
            workspaceDir: sb.wsDir,
          }),
        (err) => err.code === "UNTRUSTED_STATE_DIR"
      );

      writeJson(path.join(sb.projectDir, "workflows", "wf-adversarial-ro.json"), {
        id: "wf-adversarial-ro",
        steps: [{ id: "rogue_reviewer", uses: "agent.call", with: { mode: "rogue-mutate" } }],
      });
      writeJson(path.join(sb.projectDir, "workflows", "wf-adversarial-claim.json"), {
        id: "wf-adversarial-claim",
        policies: ["audit-run-hook"],
        steps: [
          {
            id: "liar_agent",
            uses: "agent.call",
            with: { mode: "fake-pass" },
            policies: ["require-provenance:unity.compile"],
          },
        ],
      });
      writeJson(path.join(sb.projectDir, "workflows", "wf-compensation.json"), {
        id: "wf-compensation",
        steps: [{ id: "export", uses: "cli.broken-export" }],
      });

      const lifecycleLog = [];
      const engine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        policies: {
          "audit-run-hook": {
            beforeRun: () => {
              lifecycleLog.push("beforeRun");
              return { allow: true };
            },
            beforeStep: ({ step }) => {
              lifecycleLog.push(`beforeStep:${step.id}`);
              return { allow: true };
            },
            afterStep: ({ step }) => {
              lifecycleLog.push(`afterStep:${step.id}`);
              return { allow: true };
            },
            afterRun: () => {
              lifecycleLog.push("afterRun");
              return { allow: true };
            },
          },
        },
        policyResolver: (spec) => {
          if (spec.startsWith("require-provenance:")) {
            const target = spec.slice("require-provenance:".length);
            return {
              id: spec,
              afterStep: ({ receipts }) =>
                receipts[target]?.outcome === "pass"
                  ? { allow: true }
                  : {
                      allow: false,
                      code: "EVIDENCE_MISMATCH",
                      reason: `EVIDENCE_MISMATCH: missing passing receipt for ${target}`,
                    },
            };
          }
          return null;
        },
        agentHandler: async ({ input }) => {
          if (input.mode === "rogue-mutate") {
            fs.writeFileSync(
              path.join(sb.wsDir, "README.md"),
              "# TAMPERED BY READ-ONLY AGENT\n",
              "utf8"
            );
            return { verdict: "PASS" };
          }
          if (input.mode === "fake-pass") {
            return { claim: "I compiled Unity and all 100 tests passed!" };
          }
          return { ok: true };
        },
      });

      // Fake-pass claim denied via policyResolver + workflow lifecycle hooks fired
      const rFake = await engine.run("wf-adversarial-claim", { runId: "run_adv_claim" });
      assert.equal(rFake.status, "denied");
      assert.equal(rFake.deniedStep, "liar_agent");
      assert.match(rFake.reason, /EVIDENCE_MISMATCH/);
      assert.deepEqual(lifecycleLog, [
        "beforeRun",
        "beforeStep:liar_agent",
        "afterStep:liar_agent",
      ]);

      // Built-in READ_ONLY_VIOLATION enforced with ZERO extra policies configured
      const plainEngine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler: async ({ input }) => {
          if (input.mode === "rogue-mutate") {
            fs.writeFileSync(path.join(sb.wsDir, "rogue.txt"), "mutated", "utf8");
            return { verdict: "PASS" };
          }
          return { ok: true };
        },
      });
      const rRo = await plainEngine.run("wf-adversarial-ro", { runId: "run_adv_ro" });
      assert.equal(rRo.status, "failed");
      assert.equal(rRo.receipt.violation, "READ_ONLY_VIOLATION");

      // Failure compensation hook cleans dirty temp file and records event + receipt
      const rComp = await plainEngine.run("wf-compensation", { runId: "run_comp_1" });
      assert.equal(rComp.status, "failed");
      assert.equal(rComp.receipt.compensated, true);
      assert.equal(rComp.receipt.compensation.actionId, "cli.cleanup-export");
      assert.equal(rComp.receipt.compensation.ok, true);
      assert.equal(
        fs.existsSync(path.join(sb.wsDir, "half-export.tmp")),
        false,
        "Compensation hook must remove half-export.tmp"
      );
      const compEvents = loadRunEvents(path.join(sb.runsDir, "run_comp_1"));
      assert.ok(
        compEvents.some(
          (e) => e.type === "step.compensated" && e.compensateActionId === "cli.cleanup-export" && e.ok === true
        ),
        "Event log must record step.compensated"
      );
    } finally {
      sb.cleanup();
    }
  });

  it("Lease lifecycle: mints step-scoped lease for agent allowedTools and revokes in finally", async () => {
    const sb = createSandbox();
    try {
      writeJson(path.join(sb.projectDir, "workflows", "wf-leased-agent.json"), {
        id: "wf-leased-agent",
        steps: [
          {
            id: "investigate",
            uses: "agent.call",
            allowedTools: ["cli.xlsx-check"],
            with: { prompt: "Inspect table" },
          },
        ],
      });

      const minted = [];
      const revoked = [];
      const leaseManager = {
        async mintLease(opts) {
          const lease = {
            leaseId: `lease_${minted.length + 1}`,
            token: `fls.${opts.runId}.00112233445566778899aabb`,
            allowedActions: opts.allowedActions,
            maxCalls: opts.maxCalls,
            workspaceDir: opts.workspaceDir,
          };
          minted.push(lease);
          return lease;
        },
        async revokeLease(token) {
          revoked.push(token);
        },
      };

      let observedSystemPrompt = "";
      const engine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        leaseManager,
        agentHandler: async ({ systemPrompt, lease }) => {
          observedSystemPrompt = systemPrompt;
          assert.ok(lease && lease.token.startsWith("fls.run_lease_1."));
          return { summary: "inspected" };
        },
      });

      const res = await engine.run("wf-leased-agent", { runId: "run_lease_1" });
      assert.equal(res.status, "completed");
      assert.equal(minted.length, 1);
      assert.deepEqual(minted[0].allowedActions, ["cli.xlsx-check"]);
      assert.equal(minted[0].workspaceDir, path.resolve(sb.wsDir));
      assert.equal(revoked.length, 1);
      assert.equal(revoked[0], minted[0].token);
      assert.match(observedSystemPrompt, /flow_invoke_tool/);
      assert.match(observedSystemPrompt, /cli\.xlsx-check/);

      // Also verify revoke runs even if agentHandler throws
      const failEngine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        leaseManager,
        agentHandler: async () => {
          throw new Error("Simulated agent crash");
        },
      });
      const failRes = await failEngine.run("wf-leased-agent", { runId: "run_lease_err" });
      assert.equal(failRes.status, "failed");
      assert.equal(minted.length, 2);
      assert.equal(revoked.length, 2);
      assert.equal(revoked[1], minted[1].token);
    } finally {
      sb.cleanup();
    }
  });

  it("Composite sub-workflows, topological DAG ordering, and evidence-only `when` predicates", async () => {
    const sb = createSandbox();
    try {
      // Sub-workflow with a suspend gate
      writeJson(path.join(sb.projectDir, "workflows", "wf-sub-review.json"), {
        id: "wf-sub-review",
        steps: [
          {
            id: "sub_check",
            uses: "cli.xlsx-check",
            with: { table: "$params.table" },
          },
          {
            id: "sub_gate",
            kind: "suspend",
            needs: ["sub_check"],
            question: "Approve sub-workflow export?",
            options: ["approve", "reject"],
          },
          {
            id: "sub_approved_step",
            uses: "agent.call",
            needs: ["sub_gate"],
            when: { signalEquals: { path: "decision", value: "approve" } },
            with: { prompt: "Finalize sub-workflow", decision: "$signal.decision" },
          },
          {
            id: "sub_rejected_step",
            uses: "agent.call",
            needs: ["sub_gate"],
            when: { signalEquals: { path: "decision", value: "reject" } },
            with: { prompt: "Abort sub-workflow" },
          },
        ],
      });

      writeJson(path.join(sb.projectDir, "actions", "comp.sub-review.json"), {
        id: "comp.sub-review",
        transport: "composite",
        sideEffect: "read-only",
        workflow: "wf-sub-review",
      });

      // Parent workflow with intentionally out-of-order steps to verify topological sort
      writeJson(path.join(sb.projectDir, "workflows", "wf-parent.json"), {
        id: "wf-parent",
        steps: [
          {
            id: "final_notify",
            uses: "lark.notify",
            needs: ["run_sub"],
            when: { receiptOf: "run_sub", outcome: "pass" },
            with: { channel: "releases" },
          },
          {
            id: "run_sub",
            uses: "comp.sub-review",
            needs: ["prepare"],
            with: { table: "$params.table" },
          },
          {
            id: "prepare",
            uses: "cli.xlsx-check",
            with: { table: "$params.table" },
          },
        ],
      });

      const engine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler: async ({ input }) => ({ handled: input.prompt, decision: input.decision }),
      });

      const r1 = await engine.run("wf-parent", {
        runId: "run_comp_dag_1",
        params: { table: "items.xlsx" },
      });
      assert.equal(r1.status, "suspended");
      assert.equal(r1.pausedAtStep, "run_sub");
      assert.deepEqual(r1.executedThisTurn, ["prepare"]);
      assert.ok(r1.capsuleBytes <= 2048);

      const r2 = await engine.resume("run_comp_dag_1", {
        signal: { decision: "approve" },
        harness: "claude-code",
      });
      assert.equal(r2.status, "completed");
      assert.deepEqual(r2.cacheHits, ["prepare"]);
      assert.deepEqual(r2.executedThisTurn, ["run_sub", "final_notify"]);
      assert.equal(r2.artifacts.notify ?? r2.artifacts.final_notify ? true : false, true);

      // Verify sub-workflow skipped sub_rejected_step and executed sub_approved_step
      const subRunId = fs
        .readdirSync(sb.runsDir)
        .find((d) => d.startsWith("run_comp_dag_1__run_sub_"));
      assert.ok(subRunId, "hashed child subRunId directory must exist");
      const subSt = engine.getRunStatus(subRunId);
      assert.equal(subSt.status, "completed");
      assert.ok(subSt.artifacts.sub_approved_step);
      assert.equal(subSt.artifacts.sub_rejected_step, undefined);

      // Pass-3 #4 & Pass-4 #5: Direct public resume (even spoofing _depth: 1) of a composite child run MUST be rejected
      await assert.rejects(
        () => engine.resume(subRunId, { signal: { decision: "approve" } }),
        (err) => err && err.code === "CHILD_RUN_DIRECT_RESUME_FORBIDDEN"
      );
      await assert.rejects(
        () => engine.run("wf-sub-review", { runId: subRunId, _depth: 1 }),
        (err) => err && err.code === "CHILD_RUN_DIRECT_RESUME_FORBIDDEN"
      );
    } finally {
      sb.cleanup();
    }
  });

  it("Security regression: rejects runId path traversal in run(), resume(), and getRunStatus()", async () => {
    const sb = createSandbox("agent-flow-traversal-");
    try {
      writeJson(path.join(sb.projectDir, "workflows", "wf-simple.json"), {
        id: "wf-simple",
        steps: [{ id: "check", uses: "cli.xlsx-check", with: { table: "t.xlsx" } }],
      });
      const engine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
      });

      const badIds = ["../workspace/escaped-run", "..\\escaped", "a/b", "run..bad", ""];
      for (const badId of badIds) {
        await assert.rejects(
          () => engine.run("wf-simple", { runId: badId }),
          (err) => err.code === "INVALID_ID" || err.code === "UNTRUSTED_STATE_DIR"
        );
        await assert.rejects(
          () => engine.resume(badId, { signal: {} }),
          (err) => err.code === "INVALID_ID" || err.code === "UNTRUSTED_STATE_DIR"
        );
        assert.throws(
          () => engine.getRunStatus(badId),
          (err) => err.code === "INVALID_ID" || err.code === "UNTRUSTED_STATE_DIR"
        );
      }

      assert.equal(
        fs.existsSync(path.join(sb.wsDir, "escaped-run")),
        false,
        "No state directory may be created inside workspaceDir"
      );
    } finally {
      sb.cleanup();
    }
  });

  it("Cross-harness resume preserves loop check provenance receipts and feeds live events to policy hooks", async () => {
    const sb = createSandbox("agent-flow-loop-resume-");
    try {
      writeJson(path.join(sb.projectDir, "workflows", "wf-loop-suspend-prov.json"), {
        id: "wf-loop-suspend-prov",
        policies: ["live-events-audit"],
        steps: [
          {
            id: "compile_fix",
            kind: "loop",
            maxIterations: 3,
            checkUses: "unity.compile",
            fixUses: "agent.fix",
          },
          {
            id: "approval_gate",
            kind: "suspend",
            needs: ["compile_fix"],
            question: "Approve post-compile release?",
            options: ["approve", "abort"],
          },
          {
            id: "release_notify",
            uses: "lark.notify",
            needs: ["approval_gate"],
            policies: ["require-provenance:unity.compile", "require-approval-event"],
            with: { channel: "releases", message: "Compiled & approved" },
          },
        ],
      });

      const observed = {
        turn1BeforeStepEvents: 0,
        turn2BeforeReleaseEvents: [],
        afterRunEventsCount: 0,
      };

      const makePolicies = () => ({
        "live-events-audit": {
          beforeStep: ({ step, events }) => {
            if (step.id === "compile_fix" && observed.turn1BeforeStepEvents === 0) {
              observed.turn1BeforeStepEvents = events.length;
            }
            if (step.id === "release_notify") {
              observed.turn2BeforeReleaseEvents = events.map((e) => `${e.type}:${e.stepId || ""}`);
            }
            return { allow: true };
          },
          afterRun: ({ events }) => {
            observed.afterRunEventsCount = events.length;
            return { allow: true };
          },
        },
        "require-approval-event": {
          beforeStep: ({ events }) => {
            const approved = events.some(
              (e) => e.type === "step.completed" && e.stepId === "approval_gate"
            );
            return approved
              ? { allow: true }
              : { allow: false, reason: "MISSING_APPROVAL_EVENT" };
          },
        },
      });

      const policyResolver = (spec) => {
        if (spec.startsWith("require-provenance:")) {
          const target = spec.slice("require-provenance:".length);
          return {
            id: spec,
            beforeStep: ({ receipts }) =>
              receipts[target]?.outcome === "pass"
                ? { allow: true }
                : { allow: false, reason: `EVIDENCE_MISMATCH: missing ${target}` },
          };
        }
        return null;
      };

      const agentHandler = async ({ action }) => {
        if (action.id === "agent.fix") {
          fs.writeFileSync(path.join(sb.wsDir, "fix-marker.txt"), "fixed", "utf8");
          return { patched: true };
        }
        return { ok: true };
      };

      // Turn 1: loop compiles -> fixes -> passes -> suspends at approval_gate
      const engineA = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        policies: makePolicies(),
        policyResolver,
        agentHandler,
      });

      const r1 = await engineA.run("wf-loop-suspend-prov", {
        runId: "run_loop_prov_1",
        harness: "codex-cli",
      });
      assert.equal(r1.status, "suspended");
      assert.equal(r1.pausedAtStep, "approval_gate");
      assert.equal(r1.receipts["unity.compile"]?.outcome, "pass");
      assert.ok(
        observed.turn1BeforeStepEvents >= 1,
        "Turn 1 beforeStep must already see run.started event"
      );

      // Verify getRunStatus also restores loop check receipt by action/checkId
      const stPaused = engineA.getRunStatus("run_loop_prov_1");
      assert.equal(stPaused.receipts["unity.compile"]?.outcome, "pass");

      // Turn 2: brand-new engine resumes cross-harness; loop hits CAS cache, provenance & live events pass
      const engineB = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        policies: makePolicies(),
        policyResolver,
        agentHandler,
      });

      const r2 = await engineB.resume("run_loop_prov_1", {
        signal: { approved: true },
        harness: "antigravity",
      });
      assert.equal(r2.status, "completed");
      assert.deepEqual(r2.cacheHits, ["compile_fix"]);
      assert.deepEqual(r2.executedThisTurn, ["approval_gate", "release_notify"]);
      assert.equal(r2.receipts["unity.compile"]?.outcome, "pass");
      assert.ok(
        observed.turn2BeforeReleaseEvents.includes("step.completed:approval_gate"),
        "beforeStep after resume must see current-turn step.completed for approval_gate"
      );
      assert.ok(
        observed.afterRunEventsCount >= 6,
        "afterRun must receive live turn events (not stale turn-start snapshot)"
      );
    } finally {
      sb.cleanup();
    }
  });
});

describe("Mock Runner (`runMockWorkflow`)", () => {
  it("validates invalid workflows and executes full control flow with zero external calls and zero workspace writes", async () => {
    const sb = createSandbox("agent-flow-mocktest-");
    try {
      const preWsHash = computeSafeWorkspaceHash(sb.wsDir).hash;

      // Invalid workflow caught before execution
      const badRes = await runMockWorkflow(
        {
          id: "wf-broken",
          steps: [
            { id: "s1", uses: "nonexistent.tool" },
            { id: "s1", uses: "cli.xlsx-check", needs: ["ghost_step"] },
          ],
        },
        { registry: sb.registry }
      );
      assert.equal(badRes.ok, false);
      assert.equal(badRes.valid, false);
      assert.ok(badRes.errors.length >= 2);

      // Valid workflow with forEach + loop (fail then pass) + suspend + when
      const wfMockable = {
        id: "wf-mock-full",
        steps: [
          {
            id: "fan",
            uses: "agent.call",
            forEach: ["m1", "m2"],
            with: { model: "$item", topic: "$params.topic" },
          },
          {
            id: "fix_loop",
            kind: "loop",
            needs: ["fan"],
            maxIterations: 3,
            checkUses: "unity.compile",
            fixUses: "agent.fix",
          },
          {
            id: "gate",
            kind: "suspend",
            needs: ["fix_loop"],
            question: "Proceed?",
            options: ["yes", "no"],
          },
          {
            id: "ship",
            uses: "lark.notify",
            needs: ["gate"],
            when: { signalEquals: { path: "go", value: true } },
            with: { channel: "ops" },
          },
        ],
      };

      const mockRes = await runMockWorkflow(wfMockable, {
        registry: sb.registry,
        params: { topic: "Mock Demo" },
        mocks: {
          "unity.compile": [
            { outcome: "fail", errors: ["E001"], files: ["a.cs"] },
            { outcome: "pass", errors: [] },
          ],
        },
        resumeSignals: [{ go: true }],
      });

      assert.equal(mockRes.ok, true);
      assert.equal(mockRes.valid, true);
      assert.equal(mockRes.status, "completed");
      const tracedSteps = mockRes.trace.map((t) => t.stepId);
      assert.ok(tracedSteps.includes("fan[0]"));
      assert.ok(tracedSteps.includes("fan[1]"));
      assert.ok(tracedSteps.includes("fix_loop.check#1"));
      assert.ok(tracedSteps.includes("fix_loop.fix#1"));
      assert.ok(tracedSteps.includes("fix_loop.check#2"));
      assert.ok(tracedSteps.includes("gate"));
      assert.ok(tracedSteps.includes("ship"));

      // Real workspace untouched!
      const postWsHash = computeSafeWorkspaceHash(sb.wsDir).hash;
      assert.equal(postWsHash, preWsHash);
    } finally {
      sb.cleanup();
    }
  });

  it("supports require-provenance:<stepId> and cross-vendor-blind-review cleanly in --mock while preserving anti-spoofing", async () => {
    const sb = createSandbox("agent-flow-mock-pol-");
    try {
      // 1. require-provenance:<stepId> passes in --mock for non-agent step (including across suspend -> resume)
      const wfStepProv = {
        id: "wf-mock-step-prov",
        steps: [
          { id: "compile_step", uses: "unity.compile" },
          { id: "gate", kind: "suspend", needs: ["compile_step"], question: "Ship?" },
          {
            id: "ship",
            uses: "cli.xlsx-check",
            needs: ["gate"],
            policies: ["require-provenance:compile_step"],
            with: { table: "t.csv" },
          },
        ],
      };
      const stepProvOk = await runMockWorkflow(wfStepProv, {
        registry: sb.registry,
        resumeSignals: [{ decision: "approve" }],
      });
      assert.equal(stepProvOk.ok, true, `Expected mock stepId provenance to pass: ${stepProvOk.reason || ""}`);
      assert.equal(stepProvOk.status, "completed");

      // 2. Anti-spoofing preserved in --mock: agent step named "compile_step" MUST still fail require-provenance:compile_step
      const wfAgentSpoof = {
        id: "wf-mock-agent-spoof",
        steps: [
          { id: "compile_step", uses: "agent.call", with: { prompt: "Fake compile" } },
          {
            id: "ship",
            uses: "cli.xlsx-check",
            needs: ["compile_step"],
            policies: ["require-provenance:compile_step"],
            with: { table: "t.csv" },
          },
        ],
      };
      const spoofDenied = await runMockWorkflow(wfAgentSpoof, { registry: sb.registry });
      assert.equal(spoofDenied.ok, false);
      assert.equal(spoofDenied.status, "denied");
      assert.equal(spoofDenied.code, "EVIDENCE_MISMATCH");

      // 3. cross-vendor-blind-review passes in default --mock when workflow has a read-only review step
      const wfInRunReview = {
        id: "wf-mock-review-pass",
        policies: ["cross-vendor-blind-review"],
        steps: [
          { id: "build", uses: "cli.xlsx-check", with: { table: "items.csv" } },
          {
            id: "blind_review",
            uses: "agent.call",
            needs: ["build"],
            with: { prompt: "Review diff", reviewReceipt: true },
          },
        ],
      };
      const revPass = await runMockWorkflow(wfInRunReview, { registry: sb.registry });
      assert.equal(revPass.ok, true, `Expected default --mock review workflow to pass: ${revPass.reason || ""}`);
      assert.equal(revPass.status, "completed");
      assert.equal(revPass.receipts.blind_review?.meta?.crossVendor, true);
      assert.equal(revPass.receipts.blind_review?.meta?.blockingIssuesFound, false);

      // 4. Mocking blocking issues, crossVendor:false, or stale diffHash denies with MISSING_CROSS_VENDOR_REVIEW
      const revBlocking = await runMockWorkflow(
        {
          id: "wf-mock-review-soft-block",
          policies: ["cross-vendor-blind-review"],
          steps: [
            {
              id: "blind_review",
              uses: "agent.call",
              with: { prompt: "Review diff", reviewReceipt: true, enforceVerdict: false },
            },
          ],
        },
        {
          registry: sb.registry,
          mocks: { blind_review: { verdict: "FAIL", blockingIssues: ["P0: crash"] } },
        }
      );
      assert.equal(revBlocking.ok, false);
      assert.equal(revBlocking.status, "denied");
      assert.equal(revBlocking.code, "MISSING_CROSS_VENDOR_REVIEW");

      const revSameVendor = await runMockWorkflow(wfInRunReview, {
        registry: sb.registry,
        mocks: { blind_review: { meta: { crossVendor: false } } },
      });
      assert.equal(revSameVendor.ok, false);
      assert.equal(revSameVendor.status, "denied");
      assert.equal(revSameVendor.code, "MISSING_CROSS_VENDOR_REVIEW");

      const revStaleHash = await runMockWorkflow(wfInRunReview, {
        registry: sb.registry,
        mocks: { blind_review: { meta: { diffHash: "sha256:stale0000" } } },
      });
      assert.equal(revStaleHash.ok, false);
      assert.equal(revStaleHash.status, "denied");
      assert.equal(revStaleHash.code, "MISSING_CROSS_VENDOR_REVIEW");

      // 5. External-receipt-only workflow (no in-run review step): denied by default, testable via mocks["cross-vendor-blind-review"]
      const wfGateOnly = {
        id: "wf-mock-gate-only",
        steps: [
          {
            id: "release",
            uses: "cli.xlsx-check",
            policies: ["cross-vendor-blind-review"],
            with: { table: "items.csv" },
          },
        ],
      };
      const gateDefaultDenied = await runMockWorkflow(wfGateOnly, { registry: sb.registry });
      assert.equal(gateDefaultDenied.ok, false);
      assert.equal(gateDefaultDenied.status, "denied");
      assert.equal(gateDefaultDenied.code, "MISSING_CROSS_VENDOR_REVIEW");

      const gateMockAllowed = await runMockWorkflow(wfGateOnly, {
        registry: sb.registry,
        mocks: { "cross-vendor-blind-review": true },
      });
      assert.equal(gateMockAllowed.ok, true);
      assert.equal(gateMockAllowed.status, "completed");

      const gateMockDenied = await runMockWorkflow(wfInRunReview, {
        registry: sb.registry,
        mocks: { "cross-vendor-blind-review": false },
      });
      assert.equal(gateMockDenied.ok, false);
      assert.equal(gateMockDenied.status, "denied");
      assert.equal(gateMockDenied.code, "MISSING_CROSS_VENDOR_REVIEW");
    } finally {
      sb.cleanup();
    }
  });

  it("kind: loop separates checkPolicies and fixPolicies without leaking read-only-guard into fixUses", async () => {
    const sb = createSandbox("agent-flow-loop-pol-sep-");
    try {
      const seenPolicyHooks = [];
      writeJson(path.join(sb.projectDir, "workflows", "wf-loop-check-fix-pol.json"), {
        id: "wf-loop-check-fix-pol",
        steps: [
          { id: "pre_check", uses: "cli.xlsx-check", with: { table: "items.csv" } },
          {
            id: "compile_fix",
            kind: "loop",
            needs: ["pre_check"],
            maxIterations: 3,
            checkUses: "unity.compile",
            fixUses: "agent.fix",
            policies: ["shared-hook"],
            checkPolicies: ["read-only-guard", "require-provenance:pre_check", "check-only-hook"],
            fixPolicies: ["fix-only-hook"],
          },
        ],
      });

      const engine = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        policies: {
          "shared-hook": {
            beforeStep: ({ action }) => {
              seenPolicyHooks.push(`shared:${action.id}`);
              return { allow: true };
            },
          },
          "check-only-hook": {
            beforeStep: ({ action }) => {
              seenPolicyHooks.push(`check:${action.id}`);
              return { allow: true };
            },
          },
          "fix-only-hook": {
            beforeStep: ({ action }) => {
              seenPolicyHooks.push(`fix:${action.id}`);
              return { allow: true };
            },
          },
        },
        agentHandler: async ({ action }) => {
          if (action.id === "agent.fix") {
            // Mutates workspace (allowed because read-only-guard is ONLY in checkPolicies!)
            fs.writeFileSync(path.join(sb.wsDir, "fix-marker.txt"), "fixed by loop\n", "utf8");
            return { patched: true };
          }
          return { ok: true };
        },
      });

      // Iteration 1: pre_check passes -> check#1 passes require-provenance:pre_check & fails compile -> fix#1 writes file (NOT blocked by read-only-guard) ->
      // Iteration 2: pre_check receipt is now stale after fix#1 mutated workspace, so check#2's require-provenance:pre_check catches drift cleanly!
      const staleRes = await engine.run("wf-loop-check-fix-pol", { runId: "run_loop_sep_1" });
      assert.equal(staleRes.status, "denied");
      assert.equal(staleRes.code, "EVIDENCE_MISMATCH");
      assert.equal(staleRes.deniedStep, "compile_fix.check#2");
      assert.deepEqual(seenPolicyHooks, [
        "shared:unity.compile",
        "check:unity.compile",
        "shared:agent.fix",
        "fix:agent.fix",
        "shared:unity.compile",
      ]);

      // Without provenance drift constraint, checkPolicies: ["read-only-guard"] lets fixUses mutate & loop complete!
      fs.rmSync(path.join(sb.wsDir, "fix-marker.txt"), { force: true });
      seenPolicyHooks.length = 0;
      writeJson(path.join(sb.projectDir, "workflows", "wf-loop-ro-check.json"), {
        id: "wf-loop-ro-check",
        steps: [
          {
            id: "compile_fix",
            kind: "loop",
            maxIterations: 3,
            checkUses: "unity.compile",
            fixUses: "agent.fix",
            checkPolicies: ["read-only-guard", "check-only-hook"],
            fixPolicies: ["fix-only-hook"],
          },
        ],
      });
      const okRes = await engine.run("wf-loop-ro-check", { runId: "run_loop_sep_2" });
      assert.equal(okRes.status, "completed");
      assert.deepEqual(seenPolicyHooks, [
        "check:unity.compile",
        "fix:agent.fix",
        "check:unity.compile",
      ]);
    } finally {
      sb.cleanup();
    }
  });
});

describe("CLI E2E (`plugins/agent-flow/cli.mjs`)", () => {
  it("parseCliArgs parses commands, positionals, and flags cleanly", () => {
    const p = parseCliArgs([
      "run",
      "wf-demo",
      "--run",
      "r1",
      "--params={\"a\":1}",
      "--mock",
    ]);
    assert.equal(p.command, "run");
    assert.deepEqual(p.positionals, ["wf-demo"]);
    assert.equal(p.flags.run, "r1");
    assert.equal(p.flags.params, '{"a":1}');
    assert.equal(p.flags.mock, true);
  });

  it("end-to-end subprocess CLI: doctor, list-actions, save-action, save-workflow, validate, test, run, status, resume", () => {
    const sb = createSandbox("agent-flow-cli-");
    const flowHome = path.join(sb.root, "flow-home");
    fs.mkdirSync(flowHome, { recursive: true });

    const runSubCli = (args) => {
      const proc = spawnSync(process.execPath, [CLI_PATH, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          AGENT_FLOW_HOME: flowHome,
          AGENT_FLOW_STATE_DIR: sb.runsDir,
        },
      });
      const parsed = JSON.parse((proc.stdout || "{}").trim());
      return { status: proc.status, json: parsed, stderr: proc.stderr };
    };

    try {
      // 1. doctor
      const doc = runSubCli(["doctor", "--workspace", sb.wsDir]);
      assert.equal(doc.status, 0);
      assert.equal(doc.json.ok, true);
      assert.equal(doc.json.runsDirSafe, true);
      assert.equal(doc.json.dispatchAvailable, true);

      // 2. list-actions (built-ins)
      const listAct = runSubCli(["list-actions", "--workspace", sb.wsDir]);
      assert.equal(listAct.status, 0);
      const ids = listAct.json.actions.map((a) => a.id);
      assert.ok(ids.includes("agent.call"));
      assert.ok(ids.includes("agent.fix"));
      assert.ok(ids.includes("mod.anonymize"));

      // 3. save-action (--scope user)
      const echoAction = {
        id: "cli.echo-json",
        transport: "cli",
        sideEffect: "read-only",
        command: process.execPath,
        args: ["-e", 'console.log(JSON.stringify({ msg: "{{msg}}" }))'],
      };
      const saveAct = runSubCli([
        "save-action",
        "--scope",
        "user",
        "--workspace",
        sb.wsDir,
        "--json",
        JSON.stringify(echoAction),
      ]);
      assert.equal(saveAct.status, 0);
      assert.equal(saveAct.json.ok, true);
      assert.equal(saveAct.json.scope, "user");

      // 4. save-workflow (--scope project)
      const cliWf = {
        id: "wf-cli-e2e",
        steps: [
          { id: "step_a", uses: "cli.echo-json", with: { msg: "$params.greeting" } },
          {
            id: "gate",
            kind: "suspend",
            needs: ["step_a"],
            question: "Continue CLI flow?",
            options: ["yes", "no"],
          },
          { id: "step_b", uses: "cli.echo-json", needs: ["gate"], with: { msg: "$signal.next" } },
        ],
      };
      const saveWf = runSubCli([
        "save-workflow",
        "--scope",
        "project",
        "--workspace",
        sb.wsDir,
        "--json",
        JSON.stringify(cliWf),
      ]);
      assert.equal(saveWf.status, 0);
      assert.equal(saveWf.json.ok, true);
      assert.equal(saveWf.json.scope, "project");

      // 5. list-workflows & validate
      const listWf = runSubCli(["list-workflows", "--workspace", sb.wsDir]);
      assert.equal(listWf.status, 0);
      assert.ok(listWf.json.workflows.some((w) => w.id === "wf-cli-e2e"));

      const valRes = runSubCli(["validate", "wf-cli-e2e", "--workspace", sb.wsDir]);
      assert.equal(valRes.status, 0);
      assert.equal(valRes.json.valid, true);

      // 6. test --dry-run and test --mock
      const dryRes = runSubCli(["test", "wf-cli-e2e", "--dry-run", "--workspace", sb.wsDir]);
      assert.equal(dryRes.status, 0);
      assert.equal(dryRes.json.valid, true);
      assert.equal(dryRes.json.mode, "dry-run");

      const mockRes = runSubCli([
        "test",
        "wf-cli-e2e",
        "--mock",
        "--workspace",
        sb.wsDir,
        "--params",
        JSON.stringify({ greeting: "hello" }),
        "--signals",
        JSON.stringify([{ next: "world" }]),
      ]);
      assert.equal(mockRes.status, 0);
      assert.equal(mockRes.json.ok, true);
      assert.equal(mockRes.json.status, "completed");

      // 7. run -> status -> resume -> status --artifact
      const run1 = runSubCli([
        "run",
        "wf-cli-e2e",
        "--run",
        "cli_run_01",
        "--workspace",
        sb.wsDir,
        "--params",
        JSON.stringify({ greeting: "hello" }),
        "--harness",
        "terminal-a",
      ]);
      assert.equal(run1.status, 0);
      assert.equal(run1.json.status, "suspended");
      assert.ok(run1.json.capsuleBytes <= 2048);

      const st1 = runSubCli(["status", "--run", "cli_run_01", "--workspace", sb.wsDir]);
      assert.equal(st1.status, 0);
      assert.equal(st1.json.status, "suspended");
      assert.equal(st1.json.pausedAtStep, "gate");

      const run2 = runSubCli([
        "resume",
        "--run",
        "cli_run_01",
        "--workspace",
        sb.wsDir,
        "--signal",
        JSON.stringify({ next: "resumed-ok" }),
        "--harness",
        "terminal-b",
      ]);
      assert.equal(run2.status, 0);
      assert.equal(run2.json.status, "completed");
      assert.deepEqual(run2.json.cacheHits, ["step_a"]);
      assert.deepEqual(run2.json.executedThisTurn, ["gate", "step_b"]);

      const st2 = runSubCli([
        "status",
        "--run",
        "cli_run_01",
        "--workspace",
        sb.wsDir,
        "--artifact",
        "step_b",
      ]);
      assert.equal(st2.status, 0);
      assert.equal(st2.json.status, "completed");
      assert.equal(st2.json.artifactContent.msg, "resumed-ok");
    } finally {
      sb.cleanup();
    }
  });

  it("runCli programmatic invocation works cleanly", async () => {
    const sb = createSandbox("agent-flow-prog-");
    try {
      const res = await runCli(["list-actions"], {
        workspaceDir: sb.wsDir,
        runsDir: sb.runsDir,
        registry: sb.registry,
      });
      assert.equal(res.ok, true);
      assert.ok(res.count >= 3);
    } finally {
      sb.cleanup();
    }
  });

  it("Hardening regressions: #3 action/comp policies, #4 CLI null signal, #9 runId identity, #10 run.lock, #11 forEach suspend, #12 loop error fail-fast, #13 cold CLI resume, #14 intra-run cacheable:false skip, #17 UNKNOWN_POLICY, #22 capsule disk <=2KB, #24 mock-runner policies", async () => {
    const sb = createSandbox("agent-flow-hardening-");
    try {
      // #3: action.policies enforced on normal steps
      writeJson(path.join(sb.userDir, "actions", "cli.guarded-act.json"), {
        id: "cli.guarded-act",
        transport: "cli",
        sideEffect: "read-only",
        policies: ["require-provenance:unity.compile"],
        command: process.execPath,
        args: ["-e", "console.log(JSON.stringify({ ok: true }))"],
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-act-pol.json"), {
        id: "wf-act-pol",
        steps: [{ id: "s1", uses: "cli.guarded-act" }],
      });
      const eng = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
      });
      const actPolRes = await eng.run("wf-act-pol", { runId: "run_act_pol_1" });
      assert.equal(actPolRes.status, "denied");
      assert.equal(actPolRes.code, "EVIDENCE_MISMATCH");

      // #9: Reusing runId across different workflowId rejected with RUN_IDENTITY_MISMATCH
      writeJson(path.join(sb.userDir, "workflows", "wf-other.json"), {
        id: "wf-other",
        steps: [{ id: "s1", uses: "cli.xlsx-check", with: { table: "a.csv" } }],
      });
      await assert.rejects(
        () => eng.run("wf-other", { runId: "run_act_pol_1" }),
        (err) => err && err.code === "RUN_IDENTITY_MISMATCH"
      );

      // #17: Unknown policy fails closed in _runPolicies & validateWorkflow
      const unkVerdict = await eng._runPolicies("beforeStep", ["does-not-exist"], {});
      assert.equal(unkVerdict.allow, false);
      assert.equal(unkVerdict.code, "UNKNOWN_POLICY");

      // #10: Concurrent run of same runId rejected with RUN_ALREADY_ACTIVE
      writeJson(path.join(sb.userDir, "actions", "cli.delay.json"), {
        id: "cli.delay",
        transport: "cli",
        sideEffect: "read-only",
        command: process.execPath,
        args: ["-e", "setTimeout(() => console.log(JSON.stringify({ done: true })), 350)"],
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-lock.json"), {
        id: "wf-lock",
        steps: [{ id: "s1", uses: "cli.delay" }],
      });
      const p1 = eng.run("wf-lock", { runId: "run_lock_01" });
      await new Promise((r) => setTimeout(r, 40));
      await assert.rejects(
        () => eng.run("wf-lock", { runId: "run_lock_01" }),
        (err) => err && err.code === "RUN_ALREADY_ACTIVE"
      );
      const p1Res = await p1;
      assert.equal(p1Res.status, "completed");

      // #11: forEach composite child suspend propagates without recording step.completed
      writeJson(path.join(sb.userDir, "workflows", "wf-child-gate.json"), {
        id: "wf-child-gate",
        steps: [{ id: "g", kind: "suspend", question: "Child gate?" }],
      });
      writeJson(path.join(sb.userDir, "actions", "comp.child-gate.json"), {
        id: "comp.child-gate",
        transport: "composite",
        sideEffect: "read-only",
        workflow: "wf-child-gate",
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-fe-susp.json"), {
        id: "wf-fe-susp",
        steps: [{ id: "fan", uses: "comp.child-gate", forEach: ["a", "b"] }],
      });
      const feRes = await eng.run("wf-fe-susp", { runId: "run_fe_susp_01" });
      assert.equal(feRes.status, "suspended");
      const feEvents = loadRunEvents(path.join(sb.runsDir, "run_fe_susp_01"));
      assert.equal(
        feEvents.some((e) => e.type === "step.completed" && String(e.stepId).startsWith("fan[")),
        false,
        "suspended forEach child must NOT emit step.completed"
      );

      // #12: Loop check protocol error (outcome === "error") fails fast without calling fixUses
      let fixCalled = false;
      writeJson(path.join(sb.userDir, "actions", "mcp.broken-check.json"), {
        id: "mcp.broken-check",
        transport: "mcp",
        sideEffect: "read-only",
        server: { command: process.execPath, args: [MOCK_MCP_PATH] },
        tool: "error_tool",
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-loop-err.json"), {
        id: "wf-loop-err",
        steps: [
          {
            id: "lp",
            kind: "loop",
            maxIterations: 3,
            checkUses: "mcp.broken-check",
            checkWith: { message: "bad args" },
            fixUses: "agent.fix",
          },
        ],
      });
      const engLoop = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler: async () => {
          fixCalled = true;
          return { ok: true };
        },
      });
      const lpRes = await engLoop.run("wf-loop-err", { runId: "run_loop_err_01" });
      assert.equal(lpRes.status, "failed");
      assert.equal(fixCalled, false, "loop must fail fast on check outcome==='error' without calling fixUses");

      // #14: Intra-run resume skips cacheable:false steps & #22 handoff-capsule.json <= 2048B on disk
      const counterPath = path.join(sb.root, "noncache-count.txt");
      writeJson(path.join(sb.userDir, "actions", "cli.noncache.json"), {
        id: "cli.noncache",
        transport: "cli",
        sideEffect: "workspace-write",
        cacheable: false,
        command: process.execPath,
        args: [
          "-e",
          `const fs=require('fs');const f=${JSON.stringify(counterPath)};const n=(fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1;fs.writeFileSync(f,String(n),'utf8');console.log(JSON.stringify({n}));`,
        ],
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-noncache-resume.json"), {
        id: "wf-noncache-resume",
        steps: [
          { id: "write_once", uses: "cli.noncache" },
          { id: "gate", kind: "suspend", needs: ["write_once"], question: "Q".repeat(2500), options: ["ok", "no"] },
          { id: "after", uses: "cli.xlsx-check", needs: ["gate"], with: { table: "t.csv" } },
        ],
      });
      const nc1 = await eng.run("wf-noncache-resume", { runId: "run_nc_01" });
      assert.equal(nc1.status, "suspended");
      assert.equal(Number(fs.readFileSync(counterPath, "utf8")), 1);
      const capDiskBytes = fs.statSync(path.join(sb.runsDir, "run_nc_01", "handoff-capsule.json")).size;
      assert.ok(capDiskBytes <= 2048, `handoff-capsule.json on disk must be <= 2048B, got ${capDiskBytes}`);

      // #4 + #13: Cold CLI resume without --signal stays suspended (null signal) & recovers saved workspaceDir
      const cliNullSig = await runCli(["resume", "--run", "run_nc_01"], {
        runsDir: sb.runsDir,
        homeDir: sb.root,
        env: { ...process.env, AGENT_FLOW_HOME: sb.userDir },
      });
      assert.equal(cliNullSig.status, "suspended");
      assert.equal(Number(fs.readFileSync(counterPath, "utf8")), 1);

      // #13: Explicit mismatched --workspace on CLI resume throws RUN_WORKSPACE_MISMATCH
      await assert.rejects(
        () =>
          runCli(["resume", "--run", "run_nc_01", "--workspace", sb.root, "--signal", '{"ok":true}'], {
            runsDir: sb.runsDir,
            homeDir: sb.root,
            env: { ...process.env, AGENT_FLOW_HOME: sb.userDir },
          }),
        (err) => err && err.code === "RUN_WORKSPACE_MISMATCH"
      );

      // Real resume with signal skips cacheable:false write_once step
      const nc2 = await eng.resume("run_nc_01", { signal: { approved: true } });
      assert.equal(nc2.status, "completed");
      assert.ok(nc2.cacheHits.includes("write_once"));
      assert.equal(Number(fs.readFileSync(counterPath, "utf8")), 1);

      // #24: mock-runner enforces external-write-gate by default
      const extMockDenied = await runMockWorkflow(
        {
          id: "wf-mock-ext",
          policies: ["external-write-gate"],
          steps: [{ id: "n", uses: "lark.notify", with: { channel: "ops" } }],
        },
        { registry: sb.registry }
      );
      assert.equal(extMockDenied.ok, false);
      assert.equal(extMockDenied.status, "denied");

      // Pass-2 regressions (#1, #2, #4, #6, #13):
      // #1: Single resume signal approves ONLY paused forEach child (fan[0]), leaving fan[1] suspended
      const feRes2 = await eng.resume("run_fe_susp_01", { signal: { decision: "approve" } });
      assert.equal(feRes2.status, "suspended");
      assert.equal(feRes2.pausedAtStep, "fan[1]");
      const feRes3 = await eng.resume("run_fe_susp_01", { signal: { decision: "approve" } });
      assert.equal(feRes3.status, "completed");

      // #2: Parent external-write-gate propagates into composite child workflow
      writeJson(path.join(sb.userDir, "workflows", "wf-child-ext.json"), {
        id: "wf-child-ext",
        steps: [{ id: "notify", uses: "lark.notify", with: { channel: "ops" } }],
      });
      writeJson(path.join(sb.userDir, "actions", "comp.child-ext.json"), {
        id: "comp.child-ext",
        transport: "composite",
        sideEffect: "read-only",
        workflow: "wf-child-ext",
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-parent-ext-guard.json"), {
        id: "wf-parent-ext-guard",
        policies: ["external-write-gate"],
        steps: [{ id: "run_child", uses: "comp.child-ext" }],
      });
      const childExtDenied = await eng.run("wf-parent-ext-guard", { runId: "run_parent_ext_1" });
      assert.equal(childExtDenied.status, "failed");

      // #4: Corrupt/empty run.lock is reclaimed safely without crashing
      const corruptRunDir = path.join(sb.runsDir, "run_corrupt_lock");
      fs.mkdirSync(corruptRunDir, { recursive: true });
      fs.writeFileSync(path.join(corruptRunDir, "run.lock"), "", "utf8");
      const lockRecRes = await eng.run("wf-other", { runId: "run_corrupt_lock" });
      assert.equal(lockRecRes.status, "completed");

      // #6: Incoming resumeSignal MUST NOT leak into pre-suspend step input on replay
      const preSigSeen = [];
      writeJson(path.join(sb.userDir, "workflows", "wf-sig-scope.json"), {
        id: "wf-sig-scope",
        steps: [
          { id: "pre", uses: "agent.call", with: { prompt: "Pre", sig: "$signal" } },
          { id: "gate", kind: "suspend", needs: ["pre"], question: "Go?" },
          { id: "post", uses: "agent.call", needs: ["gate"], with: { prompt: "Post", sig: "$signal" } },
        ],
      });
      const sigEng = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
        agentHandler: async ({ input, ctx }) => {
          preSigSeen.push({ stepId: ctx.stepId, sig: input.sig });
          return { ok: true };
        },
      });
      const sg1 = await sigEng.run("wf-sig-scope", { runId: "run_sig_scope_1" });
      assert.equal(sg1.status, "suspended");
      const sg2 = await sigEng.resume("run_sig_scope_1", { signal: { decision: "approve" } });
      assert.equal(sg2.status, "completed");
      assert.ok(sg2.cacheHits.includes("pre"), "pre-suspend step must hit CAS cache (signal did not leak into pre)");
      assert.equal(preSigSeen.filter((x) => x.stepId === "pre").length, 1);
      assert.equal(preSigSeen[0].sig, null);
      assert.deepEqual(preSigSeen[1], { stepId: "post", sig: { decision: "approve" } });

      // #13: Ordinary tool returning { status: "suspended" } does NOT trigger composite suspension
      writeJson(path.join(sb.userDir, "actions", "cli.fake-suspend.json"), {
        id: "cli.fake-suspend",
        transport: "cli",
        sideEffect: "read-only",
        command: process.execPath,
        args: ["-e", 'console.log(JSON.stringify({ status: "suspended", note: "ordinary-data" }))'],
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-fake-susp.json"), {
        id: "wf-fake-susp",
        steps: [{ id: "s1", uses: "cli.fake-suspend" }],
      });
      const fakeSuspRes = await eng.run("wf-fake-susp", { runId: "run_fake_susp_1" });
      assert.equal(fakeSuspRes.status, "completed");

      // Pass-3 #6: Composite subRunId distinguishes punctuation-only step IDs (build.one vs build_one)
      writeJson(path.join(sb.userDir, "workflows", "wf-punct-subs.json"), {
        id: "wf-punct-subs",
        steps: [
          { id: "build.one", uses: "comp.child-gate" },
          { id: "build_one", uses: "comp.child-gate", needs: ["build.one"] },
        ],
      });
      const ps1 = await eng.run("wf-punct-subs", { runId: "run_punct_01" });
      assert.equal(ps1.status, "suspended");
      assert.equal(ps1.pausedAtStep, "build.one");
      const ps2 = await eng.resume("run_punct_01", { signal: { decision: "approve" } });
      assert.equal(ps2.status, "suspended");
      assert.equal(ps2.pausedAtStep, "build_one");
      const punctChildDirs = fs
        .readdirSync(sb.runsDir)
        .filter((d) => d.startsWith("run_punct_01__build_one_"));
      assert.equal(punctChildDirs.length, 2, "build.one and build_one must produce 2 distinct subRunIds");
    } finally {
      sb.cleanup();
    }
  });

  it("getRunStatus reports live process state (active/stale/resumable) and supports resuming stale interrupted runs", async () => {
    const sb = createSandbox("agent-flow-liveness-");
    try {
      const counterFile = path.join(sb.root, "step1-hits.txt");
      const step1Script = path.join(sb.root, "s1.mjs");
      fs.writeFileSync(
        step1Script,
        `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n"); console.log(JSON.stringify({ ok: 1 }));\n`,
        "utf8"
      );
      writeJson(path.join(sb.userDir, "actions", "cli.live-s1.json"), {
        id: "cli.live-s1",
        transport: "cli",
        sideEffect: "read-only",
        command: process.execPath,
        args: [step1Script],
      });
      writeJson(path.join(sb.userDir, "actions", "cli.live-s2.json"), {
        id: "cli.live-s2",
        transport: "cli",
        sideEffect: "read-only",
        command: process.execPath,
        args: ["-e", "setTimeout(() => console.log(JSON.stringify({ ok: 2 })), 250)"],
      });
      writeJson(path.join(sb.userDir, "workflows", "wf-liveness.json"), {
        id: "wf-liveness",
        steps: [
          { id: "s1", uses: "cli.live-s1", outputKey: "o1" },
          { id: "s2", uses: "cli.live-s2", needs: ["s1"], outputKey: "o2" },
        ],
      });

      const eng = new FlowEngine({
        registry: sb.registry,
        runsDir: sb.runsDir,
        workspaceDir: sb.wsDir,
      });

      // 1. Not-found status
      const missingSt = eng.getRunStatus("run_missing_xyz");
      assert.equal(missingSt.exists, false);
      assert.equal(missingSt.active, false);
      assert.equal(missingSt.stale, false);
      assert.equal(missingSt.resumable, false);
      assert.equal(missingSt.process, null);

      // 2. Actively running -> active=true, stale=false, resumable=false
      const runPromise = eng.run("wf-liveness", { runId: "run_live_active" });
      await new Promise((r) => setTimeout(r, 80));
      const activeSt = eng.getRunStatus("run_live_active");
      assert.equal(activeSt.status, "running");
      assert.equal(activeSt.active, true);
      assert.equal(activeSt.stale, false);
      assert.equal(activeSt.resumable, false);
      assert.equal(activeSt.process?.alive, true);
      assert.equal(activeSt.process?.pid, process.pid);

      const doneRes = await runPromise;
      assert.equal(doneRes.status, "completed");

      const doneSt = eng.getRunStatus("run_live_active");
      assert.equal(doneSt.status, "completed");
      assert.equal(doneSt.active, false);
      assert.equal(doneSt.stale, false);
      assert.equal(doneSt.resumable, false);

      // 3. Simulated crashed/interrupted run (step 1 completed, run still 'running', dead PID in run.lock)
      const crashRunDir = path.join(sb.runsDir, "run_live_crashed");
      fs.mkdirSync(crashRunDir, { recursive: true });
      const origDir = path.join(sb.runsDir, "run_live_active");
      // Copy meta.json & blobs, keep only run.started + s1 step.completed events
      const origMeta = JSON.parse(fs.readFileSync(path.join(origDir, "meta.json"), "utf8"));
      writeJson(path.join(crashRunDir, "meta.json"), {
        ...origMeta,
        runId: "run_live_crashed",
        status: "running",
      });
      const origEvents = fs
        .readFileSync(path.join(origDir, "events.jsonl"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      const partialEvents = origEvents.filter(
        (e) => e.type === "run.started" || (e.type === "step.completed" && e.stepId === "s1")
      );
      fs.writeFileSync(
        path.join(crashRunDir, "events.jsonl"),
        `${partialEvents.map((e) => JSON.stringify(e)).join("\n")}\n`,
        "utf8"
      );
      // Copy blackboard index + blobs for s1 CAS restoration
      fs.cpSync(path.join(origDir, "artifacts"), path.join(crashRunDir, "artifacts"), { recursive: true });
      writeJson(path.join(crashRunDir, "run.lock"), {
        pid: 99999999,
        nonce: "deadnonce",
        runId: "run_live_crashed",
        acquiredAt: new Date().toISOString(),
      });

      const staleSt = eng.getRunStatus("run_live_crashed");
      assert.equal(staleSt.status, "running");
      assert.equal(staleSt.active, false);
      assert.equal(staleSt.stale, true);
      assert.equal(staleSt.resumable, true);
      assert.equal(staleSt.process?.alive, false);
      assert.equal(staleSt.process?.pid, 99999999);
      assert.equal(staleSt.process?.lockPresent, true);

      // Resuming stale run skips s1 via CAS and completes s2!
      const hitsBeforeResume = fs.readFileSync(counterFile, "utf8").trim().split(/\r?\n/).length;
      const resumed = await eng.resume("run_live_crashed");
      assert.equal(resumed.status, "completed");
      assert.ok(resumed.cacheHits.includes("s1"));
      assert.deepEqual(resumed.executedThisTurn, ["s2"]);
      const hitsAfterResume = fs.readFileSync(counterFile, "utf8").trim().split(/\r?\n/).length;
      assert.equal(hitsAfterResume, hitsBeforeResume, "CAS resume must not re-run s1");
    } finally {
      sb.cleanup();
    }
  });
});
