/**
 * Claude Code CLI Provider Driver (claude-cli).
 *
 * Official Claude Code stream-json protocol:
 *   - Initial: `claude -p --output-format stream-json --verbose --permission-mode <plan|dontAsk|acceptEdits> ...` (stdinText)
 *   - Resume:  adds `--resume <sessionId>` (stdinText)
 *   - extraDirs: each directory is passed as `--add-dir <dir>` (read access in plan mode, read/edit
 *     access in acceptEdits mode; without it Read/Glob outside the workspace are permission-denied).
 *   - allowedMcpTools (`<server>/<tool>`): granted as `--allowedTools mcp__<server>__<tool>`. Claude Code
 *     refuses every MCP call in plan mode, even allowlisted ones, so a read-only call that carries
 *     allowed MCP tools runs in dontAsk mode instead: read-only tools and the granted MCP tools work,
 *     anything that would need a permission prompt is denied. dontAsk still honors settings allow
 *     rules, so that mode also passes `--disallowedTools Edit,Write,NotebookEdit` (deny beats allow);
 *     a shell command runs only if read-only or pre-approved by settings, and the caller's read-only
 *     workspace-hash check still applies. MCP servers inherit this process's environment, so
 *     mcpEnvVars needs no Claude-specific flag.
 *   - Always spawns with shell: false via buildDirectSpawnSpec (unwraps npm .cmd shims directly to Node).
 *   - Parses system/init, assistant tool_use (omits toolError; AskUserQuestion -> needs_input),
 *     user tool_result (boolean toolError), structured error payloads, and result (preferring structured_output).
 */
import fs from "node:fs";
import {
  ERROR_CLASSES,
  buildDirectSpawnSpec,
  buildReviewReportOutputSchema,
  classifyErrorText,
  extractJsonFromText,
  findExecutableOnPath,
  findLastFinalOutputEvent,
  formatErrorPayload,
  parseNonJsonStreamLine,
} from "../driver-interface.mjs";

const ID = "claude-cli";
const SUPPORTS_PROVIDERS = Object.freeze(["claude", "anthropic"]);
const STRIPPED_ENV_KEYS = new Set(["claudecode", "claude_code_entrypoint"]);

function buildCleanChildEnv(env, extra = null) {
  const merged = { ...(env || {}), ...(extra || {}) };
  for (const key of Object.keys(merged)) {
    if (STRIPPED_ENV_KEYS.has(key.toLowerCase())) {
      delete merged[key];
    }
  }
  return merged;
}

const MCP_NAME_PART_RE = /^[A-Za-z0-9_-]+$/;

function buildMcpToolNames(allowedMcpTools) {
  const names = [];
  for (const entry of Array.isArray(allowedMcpTools) ? allowedMcpTools : []) {
    const str = String(entry || "").trim();
    const slash = str.indexOf("/");
    if (slash <= 0 || slash === str.length - 1) continue;
    const server = str.slice(0, slash).trim();
    const tool = str.slice(slash + 1).trim();
    if (!MCP_NAME_PART_RE.test(server) || !MCP_NAME_PART_RE.test(tool)) continue;
    names.push(`mcp__${server}__${tool}`);
  }
  return names;
}

function resolvePermissionMode(target, dispatchAction, mcpToolNames = []) {
  const isoMode = dispatchAction?.isolation?.mode || "read-only";
  if (isoMode === "read-only") {
    return mcpToolNames.length > 0 ? "dontAsk" : "plan";
  }
  const explicit = target?.options?.permissionMode;
  if (explicit && String(explicit).trim().length > 0) {
    return String(explicit).trim();
  }
  return "acceptEdits";
}

const FILE_EDIT_TOOLS = Object.freeze(["Edit", "Write", "NotebookEdit"]);

function buildToolPermissionArgs(mcpToolNames, permMode) {
  // One comma-joined value per flag: both flags are variadic and would swallow a following positional.
  if (mcpToolNames.length === 0) return [];
  const args = ["--allowedTools", mcpToolNames.join(",")];
  if (permMode === "dontAsk") {
    args.push("--disallowedTools", FILE_EDIT_TOOLS.join(","));
  }
  return args;
}

function buildExtraDirArgs(extraDirs) {
  return (Array.isArray(extraDirs) ? extraDirs : [])
    .filter((d) => typeof d === "string" && d.trim().length > 0)
    .flatMap((d) => ["--add-dir", d]);
}

function resolveEffort(target) {
  const opts = target?.options && typeof target.options === "object" ? target.options : {};
  return opts.effort || opts.reasoningEffort || null;
}

function resolveInlineSchema(outputSchemaPath, dispatchAction) {
  if (outputSchemaPath && fs.existsSync(outputSchemaPath)) {
    try {
      const raw = fs.readFileSync(outputSchemaPath, "utf8").replace(/^\uFEFF/, "").trim();
      if (raw) return JSON.stringify(JSON.parse(raw));
    } catch {}
  }
  if (outputSchemaPath) {
    return JSON.stringify(buildReviewReportOutputSchema(dispatchAction));
  }
  return null;
}

function probe(env = process.env) {
  const candidates =
    process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  const res = findExecutableOnPath(candidates, env);
  if (!res.found) {
    return {
      available: false,
      bin: null,
      errorClass: ERROR_CLASSES.MISSING_CLI,
      reason: "claude CLI not found on PATH",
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
  persistSession = true,
  extraDirs = [],
  allowedMcpTools = [],
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "claude.cmd" : "claude");
  const mcpToolNames = buildMcpToolNames(allowedMcpTools);
  const permMode = resolvePermissionMode(target, dispatchAction, mcpToolNames);
  const effort = resolveEffort(target);
  const schemaJsonInline = resolveInlineSchema(outputSchemaPath, dispatchAction);

  const rawArgs = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permMode,
    ...buildToolPermissionArgs(mcpToolNames, permMode),
    ...(persistSession === false ? ["--no-session-persistence"] : []),
    ...(target?.model ? ["--model", String(target.model)] : []),
    ...(effort ? ["--effort", String(effort)] : []),
    ...(schemaJsonInline ? ["--json-schema", schemaJsonInline] : []),
    ...buildExtraDirArgs(extraDirs),
  ];

  const spawnSpec = buildDirectSpawnSpec(bin, rawArgs, env);

  return {
    ...spawnSpec,
    rawArgs,
    cwd: workspaceRoot,
    env: buildCleanChildEnv(env, spawnSpec.env),
    stdinText: String(promptText ?? ""),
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
  extraDirs = [],
  allowedMcpTools = [],
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "claude.cmd" : "claude");
  const mcpToolNames = buildMcpToolNames(allowedMcpTools);
  const permMode = resolvePermissionMode(target, dispatchAction, mcpToolNames);
  const effort = resolveEffort(target);
  const schemaJsonInline = resolveInlineSchema(outputSchemaPath, dispatchAction);

  const rawArgs = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permMode,
    ...buildToolPermissionArgs(mcpToolNames, permMode),
    ...(target?.model ? ["--model", String(target.model)] : []),
    ...(effort ? ["--effort", String(effort)] : []),
    ...(schemaJsonInline ? ["--json-schema", schemaJsonInline] : []),
    ...buildExtraDirArgs(extraDirs),
    "--resume",
    String(sessionId),
  ];

  const spawnSpec = buildDirectSpawnSpec(bin, rawArgs, env);

  return {
    ...spawnSpec,
    rawArgs,
    cwd: workspaceRoot,
    env: buildCleanChildEnv(env, spawnSpec.env),
    stdinText: String(followUpPrompt ?? ""),
    usesOutputFile: false,
  };
}

function extractAskQuestion(input) {
  if (!input || typeof input !== "object") return "Claude requested user input";
  if (typeof input.question === "string" && input.question.trim()) return input.question.trim();
  if (Array.isArray(input.questions) && input.questions.length > 0) {
    const first = input.questions[0];
    if (typeof first === "string" && first.trim()) return first.trim();
    if (first && typeof first.question === "string" && first.question.trim()) {
      return first.question.trim();
    }
  }
  if (typeof input.prompt === "string" && input.prompt.trim()) return input.prompt.trim();
  try {
    return JSON.stringify(input).slice(0, 240);
  } catch {
    return "Claude requested user input";
  }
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

  if (obj.type === "system" && obj.subtype === "init" && obj.session_id) {
    return [{ kind: "session", sessionId: String(obj.session_id) }];
  }

  if (obj.type === "assistant") {
    const content = obj.message?.content ?? obj.content;
    if (!Array.isArray(content)) return [];
    const events = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use") {
        const name = String(block.name || "tool_use");
        if (name === "AskUserQuestion" || name.toLowerCase() === "ask_user_question") {
          events.push({
            kind: "needs_input",
            question: extractAskQuestion(block.input),
            source: ID,
          });
          continue;
        }
        let inputSig = "";
        if (block.input !== undefined) {
          try {
            inputSig = JSON.stringify(block.input).slice(0, 80);
          } catch {}
        }
        const toolSig = inputSig ? `${name}:${inputSig}` : name;
        if (state && typeof state === "object" && block.id) {
          state.toolCalls = state.toolCalls || {};
          state.toolCalls[block.id] = { toolName: name, toolSig };
        }
        events.push({
          kind: "progress",
          phase: "tool_use",
          summary: name,
          toolName: name,
          toolSig,
        });
      } else if (block.type === "text" && typeof block.text === "string") {
        if (state && typeof state === "object") {
          state.lastAssistantText = block.text;
        }
        events.push({
          kind: "progress",
          phase: "assistant",
          summary: block.text.slice(0, 160),
        });
      } else if (block.type === "thinking") {
        events.push({
          kind: "progress",
          phase: "thinking",
          summary: String(block.thinking || "thinking").slice(0, 160),
        });
      }
    }
    return events;
  }

  if (obj.type === "user") {
    const content = obj.message?.content ?? obj.content;
    if (!Array.isArray(content)) return [];
    const events = [];
    for (const block of content) {
      if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
      const tracked = block.tool_use_id && state?.toolCalls?.[block.tool_use_id];
      const toolName = tracked?.toolName || String(block.name || "tool_result");
      const toolSig = tracked?.toolSig || `${toolName}:${String(block.tool_use_id || "")}`;
      const toolError = Boolean(block.is_error);
      let summary = "";
      if (typeof block.content === "string") {
        summary = block.content.slice(0, 160);
      } else if (Array.isArray(block.content)) {
        summary = block.content
          .map((c) => (typeof c === "string" ? c : c?.text || ""))
          .join(" ")
          .slice(0, 160);
      }
      events.push({
        kind: "progress",
        phase: "tool_result",
        summary: summary || (toolError ? `${toolName} failed` : `${toolName} completed`),
        toolName,
        toolSig,
        toolError,
      });
    }
    return events;
  }

  if (obj.type === "result") {
    const isErr =
      Boolean(obj.is_error) ||
      obj.subtype === "error" ||
      obj.subtype === "error_during_execution" ||
      obj.subtype === "error_max_turns";
    if (isErr) {
      const errMsg =
        formatErrorPayload({
          ...obj,
          message: obj.message ?? (typeof obj.result === "string" ? obj.result : undefined),
          detail: obj.detail ?? obj.subtype,
        }) || "claude_error";
      return [{ kind: "error", ...classifyErrorText(errMsg) }];
    }

    const structuredOutput =
      obj.structured_output &&
      typeof obj.structured_output === "object" &&
      !Array.isArray(obj.structured_output)
        ? obj.structured_output
        : null;
    const text =
      typeof obj.result === "string"
        ? obj.result
        : typeof state?.lastAssistantText === "string"
        ? state.lastAssistantText
        : "";
    const usage = obj.usage || null;
    const stopReason = typeof obj.stop_reason === "string" ? obj.stop_reason : null;
    if (state && typeof state === "object") {
      state.structuredOutput = structuredOutput;
      state.lastFinalText = text;
      if (usage) state.usage = usage;
    }
    return [{ kind: "final_output", text, structuredOutput, usage, stopReason }];
  }

  if (obj.type === "error") {
    const errMsg = formatErrorPayload(obj) || "claude_error";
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
  if (
    typeof opts?.streamState?.lastAssistantText === "string" &&
    opts.streamState.lastAssistantText.trim().length > 0
  ) {
    const parsed = extractJsonFromText(opts.streamState.lastAssistantText);
    if (parsed) return parsed;
  }
  return null;
}

export const ClaudeCliDriver = Object.freeze({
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
