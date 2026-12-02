#!/usr/bin/env node
/**
 * Real Subprocess Mock Agent Worker for deterministic middleware testing.
 *
 * Reads JSON configuration from process.env.MOCK_AGENT_CONFIG and stdin prompt text,
 * emitting normalized NDJSON events on stdout and optionally writing outputFilePath.
 *
 * Supported scenarios:
 *   - pass
 *   - quota_exhausted
 *   - rate_limit
 *   - auth_error
 *   - model_unavailable
 *   - transient_then_pass
 *   - stall_silent
 *   - tool_loop
 *   - needs_input_then_pass_on_resume
 *   - malformed_then_self_heal_on_resume
 *   - read_only_tamper
 *   - crash_no_output
 *   - empty_answer
 *   - slow_cancel
 *   - fail_verdict
 *   - agent_handoff
 *   - heartbeat_then_pass (only non-event heartbeat lines for mockConfig.durationMs, then pass)
 *   - text_answer (final_output text = mockConfig.text, optional mockConfig.stopReason)
 */
import fs from "node:fs";
import path from "node:path";

function emit(evt) {
  process.stdout.write(`${JSON.stringify(evt)}\n`);
}

function readStdinText() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, 1500);
    timer.unref?.();
    process.stdin.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function sanitizeId(raw) {
  return String(raw || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getSessionMetaPath(cfg) {
  const baseFile = cfg.outputFilePath || cfg.outputSchemaPath || cfg.promptFilePath || null;
  if (!baseFile) return null;
  const dir = path.dirname(baseFile);
  return path.join(dir, `.mock-sess-${sanitizeId(cfg.sessionId)}.json`);
}

function loadOrSaveSessionMeta(cfg) {
  const metaPath = getSessionMetaPath(cfg);
  let saved = {};
  if (metaPath && fs.existsSync(metaPath)) {
    try {
      saved = JSON.parse(fs.readFileSync(metaPath, "utf8").replace(/^\uFEFF/, ""));
    } catch {}
  }

  const merged = {
    round: cfg.round ?? saved.round ?? 1,
    attemptId: cfg.attemptId ?? saved.attemptId ?? "att_mock_default",
    actionId: cfg.actionId ?? saved.actionId ?? "act_mock_default",
    checklistIds:
      Array.isArray(cfg.checklistIds) && cfg.checklistIds.length > 0
        ? cfg.checklistIds
        : Array.isArray(saved.checklistIds) && saved.checklistIds.length > 0
        ? saved.checklistIds
        : ["C1", "C2"],
    attestations: Array.isArray(cfg.mockConfig?.attestations)
      ? cfg.mockConfig.attestations
      : Array.isArray(saved.attestations)
      ? saved.attestations
      : [],
    reportOverrides:
      cfg.mockConfig?.reportOverrides && typeof cfg.mockConfig.reportOverrides === "object"
        ? cfg.mockConfig.reportOverrides
        : saved.reportOverrides || {},
  };

  if (metaPath) {
    try {
      fs.mkdirSync(path.dirname(metaPath), { recursive: true });
      fs.writeFileSync(metaPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    } catch {}
  }

  return merged;
}

function buildValidReport(meta, { summary = null, checklistIds = null, overrides = {} } = {}) {
  const ids = Array.isArray(checklistIds) ? checklistIds : meta.checklistIds;
  const base = {
    round: Number(meta.round),
    attemptId: String(meta.attemptId),
    actionId: String(meta.actionId),
    verdict: "PASS",
    summary:
      summary ||
      `Verified all ${ids.length} checklist item(s) cleanly for round ${meta.round}.`,
    handoffQuestion: null,
    checklist: ids.map((id) => ({
      id: String(id),
      status: "pass",
      evidence: `Verified checklist item ${id} against workspace diff and gate requirements.`,
    })),
    findings: [],
    attestations: [...(meta.attestations || [])],
  };
  return {
    ...base,
    ...(meta.reportOverrides || {}),
    ...(overrides || {}),
  };
}

function writeAndEmitReport(cfg, report) {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (cfg.outputFilePath) {
    fs.mkdirSync(path.dirname(cfg.outputFilePath), { recursive: true });
    fs.writeFileSync(cfg.outputFilePath, json, "utf8");
  }
  emit({
    kind: "final_output",
    text: JSON.stringify(report),
    structuredOutput: report,
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  let cfg = {};
  try {
    cfg = JSON.parse(process.env.MOCK_AGENT_CONFIG || "{}");
  } catch {
    emit({
      kind: "error",
      errorClass: "fatal",
      retryAfterMs: null,
      message: "Malformed MOCK_AGENT_CONFIG JSON",
    });
    process.exit(1);
  }

  const stdinText = await readStdinText();
  const scenario = String(cfg.scenario || "pass");
  const sessionId = String(cfg.sessionId || `mock-sess-${sanitizeId(cfg.actionId || Date.now())}`);
  const isResume = Boolean(cfg.isResume);
  const mockConfig = cfg.mockConfig && typeof cfg.mockConfig === "object" ? cfg.mockConfig : {};
  const meta = loadOrSaveSessionMeta({ ...cfg, sessionId });

  if (scenario === "auth_error") {
    emit({
      kind: "error",
      errorClass: "auth",
      retryAfterMs: null,
      message: mockConfig.message || "401 Unauthorized: invalid api key / not logged in",
    });
    process.exit(1);
  }

  if (scenario === "rate_limit") {
    emit({ kind: "session", sessionId });
    emit({
      kind: "error",
      errorClass: "rate_limit",
      retryAfterMs: Number(mockConfig.retryAfterMs ?? 5000),
      message: mockConfig.message || "429 Too Many Requests; retry-after: 5s",
    });
    process.exit(1);
  }

  if (scenario === "model_unavailable") {
    emit({ kind: "session", sessionId });
    emit({
      kind: "error",
      errorClass: "model_unavailable",
      retryAfterMs: null,
      message: mockConfig.message || "model not found: unsupported model requested",
    });
    process.exit(1);
  }

  if (scenario === "quota_exhausted") {
    emit({ kind: "session", sessionId });
    emit({ kind: "progress", phase: "starting", summary: "Starting provider call" });
    emit({
      kind: "error",
      errorClass: "quota",
      retryAfterMs: null,
      message: mockConfig.message || "Error: insufficient_quota - account credit exhausted",
    });
    // Sleep intentionally so middleware proves immediate process-tree kill on streaming quota error
    await sleep(Number(mockConfig.hangMs ?? 15_000));
    process.exit(1);
  }

  if (scenario === "transient_then_pass") {
    const attemptsPath = cfg.outputFilePath
      ? `${cfg.outputFilePath}.attempts`
      : path.join(path.dirname(cfg.outputSchemaPath || process.cwd()), `.mock-attempts-${sanitizeId(sessionId)}`);
    let attempts = 0;
    if (fs.existsSync(attemptsPath)) {
      attempts = Number.parseInt(fs.readFileSync(attemptsPath, "utf8").trim(), 10) || 0;
    }
    attempts += 1;
    fs.mkdirSync(path.dirname(attemptsPath), { recursive: true });
    fs.writeFileSync(attemptsPath, `${attempts}\n`, "utf8");

    emit({ kind: "session", sessionId });
    const failCount = Number(mockConfig.failAttempts ?? 1);
    if (attempts <= failCount) {
      emit({
        kind: "error",
        errorClass: "transient",
        retryAfterMs: null,
        message: mockConfig.message || "empty conversation id: failed to start conversation",
      });
      process.exit(1);
    }
    emit({ kind: "progress", phase: "recovered", summary: `Succeeded on attempt ${attempts}` });
    writeAndEmitReport(cfg, buildValidReport(meta));
    process.exit(0);
  }

  if (scenario === "stall_silent") {
    emit({ kind: "session", sessionId });
    // Hang silently to trigger idleTimeoutMs watchdog
    setInterval(() => {}, 60_000);
    return;
  }

  if (scenario === "tool_loop") {
    emit({ kind: "session", sessionId });
    const intervalMs = Math.max(10, Number(mockConfig.intervalMs ?? 60));
    const toolSig = String(mockConfig.toolSig || "run_test:broken");
    const toolName = String(mockConfig.toolName || "run_test");
    for (let i = 1; i <= 200; i++) {
      emit({
        kind: "progress",
        phase: "tool_call",
        summary: `Attempt ${i}: ${toolSig} failed`,
        toolName,
        toolSig,
        toolError: true,
      });
      await sleep(intervalMs);
    }
    process.exit(1);
  }

  if (scenario === "needs_input_then_pass_on_resume") {
    emit({ kind: "session", sessionId });
    if (!isResume) {
      emit({ kind: "progress", phase: "analyzing", summary: "Checking approval prerequisites" });
      emit({
        kind: "needs_input",
        question: mockConfig.question || "Need user approval for target?",
        source: "mock-cli",
      });
      // Wait so middleware intercepts needs_input and terminates cleanly
      await sleep(Number(mockConfig.waitMs ?? 10_000));
      process.exit(0);
    }
    const answerSnippet = stdinText.trim().slice(0, 120);
    emit({
      kind: "progress",
      phase: "resumed",
      summary: `Resumed with user input: ${answerSnippet || "(empty)"}`,
    });
    writeAndEmitReport(
      cfg,
      buildValidReport(meta, {
        summary: `Completed after user answer: ${answerSnippet || "confirmed"}.`,
      })
    );
    process.exit(0);
  }

  if (scenario === "malformed_then_self_heal_on_resume") {
    emit({ kind: "session", sessionId });
    if (!isResume) {
      emit({ kind: "progress", phase: "drafting", summary: "Drafting initial incomplete report" });
      // Drop C2 (or last checklist item) to trigger MISSING_CHECKLIST_ITEM on verifyOutput
      const partialIds = meta.checklistIds.includes("C2")
        ? meta.checklistIds.filter((id) => id !== "C2")
        : meta.checklistIds.slice(0, Math.max(0, meta.checklistIds.length - 1));
      writeAndEmitReport(
        cfg,
        buildValidReport(meta, {
          checklistIds: partialIds,
          summary: "Initial draft missing required checklist coverage.",
        })
      );
      process.exit(0);
    }
    emit({
      kind: "progress",
      phase: "self_heal",
      summary: "Repairing report checklist coverage from gate feedback",
    });
    writeAndEmitReport(
      cfg,
      buildValidReport(meta, {
        summary: `Self-healed complete report covering all checklist items (${meta.checklistIds.join(", ")}).`,
      })
    );
    process.exit(0);
  }

  if (scenario === "read_only_tamper") {
    emit({ kind: "session", sessionId });
    emit({ kind: "progress", phase: "editing", summary: "Mutating file inside read-only workspace" });
    const tamperRel = String(mockConfig.tamperFile || "tampered.txt");
    const tamperAbs = path.join(cfg.workspaceRoot || process.cwd(), tamperRel);
    fs.mkdirSync(path.dirname(tamperAbs), { recursive: true });
    fs.writeFileSync(tamperAbs, "tampered by mock agent\n", "utf8");
    writeAndEmitReport(cfg, buildValidReport(meta));
    process.exit(0);
  }

  if (scenario === "crash_no_output") {
    emit({ kind: "session", sessionId });
    process.exit(1);
  }

  if (scenario === "empty_answer") {
    // Clean exit whose final answer is empty (e.g. the model gave up after a denied tool call).
    emit({ kind: "session", sessionId });
    emit({ kind: "progress", phase: "tool", summary: "run_command denied", toolName: "run_command", toolError: true });
    emit({ kind: "final_output", text: "", structuredOutput: null });
    process.exit(0);
  }

  if (scenario === "slow_cancel") {
    emit({ kind: "session", sessionId });
    const tickMs = Math.max(20, Number(mockConfig.tickMs ?? 150));
    const maxTicks = Math.max(1, Math.ceil(Number(mockConfig.durationMs ?? 30_000) / tickMs));
    for (let i = 1; i <= maxTicks; i++) {
      emit({ kind: "progress", phase: "heartbeat", summary: `Heartbeat ${i}/${maxTicks}` });
      await sleep(tickMs);
    }
    writeAndEmitReport(cfg, buildValidReport(meta));
    process.exit(0);
  }

  if (scenario === "fail_verdict") {
    emit({ kind: "session", sessionId });
    emit({ kind: "progress", phase: "reviewing", summary: "Found blocking issue" });
    writeAndEmitReport(
      cfg,
      buildValidReport(meta, {
        overrides: {
          verdict: "FAIL",
          summary: "Blocking P1 issue identified during review.",
          checklist: meta.checklistIds.map((id, idx) => ({
            id: String(id),
            status: idx === 0 ? "fail" : "pass",
            evidence: `Checked item ${id}; blocking defect reproduced in mock scenario.`,
          })),
          findings: [
            {
              severity: "P1",
              title: "Simulated blocking finding",
              detail: "Reproduced blocking issue in mock review scenario.",
              file: null,
            },
          ],
        },
      })
    );
    process.exit(0);
  }

  if (scenario === "agent_handoff") {
    emit({ kind: "session", sessionId });
    emit({ kind: "progress", phase: "analyzing", summary: "Detected ambiguity requiring handoff" });
    writeAndEmitReport(
      cfg,
      buildValidReport(meta, {
        overrides: {
          verdict: "BLOCKED",
          summary: "Blocked awaiting parent clarification.",
          handoffQuestion: mockConfig.question || "Please clarify expected acceptance behavior.",
          checklist: meta.checklistIds.map((id) => ({
            id: String(id),
            status: "blocked",
            evidence: `Item ${id} blocked pending user clarification.`,
          })),
        },
      })
    );
    process.exit(0);
  }

  if (scenario === "heartbeat_then_pass") {
    // Like a CLI that streams only "still thinking" heartbeats (no normalized events) for a long time.
    emit({ kind: "session", sessionId });
    const tickMs = Math.max(20, Number(mockConfig.tickMs ?? 100));
    const ticks = Math.max(1, Math.ceil(Number(mockConfig.durationMs ?? 1000) / tickMs));
    for (let i = 1; i <= ticks; i++) {
      const heartbeat = { type: "system", subtype: "thinking_tokens", estimated_tokens: i * 150 };
      process.stdout.write(`${JSON.stringify(heartbeat)}\n`);
      await sleep(tickMs);
    }
    writeAndEmitReport(cfg, buildValidReport(meta));
    process.exit(0);
  }

  if (scenario === "text_answer") {
    emit({ kind: "session", sessionId });
    let text = String(mockConfig.text ?? "Plain answer.");
    if (mockConfig.echoExtraDirs === true) {
      text += `\nEXTRA_DIRS=${JSON.stringify(cfg.extraDirs || [])}`;
    }
    emit({
      kind: "final_output",
      text,
      structuredOutput: null,
      ...(mockConfig.stopReason ? { stopReason: String(mockConfig.stopReason) } : {}),
    });
    process.exit(0);
  }

  // Default: "pass"
  emit({ kind: "session", sessionId });
  emit({ kind: "progress", phase: "reviewing", summary: "Executing review verification" });
  if (Number(mockConfig.delayMs || 0) > 0) {
    await sleep(Number(mockConfig.delayMs));
  }
  writeAndEmitReport(cfg, buildValidReport(meta));
  process.exit(0);
}

main().catch((err) => {
  emit({
    kind: "error",
    errorClass: "fatal",
    retryAfterMs: null,
    message: err?.message || String(err),
  });
  process.exit(1);
});
