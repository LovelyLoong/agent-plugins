/**
 * Guard Workflow, Vendor Map, Claude Env Scrubbing, diffHash Receipts, and Unified Hook Runner Tests.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  listBuiltInWorkflows,
  loadGuardWorkflowConfig,
  saveGuardWorkflowConfig,
  validateWorkflowManifest,
} from "../core/workflows.mjs";
import { runStandaloneAsk } from "../dispatcher/dispatcher.mjs";
import { ClaudeCliDriver } from "../dispatcher/drivers/claude-cli.mjs";
import { inferHostVendor, inferModelVendor, selectCrossVendorRecommendation } from "../dispatcher/drivers/vendor-map.mjs";
import {
  computeWorkspaceDiffSnapshot,
  detectBlockingIssuesFromOutput,
  findValidCrossReviewReceipt,
  recordCrossReviewReceipt,
} from "../dispatcher/guard-receipts.mjs";
import { evaluateGuardHook } from "../dispatcher/hook-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_RUNNER_PATH = path.resolve(__dirname, "../dispatcher/hook-runner.mjs");

function git(cwd, args) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

function makeTempGitRepo(baseDir, name = "repo") {
  const repo = path.join(baseDir, name);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "app.mjs"), "export function init() {\n  return 1;\n}\n", "utf8");
  fs.writeFileSync(path.join(repo, "README.md"), "# Sample\n", "utf8");
  git(repo, ["init"]);
  git(repo, ["config", "user.email", "tester@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  return repo;
}

function makeMultiLineCodeChange(repo, relPath = "src/app.mjs", lines = 20) {
  const abs = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const body = Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  fs.writeFileSync(abs, body, "utf8");
}

test("1. workflows.mjs dual modes (task default + built-in guard cross-review) and layered user/project policy override", () => {
  const taskWf = validateWorkflowManifest({ id: "wf-daily", name: "Daily" }, ".agent-wf/workflows/wf-daily/workflow.json");
  assert.equal(taskWf.mode, "task");

  const builtIns = listBuiltInWorkflows({ mode: "guard" });
  assert.ok(builtIns.some((w) => w.id === "cross-review" && w.mode === "guard"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-gw1-"));
  try {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const env = { ...process.env, AGENT_WF_HOME: path.join(tmp, "cfg") };

    // Default built-in config is disabled (zero-disruption)
    const def = loadGuardWorkflowConfig("cross-review", { repoRoot: repo, homeDir: tmp, env });
    assert.equal(def.config.enabled, false);
    assert.equal(def.config.enforcement, "off");
    assert.equal(def.config.vendor.sameVendorPolicy, "fresh-context");

    // Save user config -> enabling automatically promotes enforcement "off" -> "hook"
    const savedUser = saveGuardWorkflowConfig(
      "cross-review",
      { enabled: true, trigger: { minChangedLines: 15 } },
      { scope: "user", repoRoot: repo, homeDir: tmp, env }
    );
    assert.equal(savedUser.ok, true);
    assert.equal(savedUser.config.enabled, true);
    assert.equal(savedUser.config.enforcement, "hook");
    assert.equal(savedUser.config.trigger.minChangedLines, 15);

    // Project-level override merges over user config cleanly
    const savedProj = saveGuardWorkflowConfig(
      "cross-review",
      { trigger: { minChangedLines: 42 } },
      { scope: "project", repoRoot: repo, homeDir: tmp, env }
    );
    assert.equal(savedProj.config.enabled, true);
    assert.equal(savedProj.config.trigger.minChangedLines, 42);
    assert.equal(savedProj.sources.projectExists, true);

    // Invalid enum rejected fail-closed
    assert.throws(
      () => saveGuardWorkflowConfig("cross-review", { enforcement: "invalid_mode" }, { scope: "user", homeDir: tmp, env }),
      /INVALID_POLICY/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. vendor-map.mjs distinguishes model vendors across multi-vendor wrappers (e.g. antigravity serving Claude vs Gemini)", () => {
  assert.equal(inferModelVendor({ provider: "antigravity", model: "claude-opus-4-6" }), "anthropic");
  assert.equal(inferModelVendor({ provider: "antigravity", model: "gemini-2.5-pro" }), "google");
  assert.equal(inferModelVendor({ provider: "codex", model: "gpt-5.4" }), "openai");
  assert.equal(inferModelVendor({ provider: "claude", model: "sonnet" }), "anthropic");

  assert.equal(inferHostVendor({ host: "claude" }), "anthropic");
  assert.equal(inferHostVendor({ host: "codex" }), "openai");
  assert.equal(inferHostVendor({ host: "antigravity", model: "claude-opus-4-6" }), "anthropic");
  assert.equal(inferHostVendor({ host: "antigravity" }), "google");

  const caps = {
    drivers: [
      { id: "agy-cli", available: true, supportsProviders: ["antigravity", "agy"] },
      { id: "codex-cli", available: true, supportsProviders: ["codex", "openai"] },
    ],
    roles: [
      {
        id: "reviewer",
        resolved: {
          target: { provider: "antigravity", model: "claude-opus-4-6" },
          fallbackTargets: [{ provider: "codex", model: "gpt-5.4" }],
        },
        profiles: {},
      },
    ],
    tierDefaults: {
      fast: { provider: "antigravity", model: "gemini-2.5-flash" },
    },
  };
  const policy = {
    vendor: {
      preferredReviewersByHostVendor: {
        google: ["openai", "anthropic"],
        openai: ["anthropic", "google"],
      },
    },
  };
  const forGoogle = selectCrossVendorRecommendation({ hostVendor: "google", capabilities: caps, policy });
  assert.equal(forGoogle.hasCrossVendor, true);
  assert.equal(forGoogle.recommendedVendor, "openai");
  assert.equal(forGoogle.recommendedTarget, "codex:gpt-5.4");

  const forOpenAi = selectCrossVendorRecommendation({ hostVendor: "openai", capabilities: caps, policy });
  assert.equal(forOpenAi.hasCrossVendor, true);
  assert.equal(forOpenAi.recommendedVendor, "anthropic");
  assert.equal(forOpenAi.recommendedTarget, "antigravity:claude-opus-4-6");
});

test("3. claude-cli.mjs strips CLAUDECODE & CLAUDE_CODE_ENTRYPOINT (case-insensitive) in buildCommand and buildResumeCommand", () => {
  const dirtyEnv = {
    PATH: process.env.PATH || "",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    ClaudeCode: "nested",
    KEEP_ME: "ok",
  };
  const cmd1 = ClaudeCliDriver.buildCommand({
    target: { provider: "claude", model: "claude-sonnet-4-6", options: { permissionMode: "bypassPermissions" } },
    dispatchAction: { isolation: { mode: "read-only" } },
    persistSession: false,
    promptText: "hi",
    env: dirtyEnv,
  });
  assert.equal("CLAUDECODE" in cmd1.env, false);
  assert.equal("CLAUDE_CODE_ENTRYPOINT" in cmd1.env, false);
  assert.equal("ClaudeCode" in cmd1.env, false);
  assert.equal(cmd1.env.KEEP_ME, "ok");
  // Read-only isolation MUST lock permission-mode to 'plan' (never bypassPermissions) and honor persistSession:false
  const pmIdx = cmd1.rawArgs.indexOf("--permission-mode");
  assert.equal(cmd1.rawArgs[pmIdx + 1], "plan");
  assert.equal(cmd1.rawArgs.includes("--no-session-persistence"), true);

  const cmd2 = ClaudeCliDriver.buildResumeCommand({
    target: { provider: "claude", model: "claude-sonnet-4-6" },
    sessionId: "sess_1",
    followUpPrompt: "next",
    env: dirtyEnv,
  });
  assert.equal("CLAUDECODE" in cmd2.env, false);
  assert.equal("CLAUDE_CODE_ENTRYPOINT" in cmd2.env, false);
  assert.equal("ClaudeCode" in cmd2.env, false);
  assert.equal(cmd2.env.KEEP_ME, "ok");
});

test("4. guard-receipts.mjs diffHash, ignoreGlobs, adaptive effort, tamper detection, and zero duplicate review", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-gr4-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const env = { ...process.env, AGENT_WF_HOME: path.join(tmp, "cfg") };
  try {
    const repo = makeTempGitRepo(tmp);

    // Only editing ignored README.md produces zero effective changes
    fs.appendFileSync(path.join(repo, "README.md"), "\nDoc only edit\n", "utf8");
    const docOnlySnap = computeWorkspaceDiffSnapshot(repo, { ignoreGlobs: ["**/*.md"] });
    assert.equal(docOnlySnap.hasChanges, false);
    assert.deepEqual(docOnlySnap.ignoredFiles, ["README.md"]);

    // Small code change (<= 40 lines) -> recommendedEffort: "low"
    makeMultiLineCodeChange(repo, "src/app.mjs", 18);
    const smallSnap = computeWorkspaceDiffSnapshot(repo, { ignoreGlobs: ["**/*.md"], smallMaxLines: 40, mediumMaxLines: 200 });
    assert.equal(smallSnap.hasChanges, true);
    assert.equal(smallSnap.recommendedEffort, "low");
    assert.equal(smallSnap.recommendedProfile, null);

    // Critical path change -> recommendedEffort: "xhigh", recommendedProfile: "critical"
    makeMultiLineCodeChange(repo, "src/auth/login.mjs", 12);
    const critSnap = computeWorkspaceDiffSnapshot(repo, {
      ignoreGlobs: ["**/*.md"],
      criticalGlobs: ["**/auth/**"],
    });
    assert.equal(critSnap.isCritical, true);
    assert.equal(critSnap.recommendedEffort, "xhigh");
    assert.equal(critSnap.recommendedProfile, "critical");

    // Blocking issue detector (inline + Markdown heading + word 'none' inside real finding)
    assert.equal(detectBlockingIssuesFromOutput("P0: none\nP1: 无\nVerdict: PASS"), false);
    assert.equal(detectBlockingIssuesFromOutput("### P0\n\nNone found.\n\n### P1\n\n- Crash when config is none\n"), true);
    assert.equal(detectBlockingIssuesFromOutput("- P1: Returns none instead of throwing error"), true);
    assert.equal(detectBlockingIssuesFromOutput("- P0: SQL injection in login handler\nVerdict: FAIL"), true);
    assert.equal(detectBlockingIssuesFromOutput("{}", { verdict: "FAIL" }), true);

    // Concurrent drift during review (expectedDiffHash mismatch) or empty output refuses to stamp receipt
    const driftedRcpt = recordCrossReviewReceipt(repo, {
      target: { provider: "codex", model: "gpt-5.4" },
      isolationMode: "read-only",
      outputText: "Verdict: PASS",
      expectedDiffHash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
    });
    assert.equal(driftedRcpt, null);
    const emptyRcpt = recordCrossReviewReceipt(repo, {
      target: { provider: "codex", model: "gpt-5.4" },
      isolationMode: "read-only",
      outputText: "   ",
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
    });
    assert.equal(emptyRcpt, null);

    // Record out-of-repo receipt -> verify valid receipt matches exact diffHash
    const rcpt = recordCrossReviewReceipt(repo, {
      target: { provider: "codex", model: "gpt-5.4" },
      driver: "codex-cli",
      roleId: "reviewer",
      isolationMode: "read-only",
      outputText: "No P0/P1 issues found. Verdict: PASS",
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
    });
    assert.ok(rcpt?.receiptId);
    assert.equal(rcpt.reviewerVendor, "openai");
    assert.equal(rcpt.blockingIssuesFound, false);

    const { config: policy } = loadGuardWorkflowConfig("cross-review", { repoRoot: repo, homeDir: tmp, env });
    const found = findValidCrossReviewReceipt(repo, {
      diffHash: critSnap.diffHash,
      policy,
      hostVendor: "anthropic",
      hasCrossVendorAvailable: true,
      dispatchBaseDir: dispatchDir,
      env,
    });
    assert.equal(found.valid, true);
    assert.equal(found.receipt.receiptId, rcpt.receiptId);

    // Tampering receipt JSONL invalidates hash chain fail-closed!
    const tampered = fs.readFileSync(rcpt.receiptPath, "utf8").replace("openai", "google");
    fs.writeFileSync(rcpt.receiptPath, tampered, "utf8");
    const afterTamper = findValidCrossReviewReceipt(repo, {
      diffHash: critSnap.diffHash,
      policy,
      hostVendor: "anthropic",
      hasCrossVendorAvailable: true,
      dispatchBaseDir: dispatchDir,
      env,
    });
    assert.equal(afterTamper.valid, false);
    assert.equal(afterTamper.reason, "RECEIPT_CHAIN_TAMPERED");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. hook-runner.mjs 3-host Stop protocols (Claude/Codex/Antigravity), anti-loop, diffHash zero-re-review, sameVendorPolicy & git-pre-push strict mode", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awf-hr5-"));
  const dispatchDir = path.join(tmp, "dispatches");
  const env = { ...process.env, AGENT_WF_HOME: path.join(tmp, "cfg") };
  try {
    const repo = makeTempGitRepo(tmp);
    makeMultiLineCodeChange(repo, "src/app.mjs", 25);

    const fakeCapsCross = {
      drivers: [
        { id: "codex-cli", available: true, supportsProviders: ["codex", "openai"] },
        { id: "claude-cli", available: true, supportsProviders: ["claude", "anthropic"] },
      ],
      roles: [
        {
          id: "reviewer",
          resolved: {
            target: { provider: "codex", model: "gpt-5.4" },
            fallbackTargets: [{ provider: "claude", model: "claude-sonnet-4-6" }],
          },
          profiles: {},
        },
      ],
      tierDefaults: {},
    };

    // 5a. Disabled by default -> silent allow
    const disabledRes = evaluateGuardHook({
      host: "claude",
      repoRoot: repo,
      stdinPayload: { session_id: "s0" },
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: fakeCapsCross,
    });
    assert.equal(disabledRes.action, "allow");
    assert.equal(disabledRes.reasonCode, "GUARD_DISABLED");

    // Enable hook mode
    saveGuardWorkflowConfig("cross-review", { enabled: true, enforcement: "hook" }, { scope: "user", homeDir: tmp, env });

    // 5b. Claude Code Stop hook -> decision: "block"
    const claudeBlock = evaluateGuardHook({
      host: "claude",
      repoRoot: repo,
      stdinPayload: { session_id: "s-claude" },
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: fakeCapsCross,
    });
    assert.equal(claudeBlock.action, "block");
    assert.equal(claudeBlock.stdoutObj.decision, "block");
    assert.match(claudeBlock.stdoutObj.reason, /codex:gpt-5\.4/);

    // 5c. Second call on same session + diffHash hits maxBlocksPerTurn: 1 -> allow (anti-loop)
    const claudeCap = evaluateGuardHook({
      host: "claude",
      repoRoot: repo,
      stdinPayload: { session_id: "s-claude" },
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: fakeCapsCross,
    });
    assert.equal(claudeCap.action, "allow");
    assert.equal(claudeCap.reasonCode, "MAX_BLOCKS_PER_TURN_REACHED");

    // 5d. Native stop_hook_active / continuationActive -> allow immediately
    const antiLoop1 = evaluateGuardHook({
      host: "codex",
      repoRoot: repo,
      stdinPayload: { session_id: "s-codex-active", stop_hook_active: true },
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: fakeCapsCross,
    });
    assert.equal(antiLoop1.action, "allow");
    assert.equal(antiLoop1.reasonCode, "STOP_HOOK_ALREADY_ACTIVE");

    // 5e. Antigravity Stop hook -> decision: "continue"
    const agyBlock = evaluateGuardHook({
      host: "antigravity",
      repoRoot: repo,
      stdinPayload: { conversation_id: "c-agy-1" },
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: fakeCapsCross,
    });
    assert.equal(agyBlock.action, "block");
    assert.equal(agyBlock.stdoutObj.decision, "continue");

    // 5f. Real subprocess E2E for Codex CLI Stop hook via stdin JSON
    const sub = spawnSync(
      process.execPath,
      [HOOK_RUNNER_PATH, "--host", "codex", "--repo", repo, "--dispatch-dir", dispatchDir, "--home", tmp],
      {
        input: JSON.stringify({ session_id: "sub-codex-1", cwd: repo }),
        encoding: "utf8",
        env,
      }
    );
    assert.equal(sub.status, 0, sub.stderr);
    const subJson = JSON.parse(sub.stdout.trim());
    assert.equal(subJson.decision, "block");

    // 5g. Single-vendor machine with sameVendorPolicy: "skip" -> allow
    const singleVendorCaps = {
      drivers: [{ id: "claude-cli", available: true, supportsProviders: ["claude", "anthropic"] }],
      roles: [{ id: "reviewer", resolved: { target: { provider: "claude", model: "claude-sonnet-4-6" }, fallbackTargets: [] }, profiles: {} }],
      tierDefaults: {},
    };
    saveGuardWorkflowConfig("cross-review", { vendor: { sameVendorPolicy: "skip" } }, { scope: "user", homeDir: tmp, env });
    const skipRes = evaluateGuardHook({
      host: "claude",
      repoRoot: repo,
      stdinPayload: { session_id: "s-skip" },
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: singleVendorCaps,
    });
    assert.equal(skipRes.action, "allow");
    assert.equal(skipRes.reasonCode, "NO_CROSS_VENDOR_SKIPPED");

    // Restore fresh-context & run real read-only runStandaloneAsk (mock driver) -> auto-issues receipt -> Stop hook allows!
    saveGuardWorkflowConfig("cross-review", { vendor: { sameVendorPolicy: "fresh-context" } }, { scope: "user", homeDir: tmp, env });
    fs.mkdirSync(path.join(repo, ".agent-wf"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agent-wf", "routing.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        roles: { reviewer: { primary: { provider: "mock-a", model: "gpt-5.4-mock", options: { mockScenario: "pass" } } } },
      }),
      "utf8"
    );
    const askRes = await runStandaloneAsk(repo, {
      prompt: "Blind review this diff.",
      roleId: "reviewer",
      isolationMode: "read-only",
      allowTestDrivers: true,
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
    });
    assert.equal(askRes.ok, true, JSON.stringify(askRes));
    assert.ok(askRes.guardReceipt?.receiptId, "Read-only standalone ask must auto-stamp guardReceipt");

    const afterReview = evaluateGuardHook({
      host: "claude",
      repoRoot: repo,
      stdinPayload: { session_id: "s-fresh-turn-after-review" },
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: fakeCapsCross,
    });
    assert.equal(
      afterReview.action,
      "allow",
      JSON.stringify({ guardReceipt: askRes.guardReceipt, afterReviewReason: afterReview.reasonCode, afterReviewDiff: afterReview.diffSnap?.diffHash })
    );
    assert.equal(afterReview.reasonCode, "VALID_RECEIPT_FOUND");

    // 5h. Commit unreviewed changes -> strict git-pre-push with real prePushUpdates blocks unreviewed commit even on clean tree!
    const baseHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    makeMultiLineCodeChange(repo, "src/app.mjs", 30);
    git(repo, ["add", "src/app.mjs"]);
    git(repo, ["commit", "-m", "unreviewed commit"]);
    const newHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    saveGuardWorkflowConfig("cross-review", { enforcement: "strict" }, { scope: "user", homeDir: tmp, env });
    const prePush = evaluateGuardHook({
      host: "git-pre-push",
      repoRoot: repo,
      prePushUpdates: [{ localRef: "refs/heads/main", localSha: newHead, remoteRef: "refs/heads/main", remoteSha: baseHead }],
      dispatchBaseDir: dispatchDir,
      homeDir: tmp,
      env,
      capabilitiesOverride: fakeCapsCross,
    });
    assert.equal(prePush.action, "block");
    assert.equal(prePush.exitCode, 1);

    // Non-array preferredReviewersByHostVendor rejected at config save time
    assert.throws(
      () =>
        saveGuardWorkflowConfig(
          "cross-review",
          { vendor: { preferredReviewersByHostVendor: { anthropic: "openai" } } },
          { scope: "user", homeDir: tmp, env }
        ),
      /INVALID_POLICY/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
