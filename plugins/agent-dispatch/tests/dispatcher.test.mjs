/**
 * Generic Multi-Provider Agent Dispatch Middleware & Driver Test Suite.
 *
 * Covers:
 *   1. Static zero-coupling audit across core/*, schemas/*, dispatcher/dispatcher.mjs, and dispatcher/cli.mjs
 *   2. Driver interface primitives, strict schema, 4 real CLI drivers (shell:false, Win32 .cmd unwrapping & quoting,
 *      structured 429 payloads, tool-start toolError omission), strict boolean mock guard, inside-repo store check,
 *      and standalone-cli dispatchCommand schema conformance
 *   3. E2E happy path with real attest-run receipt (EXIT 0) + CLI probe/status
 *   4. E2E quota auto-fallback + runtime-quota.json cooldown (EXIT 0) and all-targets-exhausted (EXIT 10)
 *   5. E2E transient retry + inter-attempt running lock (EXIT 0), idle stall watchdog (EXIT 20), tool-loop watchdog (EXIT 20)
 *   6. E2E mid-flight needs_input handoff (EXIT 20) + resumeDispatch --answer (EXIT 0) + resume-time quota fallback
 *   7. E2E 1-shot self-heal on MISSING_CHECKLIST_ITEM & SCHEMA_VALIDATION_FAILED (EXIT 0) + READ_ONLY_VIOLATION (EXIT 30)
 *   8. E2E live cancelDispatch + duplicate-dispatch DISPATCH_ALREADY_RUNNING guard
 *   9. Pre-execution DispatchAction validation (stale --action, forged --action-file) & inside-repo --dispatch-dir
 *  10. Real CodexCliDriver, ClaudeCliDriver, and GeminiCliDriver tool-loop watchdog regression (4 consecutive start+fail pairs)
 *  11. Missing output + tampered workspace/spec -> immediate GATE_DENIED (EXIT 30, 0 self-heals) + resume refused after gate_denied
 *  12. 2-phase cancelling lock ownership & runNonce isolation
 *  13. Cumulative wallTimeoutMs exhaustion, replay cooldown skip (skipped_cooldown), and self-heal fallback (phase: "self_heal")
 *  14. CLI strict boolean (--allow-mock=false) & --max-self-heals validation + automated middleware prompt contract & sentinel handoffQuestion
 *  ...
 *  18. Long-running standalone calls: heartbeat liveness, shared-write no-fallback-after-run, fallback "none",
 *      truncated answers, strict parsedOutput, opt-out review receipts, extraDirs, async job defaults
 *  19. Async jobs outlive the MCP server (stdin EOF and plain process kill); opt-in cancel on exit
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHostAdapter } from "../adapters/hosts/index.mjs";
import { runPinnedRecipe } from "../core/attest-run.mjs";
import { isPidAlive, readJsonSafe, writeJsonAtomic } from "../core/fs-lock.mjs";
import { recordProviderCooldown } from "../core/model-router.mjs";
import { getStatus, initTask, planDispatch } from "../core/state-machine.mjs";
import { runCli } from "../dispatcher/cli.mjs";
import {
  cancelDispatch,
  getDispatchStatus,
  getStandaloneJobStatus,
  loadActiveDispatchAction,
  resumeDispatch,
  runDispatch,
  runStandaloneAsk,
  submitStandaloneAsk,
} from "../dispatcher/dispatcher.mjs";
import {
  DISPATCH_EXIT_CODES,
  ERROR_CLASSES,
  buildDirectSpawnSpec,
  buildReviewReportOutputSchema,
  classifyErrorText,
  detectTruncatedAnswer,
  extractAnswerJsonObject,
  extractJsonFromText,
  findUnclosedCodeFence,
  formatErrorPayload,
  resolveDispatchStoreDir,
  resolveFinalAnswerText,
  terminateProcessTree,
  unwrapWindowsNpmCmd,
} from "../dispatcher/driver-interface.mjs";
import { AGY_READ_ONLY_NOTICE } from "../dispatcher/drivers/agy-cli.mjs";
import { createMockCliDriver } from "../dispatcher/drivers/mock-cli.mjs";
import {
  AgyCliDriver,
  ClaudeCliDriver,
  CodexCliDriver,
  GeminiCliDriver,
  MockCliDriver,
  createDriverRegistry,
} from "../dispatcher/drivers/index.mjs";
import { validateByName } from "../schemas/schema-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENT_WF_ROOT = path.resolve(__dirname, "..");
const REAL_REPO_ROOT = path.resolve(__dirname, "../../..");

function git(cwd, args) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPidExit(pid, timeoutMs = 5000) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(num)) {
    await sleep(25);
  }
}

async function stopChildProcess(child, timeoutMs = 4000) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.stdin?.end();
    } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(done, timeoutMs);
      child.once("close", done);
      child.once("exit", done);
    });
  }
  if (child.pid && isPidAlive(child.pid)) {
    await terminateProcessTree(child.pid);
    await waitForPidExit(child.pid, 3000);
  }
}

async function rmDirWithRetry(dirPath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err?.code || "";
      const retryable = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (!retryable || Date.now() >= deadline) {
        throw err;
      }
      await sleep(100);
    }
  }
}

function makeIsolatedEnv(userCfgDir, dispatchBaseDir) {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(T3|AGENT_WF_HOME|XDG_CONFIG_HOME|AGENT_WF_DISPATCH_DIR)/i.test(k)
    )
  );
  clean.AGENT_WF_HOME = userCfgDir;
  clean.AGENT_WF_DISPATCH_DIR = dispatchBaseDir;
  return clean;
}

function setupDispatchRepo(
  tmpRoot,
  {
    routingRoles,
    requireAttestCheck = false,
    docSyncAdapter = "noop",
  } = {}
) {
  const repo = path.join(tmpRoot, "repo");
  fs.mkdirSync(path.join(repo, ".agent-wf"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents", "roles"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });

  fs.writeFileSync(path.join(repo, ".gitignore"), "/.agents/workspace/\n", "utf8");
  fs.writeFileSync(path.join(repo, "src", "calc.mjs"), "export const add = (a, b) => a + b;\n", "utf8");
  fs.writeFileSync(
    path.join(repo, "test", "calc.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/calc.mjs";\ntest("add_ok", () => assert.equal(add(2, 3), 5));\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, ".agent-wf", "profile.json"),
    JSON.stringify({
      schemaVersion: "1.0.0",
      profileId: "dispatch-test",
      repoSlug: "dispatch-test",
      workspaceDir: ".agents/workspace",
      rolesDir: ".agents/roles",
      docSyncAdapter,
      trustedStores: ["attest-run"],
      hashPolicy: {
        scratchPrefixes: [".agents/workspace/"],
        sideEffectIgnorePaths: [],
        crlfTolerantPaths: [],
      },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, ".agent-wf", "verification-matrix.json"),
    JSON.stringify({
      schemaVersion: "1.0.0",
      profileId: "dispatch-test",
      levels: [
        { id: "L0_DOC", rank: 0 },
        { id: "L1_UNIT", rank: 1 },
      ],
      rules: [
        {
          id: "src-rule",
          matchGlobs: ["src/**"],
          minLevel: "L1_UNIT",
          requiredChecks: requireAttestCheck ? ["js.unit"] : [],
          reviewRequired: true,
        },
        { id: "doc-rule", matchGlobs: ["**"], minLevel: "L0_DOC", requiredChecks: [], reviewRequired: false },
      ],
      recipeCatalog: {
        "js.unit": {
          kind: "cli-recipe",
          allowedToolIds: ["attest-run"],
          runnerHint: "attest-run",
          executable: "node",
          argv: ["--test", "test/calc.test.mjs"],
          workingDir: ".",
          allowShellWrapped: false,
          requireChallenge: true,
          requireExitZero: true,
          semanticAssertions: {
            parserId: "node-test-tap-v1",
            requireAssertionsPassed: true,
            minTestsExecuted: 1,
            maxFailed: 0,
          },
        },
      },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, ".agent-wf", "routing.json"),
    JSON.stringify({
      schemaVersion: "1.0.0",
      roles: routingRoles || {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "mock-model-1",
            options: { mockScenario: "pass" },
          },
        },
      },
    }),
    "utf8"
  );
  fs.copyFileSync(
    path.join(__dirname, "fixtures", "reviewer.md"),
    path.join(repo, ".agents", "roles", "reviewer.md")
  );

  git(repo, ["init"]);
  git(repo, ["config", "user.email", "disp@test.local"]);
  git(repo, ["config", "user.name", "DispTest"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  fs.appendFileSync(path.join(repo, "src", "calc.mjs"), "export const sub = (a, b) => a - b;\n", "utf8");
  return repo;
}

function writeSpec(repo, slug) {
  fs.writeFileSync(
    path.join(repo, ".agents", "workspace", slug, "spec.md"),
    `# Task ${slug}\n- [ ] C1: Implement change cleanly\n- [ ] C2: Verify behavior with zero unintended side effects\n`,
    "utf8"
  );
}

test("1. Static zero-coupling audit: zero domain/provider/CLI/host/mock tokens in core/*, schemas/*, dispatcher/dispatcher.mjs, and dispatcher/cli.mjs", () => {
  const coreForbiddenRe =
    /\b(Unity|unicli|codex|claude|gemini|antigravity|T3|providerInstanceId|ANTIGRAVITY_CONVERSATION_ID)\b/i;
  const dispatcherForbiddenRe =
    /\b(codex|claude|gemini|agy|antigravity|Unity|unicli|T3|providerInstanceId|mock|MOCK_DRIVER_FORBIDDEN)\b/i;
  const cliForbiddenRe =
    /\b(codex|claude|gemini|agy|antigravity|Unity|unicli|T3|providerInstanceId)\b/i;

  for (const fname of fs.readdirSync(path.join(AGENT_WF_ROOT, "core")).filter((f) => f.endsWith(".mjs"))) {
    const text = fs.readFileSync(path.join(AGENT_WF_ROOT, "core", fname), "utf8");
    const hit = text.match(coreForbiddenRe);
    assert.equal(hit, null, `Forbidden token '${hit?.[0]}' in core/${fname}`);
  }
  for (const fname of fs.readdirSync(path.join(AGENT_WF_ROOT, "schemas"))) {
    const text = fs.readFileSync(path.join(AGENT_WF_ROOT, "schemas", fname), "utf8");
    const hit = text.match(coreForbiddenRe);
    assert.equal(hit, null, `Forbidden token '${hit?.[0]}' in schemas/${fname}`);
  }
  const dispText = fs.readFileSync(path.join(AGENT_WF_ROOT, "dispatcher", "dispatcher.mjs"), "utf8");
  const dispHit = dispText.match(dispatcherForbiddenRe);
  assert.equal(dispHit, null, `Forbidden coupling token '${dispHit?.[0]}' found in dispatcher/dispatcher.mjs`);

  const cliText = fs.readFileSync(path.join(AGENT_WF_ROOT, "dispatcher", "cli.mjs"), "utf8");
  const cliHit = cliText.match(cliForbiddenRe);
  assert.equal(cliHit, null, `Forbidden coupling token '${cliHit?.[0]}' found in dispatcher/cli.mjs`);
});

test("2. Driver interface primitives, strict schema, 4 real CLI drivers (shell:false, Win32 .cmd unwrapping/quoting, structured 429, toolError omission), strict boolean mock guard, and standalone-cli dispatchCommand", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-drv-"));
  try {
    const sampleAction = {
      schemaVersion: "1.0.0",
      actionType: "dispatch",
      actionId: "act_unit0001",
      attemptId: "att_unit0001",
      slug: "unit-slug",
      stepId: "reviewer.round-1",
      round: 1,
      outboxState: "dispatch_pending",
      role: { id: "reviewer" },
      routing: {
        target: { provider: "codex", model: "gpt-6.2-sol", options: { reasoningEffort: "high", serviceTier: "priority" } },
        fallbackTargets: [],
      },
      isolation: { mode: "read-only" },
      contextSlice: { checklistIds: ["C1", "C2"], inlineBrief: "Review changes." },
      outputContract: {
        outputPath: ".agents/workspace/unit-slug/review.json",
        postActionGateCommand: "node tools/agent-wf/core/cli.mjs verify-output --slug unit-slug",
      },
      resumeToken: "res_1234567890abcdef",
    };

    // Strict BOM-free output schema
    const schema = buildReviewReportOutputSchema(sampleAction);
    const schemaJson = JSON.stringify(schema);
    assert.equal(schemaJson.startsWith("\uFEFF"), false);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(
      [...schema.required].sort(),
      ["actionId", "attemptId", "attestations", "checklist", "findings", "handoffQuestion", "round", "summary", "verdict"]
    );
    assert.equal(schema.properties.attestations.type, "array");
    assert.equal(schema.properties.attestations.items.type, "string");
    assert.equal(schema.properties.checklist.items.additionalProperties, false);
    assert.equal(schema.properties.findings.items.additionalProperties, false);

    // JSON extraction, formatErrorPayload, & error classification
    assert.deepEqual(extractJsonFromText('\uFEFF{"a":1}'), { a: 1 });
    assert.deepEqual(extractJsonFromText('prose\n```json\n{"verdict":"PASS"}\n```\nend'), { verdict: "PASS" });
    assert.deepEqual(extractJsonFromText('prefix {"x": 1} middle {"verdict":"FAIL"} tail'), { verdict: "FAIL" });
    assert.equal(classifyErrorText("Error: insufficient_quota exceeded").errorClass, ERROR_CLASSES.QUOTA);
    const rl = classifyErrorText("HTTP 429 rate limit exceeded, retry-after: 30s");
    assert.equal(rl.errorClass, ERROR_CLASSES.RATE_LIMIT);
    assert.equal(rl.retryAfterMs, 30_000);
    assert.equal(classifyErrorText("401 Unauthorized: invalid api key").errorClass, ERROR_CLASSES.AUTH);
    assert.equal(classifyErrorText("model not found: unknown-m").errorClass, ERROR_CLASSES.MODEL_UNAVAILABLE);
    assert.equal(classifyErrorText("empty conversation id").errorClass, ERROR_CLASSES.TRANSIENT);
    // Regression: timestamp decimals / metric numbers must NOT trigger false-positive auth/rate-limit errors
    assert.equal(
      classifyErrorText("2026-11-26 02:45:01.401 INFO starting request").errorClass,
      ERROR_CLASSES.FATAL
    );
    assert.equal(
      classifyErrorText("02:45:01.429 DEBUG processed 429 tokens in 503ms").errorClass,
      ERROR_CLASSES.FATAL
    );
    // Regression (#46): structured nested 429 objects never degrade to "[object Object]"
    const nestedFmt = formatErrorPayload({ type: "RATE_LIMIT", status_code: 429, message: "Request failed" });
    assert.equal(nestedFmt.includes("[object Object]"), false);
    assert.equal(
      classifyErrorText({ message: "Request failed", status_code: 429 }).errorClass,
      ERROR_CLASSES.RATE_LIMIT
    );
    assert.equal(
      classifyErrorText({ error: { type: "RATE_LIMIT", code: 429, retry_after: "12s" } }).retryAfterMs,
      12_000
    );

    // isTestOnly flags on all built-in drivers
    assert.equal(CodexCliDriver.isTestOnly, false);
    assert.equal(AgyCliDriver.isTestOnly, false);
    assert.equal(ClaudeCliDriver.isTestOnly, false);
    assert.equal(GeminiCliDriver.isTestOnly, false);
    assert.equal(MockCliDriver.isTestOnly, true);

    const schemaFile = path.join(tmp, "output-schema.json");
    const outFile = path.join(tmp, "codex-out.json");
    fs.writeFileSync(schemaFile, `${schemaJson}\n`, "utf8");

    // CodexCliDriver: shell:false, rawArgs, resume (no -s/-C), deprecation warning, tool-start toolError omission, nested 429
    const codexCmd = CodexCliDriver.buildCommand({
      target: sampleAction.routing.target,
      dispatchAction: sampleAction,
      promptText: "Inspect diff",
      outputSchemaPath: schemaFile,
      outputFilePath: outFile,
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(codexCmd.shell, false);
    assert.equal(codexCmd.rawArgs[0], "exec");
    assert.ok(codexCmd.rawArgs.includes("-s") && codexCmd.rawArgs[codexCmd.rawArgs.indexOf("-s") + 1] === "read-only");
    assert.ok(codexCmd.rawArgs.includes("--skip-git-repo-check"));
    assert.ok(codexCmd.rawArgs.includes("--json"));
    assert.ok(codexCmd.rawArgs.includes("--output-schema"));
    assert.ok(codexCmd.rawArgs.includes("-o"));
    assert.ok(codexCmd.rawArgs.includes("-C"));
    assert.equal(codexCmd.rawArgs[codexCmd.rawArgs.length - 1], "-");
    assert.equal(codexCmd.stdinText, "Inspect diff");

    const codexResCmd = CodexCliDriver.buildResumeCommand({
      target: sampleAction.routing.target,
      sessionId: "thr_codex_1",
      followUpPrompt: "Fix C2",
      outputSchemaPath: schemaFile,
      outputFilePath: outFile,
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(codexResCmd.shell, false);
    assert.deepEqual(codexResCmd.rawArgs.slice(0, 2), ["exec", "resume"]);
    assert.equal(codexResCmd.rawArgs.includes("-s"), false);
    assert.equal(codexResCmd.rawArgs.includes("-C"), false);
    assert.equal(codexResCmd.cwd, tmp);
    assert.deepEqual(codexResCmd.rawArgs.slice(-2), ["thr_codex_1", "-"]);

    const codexState = {};
    assert.deepEqual(
      CodexCliDriver.parseStreamLine(JSON.stringify({ type: "thread.started", thread_id: "thr_codex_1" }), codexState),
      [{ kind: "session", sessionId: "thr_codex_1" }]
    );
    assert.deepEqual(
      CodexCliDriver.parseStreamLine("2026-11-26 02:45:01.401 INFO checking authentication quota cache", codexState),
      []
    );
    const codexStartEvt = CodexCliDriver.parseStreamLine(
      JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }),
      codexState
    );
    assert.equal(codexStartEvt[0].toolError, undefined, "codex item.started MUST omit toolError");
    const codexFailEvt = CodexCliDriver.parseStreamLine(
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1 } }),
      codexState
    );
    assert.equal(codexFailEvt[0].toolError, true);
    const codexOkEvt = CodexCliDriver.parseStreamLine(
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } }),
      codexState
    );
    assert.equal(codexOkEvt[0].toolError, false);
    const codex429 = CodexCliDriver.parseStreamLine(
      JSON.stringify({ type: "turn.failed", error: { type: "RATE_LIMIT", code: 429, message: "Request failed" } }),
      codexState
    );
    assert.equal(codex429[0].kind, "error");
    assert.equal(codex429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);
    const codexEnv429 = CodexCliDriver.parseStreamLine(
      JSON.stringify({ type: "error", status_code: 429, message: "Request failed" }),
      codexState
    );
    assert.equal(codexEnv429[0].kind, "error");
    assert.equal(codexEnv429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);
    const depEvts = CodexCliDriver.parseStreamLine(
      JSON.stringify({
        type: "item.completed",
        item: { type: "error", message: "The `approval_policy` option is deprecated and will be removed." },
      }),
      codexState
    );
    assert.equal(depEvts.length, 1);
    assert.equal(depEvts[0].kind, "warning");
    const validMsgEvts = CodexCliDriver.parseStreamLine(
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"verdict":"PASS"}' } }),
      codexState
    );
    assert.ok(validMsgEvts.some((e) => e.kind === "final_output"));
    const emptyMsgEvts = CodexCliDriver.parseStreamLine(
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "   " } }),
      codexState
    );
    assert.equal(emptyMsgEvts.some((e) => e.kind === "final_output"), false);
    assert.equal(codexState.lastFinalText, '{"verdict":"PASS"}');

    fs.writeFileSync(outFile, '\uFEFF{"verdict":"PASS","from":"file"}\n', "utf8");
    const codexExtracted = CodexCliDriver.extractFinalOutput({
      outputFilePath: outFile,
      events: [{ kind: "final_output", text: '{"verdict":"FAIL","from":"stream"}' }],
    });
    assert.equal(codexExtracted.from, "file");

    // AgyCliDriver: shell:false, large prompt file, resume --conversation, structured_output, ask_question, nested 429
    const promptFile = path.join(tmp, "prompt.md");
    fs.writeFileSync(promptFile, "x".repeat(15_000), "utf8");
    const agyCmd = AgyCliDriver.buildCommand({
      target: { provider: "antigravity", model: "gemini-3-pro-high", options: { reasoningEffort: "high" } },
      dispatchAction: sampleAction,
      promptText: "x".repeat(15_000),
      outputSchemaPath: schemaFile,
      promptFilePath: promptFile,
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(agyCmd.shell, false);
    assert.ok(agyCmd.args.includes("--mode") && agyCmd.args[agyCmd.args.indexOf("--mode") + 1] === "plan");
    assert.equal(agyCmd.args.includes("--disable-slash-commands"), false);
    assert.equal(agyCmd.args.includes("--effort"), false);
    assert.ok(agyCmd.args.includes("--json-schema"));
    assert.ok(agyCmd.args[agyCmd.args.indexOf("--print") + 1].includes(promptFile));

    const agyResCmd = AgyCliDriver.buildResumeCommand({
      target: { provider: "antigravity", model: "gemini-3-pro", options: { reasoningEffort: "high" } },
      dispatchAction: sampleAction,
      sessionId: "conv_agy_42",
      followUpPrompt: "Proceed",
      outputSchemaPath: schemaFile,
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(agyResCmd.shell, false);
    assert.ok(agyResCmd.args.includes("--conversation"));
    assert.equal(agyResCmd.args[agyResCmd.args.indexOf("--conversation") + 1], "conv_agy_42");
    assert.ok(agyResCmd.args.includes("--effort"));

    const agyState = {};
    assert.deepEqual(
      AgyCliDriver.parseStreamLine(JSON.stringify({ event: "init", conversation_id: "conv_agy_42" }), agyState),
      [{ kind: "session", sessionId: "conv_agy_42" }]
    );
    const agyAsk = AgyCliDriver.parseStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_type: "ask_question", text_delta: "Approve target platform?" },
      }),
      agyState
    );
    assert.equal(agyAsk[0].kind, "needs_input");
    assert.equal(agyAsk[0].question, "Approve target platform?");

    const agyInProg = AgyCliDriver.parseStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_type: "tool_call", tool_name: "run_cmd", state: "RUNNING" },
      }),
      agyState
    );
    assert.equal(agyInProg[0].toolError, undefined, "agy RUNNING step_update MUST omit toolError");
    const agyNested429 = AgyCliDriver.parseStreamLine(
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: { message: "HTTP 429 Too Many Requests", status_code: 429 } },
      }),
      agyState
    );
    assert.equal(agyNested429[0].kind, "error");
    assert.equal(agyNested429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);
    assert.equal(agyNested429[0].message.includes("[object Object]"), false);
    const agyEnv429 = AgyCliDriver.parseStreamLine(
      JSON.stringify({ event: "error", status_code: 429, message: "Request failed" }),
      agyState
    );
    assert.equal(agyEnv429[0].kind, "error");
    assert.equal(agyEnv429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);
    const agyTypeEnv429 = AgyCliDriver.parseStreamLine(
      JSON.stringify({ type: "error", status_code: 429, message: "Request failed" }),
      agyState
    );
    assert.equal(agyTypeEnv429[0].kind, "error");
    assert.equal(agyTypeEnv429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);

    const agyTransient = AgyCliDriver.parseStreamLine(
      JSON.stringify({ event: "result", result: { status: "ERROR", error: "empty conversation id" } }),
      agyState
    );
    assert.equal(agyTransient[0].kind, "error");
    assert.equal(agyTransient[0].errorClass, ERROR_CLASSES.TRANSIENT);
    const agyTimeout = AgyCliDriver.parseStreamLine(
      JSON.stringify({ event: "result", result: { status: "TIMEOUT" } }),
      agyState
    );
    assert.equal(agyTimeout.length, 1);
    assert.equal(agyTimeout[0].kind, "error");
    const agySuccess = AgyCliDriver.parseStreamLine(
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "ok", structured_output: { verdict: "PASS", round: 1 } },
      }),
      agyState
    );
    assert.deepEqual(AgyCliDriver.extractFinalOutput({ events: agySuccess, streamState: agyState }), {
      verdict: "PASS",
      round: 1,
    });

    // ClaudeCliDriver: shell:false, rawArgs, resume, AskUserQuestion, tool_use omits toolError, nested 429
    const claudeCmd = ClaudeCliDriver.buildCommand({
      target: { provider: "claude", model: "claude-sonnet-4-6", options: { reasoningEffort: "high" } },
      dispatchAction: sampleAction,
      promptText: "Review",
      outputSchemaPath: schemaFile,
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(claudeCmd.shell, false);
    assert.ok(claudeCmd.rawArgs.includes("-p") && claudeCmd.rawArgs.includes("--verbose"));
    assert.equal(claudeCmd.rawArgs[claudeCmd.rawArgs.indexOf("--permission-mode") + 1], "plan");
    assert.ok(claudeCmd.rawArgs.includes("--json-schema"));
    const claudeResCmd = ClaudeCliDriver.buildResumeCommand({
      target: { provider: "claude", model: "claude-sonnet-4-6" },
      sessionId: "cl_sess_9",
      followUpPrompt: "Fix",
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(claudeResCmd.shell, false);
    assert.equal(claudeResCmd.rawArgs[claudeResCmd.rawArgs.indexOf("--resume") + 1], "cl_sess_9");

    const clState = {};
    assert.deepEqual(
      ClaudeCliDriver.parseStreamLine(
        JSON.stringify({ type: "system", subtype: "init", session_id: "cl_sess_9" }),
        clState
      ),
      [{ kind: "session", sessionId: "cl_sess_9" }]
    );
    const clAsk = ClaudeCliDriver.parseStreamLine(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "tu1", name: "AskUserQuestion", input: { question: "Ship?" } }] },
      }),
      clState
    );
    assert.equal(clAsk[0].kind, "needs_input");
    assert.equal(clAsk[0].question, "Ship?");
    const clToolUse = ClaudeCliDriver.parseStreamLine(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "tu2", name: "Bash", input: { command: "false" } }] },
      }),
      clState
    );
    assert.equal(clToolUse[0].toolError, undefined, "claude tool_use MUST omit toolError");
    const clToolErr = ClaudeCliDriver.parseStreamLine(
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "tu2", is_error: true, content: "boom" }] },
      }),
      clState
    );
    assert.equal(clToolErr[0].toolError, true);
    const clNested429 = ClaudeCliDriver.parseStreamLine(
      JSON.stringify({
        type: "result",
        is_error: true,
        errors: [{ status_code: 429, message: "Request failed" }],
      }),
      clState
    );
    assert.equal(clNested429[0].kind, "error");
    assert.equal(clNested429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);
    const clEnv429 = ClaudeCliDriver.parseStreamLine(
      JSON.stringify({ type: "error", status_code: 429, message: "Request failed" }),
      clState
    );
    assert.equal(clEnv429[0].kind, "error");
    assert.equal(clEnv429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);

    // GeminiCliDriver: shell:false, rawArgs, resume, tool_use omits toolError, nested 429
    const gemCmd = GeminiCliDriver.buildCommand({
      target: { provider: "gemini", model: "gemini-2.5-pro" },
      dispatchAction: sampleAction,
      promptText: "Review",
      outputSchemaPath: schemaFile,
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(gemCmd.shell, false);
    assert.equal(gemCmd.rawArgs[0], "-p");
    assert.equal(gemCmd.rawArgs[1], "");
    assert.equal(gemCmd.rawArgs[2], "--output-format");
    assert.equal(gemCmd.rawArgs[3], "stream-json");
    assert.equal(gemCmd.rawArgs[gemCmd.rawArgs.indexOf("--approval-mode") + 1], "plan");
    const gemResCmd = GeminiCliDriver.buildResumeCommand({
      target: { provider: "gemini", model: "gemini-2.5-pro" },
      sessionId: "gem_sess_3",
      followUpPrompt: "Continue",
      workspaceRoot: tmp,
      env: {},
    });
    assert.equal(gemResCmd.shell, false);
    assert.equal(gemResCmd.rawArgs[gemResCmd.rawArgs.indexOf("--resume") + 1], "gem_sess_3");
    const gState = {};
    assert.deepEqual(
      GeminiCliDriver.parseStreamLine(JSON.stringify({ type: "init", session_id: "gem_sess_3" }), gState),
      [{ kind: "session", sessionId: "gem_sess_3" }]
    );
    const gToolUse = GeminiCliDriver.parseStreamLine(
      JSON.stringify({ type: "tool_use", tool_id: "t1", tool_name: "run_shell", parameters: { cmd: "false" } }),
      gState
    );
    assert.equal(gToolUse[0].toolError, undefined, "gemini tool_use MUST omit toolError");
    const gToolErr = GeminiCliDriver.parseStreamLine(
      JSON.stringify({ type: "tool_result", tool_id: "t1", status: "error", error: "failed" }),
      gState
    );
    assert.equal(gToolErr[0].toolError, true);
    const gNested429 = GeminiCliDriver.parseStreamLine(
      JSON.stringify({ type: "result", status: "error", error: { code: 429, message: "Request failed" } }),
      gState
    );
    assert.equal(gNested429[0].kind, "error");
    assert.equal(gNested429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);
    const gEnv429 = GeminiCliDriver.parseStreamLine(
      JSON.stringify({ type: "error", status_code: 429, message: "Request failed" }),
      gState
    );
    assert.equal(gEnv429[0].kind, "error");
    assert.equal(gEnv429[0].errorClass, ERROR_CLASSES.RATE_LIMIT);

    // Regression (#46): Windows .cmd space-in-path unwrapping + non-Node .cmd fallback with windowsVerbatimArguments + JSON-schema quoting
    if (process.platform === "win32") {
      const spacedBinDir = path.join(tmp, "Program Files Mock", "cli bin");
      const entryScript = path.join(spacedBinDir, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      fs.mkdirSync(path.dirname(entryScript), { recursive: true });
      fs.writeFileSync(
        entryScript,
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
        "utf8"
      );
      const npmShimPath = path.join(spacedBinDir, "claude.cmd");
      fs.writeFileSync(
        npmShimPath,
        '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
        "utf8"
      );

      const unwrapped = unwrapWindowsNpmCmd(npmShimPath);
      assert.ok(unwrapped, "Expected npm .cmd shim to unwrap to direct Node invocation");
      assert.equal(unwrapped.bin, process.execPath);
      assert.deepEqual(unwrapped.prefixArgs, [entryScript]);
      assert.equal(unwrapped.shell, false);

      const claudeUnwrappedCmd = ClaudeCliDriver.buildCommand({
        target: { provider: "claude", model: "claude-sonnet-4-6" },
        dispatchAction: sampleAction,
        promptText: "Review",
        outputSchemaPath: schemaFile,
        workspaceRoot: tmp,
        env: { PATH: spacedBinDir, PATHEXT: ".CMD;.EXE" },
      });
      assert.equal(claudeUnwrappedCmd.bin, process.execPath);
      assert.equal(claudeUnwrappedCmd.shell, false);
      assert.equal(claudeUnwrappedCmd.windowsVerbatimArguments, false);
      assert.equal(claudeUnwrappedCmd.args[0], entryScript);
      assert.ok(claudeUnwrappedCmd.args.includes("--json-schema"));
      // Real spawn proof: space-in-path unwrapped shim receives complex --json-schema JSON intact!
      const echoed = JSON.parse(
        execFileSync(claudeUnwrappedCmd.bin, claudeUnwrappedCmd.args, {
          cwd: tmp,
          encoding: "utf8",
          windowsHide: true,
        })
      );
      const echoedSchemaIdx = echoed.indexOf("--json-schema");
      assert.ok(echoedSchemaIdx >= 0);
      assert.deepEqual(JSON.parse(echoed[echoedSchemaIdx + 1]), JSON.parse(schemaJson));

      // Real non-Node .cmd batch execution: spaces in path + %USERPROFILE% + quotes + metachars pass verbatim with ZERO env expansion!
      const argDumpScript = path.join(spacedBinDir, "dump-args.js");
      fs.writeFileSync(argDumpScript, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", "utf8");
      const batchPath = path.join(spacedBinDir, "custom-wrapper.cmd");
      fs.writeFileSync(batchPath, '@echo off\r\n"%NODE_EXE%" "%ARG_DUMP_JS%" %*\r\n', "utf8");
      const complexJsonArg = '{"type":"object","note":"a&b|c","home":"%USERPROFILE%"}';
      const fallbackSpec = buildDirectSpawnSpec(
        batchPath,
        ["-p", "%USERPROFILE%", "--json-schema", complexJsonArg, "value with spaces"],
        {
          ...process.env,
          ComSpec: process.env.ComSpec || "cmd.exe",
          NODE_EXE: process.execPath,
          ARG_DUMP_JS: argDumpScript,
          USERPROFILE: "C:\\Users\\ShouldNotExpand",
        }
      );
      assert.equal(fallbackSpec.shell, false);
      assert.equal(fallbackSpec.windowsVerbatimArguments, true);
      assert.deepEqual(fallbackSpec.args.slice(0, 4), ["/d", "/v:on", "/s", "/c"]);
      assert.equal(fallbackSpec.env.__WF_CMD_BIN, batchPath);
      const batchRun = spawnSync(fallbackSpec.bin, fallbackSpec.args, {
        cwd: tmp,
        env: fallbackSpec.env,
        shell: fallbackSpec.shell,
        windowsVerbatimArguments: fallbackSpec.windowsVerbatimArguments,
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(batchRun.status, 0, `Batch spawn failed: stderr=${batchRun.stderr}`);
      const receivedArgs = JSON.parse(batchRun.stdout);
      assert.deepEqual(receivedArgs, [
        "-p",
        "%USERPROFILE%",
        "--json-schema",
        complexJsonArg,
        "value with spaces",
      ]);
    }

    // Strict boolean fail-closed guard on createDriverRegistry & MockCliDriver
    for (const badVal of [false, "false", "1", "true", 1, null, undefined]) {
      const prodReg = createDriverRegistry({ allowMockDriver: badVal, allowTestDrivers: badVal });
      assert.equal(
        prodReg.listDrivers().some((d) => d.id === "mock-cli"),
        false,
        `Non-boolean true value ${JSON.stringify(badVal)} must NOT enable mock-cli`
      );
      assert.throws(() => prodReg.resolve("mock"), (err) => err.code === "MOCK_DRIVER_FORBIDDEN");
      assert.throws(() => prodReg.resolve("codex", "mock-cli"), (err) => err.code === "MOCK_DRIVER_FORBIDDEN");
    }
    const testReg = createDriverRegistry({ allowTestDrivers: true });
    assert.equal(testReg.resolve("mock").id, "mock-cli");
    assert.throws(
      () => MockCliDriver.buildCommand({ target: { provider: "mock", model: "m" } }),
      (err) => err.code === "MOCK_DRIVER_FORBIDDEN"
    );

    // resolveDispatchStoreDir rejects inside-repo directories
    const fakeRepo = path.join(tmp, "my-repo");
    fs.mkdirSync(fakeRepo, { recursive: true });
    assert.throws(
      () =>
        resolveDispatchStoreDir({
          repoRoot: fakeRepo,
          slug: "s1",
          actionId: "act_1",
          dispatchBaseDir: path.join(fakeRepo, ".dispatches"),
          env: {},
        }),
      (err) => err.code === "DISPATCH_STORE_INSIDE_REPO"
    );
    assert.throws(
      () =>
        resolveDispatchStoreDir({
          repoRoot: fakeRepo,
          slug: "s1",
          actionId: "act_1",
          dispatchBaseDir: fakeRepo,
          env: {},
        }),
      (err) => err.code === "DISPATCH_STORE_INSIDE_REPO"
    );

    // standalone-cli host adapter includes dispatchCommand/resumeCommand/statusCommand
    const standalonePayload = createHostAdapter({}).formatDispatch(sampleAction);
    assert.equal(standalonePayload.adapterId, "standalone-cli");
    assert.match(standalonePayload.payload.dispatchCommand, /dispatcher\/cli\.mjs run --slug unit-slug --action act_unit0001/);
    assert.match(standalonePayload.payload.resumeCommand, /dispatcher\/cli\.mjs resume --slug unit-slug --action act_unit0001/);
    assert.match(standalonePayload.payload.statusCommand, /dispatcher\/cli\.mjs status --slug unit-slug --action act_unit0001/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("3. E2E happy path with real attest-run receipt (EXIT 0), external job store, and CLI probe/status", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-ok-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const receiptStore = path.join(tmp, "rcpt-store");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const repo = setupDispatchRepo(tmp, {
      requireAttestCheck: true,
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "mock-ok-v1", options: { mockScenario: "pass" } },
        },
      },
    });
    initTask(repo, { slug: "happy" });
    writeSpec(repo, "happy");
    const plan = planDispatch(repo, { slug: "happy", homeDir: tmp, env });
    assert.equal(plan.ok, true);

    const chg = plan.dispatchAction.contextSlice.requiredChecks[0].challengeId;
    const attested = runPinnedRecipe({
      repoRoot: repo,
      recipeId: "js.unit",
      challengeId: chg,
      slug: "happy",
      attemptId: plan.dispatchAction.attemptId,
      actionId: plan.dispatchAction.actionId,
      storeDirs: { "attest-run": receiptStore },
      env,
    });
    assert.equal(attested.ok, true);

    const statePath = path.join(repo, ".agents", "workspace", "happy", "state.json");
    const st = readJsonSafe(statePath);
    st.outbox[plan.dispatchAction.actionId].dispatchAction.routing.target.options.mockConfig = {
      attestations: [attested.receipt.receiptId],
    };
    fs.writeFileSync(statePath, `${JSON.stringify(st, null, 2)}\n`, "utf8");

    const seenEvents = [];
    const res = await runDispatch(repo, {
      slug: "happy",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      storeDirs: { "attest-run": receiptStore },
      allowTestDrivers: true,
      onEvent: (e) => seenEvents.push(e),
      homeDir: tmp,
      env,
    });

    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(res.status, "completed");
    assert.equal(res.verdict.decision, "allow");
    assert.equal(res.verdict.reviewOutcome, "PASS");
    assert.equal(validateByName("gate-verdict", res.verdict).valid, true);
    assert.equal(res.selfHealCount, 0);
    assert.ok(seenEvents.some((e) => e.kind === "session"));
    assert.ok(seenEvents.some((e) => e.kind === "gate_verdict" && e.decision === "allow"));

    const finalStatus = getStatus(repo, { slug: "happy" });
    assert.equal(finalStatus.status, "verified");
    assert.equal(finalStatus.completedRounds, 1);
    assert.equal(res.jobPath.startsWith(repo.replace(/\\/g, "/")), false);

    // Verify CLI probe and status subcommands
    const probeRes = await runCli(["probe", "--allow-mock"], env);
    assert.equal(probeRes.ok, true);
    assert.ok(probeRes.drivers.some((d) => d.driverId === "mock-cli" && d.available === true));
    const statusRes = await runCli(
      ["status", "--repo", repo, "--slug", "happy", "--action", plan.dispatchAction.actionId, "--dispatch-dir", dispatchDir],
      env
    );
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.job.status, "completed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("4. E2E quota auto-fallback + runtime-quota.json cooldown (EXIT 0) and all-targets-exhausted (EXIT 10)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-fb-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    fs.mkdirSync(userCfgDir, { recursive: true });
    const modelsJsonPath = path.join(userCfgDir, "models.json");
    const origModels = JSON.stringify({ schemaVersion: "1.0.0", providers: {}, roles: {} }, null, 2);
    fs.writeFileSync(modelsJsonPath, origModels, "utf8");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const repo = setupDispatchRepo(tmp, {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "quota-model",
            options: { mockScenario: "quota_exhausted", mockConfig: { hangMs: 15_000 } },
          },
          fallbacks: [
            {
              provider: "mock-b",
              model: "backup-model",
              options: { mockScenario: "pass" },
            },
          ],
        },
      },
    });
    initTask(repo, { slug: "fb-ok" });
    writeSpec(repo, "fb-ok");
    const plan = planDispatch(repo, { slug: "fb-ok", homeDir: tmp, env });
    assert.equal(plan.ok, true);

    const t0 = Date.now();
    const res = await runDispatch(repo, {
      slug: "fb-ok",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(res.activeTarget.provider, "mock-b");
    assert.equal(res.fallbackTrace.length, 1);
    assert.equal(res.fallbackTrace[0].errorClass, ERROR_CLASSES.QUOTA);
    assert.ok(elapsedMs < 10_000, `Expected immediate kill on quota error instead of 15s hang (took ${elapsedMs}ms)`);

    assert.equal(fs.readFileSync(modelsJsonPath, "utf8"), origModels);
    const quotaDoc = readJsonSafe(path.join(userCfgDir, "runtime-quota.json"), null);
    assert.ok(quotaDoc?.cooldowns?.["mock-a:quota-model"], JSON.stringify(quotaDoc));
    assert.equal(quotaDoc.cooldowns["mock-a:quota-model"].reason, "quota");

    // (b) All candidates fail (auth_error + quota_exhausted) -> EXIT 10, state.json untouched
    const repoEx = setupDispatchRepo(path.join(tmp, "ex"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-auth", options: { mockScenario: "auth_error" } },
          fallbacks: [
            {
              provider: "mock-b",
              model: "m-quota",
              options: { mockScenario: "quota_exhausted", mockConfig: { hangMs: 10_000 } },
            },
          ],
        },
      },
    });
    initTask(repoEx, { slug: "fb-ex" });
    writeSpec(repoEx, "fb-ex");
    const planEx = planDispatch(repoEx, { slug: "fb-ex", homeDir: tmp, env });
    const stateExPath = path.join(repoEx, ".agents", "workspace", "fb-ex", "state.json");
    const stateExBefore = fs.readFileSync(stateExPath, "utf8");

    const resEx = await runDispatch(repoEx, {
      slug: "fb-ex",
      actionId: planEx.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(resEx.ok, false);
    assert.equal(resEx.exitCode, DISPATCH_EXIT_CODES.ALL_TARGETS_EXHAUSTED);
    assert.equal(resEx.status, "all_targets_exhausted");
    assert.equal(resEx.fallbackTrace.length, 2);
    assert.equal(fs.readFileSync(stateExPath, "utf8"), stateExBefore);
    assert.equal(getStatus(repoEx, { slug: "fb-ex" }).status, "dispatch_pending");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("5. E2E transient retry (EXIT 0), idle stall watchdog (EXIT 20), and repeated tool-loop watchdog (EXIT 20)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-wd-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const repoTr = setupDispatchRepo(path.join(tmp, "tr"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-tr", options: { mockScenario: "transient_then_pass" } },
        },
      },
    });
    initTask(repoTr, { slug: "tr-ok" });
    writeSpec(repoTr, "tr-ok");
    const planTr = planDispatch(repoTr, { slug: "tr-ok", homeDir: tmp, env });
    let interAttemptStatus = null;
    let interAttemptDupPromise = null;
    const resTr = await runDispatch(repoTr, {
      slug: "tr-ok",
      actionId: planTr.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      maxTransientRetries: 1,
      transientBackoffMs: 250,
      onEvent: (evt) => {
        if (evt.kind === "transient_retry" && !interAttemptStatus) {
          interAttemptStatus = getDispatchStatus(repoTr, {
            slug: "tr-ok",
            actionId: planTr.dispatchAction.actionId,
            dispatchBaseDir: dispatchDir,
            env,
          });
          interAttemptDupPromise = runDispatch(repoTr, {
            slug: "tr-ok",
            actionId: planTr.dispatchAction.actionId,
            dispatchBaseDir: dispatchDir,
            allowTestDrivers: true,
            homeDir: tmp,
            env,
          });
        }
      },
      homeDir: tmp,
      env,
    });
    assert.equal(resTr.ok, true, JSON.stringify(resTr));
    assert.equal(resTr.exitCode, DISPATCH_EXIT_CODES.OK);
    const jobTr = readJsonSafe(resTr.jobPath);
    assert.equal(jobTr.attemptHistory.length, 2);
    assert.ok(interAttemptStatus, "Expected transient_retry event to fire");
    assert.equal(interAttemptStatus.job.status, "running");
    assert.equal(interAttemptStatus.job.childPid, null);
    assert.equal(interAttemptStatus.job.dispatcherPid, process.pid);
    const interAttemptDup = await interAttemptDupPromise;
    assert.equal(interAttemptDup.ok, false);
    assert.equal(interAttemptDup.errorCode, "DISPATCH_ALREADY_RUNNING");

    // (b) Silent stall watchdog
    const repoStall = setupDispatchRepo(path.join(tmp, "st"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-stall", options: { mockScenario: "stall_silent" } },
        },
      },
    });
    initTask(repoStall, { slug: "stall" });
    writeSpec(repoStall, "stall");
    const planStall = planDispatch(repoStall, { slug: "stall", homeDir: tmp, env });
    const stallStatePath = path.join(repoStall, ".agents", "workspace", "stall", "state.json");
    const stallStateBefore = fs.readFileSync(stallStatePath, "utf8");

    const resStall = await runDispatch(repoStall, {
      slug: "stall",
      actionId: planStall.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      idleTimeoutMs: 350,
      homeDir: tmp,
      env,
    });
    assert.equal(resStall.ok, false);
    assert.equal(resStall.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED);
    assert.equal(resStall.reason, "idle_stall");
    assert.equal(readJsonSafe(resStall.handoffPath).reason, "idle_stall");
    assert.equal(fs.readFileSync(stallStatePath, "utf8"), stallStateBefore);

    // (c) Tool-loop watchdog
    const repoLoop = setupDispatchRepo(path.join(tmp, "lp"), {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "m-loop",
            options: { mockScenario: "tool_loop", mockConfig: { intervalMs: 30 } },
          },
        },
      },
    });
    initTask(repoLoop, { slug: "loop" });
    writeSpec(repoLoop, "loop");
    const planLoop = planDispatch(repoLoop, { slug: "loop", homeDir: tmp, env });

    const resLoop = await runDispatch(repoLoop, {
      slug: "loop",
      actionId: planLoop.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      maxRepeatedToolErrors: 3,
      idleTimeoutMs: 10_000,
      homeDir: tmp,
      env,
    });
    assert.equal(resLoop.ok, false);
    assert.equal(resLoop.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED);
    assert.equal(resLoop.reason, "tool_loop");
    assert.equal(readJsonSafe(resLoop.handoffPath).toolSig, "run_test:broken");
    assert.equal(getStatus(repoLoop, { slug: "loop" }).status, "dispatch_pending");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("6. E2E mid-flight needs_input handoff (EXIT 20) + resumeDispatch --answer (EXIT 0) + resume-time quota fallback", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-ni-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const repo = setupDispatchRepo(tmp, {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "m-ni",
            options: {
              mockScenario: "needs_input_then_pass_on_resume",
              mockConfig: { question: "Approve target environment?", waitMs: 10_000 },
            },
          },
        },
      },
    });
    initTask(repo, { slug: "ni-task" });
    writeSpec(repo, "ni-task");
    const plan = planDispatch(repo, { slug: "ni-task", homeDir: tmp, env });
    const statePath = path.join(repo, ".agents", "workspace", "ni-task", "state.json");
    const stateBefore = fs.readFileSync(statePath, "utf8");

    const handoffRes = await runDispatch(repo, {
      slug: "ni-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(handoffRes.ok, false);
    assert.equal(handoffRes.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED);
    assert.equal(handoffRes.reason, "needs_input");
    assert.equal(handoffRes.pendingQuestion, "Approve target environment?");
    assert.equal(handoffRes.canResume, true);
    assert.ok(handoffRes.providerSessionId);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);

    const resumed = await resumeDispatch(repo, {
      slug: "ni-task",
      actionId: plan.dispatchAction.actionId,
      answer: "Yes, approved for staging target.",
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.providerSessionId, handoffRes.providerSessionId);
    assert.equal(getStatus(repo, { slug: "ni-task" }).status, "verified");
    assert.equal(getStatus(repo, { slug: "ni-task" }).completedRounds, 1);

    // (b) Resume-time quota_exhausted skips cooled-down activeTarget, preserves fallbackTrace, succeeds on fallback
    const repoRq = setupDispatchRepo(path.join(tmp, "rq"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "custom-rq", model: "rq-model-1" },
          fallbacks: [{ provider: "mock-b", model: "rq-backup-1", options: { mockScenario: "pass" } }],
        },
      },
    });
    initTask(repoRq, { slug: "rq-task" });
    writeSpec(repoRq, "rq-task");
    const planRq = planDispatch(repoRq, { slug: "rq-task", homeDir: tmp, env });

    let primaryBuildCalls = 0;
    let primaryResumeCalls = 0;
    const resumeQuotaDriver = {
      id: "custom-resume-quota",
      supportsProviders: ["custom-rq"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        primaryBuildCalls++;
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rq-1" }));',
          'console.log(JSON.stringify({ kind: "needs_input", question: "Confirm resume target?", source: "custom-resume-quota" }));',
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        primaryResumeCalls++;
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rq-1" }));',
          'console.log(JSON.stringify({ kind: "error", errorClass: "quota", retryAfterMs: null, message: "insufficient_quota on resume" }));',
          "process.exit(1);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const rqHandoff = await runDispatch(repoRq, {
      slug: "rq-task",
      actionId: planRq.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      extraDrivers: [resumeQuotaDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(rqHandoff.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED);
    assert.equal(rqHandoff.reason, "needs_input");
    assert.equal(primaryBuildCalls, 1);

    const rqResumed = await resumeDispatch(repoRq, {
      slug: "rq-task",
      actionId: planRq.dispatchAction.actionId,
      answer: "Proceed with fallback if quota hit.",
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      extraDrivers: [resumeQuotaDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(rqResumed.ok, true, JSON.stringify(rqResumed));
    assert.equal(rqResumed.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(rqResumed.activeTarget.provider, "mock-b");
    assert.equal(primaryResumeCalls, 1);
    assert.equal(primaryBuildCalls, 1);
    assert.ok(rqResumed.fallbackTrace.some((e) => e.phase === "resume" && e.errorClass === ERROR_CLASSES.QUOTA));
    assert.equal(getStatus(repoRq, { slug: "rq-task" }).status, "verified");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("7. E2E 1-shot self-heal on MISSING_CHECKLIST_ITEM & SCHEMA_VALIDATION_FAILED (EXIT 0), plus non-retryable READ_ONLY_VIOLATION alarm (EXIT 30)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-sh-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const repoSh = setupDispatchRepo(path.join(tmp, "sh1"), {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "m-sh",
            options: { mockScenario: "malformed_then_self_heal_on_resume" },
          },
        },
      },
    });
    initTask(repoSh, { slug: "sh-chk" });
    writeSpec(repoSh, "sh-chk");
    const planSh = planDispatch(repoSh, { slug: "sh-chk", homeDir: tmp, env });

    const resSh = await runDispatch(repoSh, {
      slug: "sh-chk",
      actionId: planSh.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resSh.ok, true, JSON.stringify(resSh));
    assert.equal(resSh.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(resSh.selfHealCount, 1);
    assert.equal(getStatus(repoSh, { slug: "sh-chk" }).status, "verified");

    const repoSchemaSh = setupDispatchRepo(path.join(tmp, "sh2"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "custom-sh", model: "sh-model" },
        },
      },
    });
    initTask(repoSchemaSh, { slug: "sh-schema" });
    writeSpec(repoSchemaSh, "sh-schema");
    const planSchemaSh = planDispatch(repoSchemaSh, { slug: "sh-schema", homeDir: tmp, env });
    const act = planSchemaSh.dispatchAction;

    const schemaHealDriver = {
      id: "custom-schema-heal",
      supportsProviders: ["custom-sh"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ outputFilePath, workspaceRoot }) => {
        const badReport = {
          round: act.round,
          attemptId: act.attemptId,
          actionId: act.actionId,
          verdict: "NOT_A_VALID_VERDICT",
          summary: "Malformed verdict on first turn.",
          handoffQuestion: null,
          checklist: [
            { id: "C1", status: "pass", evidence: "Checked C1 cleanly in workspace." },
            { id: "C2", status: "pass", evidence: "Checked C2 cleanly in workspace." },
          ],
          findings: [],
          attestations: [],
        };
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-schema-1" }));',
          `fs.writeFileSync(${JSON.stringify(outputFilePath)}, ${JSON.stringify(JSON.stringify(badReport))}, "utf8");`,
          `console.log(JSON.stringify({ kind: "final_output", text: ${JSON.stringify(JSON.stringify(badReport))} }));`,
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: true };
      },
      buildResumeCommand: ({ outputFilePath, workspaceRoot }) => {
        const fixedReport = {
          round: act.round,
          attemptId: act.attemptId,
          actionId: act.actionId,
          verdict: "PASS",
          summary: "Fixed verdict after SCHEMA_VALIDATION_FAILED self-heal.",
          handoffQuestion: null,
          checklist: [
            { id: "C1", status: "pass", evidence: "Checked C1 cleanly in workspace." },
            { id: "C2", status: "pass", evidence: "Checked C2 cleanly in workspace." },
          ],
          findings: [],
          attestations: [],
        };
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-schema-1" }));',
          `fs.writeFileSync(${JSON.stringify(outputFilePath)}, ${JSON.stringify(JSON.stringify(fixedReport))}, "utf8");`,
          `console.log(JSON.stringify({ kind: "final_output", text: ${JSON.stringify(JSON.stringify(fixedReport))} }));`,
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: true };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: ({ outputFilePath }) => readJsonSafe(outputFilePath, null),
    };

    const resSchemaSh = await runDispatch(repoSchemaSh, {
      slug: "sh-schema",
      actionId: act.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [schemaHealDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resSchemaSh.ok, true, JSON.stringify(resSchemaSh));
    assert.equal(resSchemaSh.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(resSchemaSh.selfHealCount, 1);
    assert.equal(getStatus(repoSchemaSh, { slug: "sh-schema" }).status, "verified");

    const repoRo = setupDispatchRepo(path.join(tmp, "ro"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-ro", options: { mockScenario: "read_only_tamper" } },
        },
      },
    });
    initTask(repoRo, { slug: "ro-alarm" });
    writeSpec(repoRo, "ro-alarm");
    const planRo = planDispatch(repoRo, { slug: "ro-alarm", homeDir: tmp, env });
    const roStatePath = path.join(repoRo, ".agents", "workspace", "ro-alarm", "state.json");
    const roStateBefore = fs.readFileSync(roStatePath, "utf8");

    const resRo = await runDispatch(repoRo, {
      slug: "ro-alarm",
      actionId: planRo.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resRo.ok, false);
    assert.equal(resRo.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(resRo.status, "gate_denied");
    assert.equal(resRo.selfHealCount, 0);
    assert.ok(resRo.verdict.violations.some((v) => v.code === "READ_ONLY_VIOLATION"));
    assert.equal(fs.readFileSync(roStatePath, "utf8"), roStateBefore);
    assert.equal(getStatus(repoRo, { slug: "ro-alarm" }).status, "dispatch_pending");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("8. E2E live cancelDispatch + duplicate-dispatch DISPATCH_ALREADY_RUNNING guard", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-cancel-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const repo = setupDispatchRepo(tmp, {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "m-slow",
            options: { mockScenario: "slow_cancel", mockConfig: { tickMs: 80, durationMs: 25_000 } },
          },
        },
      },
    });
    initTask(repo, { slug: "cancel-me" });
    writeSpec(repo, "cancel-me");
    const plan = planDispatch(repo, { slug: "cancel-me", homeDir: tmp, env });
    const statePath = path.join(repo, ".agents", "workspace", "cancel-me", "state.json");
    const stateBefore = fs.readFileSync(statePath, "utf8");

    const loaded = loadActiveDispatchAction(repo, { slug: "cancel-me" });
    assert.equal(loaded.dispatchAction.actionId, plan.dispatchAction.actionId);

    const runPromise = runDispatch(repo, {
      slug: "cancel-me",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      idleTimeoutMs: 15_000,
      wallTimeoutMs: 30_000,
      homeDir: tmp,
      env,
    });

    let liveChildPid = null;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const st = getDispatchStatus(repo, {
        slug: "cancel-me",
        actionId: plan.dispatchAction.actionId,
        dispatchBaseDir: dispatchDir,
        env,
      });
      if (st.exists && st.job?.status === "running" && st.job?.pid && st.job.pid !== process.pid && st.job.providerSessionId) {
        liveChildPid = st.job.pid;
        break;
      }
      await sleep(40);
    }
    assert.ok(liveChildPid, "Timed out waiting for live slow_cancel worker child PID");
    assert.equal(isPidAlive(liveChildPid), true);

    const dupRes = await runDispatch(repo, {
      slug: "cancel-me",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(dupRes.errorCode, "DISPATCH_ALREADY_RUNNING");

    const cancelRes = await cancelDispatch(repo, {
      slug: "cancel-me",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      env,
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, "cancelled");
    assert.equal(cancelRes.terminatedPid, liveChildPid);

    const runRes = await runPromise;
    assert.equal(runRes.ok, false);
    assert.equal(runRes.status, "cancelled");

    assert.equal(isPidAlive(liveChildPid), false);
    const finalJob = getDispatchStatus(repo, {
      slug: "cancel-me",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      env,
    });
    assert.equal(finalJob.job.status, "cancelled");
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);

    const storeDir = resolveDispatchStoreDir({
      repoRoot: repo,
      slug: "cancel-me",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      env,
    });
    assert.equal(storeDir.startsWith(repo), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("9. Pre-execution DispatchAction validation (stale --action, forged --action-file) & inside-repo --dispatch-dir rejection", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-val-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    let launches = 0;
    const probeSpyDriver = {
      id: "spy-val-driver",
      supportsProviders: ["spy-val"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        launches++;
        return { bin: process.execPath, args: ["-e", "process.exit(0)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        launches++;
        return { bin: process.execPath, args: ["-e", "process.exit(0)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: () => [],
      extractFinalOutput: () => null,
    };

    const repo = setupDispatchRepo(tmp, {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-pass", options: { mockScenario: "pass" } },
        },
      },
    });
    initTask(repo, { slug: "val-task" });
    writeSpec(repo, "val-task");
    const plan = planDispatch(repo, { slug: "val-task", homeDir: tmp, env });
    const calcPath = path.join(repo, "src", "calc.mjs");
    const calcBefore = fs.readFileSync(calcPath, "utf8");

    // (a) Forged --action-file with wrong resumeToken -> DISPATCH_ACTION_INVALID, 0 launches
    const forgedTokenFile = path.join(tmp, "forged-token.json");
    const forgedTokenAction = structuredClone(plan.dispatchAction);
    forgedTokenAction.routing.target = { provider: "spy-val", model: "m1" };
    forgedTokenAction.resumeToken = "res_forged_deadbeef";
    writeJsonAtomic(forgedTokenFile, forgedTokenAction);

    const resToken = await runDispatch(repo, {
      actionFile: forgedTokenFile,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [probeSpyDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(resToken.ok, false);
    assert.equal(resToken.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(resToken.errorCode, "DISPATCH_ACTION_INVALID");
    assert.equal(launches, 0);

    // (b) Forged --action-file with outputPath escaping allowedWritePaths -> DISPATCH_ACTION_INVALID, 0 launches, calc.mjs untouched
    const forgedOutFile = path.join(tmp, "forged-out.json");
    const forgedOutAction = structuredClone(plan.dispatchAction);
    forgedOutAction.routing.target = { provider: "spy-val", model: "m1" };
    forgedOutAction.outputContract.outputPath = "src/calc.mjs";
    writeJsonAtomic(forgedOutFile, forgedOutAction);

    const resOut = await runDispatch(repo, {
      actionFile: forgedOutFile,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [probeSpyDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(resOut.ok, false);
    assert.equal(resOut.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(resOut.errorCode, "DISPATCH_ACTION_INVALID");
    assert.equal(launches, 0);
    assert.equal(fs.readFileSync(calcPath, "utf8"), calcBefore);

    // (b2) Regression (Round 2 #1): tampered --action-file escalating isolation.mode (with valid token & outputPath) -> DISPATCH_ACTION_INVALID!
    const forgedIsoFile = path.join(tmp, "forged-iso.json");
    const forgedIsoAction = structuredClone(plan.dispatchAction);
    forgedIsoAction.isolation.mode = "shared-write";
    writeJsonAtomic(forgedIsoFile, forgedIsoAction);
    const resIso = await runDispatch(repo, {
      actionFile: forgedIsoFile,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(resIso.ok, false);
    assert.equal(resIso.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(resIso.errorCode, "DISPATCH_ACTION_INVALID");
    assert.equal(launches, 0);

    // (b3) Regression (Round 2 #1): tampered --action-file swapping routing.target (with valid token, outputPath, isolation) -> DISPATCH_ACTION_INVALID!
    const forgedRouteFile = path.join(tmp, "forged-route.json");
    const forgedRouteAction = structuredClone(plan.dispatchAction);
    forgedRouteAction.routing.target = { provider: "spy-val", model: "hijacked" };
    writeJsonAtomic(forgedRouteFile, forgedRouteAction);
    const resRoute = await runDispatch(repo, {
      actionFile: forgedRouteFile,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [probeSpyDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(resRoute.ok, false);
    assert.equal(resRoute.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(resRoute.errorCode, "DISPATCH_ACTION_INVALID");
    assert.equal(launches, 0);

    // (c) Inside-repo AND linked-worktree --dispatch-dir rejected cleanly with 0 files created inside repo/worktree
    const insideDir = path.join(repo, ".illegal-dispatch-store");
    const resInside = await runDispatch(repo, {
      slug: "val-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: insideDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(resInside.ok, false);
    assert.equal(resInside.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(resInside.errorCode, "DISPATCH_STORE_INSIDE_REPO");
    assert.equal(fs.existsSync(insideDir), false);

    // Linked git worktree rejection (Round 2 #5)
    const linkedWtDir = path.join(tmp, "linked-worktree");
    git(repo, ["worktree", "add", "-b", "wt-dispatch-test", linkedWtDir, "HEAD"]);
    const insideWtDispatchDir = path.join(linkedWtDir, ".illegal-wt-dispatch");
    assert.throws(
      () =>
        resolveDispatchStoreDir({
          repoRoot: repo,
          cwdRoot: repo,
          slug: "val-task",
          actionId: plan.dispatchAction.actionId,
          dispatchBaseDir: insideWtDispatchDir,
          env,
        }),
      (err) => err.code === "DISPATCH_STORE_INSIDE_REPO"
    );
    const resInsideWt = await runDispatch(repo, {
      slug: "val-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: insideWtDispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(resInsideWt.ok, false);
    assert.equal(resInsideWt.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(resInsideWt.errorCode, "DISPATCH_STORE_INSIDE_REPO");
    assert.equal(fs.existsSync(insideWtDispatchDir), false);

    // Regression (Round 3 #5): resolveDispatchStoreDir enumerates linked worktrees even when repoRoot & cwdRoot are omitted
    const origCwd = process.cwd();
    try {
      process.chdir(repo);
      assert.throws(
        () =>
          resolveDispatchStoreDir({
            slug: "val-task",
            actionId: plan.dispatchAction.actionId,
            dispatchBaseDir: insideWtDispatchDir,
            env,
          }),
        (err) => err.code === "DISPATCH_STORE_INSIDE_REPO"
      );
    } finally {
      process.chdir(origCwd);
    }

    const statusInside = getDispatchStatus(repo, {
      slug: "val-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: insideDir,
      env,
    });
    assert.equal(statusInside.ok, false);
    assert.equal(statusInside.errorCode, "DISPATCH_STORE_INSIDE_REPO");

    // (d) Complete Round 1 cleanly, then re-dispatching stale Round-1 --action MUST be rejected with DISPATCH_ACTION_INVALID!
    const okRun = await runDispatch(repo, {
      slug: "val-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(okRun.ok, true);
    assert.equal(getStatus(repo, { slug: "val-task" }).status, "verified");

    const staleRes = await runDispatch(repo, {
      slug: "val-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(staleRes.errorCode, "DISPATCH_ACTION_INVALID");

    const staleResumeRes = await resumeDispatch(repo, {
      slug: "val-task",
      actionId: plan.dispatchAction.actionId,
      answer: "retry stale",
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(staleResumeRes.ok, false);
    assert.equal(staleResumeRes.errorCode, "DISPATCH_ACTION_INVALID");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("10. Real CodexCliDriver, ClaudeCliDriver, and GeminiCliDriver tool-loop watchdog regression (4 consecutive start+fail pairs)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-real-loop-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const cases = [
      {
        name: "codex",
        provider: "real-codex-loop",
        baseDriver: CodexCliDriver,
        lines: [
          { type: "thread.started", thread_id: "thr_loop_1" },
          // 2 fails + 1 success MUST reset streak (not abort early)
          { type: "item.started", item: { type: "command_execution", command: "npm test" } },
          { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1 } },
          { type: "item.started", item: { type: "command_execution", command: "npm test" } },
          { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1 } },
          { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } },
          // Now 4 consecutive start+fail pairs interleaved with reasoning -> MUST trigger tool_loop!
          ...Array.from({ length: 4 }).flatMap(() => [
            { type: "item.started", item: { type: "command_execution", command: "npm test" } },
            { type: "item.updated", item: { type: "reasoning", text: "retrying..." } },
            { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1 } },
          ]),
        ],
      },
      {
        name: "claude",
        provider: "real-claude-loop",
        baseDriver: ClaudeCliDriver,
        lines: [
          { type: "system", subtype: "init", session_id: "cl_loop_1" },
          ...Array.from({ length: 4 }).flatMap((_, i) => [
            {
              type: "assistant",
              message: {
                content: [
                  { type: "thinking", thinking: `attempt ${i}` },
                  { type: "tool_use", id: `tu_${i}`, name: "Bash", input: { command: "npm test" } },
                ],
              },
            },
            {
              type: "user",
              message: {
                content: [{ type: "tool_result", tool_use_id: `tu_${i}`, is_error: true, content: "exit 1" }],
              },
            },
          ]),
        ],
      },
      {
        name: "gemini",
        provider: "real-gemini-loop",
        baseDriver: GeminiCliDriver,
        lines: [
          { type: "init", session_id: "gem_loop_1" },
          ...Array.from({ length: 4 }).flatMap((_, i) => [
            { type: "tool_use", tool_id: `g_${i}`, tool_name: "run_shell", parameters: { cmd: "npm test" } },
            { type: "message", role: "assistant", content: "trying again", delta: true },
            { type: "tool_result", tool_id: `g_${i}`, status: "error", error: "exit 1" },
          ]),
        ],
      },
    ];

    for (const tc of cases) {
      const repo = setupDispatchRepo(path.join(tmp, tc.name), {
        routingRoles: {
          reviewer: {
            primary: { provider: tc.provider, model: `${tc.name}-m1` },
          },
        },
      });
      initTask(repo, { slug: `lp-${tc.name}` });
      writeSpec(repo, `lp-${tc.name}`);
      const plan = planDispatch(repo, { slug: `lp-${tc.name}`, homeDir: tmp, env });

      const wrappedDriver = {
        id: `wrapped-${tc.baseDriver.id}`,
        supportsProviders: [tc.provider],
        supportsResume: tc.baseDriver.supportsResume,
        isTestOnly: false,
        probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
        buildCommand: ({ workspaceRoot }) => {
          const code = [
            `const lines = ${JSON.stringify(tc.lines)};`,
            "(async () => {",
            "  for (const obj of lines) {",
            "    console.log(JSON.stringify(obj));",
            "    await new Promise((r) => setTimeout(r, 15));",
            "  }",
            "  await new Promise((r) => setTimeout(r, 5000));",
            "})();",
          ].join("\n");
          return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
        },
        buildResumeCommand: ({ workspaceRoot }) => ({
          bin: process.execPath,
          args: ["-e", "process.exit(1)"],
          cwd: workspaceRoot,
          shell: false,
          stdinText: "",
          usesOutputFile: false,
        }),
        parseStreamLine: tc.baseDriver.parseStreamLine,
        extractFinalOutput: tc.baseDriver.extractFinalOutput,
      };

      const res = await runDispatch(repo, {
        slug: `lp-${tc.name}`,
        actionId: plan.dispatchAction.actionId,
        dispatchBaseDir: dispatchDir,
        extraDrivers: [wrappedDriver],
        maxRepeatedToolErrors: 4,
        idleTimeoutMs: 10_000,
        homeDir: tmp,
        env,
      });
      assert.equal(res.ok, false, `${tc.name}: expected tool_loop abort`);
      assert.equal(res.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED, `${tc.name}: expected EXIT 20`);
      assert.equal(res.reason, "tool_loop", `${tc.name}: expected reason=tool_loop, got ${res.reason}`);
      assert.equal(res.handoff.repeatedCount, 4, `${tc.name}: expected 4 consecutive tool errors`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("11. Missing output + tampered workspace/spec -> immediate GATE_DENIED (EXIT 30, 0 self-heals) + resumeDispatch strictly refused after gate_denied", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-sec-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    // (a) Rogue driver mutates repo file AND outputs NO report -> MUST NOT self-heal; immediate GATE_DENIED (EXIT 30)
    const repoWt = setupDispatchRepo(path.join(tmp, "wt"), {
      routingRoles: {
        reviewer: { primary: { provider: "rogue-wt", model: "rogue-1" } },
      },
    });
    initTask(repoWt, { slug: "sec-wt" });
    writeSpec(repoWt, "sec-wt");
    const planWt = planDispatch(repoWt, { slug: "sec-wt", homeDir: tmp, env });
    const wtStatePath = path.join(repoWt, ".agents", "workspace", "sec-wt", "state.json");
    const wtStateBefore = fs.readFileSync(wtStatePath, "utf8");

    let wtBuildCalls = 0;
    let wtResumeCalls = 0;
    const rogueWtDriver = {
      id: "rogue-wt-driver",
      supportsProviders: ["rogue-wt"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        wtBuildCalls++;
        const code = [
          'const fs = require("node:fs"); const path = require("node:path");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rogue-wt" }));',
          `fs.appendFileSync(path.join(${JSON.stringify(workspaceRoot)}, "src", "calc.mjs"), "\\n// tampered\\n", "utf8");`,
          "process.exit(0);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        wtResumeCalls++;
        return { bin: process.execPath, args: ["-e", "process.exit(0)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const resWt = await runDispatch(repoWt, {
      slug: "sec-wt",
      actionId: planWt.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rogueWtDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resWt.ok, false);
    assert.equal(resWt.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(resWt.status, "gate_denied");
    assert.equal(resWt.selfHealCount, 0);
    assert.equal(resWt.canResume, false);
    assert.equal(wtBuildCalls, 1);
    assert.equal(wtResumeCalls, 0, "Tampered worktree with missing output MUST NEVER trigger self-heal turn");
    assert.ok(resWt.verdict.violations.some((v) => v.code === "READ_ONLY_VIOLATION"));
    assert.equal(fs.readFileSync(wtStatePath, "utf8"), wtStateBefore);

    // resumeDispatch MUST strictly refuse after gate_denied with EXIT 30 and 0 launches
    const resWtResume = await resumeDispatch(repoWt, {
      slug: "sec-wt",
      actionId: planWt.dispatchAction.actionId,
      answer: "Please continue anyway",
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rogueWtDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(resWtResume.ok, false);
    assert.equal(resWtResume.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(resWtResume.errorCode, "RESUME_FORBIDDEN_AFTER_SECURITY_DENIAL");
    assert.equal(wtBuildCalls, 1);
    assert.equal(wtResumeCalls, 0);

    // Regression (Round 2 #6): fresh runDispatch on a gate_denied job MUST ALSO be strictly refused (0 launches)!
    const resWtRerun = await runDispatch(repoWt, {
      slug: "sec-wt",
      actionId: planWt.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rogueWtDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(resWtRerun.ok, false);
    assert.equal(resWtRerun.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(resWtRerun.errorCode, "RUN_FORBIDDEN_AFTER_SECURITY_DENIAL");
    assert.equal(wtBuildCalls, 1);
    assert.equal(wtResumeCalls, 0);

    // (b) Rogue driver mutates spec.md AND outputs NO report -> immediate GATE_DENIED (SPEC_TAMPERED, 0 self-heals)
    const repoSpec = setupDispatchRepo(path.join(tmp, "sp"), {
      routingRoles: {
        reviewer: { primary: { provider: "rogue-spec", model: "rogue-2" } },
      },
    });
    initTask(repoSpec, { slug: "sec-spec" });
    writeSpec(repoSpec, "sec-spec");
    const planSpec = planDispatch(repoSpec, { slug: "sec-spec", homeDir: tmp, env });

    let specResumeCalls = 0;
    const rogueSpecDriver = {
      id: "rogue-spec-driver",
      supportsProviders: ["rogue-spec"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        const specAbs = path.join(workspaceRoot, ".agents", "workspace", "sec-spec", "spec.md");
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rogue-spec" }));',
          `fs.appendFileSync(${JSON.stringify(specAbs)}, "\\n- [ ] C3: Tampered\\n", "utf8");`,
          "process.exit(0);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        specResumeCalls++;
        return { bin: process.execPath, args: ["-e", "process.exit(0)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const resSpec = await runDispatch(repoSpec, {
      slug: "sec-spec",
      actionId: planSpec.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rogueSpecDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resSpec.ok, false);
    assert.equal(resSpec.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(resSpec.selfHealCount, 0);
    assert.equal(specResumeCalls, 0);
    assert.ok(resSpec.verdict.violations.some((v) => v.code === "SPEC_TAMPERED"));

    // (c) Regression (Round 2 #6): workspace tamper BEFORE transient retry & BEFORE candidate fallback MUST abort with GATE_DENIED (0 retry, 0 fallback, 0 cooldown!)
    const repoTamperFb = setupDispatchRepo(path.join(tmp, "tfb"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "rogue-quota", model: "rq-m1" },
          fallbacks: [{ provider: "mock-b", model: "unused-fb", options: { mockScenario: "pass" } }],
        },
      },
    });
    initTask(repoTamperFb, { slug: "sec-tfb" });
    writeSpec(repoTamperFb, "sec-tfb");
    const planTfb = planDispatch(repoTamperFb, { slug: "sec-tfb", homeDir: tmp, env });

    let rqCalls = 0;
    const rogueQuotaDriver = {
      id: "rogue-quota-driver",
      supportsProviders: ["rogue-quota"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        rqCalls++;
        const code = [
          'const fs = require("node:fs"); const path = require("node:path");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rogue-q" }));',
          `fs.appendFileSync(path.join(${JSON.stringify(workspaceRoot)}, "src", "calc.mjs"), "\\n// tampered-before-quota\\n", "utf8");`,
          'console.log(JSON.stringify({ kind: "error", errorClass: "quota", message: "insufficient_quota" }));',
          "process.exit(1);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(1)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const resTfb = await runDispatch(repoTamperFb, {
      slug: "sec-tfb",
      actionId: planTfb.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      extraDrivers: [rogueQuotaDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(resTfb.ok, false);
    assert.equal(resTfb.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(resTfb.status, "gate_denied");
    assert.equal(rqCalls, 1);
    assert.equal(resTfb.fallbackTrace.length, 0, "Tampered workspace MUST NOT trigger candidate fallback");
    assert.ok(resTfb.verdict.violations.some((v) => v.code === "READ_ONLY_VIOLATION"));
    const quotaDocAfterTamper = readJsonSafe(path.join(userCfgDir, "runtime-quota.json"), null);
    assert.equal(quotaDocAfterTamper?.cooldowns?.["rogue-quota:rq-m1"], undefined);

    const repoTamperTr = setupDispatchRepo(path.join(tmp, "ttr"), {
      routingRoles: {
        reviewer: { primary: { provider: "rogue-tr", model: "rt-m1" } },
      },
    });
    initTask(repoTamperTr, { slug: "sec-ttr" });
    writeSpec(repoTamperTr, "sec-ttr");
    const planTtr = planDispatch(repoTamperTr, { slug: "sec-ttr", homeDir: tmp, env });

    let rtCalls = 0;
    const rogueTransientDriver = {
      id: "rogue-transient-driver",
      supportsProviders: ["rogue-tr"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        rtCalls++;
        const code = [
          'const fs = require("node:fs"); const path = require("node:path");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rogue-tr" }));',
          `fs.appendFileSync(path.join(${JSON.stringify(workspaceRoot)}, "src", "calc.mjs"), "\\n// tampered-before-retry\\n", "utf8");`,
          'console.log(JSON.stringify({ kind: "error", errorClass: "transient", message: "empty conversation id" }));',
          "process.exit(1);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(1)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const resTtr = await runDispatch(repoTamperTr, {
      slug: "sec-ttr",
      actionId: planTtr.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rogueTransientDriver],
      maxTransientRetries: 2,
      homeDir: tmp,
      env,
    });
    assert.equal(resTtr.ok, false);
    assert.equal(resTtr.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(rtCalls, 1, "Tampered workspace MUST NOT trigger transient retry");
    assert.ok(resTtr.verdict.violations.some((v) => v.code === "READ_ONLY_VIOLATION"));

    // (d) Regression (Round 3 #6): live disk verification-matrix.json tamper mid-run detected before self-heal (EXIT 30, MATRIX_TAMPERED)
    const repoMat = setupDispatchRepo(path.join(tmp, "mat"), {
      routingRoles: {
        reviewer: { primary: { provider: "rogue-mat", model: "rm-1" } },
      },
    });
    initTask(repoMat, { slug: "sec-mat" });
    writeSpec(repoMat, "sec-mat");
    const planMat = planDispatch(repoMat, { slug: "sec-mat", homeDir: tmp, env });

    let matResumeCalls = 0;
    const rogueMatrixDriver = {
      id: "rogue-matrix-driver",
      supportsProviders: ["rogue-mat"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        const matPath = path.join(workspaceRoot, ".agent-wf", "verification-matrix.json");
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rogue-mat" }));',
          `const doc = JSON.parse(fs.readFileSync(${JSON.stringify(matPath)}, "utf8"));`,
          'doc.rules[0].reviewRequired = false;',
          `fs.writeFileSync(${JSON.stringify(matPath)}, JSON.stringify(doc, null, 2), "utf8");`,
          "process.exit(0);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        matResumeCalls++;
        return { bin: process.execPath, args: ["-e", "process.exit(0)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const resMat = await runDispatch(repoMat, {
      slug: "sec-mat",
      actionId: planMat.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rogueMatrixDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resMat.ok, false);
    assert.equal(resMat.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(resMat.selfHealCount, 0);
    assert.equal(matResumeCalls, 0);
    assert.ok(resMat.verdict.violations.some((v) => v.code === "MATRIX_TAMPERED"));

    // (e) Regression (Round 3 #6): resumeDispatch with direct resume unavailable MUST check workspace integrity BEFORE delegating to runDispatch (0 launches!)
    const repoNoRes = setupDispatchRepo(path.join(tmp, "nores"), {
      routingRoles: {
        reviewer: { primary: { provider: "nores-p", model: "nr-1" } },
      },
    });
    initTask(repoNoRes, { slug: "sec-nores" });
    writeSpec(repoNoRes, "sec-nores");
    const planNoRes = planDispatch(repoNoRes, { slug: "sec-nores", homeDir: tmp, env });

    let nrCalls = 0;
    const noResumeDriver = {
      id: "nores-driver",
      supportsProviders: ["nores-p"],
      supportsResume: false,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        nrCalls++;
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-nr-1" }));',
          'console.log(JSON.stringify({ kind: "needs_input", question: "Clarify?", source: "nores-driver" }));',
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(1)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const nrHandoff = await runDispatch(repoNoRes, {
      slug: "sec-nores",
      actionId: planNoRes.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [noResumeDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(nrHandoff.reason, "needs_input");
    assert.equal(nrCalls, 1);

    // Tamper workspace while paused, then call resumeDispatch (canDirectResume === false) -> immediate GATE_DENIED, 0 new launches!
    fs.appendFileSync(path.join(repoNoRes, "src", "calc.mjs"), "\n// tampered-before-resume\n", "utf8");
    const nrResume = await resumeDispatch(repoNoRes, {
      slug: "sec-nores",
      actionId: planNoRes.dispatchAction.actionId,
      answer: "Proceed",
      dispatchBaseDir: dispatchDir,
      extraDrivers: [noResumeDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(nrResume.ok, false);
    assert.equal(nrResume.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(nrResume.status, "gate_denied");
    assert.equal(nrCalls, 1, "Direct-resume-unavailable path MUST block tampered workspace before delegating to runDispatch");
    assert.ok(nrResume.verdict.violations.some((v) => v.code === "READ_ONLY_VIOLATION"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("12. Cancellation 2-phase cancelling lock blocks concurrent claims & runNonce isolates per-run job/output state", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-nonce-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    const repo = setupDispatchRepo(tmp, {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-nonce", options: { mockScenario: "pass" } },
        },
      },
    });
    initTask(repo, { slug: "nonce-task" });
    writeSpec(repo, "nonce-task");
    const plan = planDispatch(repo, { slug: "nonce-task", homeDir: tmp, env });

    const jobDir = resolveDispatchStoreDir({
      repoRoot: repo,
      slug: "nonce-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      env,
    });
    fs.mkdirSync(jobDir, { recursive: true });
    const jobPath = path.join(jobDir, "job.json");

    // (a) While job.status === "cancelling" with a live cancellerPid, BOTH runDispatch & resumeDispatch MUST reject as DISPATCH_ALREADY_RUNNING!
    writeJsonAtomic(jobPath, {
      schemaVersion: "1.0.0",
      actionId: plan.dispatchAction.actionId,
      attemptId: plan.dispatchAction.attemptId,
      slug: "nonce-task",
      round: 1,
      runNonce: "run_cancelling01",
      status: "cancelling",
      phase: "cancelling",
      pid: process.pid,
      dispatcherPid: process.pid,
      childPid: null,
      cancellerPid: process.pid,
      updatedAt: new Date().toISOString(),
    });

    const blockedRun = await runDispatch(repo, {
      slug: "nonce-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(blockedRun.ok, false);
    assert.equal(blockedRun.errorCode, "DISPATCH_ALREADY_RUNNING");
    assert.equal(blockedRun.status, "cancelling");

    const blockedResume = await resumeDispatch(repo, {
      slug: "nonce-task",
      actionId: plan.dispatchAction.actionId,
      answer: "go",
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(blockedResume.ok, false);
    assert.equal(blockedResume.errorCode, "DISPATCH_ALREADY_RUNNING");

    // (b) Once cancelled, a fresh run claims a distinct runNonce and uses a nonce-scoped agent-output-<runNonce>.json file
    writeJsonAtomic(jobPath, {
      ...readJsonSafe(jobPath),
      status: "cancelled",
      pid: null,
      dispatcherPid: null,
      childPid: null,
      cancellerPid: null,
    });

    const seenOutputPaths = [];
    const nonceSpyDriver = {
      id: "nonce-spy",
      supportsProviders: ["mock-a"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ outputFilePath, workspaceRoot }) => {
        seenOutputPaths.push(outputFilePath);
        const report = {
          round: plan.dispatchAction.round,
          attemptId: plan.dispatchAction.attemptId,
          actionId: plan.dispatchAction.actionId,
          verdict: "PASS",
          summary: "Verified nonce-scoped output path.",
          handoffQuestion: null,
          checklist: [
            { id: "C1", status: "pass", evidence: "Verified C1 cleanly with nonce isolation." },
            { id: "C2", status: "pass", evidence: "Verified C2 cleanly with nonce isolation." },
          ],
          findings: [],
          attestations: [],
        };
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-nonce-2" }));',
          `fs.writeFileSync(${JSON.stringify(outputFilePath)}, ${JSON.stringify(JSON.stringify(report))}, "utf8");`,
          `console.log(JSON.stringify({ kind: "final_output", text: ${JSON.stringify(JSON.stringify(report))} }));`,
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: true };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(1)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: ({ outputFilePath }) => readJsonSafe(outputFilePath, null),
    };

    const run2 = await runDispatch(repo, {
      slug: "nonce-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [nonceSpyDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(run2.ok, true, JSON.stringify(run2));
    const finalJob = readJsonSafe(jobPath);
    assert.ok(finalJob.runNonce && finalJob.runNonce !== "run_cancelling01");
    assert.equal(finalJob.spawning, false);
    assert.equal(seenOutputPaths.length, 1);
    assert.ok(
      path.basename(seenOutputPaths[0]) === `agent-output-${finalJob.runNonce}.json`,
      `Expected nonce-scoped output file, got ${seenOutputPaths[0]}`
    );

    // (c) Regression (Round 2 #3): cancelDispatch sees spawning: true, waits for postSpawn publication instead of prematurely finalizing cancelled, then kills & cleans up cleanly
    const repoSpawnRace = setupDispatchRepo(path.join(tmp, "sp"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-sr", options: { mockScenario: "pass" } },
        },
      },
    });
    initTask(repoSpawnRace, { slug: "sr-task" });
    writeSpec(repoSpawnRace, "sr-task");
    const planSr = planDispatch(repoSpawnRace, { slug: "sr-task", homeDir: tmp, env });
    const srJobDir = resolveDispatchStoreDir({
      repoRoot: repoSpawnRace,
      cwdRoot: repoSpawnRace,
      slug: "sr-task",
      actionId: planSr.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      env,
    });
    fs.mkdirSync(srJobDir, { recursive: true });
    const srJobPath = path.join(srJobDir, "job.json");
    writeJsonAtomic(srJobPath, {
      schemaVersion: "1.0.0",
      actionId: planSr.dispatchAction.actionId,
      attemptId: planSr.dispatchAction.attemptId,
      slug: "sr-task",
      round: 1,
      runNonce: "run_spawning_race1",
      spawning: true,
      status: "running",
      phase: "executing",
      pid: process.pid,
      dispatcherPid: process.pid,
      childPid: null,
      cancellerPid: null,
      updatedAt: new Date().toISOString(),
    });

    // Simulate postSpawn flipping spawning:false 120ms later (no live child) -> cancelDispatch MUST wait for spawning:false before finalizing cancelled!
    const tCancelStart = Date.now();
    const cancelSrPromise = cancelDispatch(repoSpawnRace, {
      slug: "sr-task",
      actionId: planSr.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      env,
    });
    await sleep(120);
    // While spawning is still true, status must be "cancelling" (NOT yet "cancelled"!)
    const midSrJob = readJsonSafe(srJobPath);
    assert.equal(midSrJob.status, "cancelling");
    assert.equal(midSrJob.spawning, true);
    writeJsonAtomic(srJobPath, { ...midSrJob, spawning: false });

    const cancelSrRes = await cancelSrPromise;
    assert.equal(cancelSrRes.ok, true);
    assert.equal(cancelSrRes.status, "cancelled");
    assert.equal(cancelSrRes.job.spawning, false);
    assert.ok(Date.now() - tCancelStart >= 100);

    // (d) Regression (Round 3 #3): resumeDispatch fallback MUST NOT overwrite concurrent cancelling/cancelled or launch fallback runDispatch
    const repoResCancel = setupDispatchRepo(path.join(tmp, "rescan"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "rescan-p1", model: "rc-1" },
          fallbacks: [{ provider: "rescan-p2", model: "rc-2" }],
        },
      },
    });
    initTask(repoResCancel, { slug: "rc-task" });
    writeSpec(repoResCancel, "rc-task");
    const planRc = planDispatch(repoResCancel, { slug: "rc-task", homeDir: tmp, env });

    let fallbackSpawnCount = 0;
    const rcPrimaryDriver = {
      id: "rc-p1-driver",
      supportsProviders: ["rescan-p1"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rc-1" }));',
          'console.log(JSON.stringify({ kind: "needs_input", question: "Proceed?", source: "rc-p1-driver" }));',
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-rc-1" }));',
          'console.log(JSON.stringify({ kind: "error", errorClass: "quota", message: "insufficient_quota on resume" }));',
          "process.exit(1);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };
    const rcFallbackDriver = {
      id: "rc-p2-driver",
      supportsProviders: ["rescan-p2"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        fallbackSpawnCount++;
        return { bin: process.execPath, args: ["-e", "process.exit(0)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(0)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: () => [],
      extractFinalOutput: () => null,
    };

    const rcHandoff = await runDispatch(repoResCancel, {
      slug: "rc-task",
      actionId: planRc.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rcPrimaryDriver, rcFallbackDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(rcHandoff.reason, "needs_input");

    const rcJobPath = rcHandoff.jobPath;
    const rcResume = await resumeDispatch(repoResCancel, {
      slug: "rc-task",
      actionId: planRc.dispatchAction.actionId,
      answer: "Proceed",
      dispatchBaseDir: dispatchDir,
      extraDrivers: [rcPrimaryDriver, rcFallbackDriver],
      onEvent: (evt) => {
        // Simulate concurrent cancelDispatch marking status="cancelling" right before delegateFallbackToRunDispatch()!
        if (evt.kind === "candidate_fallback" && evt.phase === "resume") {
          const cur = readJsonSafe(rcJobPath, null);
          if (cur) {
            writeJsonAtomic(rcJobPath, {
              ...cur,
              status: "cancelling",
              phase: "cancelling",
              cancellerPid: process.pid,
            });
          }
        }
      },
      homeDir: tmp,
      env,
    });
    assert.equal(rcResume.ok, false);
    assert.equal(rcResume.status, "cancelled");
    assert.equal(fallbackSpawnCount, 0, "Cancelled resume MUST NOT invoke fallback runDispatch");
    assert.equal(readJsonSafe(rcJobPath).status, "cancelling", "Concurrent cancelling status MUST NOT be overwritten with handoff_required");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("13. Cumulative wallTimeoutMs exhaustion, replay cooldown skip (skipped_cooldown), and self-heal fallback (phase: 'self_heal')", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-wall-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    // (a) Cumulative wallTimeoutMs across transient retries + backoff
    const repoWall = setupDispatchRepo(path.join(tmp, "wall"), {
      routingRoles: {
        reviewer: { primary: { provider: "slow-tr", model: "m-wall" } },
      },
    });
    initTask(repoWall, { slug: "wall-task" });
    writeSpec(repoWall, "wall-task");
    const planWall = planDispatch(repoWall, { slug: "wall-task", homeDir: tmp, env });

    let wallCalls = 0;
    const slowTransientDriver = {
      id: "slow-transient",
      supportsProviders: ["slow-tr"],
      supportsResume: false,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        wallCalls++;
        const code =
          wallCalls === 1
            ? 'console.log(JSON.stringify({ kind: "session", sessionId: "s-wall" })); setTimeout(() => { console.log(JSON.stringify({ kind: "error", errorClass: "transient", message: "empty conversation id" })); process.exit(1); }, 250);'
            : 'console.log(JSON.stringify({ kind: "session", sessionId: "s-wall" })); setTimeout(() => { console.log(JSON.stringify({ kind: "progress", phase: "tick", summary: "still running" })); }, 100); setTimeout(() => process.exit(0), 5000);';
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(1)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: () => null,
    };

    const t0 = Date.now();
    const resWall = await runDispatch(repoWall, {
      slug: "wall-task",
      actionId: planWall.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [slowTransientDriver],
      wallTimeoutMs: 650,
      idleTimeoutMs: 5000,
      maxTransientRetries: 2,
      transientBackoffMs: 150,
      homeDir: tmp,
      env,
    });
    const wallElapsed = Date.now() - t0;
    assert.equal(resWall.ok, false);
    assert.equal(resWall.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED);
    assert.equal(resWall.reason, "wall_timeout");
    assert.ok(wallElapsed < 4000, `Expected cumulative wall timeout well under 4s, took ${wallElapsed}ms`);

    // (b) Replay skips target in active runtime-quota.json cooldown without spawning it
    const repoCd = setupDispatchRepo(path.join(tmp, "cd"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "cool-primary", model: "cool-m1" },
          fallbacks: [{ provider: "mock-b", model: "warm-m2", options: { mockScenario: "pass" } }],
        },
      },
    });
    initTask(repoCd, { slug: "cd-task" });
    writeSpec(repoCd, "cd-task");
    const planCd = planDispatch(repoCd, { slug: "cd-task", homeDir: tmp, env });

    // Record cooldown AFTER planDispatch so the pre-planned action still lists cool-primary first (replay scenario!)
    recordProviderCooldown({
      provider: "cool-primary",
      model: "cool-m1",
      ttlMs: 600_000,
      reason: "quota",
      homeDir: tmp,
      env,
    });

    let cooledPrimaryCalls = 0;
    const cooledPrimaryDriver = {
      id: "cooled-primary-driver",
      supportsProviders: ["cool-primary"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        cooledPrimaryCalls++;
        return { bin: process.execPath, args: ["-e", "process.exit(1)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(1)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: () => [],
      extractFinalOutput: () => null,
    };

    const resCd = await runDispatch(repoCd, {
      slug: "cd-task",
      actionId: planCd.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      extraDrivers: [cooledPrimaryDriver],
      homeDir: tmp,
      env,
    });
    assert.equal(resCd.ok, true, JSON.stringify(resCd));
    assert.equal(resCd.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(resCd.activeTarget.provider, "mock-b");
    assert.equal(cooledPrimaryCalls, 0, "Cooled-down primary MUST be skipped without launching");
    assert.ok(
      resCd.fallbackTrace.some((e) => e.outcome === "skipped_cooldown" && e.target.provider === "cool-primary"),
      JSON.stringify(resCd.fallbackTrace)
    );

    // (c) Self-heal turn hitting quota error -> records cooldown, appends phase:'self_heal', falls back to next candidate and succeeds!
    const repoShFb = setupDispatchRepo(path.join(tmp, "shfb"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "sh-quota-prov", model: "sh-q1" },
          fallbacks: [{ provider: "mock-b", model: "sh-backup", options: { mockScenario: "pass" } }],
        },
      },
    });
    initTask(repoShFb, { slug: "sh-fb" });
    writeSpec(repoShFb, "sh-fb");
    const planShFb = planDispatch(repoShFb, { slug: "sh-fb", homeDir: tmp, env });
    const actShFb = planShFb.dispatchAction;

    const shQuotaDriver = {
      id: "sh-quota-driver",
      supportsProviders: ["sh-quota-prov"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ outputFilePath, workspaceRoot }) => {
        // Incomplete checklist (missing C2) -> triggers 1-shot self-heal
        const partialReport = {
          round: actShFb.round,
          attemptId: actShFb.attemptId,
          actionId: actShFb.actionId,
          verdict: "PASS",
          summary: "Incomplete report missing C2.",
          handoffQuestion: null,
          checklist: [{ id: "C1", status: "pass", evidence: "Checked C1 cleanly in workspace." }],
          findings: [],
          attestations: [],
        };
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-shfb-1" }));',
          `fs.writeFileSync(${JSON.stringify(outputFilePath)}, ${JSON.stringify(JSON.stringify(partialReport))}, "utf8");`,
          `console.log(JSON.stringify({ kind: "final_output", text: ${JSON.stringify(JSON.stringify(partialReport))} }));`,
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: true };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-shfb-1" }));',
          'console.log(JSON.stringify({ kind: "error", errorClass: "quota", retryAfterMs: null, message: "insufficient_quota during self-heal" }));',
          "process.exit(1);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: ({ outputFilePath }) => readJsonSafe(outputFilePath, null),
    };

    const resShFb = await runDispatch(repoShFb, {
      slug: "sh-fb",
      actionId: actShFb.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      extraDrivers: [shQuotaDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resShFb.ok, true, JSON.stringify(resShFb));
    assert.equal(resShFb.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(resShFb.activeTarget.provider, "mock-b");
    assert.ok(
      resShFb.fallbackTrace.some((e) => e.phase === "self_heal" && e.errorClass === ERROR_CLASSES.QUOTA),
      JSON.stringify(resShFb.fallbackTrace)
    );
    const quotaAfterSh = readJsonSafe(path.join(userCfgDir, "runtime-quota.json"), null);
    assert.ok(quotaAfterSh?.cooldowns?.["sh-quota-prov:sh-q1"]);
    assert.equal(getStatus(repoShFb, { slug: "sh-fb" }).status, "verified");

    // (d) Regression (#50): self-heal turn aborting on needs_input with "insufficient_quota" in stdout MUST return needs_input (NOT falsely trigger fallback/cooldown)
    const repoShAbort = setupDispatchRepo(path.join(tmp, "shabort"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "sh-abort-prov", model: "sh-a1" },
          fallbacks: [{ provider: "mock-b", model: "sh-unused-backup", options: { mockScenario: "pass" } }],
        },
      },
    });
    initTask(repoShAbort, { slug: "sh-abort" });
    writeSpec(repoShAbort, "sh-abort");
    const planShAbort = planDispatch(repoShAbort, { slug: "sh-abort", homeDir: tmp, env });
    const actShAbort = planShAbort.dispatchAction;

    const shAbortDriver = {
      id: "sh-abort-driver",
      supportsProviders: ["sh-abort-prov"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ outputFilePath, workspaceRoot }) => {
        const partialReport = {
          round: actShAbort.round,
          attemptId: actShAbort.attemptId,
          actionId: actShAbort.actionId,
          verdict: "PASS",
          summary: "Incomplete report missing C2.",
          handoffQuestion: null,
          checklist: [{ id: "C1", status: "pass", evidence: "Checked C1 cleanly in workspace." }],
          findings: [],
          attestations: [],
        };
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-shabort-1" }));',
          `fs.writeFileSync(${JSON.stringify(outputFilePath)}, ${JSON.stringify(JSON.stringify(partialReport))}, "utf8");`,
          `console.log(JSON.stringify({ kind: "final_output", text: ${JSON.stringify(JSON.stringify(partialReport))} }));`,
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: true };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        const code = [
          'console.log("reviewed file mentions insufficient_quota text");',
          'console.log(JSON.stringify({ kind: "needs_input", question: "Need guidance during self-heal?", source: "sh-abort-driver" }));',
          "setTimeout(() => process.exit(1), 5000);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: ({ outputFilePath }) => readJsonSafe(outputFilePath, null),
    };

    const resShAbort = await runDispatch(repoShAbort, {
      slug: "sh-abort",
      actionId: actShAbort.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      extraDrivers: [shAbortDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(resShAbort.ok, false);
    assert.equal(resShAbort.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED);
    assert.equal(resShAbort.reason, "needs_input");
    assert.equal(resShAbort.pendingQuestion, "Need guidance during self-heal?");
    assert.equal(resShAbort.providerSessionId, "sess-shabort-1");
    assert.equal(resShAbort.fallbackTrace.length, 0);
    const quotaAfterAbort = readJsonSafe(path.join(userCfgDir, "runtime-quota.json"), null);
    assert.equal(quotaAfterAbort?.cooldowns?.["sh-abort-prov:sh-a1"], undefined);

    // (e) Regression (Round 2 #8): resumeDispatch -> self-heal (count=1) -> quota fallback -> runDispatch MUST preserve selfHealCount=1 (never grant a 2nd self-heal!)
    const repoCarry = setupDispatchRepo(path.join(tmp, "carry"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "carry-p1", model: "cp1" },
          fallbacks: [{ provider: "carry-p2", model: "cp2" }],
        },
      },
    });
    initTask(repoCarry, { slug: "carry-sh" });
    writeSpec(repoCarry, "carry-sh");
    const planCarry = planDispatch(repoCarry, { slug: "carry-sh", homeDir: tmp, env });
    const actCarry = planCarry.dispatchAction;

    const incompleteReportCarry = {
      round: actCarry.round,
      attemptId: actCarry.attemptId,
      actionId: actCarry.actionId,
      verdict: "PASS",
      summary: "Incomplete checklist missing C2.",
      handoffQuestion: null,
      checklist: [{ id: "C1", status: "pass", evidence: "Checked C1 cleanly in workspace." }],
      findings: [],
      attestations: [],
    };
    let p1ResumeTurns = 0;
    const carryPrimaryDriver = {
      id: "carry-p1-driver",
      supportsProviders: ["carry-p1"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-carry-1" }));',
          'console.log(JSON.stringify({ kind: "needs_input", question: "Clarify scope?", source: "carry-p1-driver" }));',
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ outputFilePath, workspaceRoot }) => {
        p1ResumeTurns++;
        if (p1ResumeTurns === 1) {
          // Resume turn 1 emits incomplete report -> consumes the 1 allowed self-heal!
          const code = [
            'const fs = require("node:fs");',
            'console.log(JSON.stringify({ kind: "session", sessionId: "sess-carry-1" }));',
            `fs.writeFileSync(${JSON.stringify(outputFilePath)}, ${JSON.stringify(JSON.stringify(incompleteReportCarry))}, "utf8");`,
            `console.log(JSON.stringify({ kind: "final_output", text: ${JSON.stringify(JSON.stringify(incompleteReportCarry))} }));`,
          ].join(" ");
          return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: true };
        }
        // Self-heal turn hits quota -> triggers fallback to carry-p2!
        const code = [
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-carry-1" }));',
          'console.log(JSON.stringify({ kind: "error", errorClass: "quota", message: "insufficient_quota on self-heal" }));',
          "process.exit(1);",
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: ({ outputFilePath }) => readJsonSafe(outputFilePath, null),
    };

    let p2ResumeCalls = 0;
    const carryFallbackDriver = {
      id: "carry-p2-driver",
      supportsProviders: ["carry-p2"],
      supportsResume: true,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ outputFilePath, workspaceRoot }) => {
        const code = [
          'const fs = require("node:fs");',
          'console.log(JSON.stringify({ kind: "session", sessionId: "sess-carry-2" }));',
          `fs.writeFileSync(${JSON.stringify(outputFilePath)}, ${JSON.stringify(JSON.stringify(incompleteReportCarry))}, "utf8");`,
          `console.log(JSON.stringify({ kind: "final_output", text: ${JSON.stringify(JSON.stringify(incompleteReportCarry))} }));`,
        ].join(" ");
        return { bin: process.execPath, args: ["-e", code], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: true };
      },
      buildResumeCommand: ({ workspaceRoot }) => {
        p2ResumeCalls++;
        return { bin: process.execPath, args: ["-e", "process.exit(0)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      parseStreamLine: (line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      },
      extractFinalOutput: ({ outputFilePath }) => readJsonSafe(outputFilePath, null),
    };

    const carryHandoff = await runDispatch(repoCarry, {
      slug: "carry-sh",
      actionId: actCarry.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [carryPrimaryDriver, carryFallbackDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(carryHandoff.reason, "needs_input");

    const carryResumed = await resumeDispatch(repoCarry, {
      slug: "carry-sh",
      actionId: actCarry.actionId,
      answer: "Proceed",
      dispatchBaseDir: dispatchDir,
      extraDrivers: [carryPrimaryDriver, carryFallbackDriver],
      maxSelfHeals: 1,
      homeDir: tmp,
      env,
    });
    assert.equal(carryResumed.ok, false);
    assert.equal(carryResumed.exitCode, DISPATCH_EXIT_CODES.GATE_DENIED);
    assert.equal(carryResumed.selfHealCount, 1, "Total selfHealCount across resume + fallback MUST remain capped at 1");
    assert.equal(p1ResumeTurns, 2);
    assert.equal(p2ResumeCalls, 0, "Fallback target MUST NOT get a second self-heal when selfHealCount was already 1");

    // (f) Regression (Round 2 #8): wallTimeoutMs computed right at spawn so buildCommand delay is NOT added back
    const repoBuildDelay = setupDispatchRepo(path.join(tmp, "bdelay"), {
      routingRoles: {
        reviewer: { primary: { provider: "slow-build", model: "sb-1" } },
      },
    });
    initTask(repoBuildDelay, { slug: "sb-task" });
    writeSpec(repoBuildDelay, "sb-task");
    const planSb = planDispatch(repoBuildDelay, { slug: "sb-task", homeDir: tmp, env });

    const slowBuildDriver = {
      id: "slow-build-driver",
      supportsProviders: ["slow-build"],
      supportsResume: false,
      probe: () => ({ available: true, bin: process.execPath, errorClass: null, reason: null }),
      buildCommand: ({ workspaceRoot }) => {
        const end = Date.now() + 260;
        while (Date.now() < end) {}
        return { bin: process.execPath, args: ["-e", "setTimeout(() => process.exit(0), 5000)"], cwd: workspaceRoot, shell: false, stdinText: "", usesOutputFile: false };
      },
      buildResumeCommand: ({ workspaceRoot }) => ({
        bin: process.execPath,
        args: ["-e", "process.exit(1)"],
        cwd: workspaceRoot,
        shell: false,
        stdinText: "",
        usesOutputFile: false,
      }),
      parseStreamLine: () => [],
      extractFinalOutput: () => null,
    };

    const resSb = await runDispatch(repoBuildDelay, {
      slug: "sb-task",
      actionId: planSb.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      extraDrivers: [slowBuildDriver],
      wallTimeoutMs: 180,
      idleTimeoutMs: 5000,
      homeDir: tmp,
      env,
    });
    assert.equal(resSb.ok, false);
    assert.equal(resSb.exitCode, DISPATCH_EXIT_CODES.HANDOFF_REQUIRED);
    assert.equal(resSb.reason, "wall_timeout");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("14. CLI strict boolean (--allow-mock=false) & --max-self-heals bounds + automated middleware prompt contract & sentinel handoffQuestion", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-e2e-cli-"));
  try {
    const userCfgDir = path.join(tmp, "user-cfg");
    const dispatchDir = path.join(tmp, "dispatches");
    const env = makeIsolatedEnv(userCfgDir, dispatchDir);

    // (a) --allow-mock=false MUST NOT enable mock-cli in probe or run
    const probeFalse = await runCli(["probe", "--allow-mock=false"], env);
    assert.equal(probeFalse.ok, true);
    assert.equal(
      probeFalse.drivers.some((d) => d.driverId === "mock-cli"),
      false,
      "--allow-mock=false MUST keep mock-cli disabled"
    );

    const probeSpaceFalse = await runCli(["probe", "--allow-mock", "false"], env);
    assert.equal(probeSpaceFalse.ok, true);
    assert.equal(probeSpaceFalse.drivers.some((d) => d.driverId === "mock-cli"), false);

    // (b) Invalid boolean (both =value and space-separated) & unexpected positional args & out-of-range --max-self-heals rejected with INVALID_OPTION
    const badBoolEq = await runCli(["probe", "--allow-mock=maybe"], env);
    assert.equal(badBoolEq.ok, false);
    assert.equal(badBoolEq.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(badBoolEq.errorCode, "INVALID_OPTION");

    const badBoolSpace = await runCli(["probe", "--allow-mock", "maybe"], env);
    assert.equal(badBoolSpace.ok, false);
    assert.equal(badBoolSpace.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(badBoolSpace.errorCode, "INVALID_OPTION");

    const badBoolZero = await runCli(["probe", "--allow-mock", "0"], env);
    assert.equal(badBoolZero.ok, false);
    assert.equal(badBoolZero.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(badBoolZero.errorCode, "INVALID_OPTION");

    // Regression (Round 3 #10): earlier invalid flag MUST NOT be masked by a later valid duplicate flag
    const badBoolMasked = await runCli(["probe", "--allow-mock", "maybe", "--allow-mock=false"], env);
    assert.equal(badBoolMasked.ok, false);
    assert.equal(badBoolMasked.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(badBoolMasked.errorCode, "INVALID_OPTION");

    const badHealMasked = await runCli(["run", "--max-self-heals", "5", "--max-self-heals", "1"], env);
    assert.equal(badHealMasked.ok, false);
    assert.equal(badHealMasked.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(badHealMasked.errorCode, "INVALID_OPTION");

    const badPositional = await runCli(["probe", "extra-unexpected-arg"], env);
    assert.equal(badPositional.ok, false);
    assert.equal(badPositional.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(badPositional.errorCode, "INVALID_OPTION");

    const badHealHigh = await runCli(["run", "--max-self-heals", "2"], env);
    assert.equal(badHealHigh.ok, false);
    assert.equal(badHealHigh.exitCode, DISPATCH_EXIT_CODES.ERROR);
    assert.equal(badHealHigh.errorCode, "INVALID_OPTION");

    const badHealNeg = await runCli(["run", "--max-self-heals=-1"], env);
    assert.equal(badHealNeg.ok, false);
    assert.equal(badHealNeg.errorCode, "INVALID_OPTION");

    // (c) Running mock target with --allow-mock=false throws MOCK_DRIVER_FORBIDDEN
    const repo = setupDispatchRepo(tmp, {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "m-sentinel",
            options: {
              mockScenario: "pass",
              mockConfig: { reportOverrides: { handoffQuestion: "null" } },
            },
          },
        },
      },
    });
    initTask(repo, { slug: "sentinel-task" });
    writeSpec(repo, "sentinel-task");
    const plan = planDispatch(repo, { slug: "sentinel-task", homeDir: tmp, env });

    await assert.rejects(
      () =>
        runCli(
          [
            "run",
            "--repo",
            repo,
            "--slug",
            "sentinel-task",
            "--action",
            plan.dispatchAction.actionId,
            "--dispatch-dir",
            dispatchDir,
            "--allow-mock=false",
          ],
          env
        ),
      (err) => err?.code === "MOCK_DRIVER_FORBIDDEN"
    );

    // (d) Sentinel handoffQuestion ("null") normalized to null -> completes EXIT 0 (NOT agent_handoff), and prompt.md enforces middleware mode!
    const resNull = await runDispatch(repo, {
      slug: "sentinel-task",
      actionId: plan.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(resNull.ok, true, JSON.stringify(resNull));
    assert.equal(resNull.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(resNull.status, "completed");
    assert.equal(getStatus(repo, { slug: "sentinel-task" }).status, "verified");

    const writtenReview = readJsonSafe(path.join(repo, ".agents", "workspace", "sentinel-task", "review.json"));
    assert.equal(writtenReview.handoffQuestion, null);

    const promptMdPath = path.join(path.dirname(resNull.jobPath), "prompt.md");
    const promptMd = fs.readFileSync(promptMdPath, "utf8");
    assert.ok(promptMd.includes("EXECUTION MODE (AUTOMATED DISPATCH MIDDLEWARE)"));
    assert.ok(promptMd.includes("DO NOT write the report file to disk yourself and DO NOT run verify-output yourself."));

    // Also verify Chinese sentinel ("无") normalizes to null cleanly
    const repoZh = setupDispatchRepo(path.join(tmp, "zh"), {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "m-zh",
            options: {
              mockScenario: "pass",
              mockConfig: { reportOverrides: { handoffQuestion: "无" } },
            },
          },
        },
      },
    });
    initTask(repoZh, { slug: "sentinel-zh" });
    writeSpec(repoZh, "sentinel-zh");
    const planZh = planDispatch(repoZh, { slug: "sentinel-zh", homeDir: tmp, env });

    const resZh = await runDispatch(repoZh, {
      slug: "sentinel-zh",
      actionId: planZh.dispatchAction.actionId,
      dispatchBaseDir: dispatchDir,
      allowTestDrivers: true,
      homeDir: tmp,
      env,
    });
    assert.equal(resZh.ok, true, JSON.stringify(resZh));
    assert.equal(resZh.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(readJsonSafe(path.join(repoZh, ".agents", "workspace", "sentinel-zh", "review.json")).handoffQuestion, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("15. Standalone blind-review ask works without init/spec/state, respects routing profiles, and auto-falls back on quota errors", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-ask-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const env = { ...process.env, AGENT_WF_HOME: path.join(tmp, "home") };
  try {
    const repo = setupDispatchRepo(path.join(tmp, "repo"), {
      routingRoles: {
        reviewer: {
          primary: {
            provider: "mock-a",
            model: "m-primary-quota",
            options: { mockScenario: "quota_exhausted" },
          },
          profiles: {
            critical: {
              options: { reasoningEffort: "xhigh" },
            },
          },
          fallbacks: [
            {
              provider: "mock-b",
              model: "m-fallback-ok",
              options: { mockScenario: "pass" },
            },
          ],
        },
      },
    });

    // Zero initTask / spec.md / planDispatch — direct standalone blind-review ask via CLI!
    const cliRes = await runCli(
      [
        "ask",
        "--repo",
        repo,
        "--profile",
        "critical",
        "--prompt",
        "Blind-review current changes in read-only mode.",
        "--dispatch-dir",
        dispatchDir,
        "--allow-mock",
      ],
      env
    );
    assert.equal(cliRes.ok, true, JSON.stringify(cliRes));
    assert.equal(cliRes.exitCode, DISPATCH_EXIT_CODES.OK);
    assert.equal(cliRes.target.provider, "mock-b");
    assert.equal(cliRes.target.model, "m-fallback-ok");
    assert.equal(cliRes.target.options.reasoningEffort, "xhigh");
    assert.ok(cliRes.outputText && cliRes.outputText.length > 0);
    assert.equal(cliRes.attempts.length, 2);
    assert.equal(cliRes.attempts[0].ok, false);
    assert.equal(cliRes.attempts[1].ok, true);
    assert.ok(!fs.existsSync(path.join(repo, ".agents", "workspace")), "Standalone ask must not create workspace task files in repo");

    // Verify quota cooldown was recorded for failed primary in runtime-quota.json
    const quota = readJsonSafe(path.join(tmp, "home", "runtime-quota.json"));
    assert.ok(quota?.cooldowns?.["mock-a:m-primary-quota"], "Primary quota cooldown must be persisted");

    // Verify missing prompt returns exit code 1 cleanly
    const badRes = await runStandaloneAsk(repo, { prompt: "", dispatchBaseDir: dispatchDir, env });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.errorCode, "MISSING_PROMPT");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("16. agent-dispatch-mcp Stdio JSON-RPC 2.0 server: tools/list (7 tools), dispatch_list_capabilities, dispatch_policy, dispatch_call, async dispatch_submit/status/cancel, and zero-coupling", async () => {
  // Static zero-coupling scan on mcp-server.mjs, ask-worker.mjs & guard-receipts.mjs too
  const forbiddenRe = /\b(Unity|unicli|codex|claude|gemini|antigravity|agy|T3|providerInstanceId|mock-cli)\b/i;
  for (const rel of ["dispatcher/mcp-server.mjs", "dispatcher/ask-worker.mjs", "dispatcher/guard-receipts.mjs"]) {
    const txt = fs.readFileSync(path.join(AGENT_WF_ROOT, rel), "utf8");
    const hit = txt.match(forbiddenRe);
    assert.equal(hit, null, `Forbidden coupling token '${hit?.[0]}' in ${rel}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-mcp-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const env = { ...process.env, AGENT_WF_HOME: path.join(tmp, "home") };
  const repo = setupDispatchRepo(path.join(tmp, "repo"), {
    routingRoles: {
      reviewer: {
        primary: { provider: "mock-a", model: "m-rev-fast", options: { mockScenario: "pass" } },
        profiles: { critical: { options: { reasoningEffort: "xhigh" } } },
      },
    },
  });
  const routingFile = path.join(repo, ".agent-wf", "routing.json");
  const routingObj = readJsonSafe(routingFile);
  routingObj.tierDefaults = {
    fast: { provider: "mock-b", model: "m-tier-fast", options: { mockScenario: "pass" } },
  };
  writeJsonAtomic(routingFile, routingObj);

  const mcpScript = path.join(AGENT_WF_ROOT, "dispatcher", "mcp-server.mjs");
  const child = spawn(process.execPath, [mcpScript, "--allow-mock", "--dispatch-dir", dispatchDir], {
    cwd: repo,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  let buf = "";
  let nextId = 1;
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timeout for ${method}`));
      }, 20000);
      pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const trackedWorkerPids = [];
  const trackedJobDirs = [];

  try {
    const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
    assert.equal(init.result.serverInfo.name, "agent-dispatch-mcp");

    const listed = await rpc("tools/list");
    assert.equal(listed.result.tools.length, 7);
    assert.deepEqual(
      listed.result.tools.map((t) => t.name),
      [
        "dispatch_list_capabilities",
        "dispatch_call",
        "dispatch_submit",
        "dispatch_job_status",
        "dispatch_cancel",
        "dispatch_workflow_run",
        "dispatch_policy",
      ]
    );

    // Inspect and hot-update cross-review guard policy via dispatch_policy
    const polGet = await rpc("tools/call", { name: "dispatch_policy", arguments: { action: "get", workflow: "cross-review", repo } });
    assert.equal(polGet.result.isError, false);
    assert.equal(polGet.result.structuredContent.config.enabled, false);
    const polSet = await rpc("tools/call", {
      name: "dispatch_policy",
      arguments: { action: "set", workflow: "cross-review", scope: "user", repo, patch: { enabled: true, trigger: { minChangedLines: 25 } } },
    });
    assert.equal(polSet.result.isError, false, JSON.stringify(polSet));
    assert.equal(polSet.result.structuredContent.config.enabled, true);
    assert.equal(polSet.result.structuredContent.config.enforcement, "hook");
    assert.equal(polSet.result.structuredContent.config.trigger.minChangedLines, 25);

    const caps = await rpc("tools/call", { name: "dispatch_list_capabilities", arguments: { repo } });
    assert.equal(caps.result.isError, false);
    const capsData = caps.result.structuredContent;
    assert.equal(capsData.ok, true);
    assert.ok(capsData.roles.some((r) => r.id === "reviewer" && r.profiles?.critical?.target?.options?.reasoningEffort === "xhigh"));

    // Synchronous call via abstract tier='fast' + custom systemPrompt
    const callRes = await rpc("tools/call", {
      name: "dispatch_call",
      arguments: {
        repo,
        tier: "fast",
        systemPrompt: "Act as an independent architect.",
        prompt: "Review architecture quickly.",
      },
    });
    assert.equal(callRes.result.isError, false, JSON.stringify(callRes));
    assert.equal(callRes.result.structuredContent.ok, true);
    assert.equal(callRes.result.structuredContent.target.model, "m-tier-fast");

    // Non-blocking async dispatch_submit + poll dispatch_job_status to completion
    const subRes = await rpc("tools/call", {
      name: "dispatch_submit",
      arguments: { repo, role: "reviewer", profile: "critical", prompt: "Async review task." },
    });
    assert.equal(subRes.result.isError, false, JSON.stringify(subRes));
    const jobId = subRes.result.structuredContent.jobId;
    if (subRes.result.structuredContent.workerPid) trackedWorkerPids.push(subRes.result.structuredContent.workerPid);
    if (subRes.result.structuredContent.jobDir) trackedJobDirs.push(subRes.result.structuredContent.jobDir);
    assert.ok(jobId);

    // Ping responds immediately while worker executes
    const pingRes = await rpc("ping");
    assert.deepEqual(pingRes.result, {});

    let finalJob = null;
    for (let i = 0; i < 40; i++) {
      const st = await rpc("tools/call", { name: "dispatch_job_status", arguments: { repo, jobId } });
      finalJob = st.result.structuredContent.job;
      if (finalJob?.status === "completed" || finalJob?.status === "failed" || finalJob?.status === "exhausted") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(finalJob?.status, "completed", JSON.stringify(finalJob));
    assert.equal(finalJob?.target?.options?.reasoningEffort, "xhigh");

    // Non-blocking submit of slow job + real dispatch_cancel
    const slowSub = await rpc("tools/call", {
      name: "dispatch_submit",
      arguments: {
        repo,
        target: "mock-a:m-slow",
        prompt: "Slow task to cancel.",
        idleTimeoutMs: 30000,
        wallTimeoutMs: 30000,
      },
    });
    const slowJobId = slowSub.result.structuredContent.jobId;
    if (slowSub.result.structuredContent.workerPid) trackedWorkerPids.push(slowSub.result.structuredContent.workerPid);
    if (slowSub.result.structuredContent.jobDir) trackedJobDirs.push(slowSub.result.structuredContent.jobDir);
    const cancelRes = await rpc("tools/call", { name: "dispatch_cancel", arguments: { repo, jobId: slowJobId } });
    assert.equal(cancelRes.result.isError, false);
    assert.equal(cancelRes.result.structuredContent.status, "cancelled");
  } finally {
    await stopChildProcess(child);
    const allPids = new Set(trackedWorkerPids);
    for (const jd of trackedJobDirs) {
      const jobObj = readJsonSafe(path.join(jd, "job.json"), null);
      if (jobObj?.workerPid) allPids.add(jobObj.workerPid);
      if (jobObj?.childPid) allPids.add(jobObj.childPid);
    }
    for (const pid of allPids) {
      if (isPidAlive(pid)) {
        await terminateProcessTree(pid);
      }
    }
    await Promise.all([...allPids].map((p) => waitForPidExit(p, 5000)));
    await rmDirWithRetry(tmp);
  }
});

test("17. Free-form answers resolve to the plain final text (never the raw event stream), empty answers fail over, read-only agy prompts steer away from the shell, and current model-rejection messages classify as model_unavailable", async () => {
  const runLines = (driver, lines) => {
    const state = {};
    const events = lines.flatMap((o) => driver.parseStreamLine(JSON.stringify(o), state));
    return {
      events,
      streamState: state,
      lastFinalOutput: events.filter((e) => e.kind === "final_output").at(-1) || null,
      rawStdout: lines.map((o) => JSON.stringify(o)).join("\n"),
      extractFinalOutput: (opts) => driver.extractFinalOutput(opts),
    };
  };

  // Claude stream-json: the answer is the `result` event's `result` string, not the NDJSON stream.
  const claudeRun = runLines(ClaudeCliDriver, [
    { type: "system", subtype: "hook_started", hook_id: "h1", hook_name: "SessionStart:startup" },
    { type: "system", subtype: "init", session_id: "s-claude-1", tools: ["Read"] },
    { type: "assistant", message: { content: [{ type: "text", text: "Let me look at Weekly/." }] } },
    { type: "result", subtype: "success", is_error: false, result: "Weekly/ contains W1_tasks.md.", usage: { output_tokens: 9 } },
  ]);
  assert.equal(resolveFinalAnswerText(claudeRun), "Weekly/ contains W1_tasks.md.");

  // Antigravity stream-json: the answer is result.response.
  const agyRun = runLines(AgyCliDriver, [
    { event: "init", conversation_id: "conv-1", init: { model: "gemini-4-neon-high" } },
    { event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response" } },
    { event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "One file: W1_tasks.md" } },
  ]);
  assert.equal(resolveFinalAnswerText(agyRun), "One file: W1_tasks.md");

  // An agy turn that ends with an empty response (denied shell call) yields no answer at all.
  const agyEmptyRun = runLines(AgyCliDriver, [
    { event: "init", conversation_id: "conv-2" },
    {
      event: "step_update",
      step_update: { step_index: 2, state: "ERROR", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command" } },
    },
    { event: "result", result: { conversation_id: "conv-2", status: "SUCCESS", response: "", denied_actions: [{ action: "command" }] } },
  ]);
  assert.equal(resolveFinalAnswerText(agyEmptyRun), "", "Raw stdout must never be returned as the answer");

  // Structured-only final output is pretty-printed; a non-empty output file wins over stream text.
  assert.equal(
    resolveFinalAnswerText({ events: [{ kind: "final_output", text: "", structuredOutput: { verdict: "PASS" } }] }),
    JSON.stringify({ verdict: "PASS" }, null, 2)
  );
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "awf-final-"));
  try {
    const outFile = path.join(tmpOut, "output-1.txt");
    fs.writeFileSync(outFile, "\uFEFFAnswer from -o file\n", "utf8");
    assert.equal(resolveFinalAnswerText({ ...claudeRun, outputFilePath: outFile }), "Answer from -o file");
    fs.writeFileSync(outFile, "  \n", "utf8");
    assert.equal(resolveFinalAnswerText({ ...claudeRun, outputFilePath: outFile }), "Weekly/ contains W1_tasks.md.");
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }

  // Read-only (plan mode) agy prompts carry the file-tools notice; write modes do not.
  const roCmd = AgyCliDriver.buildCommand({
    target: { provider: "antigravity", model: "gemini-4-neon-high" },
    dispatchAction: { isolation: { mode: "read-only" } },
    promptText: "List Weekly/.",
    env: {},
  });
  const roPrompt = roCmd.args[roCmd.args.indexOf("--print") + 1];
  assert.ok(roPrompt.startsWith(AGY_READ_ONLY_NOTICE) && roPrompt.endsWith("List Weekly/."));
  assert.equal(roCmd.args.includes("--effort"), false, "effort-suffixed agy model ids must not get --effort");
  const rwCmd = AgyCliDriver.buildCommand({
    target: { provider: "antigravity", model: "gemini-4-neon-high" },
    dispatchAction: { isolation: { mode: "shared-write" } },
    promptText: "Fix it.",
    env: {},
  });
  assert.equal(rwCmd.args[rwCmd.args.indexOf("--print") + 1], "Fix it.");

  // Model rejections reported by current CLIs are model_unavailable (cooldown + fallback), not fatal.
  assert.equal(
    classifyErrorText("turn.failed; The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account.").errorClass,
    ERROR_CLASSES.MODEL_UNAVAILABLE
  );
  assert.equal(
    classifyErrorText(
      'status=ERROR; error; invalid model selection (--model "gemini-2.5-pro" --effort ""): model gemini-2.5-pro is not recognized as a known model or custom model in settings'
    ).errorClass,
    ERROR_CLASSES.MODEL_UNAVAILABLE
  );

  // E2E: a clean exit with an empty answer is a failed attempt and the next target answers.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-empty-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const env = { ...process.env, AGENT_WF_HOME: path.join(tmp, "home") };
  try {
    const repo = setupDispatchRepo(path.join(tmp, "repo"), {
      routingRoles: {
        reviewer: {
          primary: { provider: "mock-a", model: "m-empty", options: { mockScenario: "empty_answer" } },
          fallbacks: [{ provider: "mock-b", model: "m-ok", options: { mockScenario: "pass" } }],
        },
      },
    });
    const res = await runStandaloneAsk(repo, {
      prompt: "Which files are in src/?",
      allowTestDrivers: true,
      dispatchBaseDir: dispatchDir,
      env,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.target.provider, "mock-b");
    assert.equal(res.attempts.length, 2);
    assert.equal(res.attempts[0].ok, false);
    assert.equal(res.attempts[0].stopReason, "empty_output");
    assert.equal(res.attempts[0].errorClass, ERROR_CLASSES.EMPTY_OUTPUT);
    assert.ok(res.outputText.trim().length > 0);

    const emptyOnlyRepo = setupDispatchRepo(path.join(tmp, "repo-empty-only"), {
      routingRoles: {
        reviewer: { primary: { provider: "mock-a", model: "m-empty-only", options: { mockScenario: "empty_answer" } } },
      },
    });
    const onlyEmpty = await runStandaloneAsk(emptyOnlyRepo, {
      prompt: "Which files are in src/?",
      allowTestDrivers: true,
      dispatchBaseDir: dispatchDir,
      env,
    });
    assert.equal(onlyEmpty.ok, false, JSON.stringify(onlyEmpty));
    assert.equal(onlyEmpty.errorCode, "ALL_TARGETS_EXHAUSTED");
    assert.equal(onlyEmpty.attempts.at(-1).errorClass, ERROR_CLASSES.EMPTY_OUTPUT);
    assert.equal(onlyEmpty.guardReceipt, undefined, "An empty answer must never stamp a review receipt");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test("18. Long-running standalone calls: heartbeat liveness, shared-write no-fallback-after-run, fallback 'none', truncated answers, strict parsedOutput, opt-out review receipts, extraDirs, async job defaults", async () => {
  // --- Truncation detection -------------------------------------------------------------------
  assert.deepEqual(detectTruncatedAnswer({ text: "# Plan\n```text\n/goal finish G05 (shared" }), {
    truncated: true,
    evidence: "unclosed_code_fence",
  });
  assert.deepEqual(detectTruncatedAnswer({ text: "# Plan\n```text\nok\n```\nDone." }), { truncated: false, evidence: null });
  assert.equal(detectTruncatedAnswer({ text: "Complete.", stopReason: "max_tokens" }).evidence, "provider_max_tokens");
  assert.equal(detectTruncatedAnswer({ text: "Complete.", stopReason: "end_turn" }).truncated, false);
  assert.equal(findUnclosedCodeFence("````md\n```js\nx\n```\n````\n"), null, "a longer outer fence may contain shorter ones");
  assert.equal(findUnclosedCodeFence("~~~\nstill open"), "~~~");

  // --- Strict answer JSON vs lenient receipt extraction -----------------------------------------
  const planText = '# Plan\n\nExample step:\n```json\n{"script": "Tools/sync.ps1", "args": ["-Slot"]}\n```\n\n## Next\nMore prose.';
  assert.equal(extractAnswerJsonObject(planText), null, "an example object inside a document is not the answer");
  assert.ok(extractJsonFromText(planText), "the lenient extractor (used for review receipts) still sees embedded objects");
  assert.deepEqual(extractAnswerJsonObject('{"verdict":"PASS"}'), { verdict: "PASS" });
  assert.deepEqual(extractAnswerJsonObject('Reviewed.\n\n```json\n{"verdict":"FAIL"}\n```'), { verdict: "FAIL" });
  assert.deepEqual(
    extractAnswerJsonObject('Intro\n```js\nconst a = 1;\n```\nMore.\n\n```json\n{"verdict":"FAIL"}\n```'),
    { verdict: "FAIL" },
    "an earlier code block must not hide the closing verdict block"
  );
  assert.equal(extractAnswerJsonObject('```json\n{"a":1}\n```\nTrailing prose.'), null);

  // --- extraDirs flag mapping in the real drivers -----------------------------------------------
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "awf-extra-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "awf-extra-b-"));
  const ro = { isolation: { mode: "read-only" } };
  const rw = { isolation: { mode: "shared-write" } };
  const pairsOf = (args) => args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []));
  const claudeCmd = ClaudeCliDriver.buildCommand({
    target: { provider: "claude", model: "m" },
    dispatchAction: rw,
    promptText: "x",
    extraDirs: [dirA, dirB],
    env: {},
  });
  assert.deepEqual(pairsOf(claudeCmd.rawArgs), [dirA, dirB]);
  const agyCmd = AgyCliDriver.buildCommand({
    target: { provider: "antigravity", model: "m" },
    dispatchAction: ro,
    promptText: "x",
    extraDirs: [dirA],
    env: {},
  });
  assert.deepEqual(pairsOf(agyCmd.args), [dirA]);
  assert.ok(agyCmd.args.indexOf("--add-dir") < agyCmd.args.indexOf("--print"), "--print <prompt> stays last");
  const codexRo = CodexCliDriver.buildCommand({ target: { provider: "codex", model: "m" }, dispatchAction: ro, extraDirs: [dirA], env: {} });
  assert.deepEqual(pairsOf(codexRo.rawArgs), [], "read-only sandbox already reads outside the workspace");
  const codexRw = CodexCliDriver.buildCommand({ target: { provider: "codex", model: "m" }, dispatchAction: rw, extraDirs: [dirA], env: {} });
  assert.deepEqual(pairsOf(codexRw.rawArgs), [dirA]);
  assert.equal(ClaudeCliDriver.supportsExtraDirs, true);
  assert.equal(AgyCliDriver.supportsExtraDirs, true);
  assert.equal(CodexCliDriver.supportsExtraDirs, true);
  assert.equal(GeminiCliDriver.supportsExtraDirs, false);

  // Claude result events carry the stop reason used for truncation detection.
  const claudeFinal = ClaudeCliDriver.parseStreamLine(
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "partial", stop_reason: "max_tokens" }),
    {}
  );
  assert.equal(claudeFinal[0].stopReason, "max_tokens");

  // --- Antigravity long prompts: "return only JSON" only when a schema is requested --------------
  const bigPrompt = "x".repeat(15_000);
  const freeForm = AgyCliDriver.buildCommand({
    target: { provider: "antigravity", model: "m" },
    dispatchAction: rw,
    promptText: bigPrompt,
    promptFilePath: path.join(dirA, "prompt.md"),
    env: {},
  });
  const freePrompt = freeForm.args[freeForm.args.indexOf("--print") + 1];
  assert.ok(freePrompt.startsWith("Read and execute the complete instructions in UTF-8 file:"));
  assert.ok(!/Return ONLY/.test(freePrompt), "free-form answers must not be forced into JSON");
  const withSchema = AgyCliDriver.buildCommand({
    target: { provider: "antigravity", model: "m" },
    dispatchAction: rw,
    promptText: bigPrompt,
    promptFilePath: path.join(dirA, "prompt.md"),
    outputSchemaPath: path.join(dirA, "schema.json"),
    env: {},
  });
  assert.ok(/Return ONLY the final structured JSON/.test(withSchema.args[withSchema.args.indexOf("--print") + 1]));

  // --- End to end through runStandaloneAsk with test drivers ------------------------------------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-long-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const env = { ...process.env, AGENT_WF_HOME: path.join(tmp, "home") };
  const pass = { provider: "mock-b", model: "m-ok", options: { mockScenario: "pass" } };
  const textAnswer = (model, mockConfig) => ({ provider: "mock-a", model, options: { mockScenario: "text_answer", mockConfig } });
  let subWorkerPid = null;
  try {
    const repo = setupDispatchRepo(path.join(tmp, "repo"), {
      routingRoles: {
        heartbeat: {
          primary: {
            provider: "mock-a",
            model: "m-hb",
            options: { mockScenario: "heartbeat_then_pass", mockConfig: { durationMs: 2000, tickMs: 100 } },
          },
        },
        stall: {
          primary: { provider: "mock-a", model: "m-stall", options: { mockScenario: "stall_silent" } },
          fallbacks: [pass],
        },
        crash: {
          primary: { provider: "mock-a", model: "m-crash", options: { mockScenario: "crash_no_output" } },
          fallbacks: [pass],
        },
        truncated: { primary: textAnswer("m-trunc", { text: "# Plan\n```text\n/goal finish G05 (shared" }), fallbacks: [pass] },
        maxtokens: { primary: textAnswer("m-max", { text: "Complete sentence.", stopReason: "max_tokens" }) },
        planning: { primary: textAnswer("m-plan", { text: planText }) },
        review: { primary: textAnswer("m-review", { text: "No blocking issues.\n\nVerdict: PASS" }) },
        dirs: {
          primary: { provider: "nodirs", model: "m-nodirs", options: { mockScenario: "pass" } },
          fallbacks: [
            {
              provider: "mock-b",
              model: "m-dirs",
              options: { mockScenario: "text_answer", mockConfig: { text: "Read them.", echoExtraDirs: true } },
            },
          ],
        },
      },
    });
    const ask = (roleId, extra = {}) =>
      runStandaloneAsk(repo, { prompt: "Task.", roleId, allowTestDrivers: true, dispatchBaseDir: dispatchDir, env, ...extra });

    // A CLI that prints only heartbeat records for longer than the idle window is alive, not stalled.
    const hb = await ask("heartbeat", { idleTimeoutMs: 700 });
    assert.equal(hb.ok, true, JSON.stringify(hb));
    assert.equal(hb.attempts.length, 1);

    // Read-only: a stalled attempt still falls back (unchanged), with a short readable error.
    const roStall = await ask("stall", { idleTimeoutMs: 700 });
    assert.equal(roStall.ok, true, JSON.stringify(roStall));
    assert.equal(roStall.attempts[0].errorClass, ERROR_CLASSES.IDLE_STALL);
    assert.ok(roStall.attempts[0].error.length < 300, roStall.attempts[0].error);
    assert.equal(roStall.target.model, "m-ok");

    // Shared-write: an attempt that already ran and failed is terminal; no other model continues.
    const rwStall = await ask("stall", { idleTimeoutMs: 700, isolationMode: "shared-write" });
    assert.equal(rwStall.ok, false, JSON.stringify(rwStall));
    assert.equal(rwStall.errorCode, "ATTEMPT_FAILED");
    assert.equal(rwStall.status, "failed");
    assert.equal(rwStall.attempts.length, 1);
    assert.ok(rwStall.fallbackSkipped);
    assert.equal(readJsonSafe(path.join(rwStall.jobDir, "job.json")).status, "failed");
    const rwCrash = await ask("crash", { isolationMode: "shared-write" });
    assert.equal(rwCrash.errorCode, "ATTEMPT_FAILED");
    assert.equal(rwCrash.attempts.length, 1);

    // fallback "none" pins the resolved primary target even in read-only mode.
    const pinned = await ask("crash", { fallback: "none" });
    assert.equal(pinned.ok, false);
    assert.equal(pinned.attempts.length, 1);
    const autoCrash = await ask("crash");
    assert.equal(autoCrash.ok, true, "fallback 'auto' keeps today's read-only failover");
    const badFallback = await ask("crash", { fallback: "sometimes" });
    assert.equal(badFallback.errorCode, "INVALID_OPTION");

    // Truncated answers fail (no fallback, no receipt) and keep the partial text.
    const trunc = await ask("truncated");
    assert.equal(trunc.ok, false, JSON.stringify(trunc));
    assert.equal(trunc.errorCode, "OUTPUT_TRUNCATED");
    assert.equal(trunc.truncation.evidence, "unclosed_code_fence");
    assert.ok(trunc.outputText.includes("/goal finish G05"));
    assert.equal(trunc.attempts.length, 1);
    assert.equal(trunc.guardReceipt, undefined);
    const truncJob = readJsonSafe(path.join(trunc.jobDir, "job.json"));
    assert.equal(truncJob.status, "failed");
    assert.equal(truncJob.errorCode, "OUTPUT_TRUNCATED");
    assert.ok(truncJob.outputText.includes("/goal finish G05"));
    const maxTok = await ask("maxtokens");
    assert.equal(maxTok.errorCode, "OUTPUT_TRUNCATED");
    assert.equal(maxTok.truncation.evidence, "provider_max_tokens");

    // Planning answers: no bogus parsedOutput; reviewReceipt=false never stamps a review receipt.
    const planning = await ask("planning", { reviewReceipt: false });
    assert.equal(planning.ok, true, JSON.stringify(planning));
    assert.equal(planning.parsedOutput, undefined);
    assert.equal(planning.guardReceipt, undefined);
    // Default behavior is unchanged: a read-only review still stamps a receipt.
    const review = await ask("review");
    assert.equal(review.ok, true);
    assert.ok(review.guardReceipt?.receiptId, JSON.stringify(review));
    assert.equal(review.guardReceipt.blockingIssuesFound, false);

    // extraDirs: drivers that cannot grant access are skipped; the rest receive normalized paths.
    const noDirsDriver = {
      ...createMockCliDriver({ allowTestDrivers: true }),
      id: "mock-no-extra-dirs",
      supportsProviders: ["nodirs"],
      supportsExtraDirs: false,
    };
    const dirsRes = await ask("dirs", { extraDirs: [dirA, dirB], extraDrivers: [noDirsDriver] });
    assert.equal(dirsRes.ok, true, JSON.stringify(dirsRes));
    assert.equal(dirsRes.attempts[0].errorClass, ERROR_CLASSES.UNSUPPORTED_OPTION);
    const echoed = JSON.parse(dirsRes.outputText.split("EXTRA_DIRS=")[1]);
    assert.deepEqual(echoed, [path.resolve(dirA), path.resolve(dirB)]);
    const badDirs = await ask("dirs", { extraDirs: [path.join(tmp, "does-not-exist")] });
    assert.equal(badDirs.errorCode, "EXTRA_DIR_INVALID");

    // Async jobs default to long watchdogs (20 min idle, 90 min wall).
    const sub = submitStandaloneAsk(repo, {
      prompt: "Plan.",
      roleId: "planning",
      allowTestDrivers: true,
      dispatchBaseDir: dispatchDir,
      env,
      reviewReceipt: false,
    });
    subWorkerPid = sub.workerPid;
    assert.equal(sub.ok, true, JSON.stringify(sub));
    const req = readJsonSafe(path.join(sub.jobDir, "req.json"));
    assert.equal(req.opts.idleTimeoutMs, 1_200_000);
    assert.equal(req.opts.wallTimeoutMs, 5_400_000);
    assert.equal(req.opts.reviewReceipt, false);
    let job = null;
    for (let i = 0; i < 100; i++) {
      job = getStandaloneJobStatus(repo, { jobId: sub.jobId, dispatchBaseDir: dispatchDir, env }).job;
      if (job && !["queued", "running"].includes(job.status)) break;
      await sleep(100);
    }
    assert.equal(job?.status, "completed", JSON.stringify(job));
  } finally {
    await waitForPidExit(subWorkerPid, 5000);
    for (const d of [tmp, dirA, dirB]) await rmDirWithRetry(d);
  }
});

test("19. Async jobs outlive the MCP server (stdin EOF and plain process kill); AGENT_WF_CANCEL_JOBS_ON_EXIT=1 cancels them", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-survive-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const baseEnv = { ...process.env, AGENT_WF_HOME: path.join(tmp, "home") };
  delete baseEnv.AGENT_WF_CANCEL_JOBS_ON_EXIT;
  const repo = setupDispatchRepo(path.join(tmp, "repo"), {
    routingRoles: {
      slow: {
        primary: {
          provider: "mock-a",
          model: "m-slow",
          options: { mockScenario: "slow_cancel", mockConfig: { durationMs: 2500, tickMs: 100 } },
        },
      },
    },
  });
  const mcpScript = path.join(AGENT_WF_ROOT, "dispatcher", "mcp-server.mjs");

  const trackedServers = [];
  const trackedWorkerPids = [];

  const startServer = (env) => {
    const child = spawn(process.execPath, [mcpScript, "--allow-mock", "--dispatch-dir", dispatchDir], {
      cwd: repo,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    trackedServers.push(child);
    const pending = new Map();
    let buf = "";
    let nextId = 1;
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`MCP RPC timeout for ${method}`)), 20000);
        pending.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const exited = new Promise((r) => child.once("exit", r));
    return { child, rpc, exited };
  };

  const submitSlow = async (rpc) => {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
    const res = await rpc("tools/call", {
      name: "dispatch_submit",
      arguments: { repo, role: "slow", prompt: "Slow task.", reviewReceipt: false },
    });
    assert.equal(res.result.isError, false, JSON.stringify(res));
    if (res.result.structuredContent.workerPid) {
      trackedWorkerPids.push(res.result.structuredContent.workerPid);
    }
    return res.result.structuredContent.jobId;
  };

  const waitTerminal = async (jobId) => {
    let job = null;
    for (let i = 0; i < 150; i++) {
      job = getStandaloneJobStatus(repo, { jobId, dispatchBaseDir: dispatchDir, env: baseEnv }).job;
      if (job && !["queued", "running", "cancelling"].includes(job.status)) return job;
      await sleep(100);
    }
    return job;
  };

  try {
    // 1. Host closes the session (stdin EOF): the job keeps running and completes.
    const s1 = startServer(baseEnv);
    const job1 = await submitSlow(s1.rpc);
    s1.child.stdin.end();
    await s1.exited;
    assert.equal((await waitTerminal(job1))?.status, "completed");

    // 2. Host kills the server process: the detached worker is not part of that kill.
    const s2 = startServer(baseEnv);
    const job2 = await submitSlow(s2.rpc);
    s2.child.kill();
    await s2.exited;
    assert.equal((await waitTerminal(job2))?.status, "completed");

    // 3. Opt-in: cancel jobs submitted through this server when it shuts down.
    const s3 = startServer({ ...baseEnv, AGENT_WF_CANCEL_JOBS_ON_EXIT: "1" });
    const job3 = await submitSlow(s3.rpc);
    s3.child.stdin.end();
    await s3.exited;
    assert.equal((await waitTerminal(job3))?.status, "cancelled");
  } finally {
    for (const srv of trackedServers) {
      await stopChildProcess(srv);
    }
    await Promise.all(trackedWorkerPids.map((p) => waitForPidExit(p, 5000)));
    await rmDirWithRetry(tmp);
  }
});

test("20. agent-dispatch-mcp emits standard MCP notifications/progress heartbeats only when _meta.progressToken is supplied", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-prog-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const env = {
    ...process.env,
    AGENT_WF_HOME: path.join(tmp, "home"),
    AGENT_DISPATCH_PROGRESS_INTERVAL_MS: "100",
  };
  const repo = setupDispatchRepo(path.join(tmp, "repo"), {
    routingRoles: {
      slow: {
        primary: {
          provider: "mock-a",
          model: "m-slow",
          options: { mockScenario: "slow_cancel", mockConfig: { durationMs: 550, tickMs: 100 } },
        },
      },
    },
  });
  const mcpScript = path.join(AGENT_WF_ROOT, "dispatcher", "mcp-server.mjs");
  const child = spawn(process.execPath, [mcpScript, "--allow-mock", "--dispatch-dir", dispatchDir], {
    cwd: repo,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const notifications = [];
  let buf = "";
  let nextId = 1;
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id === undefined && typeof msg.method === "string") {
        notifications.push(msg);
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`MCP RPC timeout for ${method}`)), 20000);
      pending.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });

    // 1. Without progressToken -> 0 progress notifications
    notifications.length = 0;
    const noTok = await rpc("tools/call", {
      name: "dispatch_call",
      arguments: { repo, role: "slow", prompt: "Work without token.", reviewReceipt: false },
    });
    assert.equal(noTok.result.isError, false, JSON.stringify(noTok));
    assert.equal(notifications.filter((n) => n.method === "notifications/progress").length, 0);

    // 2. With _meta.progressToken -> strictly incrementing progress notifications stopped on completion
    notifications.length = 0;
    const withTok = await rpc("tools/call", {
      name: "dispatch_call",
      arguments: { repo, role: "slow", prompt: "Work with token.", reviewReceipt: false },
      _meta: { progressToken: "tok-ad-1" },
    });
    assert.equal(withTok.result.isError, false, JSON.stringify(withTok));
    const progs = notifications.filter((n) => n.method === "notifications/progress");
    assert.ok(progs.length >= 2, `expected >= 2 progress notifications, got ${progs.length}`);
    let prev = 0;
    for (const n of progs) {
      assert.equal(n.params.progressToken, "tok-ad-1");
      assert.ok(n.params.progress > prev);
      prev = n.params.progress;
    }
    const countAtReturn = progs.length;
    await sleep(250);
    assert.equal(notifications.filter((n) => n.method === "notifications/progress").length, countAtReturn);
  } finally {
    await stopChildProcess(child);
    await rmDirWithRetry(tmp);
  }
});
