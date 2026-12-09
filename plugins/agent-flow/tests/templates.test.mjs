import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { FlowEngine } from "../core/engine.mjs";
import { createDefaultRegistry } from "../core/registry.mjs";
import { validateAction, validateWorkflow } from "../core/validator.mjs";
import { runMockWorkflow } from "../core/mock-runner.mjs";
import { computeSafeWorkspaceHash, terminateProcessTree } from "../core/dispatch-bridge.mjs";
import { executeTransport } from "../transports/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const SKILL_PATH = path.join(PLUGIN_ROOT, "skills", "agent-flow", "SKILL.md");
const CLI_PATH = path.join(PLUGIN_ROOT, "cli.mjs");
const MCP_SERVER_PATH = path.join(PLUGIN_ROOT, "mcp-server.mjs");

describe("Built-in Templates, MCP Server Registry & SKILL.md Verification", () => {
  it("resolves built-in unity-pool-mcp and agent-dispatch-mcp server refs and invokes agent-dispatch-mcp over stdio", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-flow-tpl-srv-"));
    try {
      const registry = createDefaultRegistry({
        homeDir: tmp,
        env: { ...process.env, AGENT_FLOW_HOME: path.join(tmp, "home") },
      });
      const srv = registry.getMcpServerConfig("unity-pool-mcp");
      assert.ok(srv, "unity-pool-mcp must be registered in builtin/mcp-servers.json");
      assert.equal(srv.command, "${node}");
      assert.deepEqual(srv.args, ["../../unity-pool/mcp-server.mjs"]);

      const resolvedScript = path.resolve(path.dirname(srv._source), srv.args[0]);
      assert.equal(
        fs.existsSync(resolvedScript),
        true,
        `Relative unity-pool-mcp script must exist at ${resolvedScript}`
      );

      const dispatchSrv = registry.getMcpServerConfig("agent-dispatch-mcp");
      assert.ok(dispatchSrv, "agent-dispatch-mcp must be registered in builtin/mcp-servers.json");
      assert.equal(dispatchSrv.command, "${node}");
      assert.deepEqual(dispatchSrv.args, ["../../agent-dispatch/dispatcher/mcp-server.mjs"]);

      const resolvedDispatchScript = path.resolve(
        path.dirname(dispatchSrv._source),
        dispatchSrv.args[0]
      );
      assert.equal(
        fs.existsSync(resolvedDispatchScript),
        true,
        `Relative agent-dispatch-mcp script must exist at ${resolvedDispatchScript}`
      );

      // End-to-end stdio JSON-RPC invocation via transport: "mcp" + serverRef: "agent-dispatch-mcp"
      const capRes = await executeTransport(
        {
          id: "dispatch.caps",
          transport: "mcp",
          sideEffect: "read-only",
          serverRef: "agent-dispatch-mcp",
          tool: "dispatch_list_capabilities",
        },
        { repo: tmp },
        { workspaceDir: tmp, registry, timeoutMs: 15_000 }
      );
      assert.equal(capRes.ok, true, `agent-dispatch-mcp call failed: ${capRes.error}`);
      assert.equal(capRes.outcome, "pass");
      assert.ok(Array.isArray(capRes.output?.drivers), "dispatch_list_capabilities must return drivers array");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates and --mock executes all 3 built-in templates to completion", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-flow-tpl-all-"));
    try {
      const registry = createDefaultRegistry({
        homeDir: tmp,
        env: { ...process.env, AGENT_FLOW_HOME: path.join(tmp, "home") },
      });

      const templateSpecs = [
        {
          id: "wf-multi-plan",
          params: { topic: "Plugin Architecture" },
          mocks: {},
          resumeSignals: [{ choice: "Option A" }],
          expectedTraceSteps: ["diverge[0]", "diverge[1]", "diverge[2]", "anonymize", "synthesize", "user_gate", "finalize"],
        },
        {
          id: "wf-compile-fix-review",
          params: {},
          mocks: {
            "unity.compile": [
              { outcome: "fail", errors: ["CS0103: missing symbol"], files: ["Assets/Demo.cs"] },
              { outcome: "pass", assembliesCompiled: 4, errors: [] },
            ],
          },
          resumeSignals: [{ decision: "approve" }],
          expectedTraceSteps: [
            "compile_fix.check#1",
            "compile_fix.fix#1",
            "compile_fix.check#2",
            "blind_review",
            "release_gate",
            "confirm",
          ],
        },
        {
          id: "wf-config-table",
          params: { table: "items.csv", outputFile: "items.json" },
          mocks: {
            "unity.compile": { outcome: "pass", assembliesCompiled: 4, errors: [] },
          },
          resumeSignals: [{ decision: "accept" }],
          expectedTraceSteps: ["validate_table", "export_table", "unity_verify", "review_gate", "summary"],
        },
      ];

      for (const spec of templateSpecs) {
        const wf = registry.getWorkflow(spec.id);
        assert.ok(wf, `Built-in template '${spec.id}' must exist`);
        assert.equal(wf.triggerMode, "manual", `Built-in template '${spec.id}' must have triggerMode='manual'`);
        assert.ok(
          String(wf.description || "").startsWith("[Manual-only / Experimental] "),
          `Built-in template '${spec.id}' description must start with '[Manual-only / Experimental] '`
        );

        const val = validateWorkflow(wf, registry);
        assert.equal(val.valid, true, `Template '${spec.id}' failed validation: ${val.errors.join("; ")}`);

        // Verify suspend gate produces <= 2048B capsule when no resumeSignals passed
        const pausedRes = await runMockWorkflow(spec.id, {
          registry,
          params: spec.params,
          mocks: spec.mocks,
        });
        assert.equal(pausedRes.ok, true, `Template '${spec.id}' mock suspend failed`);
        assert.equal(pausedRes.status, "suspended");
        assert.ok(
          pausedRes.capsuleBytes <= 2048,
          `Template '${spec.id}' HandoffCapsule exceeded 2KB: ${pausedRes.capsuleBytes}`
        );

        // Verify full end-to-end mock completion with resumeSignals
        const doneRes = await runMockWorkflow(spec.id, {
          registry,
          params: spec.params,
          mocks: spec.mocks,
          resumeSignals: spec.resumeSignals,
        });
        assert.equal(doneRes.ok, true, `Template '${spec.id}' mock completion failed: ${doneRes.reason || ""}`);
        assert.equal(doneRes.status, "completed");
        const traced = doneRes.trace.map((t) => t.stepId);
        for (const expectedStep of spec.expectedTraceSteps) {
          assert.ok(
            traced.includes(expectedStep),
            `Template '${spec.id}' trace missing '${expectedStep}'. Actual trace: ${traced.join(", ")}`
          );
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cold-start 4th hybrid workflow (cli + mcp + http + agent + suspend) following SKILL.md validates and --mock executes with zero repo writes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-flow-coldstart-"));
    const userHome = path.join(tmp, "user-flow-home");
    const wsDir = path.join(tmp, "repo-workspace");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "README.md"), "# Cold Start Repo\n", "utf8");

    try {
      const preWsHash = computeSafeWorkspaceHash(wsDir).hash;
      const registry = createDefaultRegistry({
        workspaceDir: wsDir,
        homeDir: tmp,
        env: { ...process.env, AGENT_FLOW_HOME: userHome },
      });

      // Step 2 of SKILL.md: register missing CLI, MCP, and HTTP actions in user scope (0 repo writes!)
      const customActions = [
        {
          id: "cli.lint-check",
          transport: "cli",
          sideEffect: "read-only",
          command: "${node}",
          args: ["-e", 'console.log(JSON.stringify({ lintOk: true, target: "{{target}}" }))'],
        },
        {
          id: "mcp.issue-lookup",
          transport: "mcp",
          sideEffect: "read-only",
          server: { command: "${node}", args: ["./mock-issue-mcp.mjs"] },
          tool: "fetch_issue",
        },
        {
          id: "http.release-webhook",
          transport: "http",
          sideEffect: "external-write",
          url: "http://127.0.0.1:8080/hooks/release",
          method: "POST",
          headers: { Authorization: "Bearer ${env.RELEASE_WEBHOOK_TOKEN}" },
          expectStatus: [200, 202],
        },
      ];

      for (const act of customActions) {
        const actCheck = validateAction(act);
        assert.equal(actCheck.valid, true, `Action '${act.id}' invalid: ${actCheck.errors.join("; ")}`);
        const saved = registry.saveAction(act, { scope: "user" });
        assert.equal(saved.scope, "user");
      }

      // Step 3 of SKILL.md: author 4th hybrid workflow combining cli + mcp + agent + suspend + http
      const hybridWorkflow = {
        id: "wf-hybrid-release-check",
        name: "Hybrid CLI + MCP + Agent + Suspend + HTTP Release Flow",
        steps: [
          {
            id: "lint",
            uses: "cli.lint-check",
            policies: ["read-only-guard"],
            with: { target: "$params.target" },
          },
          {
            id: "fetch_ticket",
            uses: "mcp.issue-lookup",
            needs: ["lint"],
            with: { ticketId: "$params.ticketId" },
          },
          {
            id: "draft_notes",
            uses: "agent.call",
            needs: ["fetch_ticket"],
            with: {
              prompt: "Draft release notes from lint and ticket artifacts.",
              lintRef: "$artifactRef.lint",
              ticketRef: "$artifactRef.fetch_ticket",
            },
          },
          {
            id: "operator_gate",
            kind: "suspend",
            needs: ["draft_notes"],
            question: "Publish release webhook to production?",
            options: ["publish", "cancel"],
          },
          {
            id: "publish_webhook",
            uses: "http.release-webhook",
            needs: ["operator_gate"],
            when: { signalEquals: { path: "action", value: "publish" } },
            policies: ["external-write-gate"],
            with: {
              ticketId: "$params.ticketId",
              notesRef: "$artifactRef.draft_notes",
            },
          },
        ],
      };

      // Step 4 of SKILL.md: validate + --mock test before saving
      const val = validateWorkflow(hybridWorkflow, registry);
      assert.equal(val.valid, true, `Hybrid workflow invalid: ${val.errors.join("; ")}`);

      const mockPaused = await runMockWorkflow(hybridWorkflow, {
        registry,
        params: { target: "packages/core", ticketId: "REL-42" },
      });
      assert.equal(mockPaused.ok, true);
      assert.equal(mockPaused.status, "suspended");
      assert.ok(mockPaused.capsuleBytes <= 2048);

      const mockDone = await runMockWorkflow(hybridWorkflow, {
        registry,
        params: { target: "packages/core", ticketId: "REL-42" },
        resumeSignals: [{ action: "publish" }],
      });
      assert.equal(mockDone.ok, true);
      assert.equal(mockDone.status, "completed");
      const traced = mockDone.trace.map((t) => t.stepId);
      assert.deepEqual(traced, [
        "lint",
        "fetch_ticket",
        "draft_notes",
        "operator_gate",
        "publish_webhook",
      ]);

      // Step 5 of SKILL.md: save to user scope (default) -> zero repo pollution!
      const savedWf = registry.saveWorkflow(hybridWorkflow, { scope: "user" });
      assert.equal(savedWf.scope, "user");
      assert.equal(fs.existsSync(path.join(wsDir, ".agent-flow")), false);
      assert.equal(computeSafeWorkspaceHash(wsDir).hash, preWsHash);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("SKILL.md exists with valid frontmatter and documents all 11 MCP tools and 6 transports", () => {
    assert.equal(fs.existsSync(SKILL_PATH), true, "skills/agent-flow/SKILL.md must exist");
    const content = fs.readFileSync(SKILL_PATH, "utf8");
    assert.match(content, /^---\r?\nname:\s*agent-flow\r?\n/);

    for (const tool of [
      "flow_list_actions",
      "flow_list_workflows",
      "flow_save_action",
      "flow_save_workflow",
      "flow_validate",
      "flow_test",
      "flow_run",
      "flow_submit",
      "flow_resume",
      "flow_status",
      "flow_invoke_tool",
    ]) {
      assert.ok(content.includes(tool), `SKILL.md must document MCP tool '${tool}'`);
    }

    for (const transport of ["cli", "mcp", "http", "agent", "module", "composite"]) {
      assert.ok(content.includes(`\`${transport}\``), `SKILL.md must document transport '${transport}'`);
    }
  });

  it("cross-harness real process handoff: suspend via cli.mjs (--harness codex) -> resume via mcp-server.mjs (flow_resume, antigravity) with 100% CAS hit", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-flow-xharness-"));
    const flowHome = path.join(tmp, "flow-home");
    const runsDir = path.join(tmp, "runs");
    const wsDir = path.join(tmp, "workspace");
    const counterFile = path.join(tmp, "step-count.txt");
    fs.mkdirSync(flowHome, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const sharedEnv = {
      ...process.env,
      AGENT_FLOW_HOME: flowHome,
      AGENT_FLOW_STATE_DIR: runsDir,
    };

    const runCliSub = (args) => {
      const proc = spawnSync(process.execPath, [CLI_PATH, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: sharedEnv,
      });
      return { status: proc.status, json: JSON.parse((proc.stdout || "{}").trim()), stderr: proc.stderr };
    };

    const callMcpFlowResume = async (toolArgs) => {
      const child = spawn(process.execPath, [MCP_SERVER_PATH], {
        cwd: wsDir,
        env: sharedEnv,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const pending = new Map();
      let nextId = 1;
      rl.on("line", (line) => {
        const t = line.trim();
        if (!t) return;
        const msg = JSON.parse(t);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        }
      });
      const send = (method, params) => {
        const id = nextId++;
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        return new Promise((res, rej) => pending.set(id, { res, rej }));
      };
      try {
        await send("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "xharness-test", version: "1.0.0" },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        const res = await send("tools/call", { name: "flow_resume", arguments: toolArgs });
        return JSON.parse(res.content[0].text);
      } finally {
        rl.close();
        try {
          child.stdin.end();
        } catch {}
        if (child.pid) await terminateProcessTree(child.pid);
      }
    };

    try {
      // Register a counting CLI action + suspend workflow via cli.mjs (user scope)
      const saveAct = runCliSub([
        "save-action",
        "--scope",
        "user",
        "--workspace",
        wsDir,
        "--json",
        JSON.stringify({
          id: "cli.count-echo",
          transport: "cli",
          sideEffect: "read-only",
          command: process.execPath,
          args: [
            "-e",
            "const fs=require('fs');const f=process.argv[1];const n=(fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1;fs.writeFileSync(f,String(n),'utf8');console.log(JSON.stringify({msg:process.argv[2],executions:n}));",
            counterFile,
            "{{msg}}",
          ],
        }),
      ]);
      assert.equal(saveAct.status, 0);

      const saveWf = runCliSub([
        "save-workflow",
        "--scope",
        "user",
        "--workspace",
        wsDir,
        "--json",
        JSON.stringify({
          id: "wf-xharness-handoff",
          steps: [
            { id: "step_prepare", uses: "cli.count-echo", with: { msg: "$params.topic" } },
            {
              id: "decision_gate",
              kind: "suspend",
              needs: ["step_prepare"],
              question: "Proceed with cross-harness resume?",
              options: ["go", "stop"],
            },
            { id: "step_finish", uses: "cli.count-echo", needs: ["decision_gate"], with: { msg: "$signal.answer" } },
          ],
        }),
      ]);
      assert.equal(saveWf.status, 0);

      // Harness A (CLI, codex) runs to suspend
      const r1 = runCliSub([
        "run",
        "wf-xharness-handoff",
        "--run",
        "run_xharness_01",
        "--workspace",
        wsDir,
        "--harness",
        "codex",
        "--params",
        JSON.stringify({ topic: "handoff-proof" }),
      ]);
      assert.equal(r1.status, 0);
      assert.equal(r1.json.status, "suspended");
      assert.equal(r1.json.pausedAtStep, "decision_gate");
      assert.ok(r1.json.capsuleBytes <= 2048);
      assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 1);

      // Harness B (MCP server child process, antigravity) resumes with ONLY runId + signal!
      const r2 = await callMcpFlowResume({
        runId: "run_xharness_01",
        signal: { answer: "resumed-via-mcp" },
        harness: "antigravity",
      });
      assert.equal(r2.status, "completed");
      assert.deepEqual(r2.cacheHits, ["step_prepare"]);
      assert.deepEqual(r2.executedThisTurn, ["decision_gate", "step_finish"]);
      // Counter incremented by ONLY 1 (step_finish), proving 0 re-execution of step_prepare!
      assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("strict manual-only guard: built-in templates & composite children deny without manualConfirm/--manual (0 disk writes) and succeed with --manual + seamless resume", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-flow-manual-guard-"));
    const flowHome = path.join(tmp, "flow-home");
    const runsDir = path.join(tmp, "runs");
    const wsDir = path.join(tmp, "workspace");
    fs.mkdirSync(flowHome, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const sharedEnv = {
      ...process.env,
      AGENT_FLOW_HOME: flowHome,
      AGENT_FLOW_STATE_DIR: runsDir,
    };

    const runCliSub = (args) => {
      const proc = spawnSync(process.execPath, [CLI_PATH, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: sharedEnv,
      });
      return { status: proc.status, json: JSON.parse((proc.stdout || "{}").trim()), stderr: proc.stderr };
    };

    try {
      const builtInIds = ["wf-multi-plan", "wf-compile-fix-review", "wf-config-table"];

      // 1. cli.mjs list-workflows surfaces triggerMode: "manual" on all 3 built-in templates
      const listed = runCliSub(["list-workflows", "--workspace", wsDir]);
      assert.equal(listed.status, 0);
      for (const id of builtInIds) {
        const entry = listed.json.workflows.find((w) => w.id === id);
        assert.ok(entry, `list-workflows must include '${id}'`);
        assert.equal(entry.triggerMode, "manual", `list-workflows must surface triggerMode='manual' for '${id}'`);
      }

      // 2. FlowEngine.run WITHOUT manualConfirm denies all 3 built-ins with 0 steps & 0 runDirs on disk
      const registry = createDefaultRegistry({
        workspaceDir: wsDir,
        homeDir: tmp,
        env: sharedEnv,
      });
      let agentCalls = 0;
      const engine = new FlowEngine({
        registry,
        runsDir,
        workspaceDir: wsDir,
        env: sharedEnv,
        homeDir: tmp,
        agentHandler: async () => {
          agentCalls++;
          return { ok: true };
        },
      });

      for (const id of builtInIds) {
        const res = await engine.run(id, { runId: `run_eng_deny_${id}` });
        assert.equal(res.ok, false);
        assert.equal(res.status, "denied");
        assert.equal(res.code, "MANUAL_TRIGGER_REQUIRED");
        assert.deepEqual(res.executedThisTurn, []);
        assert.deepEqual(res.receipts, {});
        assert.equal(
          fs.existsSync(path.join(runsDir, `run_eng_deny_${id}`)),
          false,
          `Denied FlowEngine.run('${id}') must leave 0 run directories on disk`
        );
      }
      assert.equal(agentCalls, 0);
      assert.deepEqual(fs.readdirSync(runsDir), []);

      // 3. cli.mjs run WITHOUT --manual denies all 3 built-ins with non-zero exit code & 0 runDirs on disk
      for (const id of builtInIds) {
        const cliDeny = runCliSub([
          "run",
          id,
          "--run",
          `run_cli_deny_${id}`,
          "--workspace",
          wsDir,
        ]);
        assert.notEqual(cliDeny.status, 0, `cli.mjs run ${id} without --manual must exit non-zero`);
        assert.equal(cliDeny.json.ok, false);
        assert.equal(cliDeny.json.status, "denied");
        assert.equal(cliDeny.json.code, "MANUAL_TRIGGER_REQUIRED");
        assert.deepEqual(cliDeny.json.executedThisTurn, []);
        assert.equal(
          fs.existsSync(path.join(runsDir, `run_cli_deny_${id}`)),
          false,
          `Denied cli.mjs run '${id}' must leave 0 run directories on disk`
        );
      }
      assert.deepEqual(fs.readdirSync(runsDir), []);

      // 4. Unconfirmed outer composite workflow invoking a triggerMode: "manual" sub-workflow is denied
      const saveEcho = runCliSub([
        "save-action",
        "--scope",
        "user",
        "--workspace",
        wsDir,
        "--json",
        JSON.stringify({
          id: "cli.manual-step",
          transport: "cli",
          sideEffect: "read-only",
          command: process.execPath,
          args: ["-e", 'console.log(JSON.stringify({ msg: process.argv[1] }))', "{{msg}}"],
        }),
      ]);
      assert.equal(saveEcho.status, 0);

      const saveManualChild = runCliSub([
        "save-workflow",
        "--scope",
        "user",
        "--workspace",
        wsDir,
        "--json",
        JSON.stringify({
          id: "wf-manual-child",
          triggerMode: "manual",
          steps: [
            { id: "child_prep", uses: "cli.manual-step", with: { msg: "$params.topic" } },
            {
              id: "child_gate",
              kind: "suspend",
              needs: ["child_prep"],
              question: "Approve manual workflow?",
              options: ["go", "stop"],
            },
            { id: "child_done", uses: "cli.manual-step", needs: ["child_gate"], with: { msg: "$signal.choice" } },
          ],
        }),
      ]);
      assert.equal(saveManualChild.status, 0);

      const saveCompAct = runCliSub([
        "save-action",
        "--scope",
        "user",
        "--workspace",
        wsDir,
        "--json",
        JSON.stringify({
          id: "comp.manual-child",
          transport: "composite",
          sideEffect: "read-only",
          workflow: "wf-manual-child",
        }),
      ]);
      assert.equal(saveCompAct.status, 0);

      const saveAutoOuter = runCliSub([
        "save-workflow",
        "--scope",
        "user",
        "--workspace",
        wsDir,
        "--json",
        JSON.stringify({
          id: "wf-auto-outer",
          triggerMode: "auto",
          steps: [{ id: "call_manual", uses: "comp.manual-child", with: { topic: "bypass-attempt" } }],
        }),
      ]);
      assert.equal(saveAutoOuter.status, 0);

      const outerDenied = runCliSub([
        "run",
        "wf-auto-outer",
        "--run",
        "run_outer_bypass",
        "--workspace",
        wsDir,
      ]);
      assert.notEqual(outerDenied.status, 0);
      assert.equal(outerDenied.json.ok, false);
      assert.equal(outerDenied.json.code, "MANUAL_TRIGGER_REQUIRED");
      assert.equal(outerDenied.json.receipt?.meta?.code, "MANUAL_TRIGGER_REQUIRED");
      assert.match(String(outerDenied.json.receipt?.error || ""), /MANUAL_TRIGGER_REQUIRED/);
      const leakedChildDirs = fs
        .readdirSync(runsDir)
        .filter((d) => d.startsWith("run_outer_bypass__"));
      assert.deepEqual(leakedChildDirs, [], "Denied composite manual sub-workflow must create 0 child runDirs");

      // 5. Confirmed cli.mjs run --manual succeeds to suspend, and cli.mjs resume completes WITHOUT --manual
      const confirmedRun = runCliSub([
        "run",
        "--manual",
        "wf-manual-child",
        "--run",
        "run_cli_manual_ok",
        "--workspace",
        wsDir,
        "--params",
        JSON.stringify({ topic: "explicit-user-run" }),
      ]);
      assert.equal(confirmedRun.status, 0);
      assert.equal(confirmedRun.json.ok, true);
      assert.equal(confirmedRun.json.status, "suspended");
      assert.equal(confirmedRun.json.pausedAtStep, "child_gate");

      const metaSaved = JSON.parse(
        fs.readFileSync(path.join(runsDir, "run_cli_manual_ok", "meta.json"), "utf8")
      );
      assert.equal(metaSaved.manualConfirm, true);

      const resumedRun = runCliSub([
        "resume",
        "--run",
        "run_cli_manual_ok",
        "--workspace",
        wsDir,
        "--signal",
        JSON.stringify({ choice: "go" }),
      ]);
      assert.equal(resumedRun.status, 0);
      assert.equal(resumedRun.json.ok, true);
      assert.equal(resumedRun.json.status, "completed");
      assert.deepEqual(resumedRun.json.cacheHits, ["child_prep"]);
      assert.deepEqual(resumedRun.json.executedThisTurn, ["child_gate", "child_done"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
