/**
 * Antigravity CLI Provider Driver (agy-cli).
 *
 * Empirically verified against agy 1.5.14:
 *   - Native executable (shell: false).
 *   - Mode mapping: read-only -> --mode plan, shared-write/isolated-worktree -> --mode accept-edits.
 *     (Never combines --mode plan with --disable-slash-commands.)
 *   - Plan-mode prompts are prefixed with AGY_READ_ONLY_NOTICE (shell is denied; use file tools).
 *   - Final answer text is result.response (final_output.text); an empty response fails the attempt.
 *   - Large prompts (>14000 chars) reference promptFilePath when provided; the "return only JSON"
 *     instruction is added only when an output schema is requested (free-form answers stay free-form).
 *   - extraDirs: each directory is passed as `--add-dir <dir>` (adds it to the agent workspace).
 *   - Resume passes --conversation <sessionId>.
 *   - Parses init/step_update/result stream-json events, detecting ask_question / ask_permission
 *     as needs_input, omitting toolError on in-progress steps, formatting structured error payloads,
 *     and preferring result.structured_output directly in extractFinalOutput.
 */
import {
  ERROR_CLASSES,
  classifyErrorText,
  extractJsonFromText,
  findExecutableOnPath,
  findLastFinalOutputEvent,
  formatErrorPayload,
  parseNonJsonStreamLine,
} from "../driver-interface.mjs";

const ID = "agy-cli";
const SUPPORTS_PROVIDERS = Object.freeze(["antigravity", "agy"]);
const LARGE_PROMPT_THRESHOLD = 14_000;

function resolveMode(target, dispatchAction) {
  const explicit = target?.options?.mode;
  if (explicit && String(explicit).trim().length > 0) {
    return String(explicit).trim();
  }
  const isoMode = dispatchAction?.isolation?.mode || "read-only";
  return isoMode === "read-only" ? "plan" : "accept-edits";
}

function hasEffortSuffix(model) {
  if (!model) return false;
  const s = String(model).trim();
  return (
    /(?:^|[-_/\s])(minimal|low|medium|high|xhigh|max)$/i.test(s) ||
    /\((minimal|low|medium|high|xhigh|max)\)$/i.test(s)
  );
}

function resolveEffort(target) {
  const opts = target?.options && typeof target.options === "object" ? target.options : {};
  return opts.effort || opts.reasoningEffort || null;
}

function resolveTimeoutSec(target, wallTimeoutMs) {
  const opts = target?.options && typeof target.options === "object" ? target.options : {};
  const rawSec =
    opts.printTimeoutSec ??
    (Number.isFinite(Number(wallTimeoutMs)) && Number(wallTimeoutMs) > 0
      ? Math.ceil(Number(wallTimeoutMs) / 1000)
      : 600);
  return Math.max(30, Math.ceil(Number(rawSec) || 600));
}

// In `--mode plan` print sessions nobody can approve tool permissions, so `run_command` is always
// denied, and plan mode exposes read_file but no directory-listing or search tool (verified with
// agy 1.5.20). Models that reach for the shell otherwise give up with an empty answer, so tell them
// up front what works and to answer in text either way.
export const AGY_READ_ONLY_NOTICE =
  "[Read-only session: you can read files with read_file, but shell commands (run_command) are " +
  "denied and cannot be approved, so you cannot list directories, search, or run programs. " +
  "Work from file paths you can read directly. Always end with a final text answer; if something " +
  "cannot be determined this way, say so explicitly instead of replying with nothing.]";

export function resolveEffectivePrompt(promptText, promptFilePath, mode, { wantsJson = false } = {}) {
  const text = String(promptText ?? "");
  const body =
    text.length > LARGE_PROMPT_THRESHOLD && promptFilePath
      ? `Read and execute the complete instructions in UTF-8 file: ${promptFilePath}` +
        (wantsJson ? "\nReturn ONLY the final structured JSON matching the required schema." : "")
      : text;
  return mode === "plan" ? `${AGY_READ_ONLY_NOTICE}\n\n${body}` : body;
}

function buildExtraDirArgs(extraDirs) {
  return (Array.isArray(extraDirs) ? extraDirs : [])
    .filter((d) => typeof d === "string" && d.trim().length > 0)
    .flatMap((d) => ["--add-dir", d]);
}

function buildAllowedMcpToolArgs(allowedMcpTools) {
  const list = (Array.isArray(allowedMcpTools) ? allowedMcpTools : [])
    .map((t) => String(t || "").trim())
    .filter(Boolean);
  if (list.length === 0) return [];
  return [
    "--settings",
    JSON.stringify({ permissions: { allow: list.map((t) => `mcp(${t})`) } }),
  ];
}

function probe(env = process.env) {
  const candidates = process.platform === "win32" ? ["agy.exe", "agy"] : ["agy"];
  const res = findExecutableOnPath(candidates, env);
  if (!res.found) {
    return {
      available: false,
      bin: null,
      errorClass: ERROR_CLASSES.MISSING_CLI,
      reason: "agy CLI not found on PATH",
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
  promptFilePath = null,
  promptViaStdin = false,
  workspaceRoot = process.cwd(),
  persistSession: _persistSession = true,
  wallTimeoutMs = null,
  extraDirs = [],
  allowedMcpTools = [],
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "agy.exe" : "agy");
  const mode = resolveMode(target, dispatchAction);
  const effort = resolveEffort(target);
  const modelHasEffortSuffix = hasEffortSuffix(target?.model);
  const timeoutSec = resolveTimeoutSec(target, wallTimeoutMs);
  const effectivePrompt = resolveEffectivePrompt(promptText, promptFilePath, mode, {
    wantsJson: Boolean(outputSchemaPath),
  });

  const args = [
    ...(mode ? ["--mode", mode] : []),
    ...(target?.model ? ["--model", String(target.model)] : []),
    ...(effort && !modelHasEffortSuffix ? ["--effort", String(effort)] : []),
    ...(promptViaStdin ? ["--input-format", "stream-json"] : []),
    "--output-format",
    "stream-json",
    ...(outputSchemaPath ? ["--json-schema", outputSchemaPath] : []),
    ...buildAllowedMcpToolArgs(allowedMcpTools),
    ...buildExtraDirArgs(extraDirs),
    "--print-timeout",
    `${timeoutSec}s`,
    ...(promptViaStdin ? [] : ["--print", effectivePrompt]),
  ];

  const stdinText = promptViaStdin
    ? `${JSON.stringify({ event: "user", message: { content: effectivePrompt } })}\n`
    : "";

  return {
    bin,
    args,
    rawArgs: args,
    cwd: workspaceRoot,
    env: { ...env },
    shell: false,
    windowsVerbatimArguments: false,
    stdinText,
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
  promptFilePath = null,
  promptViaStdin = false,
  workspaceRoot = process.cwd(),
  wallTimeoutMs = null,
  extraDirs = [],
  allowedMcpTools = [],
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "agy.exe" : "agy");
  const mode = resolveMode(target, dispatchAction);
  const effort = resolveEffort(target);
  const modelHasEffortSuffix = hasEffortSuffix(target?.model);
  const timeoutSec = resolveTimeoutSec(target, wallTimeoutMs);
  const effectivePrompt = resolveEffectivePrompt(followUpPrompt, promptFilePath, mode, {
    wantsJson: Boolean(outputSchemaPath),
  });

  const args = [
    ...(mode ? ["--mode", mode] : []),
    ...(target?.model ? ["--model", String(target.model)] : []),
    ...(effort && !modelHasEffortSuffix ? ["--effort", String(effort)] : []),
    ...(promptViaStdin ? ["--input-format", "stream-json"] : []),
    "--output-format",
    "stream-json",
    ...(outputSchemaPath ? ["--json-schema", outputSchemaPath] : []),
    ...buildAllowedMcpToolArgs(allowedMcpTools),
    ...buildExtraDirArgs(extraDirs),
    "--print-timeout",
    `${timeoutSec}s`,
    "--conversation",
    String(sessionId),
    ...(promptViaStdin ? [] : ["--print", effectivePrompt]),
  ];

  const stdinText = promptViaStdin
    ? `${JSON.stringify({ event: "user", message: { content: effectivePrompt } })}\n`
    : "";

  return {
    bin,
    args,
    rawArgs: args,
    cwd: workspaceRoot,
    env: { ...env },
    shell: false,
    windowsVerbatimArguments: false,
    stdinText,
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

  if (obj.event === "init" && obj.conversation_id) {
    return [{ kind: "session", sessionId: String(obj.conversation_id) }];
  }

  if (obj.event === "step_update") {
    const su = obj.step_update && typeof obj.step_update === "object" ? obj.step_update : obj;
    const stepType = String(su.step_type || su.type || "");
    const toolNameRaw = String(su.tool_name || su.toolName || su.tool || "");
    const combined = `${stepType} ${toolNameRaw}`;

    if (/ask_question|ask_permission|ask_custom_permission/i.test(combined)) {
      const question =
        su.text_delta ||
        su.question ||
        su.prompt ||
        su.message ||
        su.tool_args?.question ||
        stepType ||
        "Agent requested user input";
      return [
        {
          kind: "needs_input",
          question: String(question),
          source: ID,
        },
      ];
    }

    const phase = stepType || "step";
    const summary = String(su.text_delta || su.summary || su.status || phase).slice(0, 160);
    const toolName = toolNameRaw || undefined;
    let argHint = "";
    if (su.tool_args !== undefined) {
      try {
        argHint = JSON.stringify(su.tool_args).slice(0, 80);
      } catch {}
    } else if (su.command) {
      argHint = String(su.command).slice(0, 80);
    }
    const toolSig = toolName ? (argHint ? `${toolName}:${argHint}` : toolName) : undefined;
    const stateStr = String(su.state || su.status || "").toUpperCase();
    const isToolErr = stateStr === "ERROR" || stateStr === "FAILED" || Boolean(su.is_error);
    const isToolSuccess =
      !isToolErr &&
      Boolean(toolName) &&
      (stateStr === "DONE" ||
        stateStr === "COMPLETED" ||
        stateStr === "SUCCESS" ||
        stateStr === "SUCCEEDED");

    const evt = {
      kind: "progress",
      phase,
      summary,
    };
    if (toolName) evt.toolName = toolName;
    if (toolSig) evt.toolSig = toolSig;
    if (isToolErr) evt.toolError = true;
    else if (isToolSuccess) evt.toolError = false;
    return [evt];
  }

  if (obj.event === "result") {
    const res = obj.result && typeof obj.result === "object" ? obj.result : obj;
    const status = String(res.status || "").toUpperCase();
    if (status === "SUCCESS") {
      const structuredOutput =
        res.structured_output &&
        typeof res.structured_output === "object" &&
        !Array.isArray(res.structured_output)
          ? res.structured_output
          : null;
      const text = typeof res.response === "string" ? res.response : "";
      const usage = res.usage || null;
      if (state && typeof state === "object") {
        state.structuredOutput = structuredOutput;
        state.lastFinalText = text;
        if (usage) state.usage = usage;
      }
      return [{ kind: "final_output", text, structuredOutput, usage }];
    }
    if (status && status !== "SUCCESS") {
      const errMsg =
        formatErrorPayload({
          ...obj,
          ...res,
          error: res.error ?? obj.error,
          detail: res.finished_reason ?? res.detail ?? obj.detail,
        }) || `agy_result_${status.toLowerCase()}`;
      return [{ kind: "error", ...classifyErrorText(errMsg) }];
    }
    if (res.error) {
      const errMsg = formatErrorPayload({ ...obj, ...res, error: res.error }) || "agy_error";
      return [{ kind: "error", ...classifyErrorText(errMsg) }];
    }
  }

  if (obj.event === "error" || obj.type === "error" || obj.error) {
    const errMsg = formatErrorPayload(obj) || "agy_error";
    return [{ kind: "error", ...classifyErrorText(errMsg) }];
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
  return null;
}

export const AgyCliDriver = Object.freeze({
  id: ID,
  supportsProviders: SUPPORTS_PROVIDERS,
  supportsResume: true,
  supportsExtraDirs: true,
  isTestOnly: false,
  probe,
  buildCommand,
  buildResumeCommand,
  parseStreamLine,
  extractFinalOutput,
});
