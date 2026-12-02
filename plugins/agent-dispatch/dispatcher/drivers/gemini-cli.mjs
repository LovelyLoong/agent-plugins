/**
 * Gemini CLI Provider Driver (gemini-cli).
 *
 * Official Gemini CLI stream-json protocol:
 *   - Initial: `gemini -p "" --output-format stream-json [--model <m>] [--approval-mode <mode>]` (stdinText)
 *   - Resume:  adds `--resume <sessionId>` (stdinText)
 *   - Always spawns with shell: false via buildDirectSpawnSpec (unwraps npm .cmd shims directly to Node).
 *   - Parses init, message, tool_use (omits toolError), tool_result (boolean toolError),
 *     structured error payloads, and result.
 *   - extraDirs: not supported yet (the extra-directory flag has not been verified against an
 *     installed Gemini CLI), so calls that need extra directories skip this driver.
 */
import fs from "node:fs";
import {
  ERROR_CLASSES,
  buildDirectSpawnSpec,
  classifyErrorText,
  extractJsonFromText,
  findExecutableOnPath,
  findLastFinalOutputEvent,
  formatErrorPayload,
  parseNonJsonStreamLine,
} from "../driver-interface.mjs";

const ID = "gemini-cli";
const SUPPORTS_PROVIDERS = Object.freeze(["gemini", "google"]);

function resolveApprovalMode(target, dispatchAction) {
  const explicit = target?.options?.approvalMode;
  if (explicit && String(explicit).trim().length > 0) {
    return String(explicit).trim();
  }
  const isoMode = dispatchAction?.isolation?.mode || "read-only";
  return isoMode === "read-only" ? "plan" : "auto_edit";
}

function augmentPromptWithSchemaHint(promptText, outputSchemaPath) {
  const base = String(promptText ?? "");
  if (!outputSchemaPath) return base;
  if (base.includes("OUTPUT_JSON_SCHEMA_CONTRACT")) return base;

  let suffix =
    "\n\n[OUTPUT_JSON_SCHEMA_CONTRACT]\nReturn ONLY a single valid JSON object matching the required output schema (no extra prose outside JSON).";
  if (fs.existsSync(outputSchemaPath)) {
    try {
      const raw = fs.readFileSync(outputSchemaPath, "utf8").replace(/^\uFEFF/, "").trim();
      if (raw) {
        suffix += `\nSchema: ${JSON.stringify(JSON.parse(raw))}`;
      }
    } catch {}
  }
  return `${base}${suffix}`;
}

function probe(env = process.env) {
  const candidates =
    process.platform === "win32" ? ["gemini.exe", "gemini.cmd", "gemini"] : ["gemini"];
  const res = findExecutableOnPath(candidates, env);
  if (!res.found) {
    return {
      available: false,
      bin: null,
      errorClass: ERROR_CLASSES.MISSING_CLI,
      reason: "gemini CLI not found on PATH",
    };
  }
  return {
    available: true,
    bin: res.path,
    errorClass: null,
    reason: null,
  };
}

function buildCommand({
  target,
  dispatchAction = null,
  promptText = "",
  outputSchemaPath = null,
  outputFilePath: _outputFilePath = null,
  promptFilePath: _promptFilePath = null,
  workspaceRoot = process.cwd(),
  persistSession: _persistSession = true,
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "gemini.cmd" : "gemini");
  const approvalMode = resolveApprovalMode(target, dispatchAction);

  const rawArgs = [
    "-p",
    "",
    "--output-format",
    "stream-json",
    ...(target?.model ? ["--model", String(target.model)] : []),
    ...(approvalMode ? ["--approval-mode", approvalMode] : []),
  ];

  const spawnSpec = buildDirectSpawnSpec(bin, rawArgs, env);

  return {
    ...spawnSpec,
    rawArgs,
    cwd: workspaceRoot,
    env: { ...env, ...(spawnSpec.env || {}) },
    stdinText: augmentPromptWithSchemaHint(promptText, outputSchemaPath),
    usesOutputFile: false,
  };
}

function buildResumeCommand({
  target,
  dispatchAction = null,
  sessionId,
  followUpPrompt = "",
  outputSchemaPath = null,
  outputFilePath: _outputFilePath = null,
  promptFilePath: _promptFilePath = null,
  workspaceRoot = process.cwd(),
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "gemini.cmd" : "gemini");
  const approvalMode = resolveApprovalMode(target, dispatchAction);

  const rawArgs = [
    "-p",
    "",
    "--output-format",
    "stream-json",
    ...(target?.model ? ["--model", String(target.model)] : []),
    ...(approvalMode ? ["--approval-mode", approvalMode] : []),
    "--resume",
    String(sessionId),
  ];

  const spawnSpec = buildDirectSpawnSpec(bin, rawArgs, env);

  return {
    ...spawnSpec,
    rawArgs,
    cwd: workspaceRoot,
    env: { ...env, ...(spawnSpec.env || {}) },
    stdinText: augmentPromptWithSchemaHint(followUpPrompt, outputSchemaPath),
    usesOutputFile: false,
  };
}

function parseStreamLine(line, state = {}) {
  const trimmed = String(line ?? "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return [];

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return parseNonJsonStreamLine(trimmed);
  }

  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];

  if (obj.type === "init" && obj.session_id) {
    return [{ kind: "session", sessionId: String(obj.session_id) }];
  }

  if (obj.type === "message") {
    const role = String(obj.role || "assistant");
    const content =
      typeof obj.content === "string"
        ? obj.content
        : Array.isArray(obj.content)
        ? obj.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
        : "";
    if (role === "assistant" && state && typeof state === "object") {
      if (obj.delta) {
        state.accumulatedText = (state.accumulatedText || "") + content;
      } else if (content) {
        state.accumulatedText = content;
      }
    }
    return [
      {
        kind: "progress",
        phase: "message",
        summary: content.slice(0, 160) || role,
      },
    ];
  }

  if (obj.type === "tool_use") {
    const toolName = String(obj.tool_name || obj.name || "tool_use");
    let paramSig = "";
    if (obj.parameters !== undefined) {
      try {
        paramSig = JSON.stringify(obj.parameters).slice(0, 80);
      } catch {}
    }
    const toolSig = paramSig ? `${toolName}:${paramSig}` : toolName;
    if (state && typeof state === "object" && obj.tool_id) {
      state.toolCalls = state.toolCalls || {};
      state.toolCalls[obj.tool_id] = { toolName, toolSig };
    }
    if (/ask_user|ask_question/i.test(toolName)) {
      const q = obj.parameters?.question || obj.parameters?.prompt || toolName;
      return [{ kind: "needs_input", question: String(q), source: ID }];
    }
    return [
      {
        kind: "progress",
        phase: "tool_use",
        summary: toolName,
        toolName,
        toolSig,
      },
    ];
  }

  if (obj.type === "tool_result") {
    const tracked = obj.tool_id && state?.toolCalls?.[obj.tool_id];
    const toolName = tracked?.toolName || String(obj.tool_name || obj.name || "tool_result");
    const toolSig = tracked?.toolSig || `${toolName}:${String(obj.tool_id || "")}`;
    const toolError = String(obj.status || "").toLowerCase() === "error" || Boolean(obj.error);
    const summary = String(
      obj.output || formatErrorPayload(obj.error) || obj.status || toolName
    ).slice(0, 160);
    return [
      {
        kind: "progress",
        phase: "tool_result",
        summary,
        toolName,
        toolSig,
        toolError,
      },
    ];
  }

  if (obj.type === "error") {
    const msg = formatErrorPayload(obj) || "gemini_error";
    if (obj.severity === "warning" || /deprecated/i.test(msg)) {
      return [{ kind: "warning", message: String(obj.message || msg) }];
    }
    return [{ kind: "error", ...classifyErrorText(msg) }];
  }

  if (obj.type === "result") {
    if (String(obj.status || "").toLowerCase() === "error" || obj.error) {
      const msg = formatErrorPayload(obj) || "gemini_error";
      return [{ kind: "error", ...classifyErrorText(msg) }];
    }
    const text =
      typeof obj.response === "string" && obj.response.length > 0
        ? obj.response
        : typeof obj.result === "string" && obj.result.length > 0
        ? obj.result
        : String(state?.accumulatedText || "");
    const structuredOutput =
      obj.structured_output &&
      typeof obj.structured_output === "object" &&
      !Array.isArray(obj.structured_output)
        ? obj.structured_output
        : null;
    const usage = obj.stats || obj.usage || null;
    if (state && typeof state === "object") {
      state.structuredOutput = structuredOutput;
      state.lastFinalText = text;
      if (usage) state.usage = usage;
    }
    return [{ kind: "final_output", text, structuredOutput, usage }];
  }

  return [];
}

function extractFinalOutput(opts = {}) {
  const finalEvt = findLastFinalOutputEvent(opts);
  if (
    finalEvt?.structuredOutput &&
    typeof finalEvt.structuredOutput === "object" &&
    !Array.isArray(finalEvt.structuredOutput)
  ) {
    return finalEvt.structuredOutput;
  }
  if (
    opts?.streamState?.structuredOutput &&
    typeof opts.streamState.structuredOutput === "object" &&
    !Array.isArray(opts.streamState.structuredOutput)
  ) {
    return opts.streamState.structuredOutput;
  }
  if (typeof finalEvt?.text === "string" && finalEvt.text.trim().length > 0) {
    const parsed = extractJsonFromText(finalEvt.text);
    if (parsed) return parsed;
  }
  if (
    typeof opts?.streamState?.lastFinalText === "string" &&
    opts.streamState.lastFinalText.trim().length > 0
  ) {
    const parsed = extractJsonFromText(opts.streamState.lastFinalText);
    if (parsed) return parsed;
  }
  if (
    typeof opts?.streamState?.accumulatedText === "string" &&
    opts.streamState.accumulatedText.trim().length > 0
  ) {
    const parsed = extractJsonFromText(opts.streamState.accumulatedText);
    if (parsed) return parsed;
  }
  return null;
}

export const GeminiCliDriver = Object.freeze({
  id: ID,
  supportsProviders: SUPPORTS_PROVIDERS,
  supportsResume: true,
  supportsExtraDirs: false,
  isTestOnly: false,
  probe,
  buildCommand,
  buildResumeCommand,
  parseStreamLine,
  extractFinalOutput,
});
