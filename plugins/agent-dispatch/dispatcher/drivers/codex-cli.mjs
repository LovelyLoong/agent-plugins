/**
 * Codex CLI Provider Driver (codex-cli).
 *
 * Empirically verified against Codex CLI:
 *   - Initial exec: `codex exec -s <sandbox> --skip-git-repo-check --json ... -C <workspaceRoot> -`
 *   - Resume exec:  `codex exec resume --skip-git-repo-check --json ... <sessionId> -` (NO -s / NO -C; cwd=workspaceRoot)
 *   - Always spawns with shell: false via buildDirectSpawnSpec (unwraps npm .cmd shims directly to Node).
 *   - Item errors matching /deprecated/i MUST emit warning (never fatal error).
 *   - Omits toolError on item.started/item.updated; sets boolean toolError only on item.completed.
 *   - Prefers outputFilePath (-o) BOM-stripped JSON, falling back to last final_output stream event.
 *   - extraDirs: both sandboxes can already read outside the workspace, so read-only runs need no
 *     flag; workspace-write runs pass `--add-dir <dir>` so the extra directories are writable too.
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

const ID = "codex-cli";
const SUPPORTS_PROVIDERS = Object.freeze(["codex", "openai", "gpt"]);

function resolveSandboxMode(dispatchAction) {
  const mode = dispatchAction?.isolation?.mode || "read-only";
  return mode === "read-only" ? "read-only" : "workspace-write";
}

function buildExtraDirArgs(extraDirs, sandboxMode) {
  if (sandboxMode === "read-only") return [];
  return (Array.isArray(extraDirs) ? extraDirs : [])
    .filter((d) => typeof d === "string" && d.trim().length > 0)
    .flatMap((d) => ["--add-dir", d]);
}

function buildMcpConfigArgs(allowedMcpTools, mcpEnvVars) {
  const out = [];
  const safeKeyRe = /^[A-Za-z0-9_-]+$/;
  for (const entry of Array.isArray(allowedMcpTools) ? allowedMcpTools : []) {
    const str = String(entry || "").trim();
    const slash = str.indexOf("/");
    if (slash <= 0 || slash === str.length - 1) continue;
    const server = str.slice(0, slash).trim();
    const tool = str.slice(slash + 1).trim();
    if (!safeKeyRe.test(server) || !safeKeyRe.test(tool)) continue;
    out.push("-c", `mcp_servers.${server}.tools.${tool}.approval_mode="approve"`);
  }
  if (mcpEnvVars && typeof mcpEnvVars === "object" && !Array.isArray(mcpEnvVars)) {
    for (const [server, vars] of Object.entries(mcpEnvVars)) {
      if (!safeKeyRe.test(server) || !Array.isArray(vars)) continue;
      const cleanVars = vars.map((v) => String(v || "").trim()).filter(Boolean);
      if (cleanVars.length === 0) continue;
      out.push("-c", `mcp_servers.${server}.env_vars=[${cleanVars.map((v) => JSON.stringify(v)).join(",")}]`);
    }
  }
  return out;
}

function readModelOptions(target) {
  const opts = target?.options && typeof target.options === "object" ? target.options : {};
  const reasoningEffort = opts.reasoningEffort || opts.effort || null;
  const serviceTier = opts.serviceTier || null;
  return { reasoningEffort, serviceTier };
}

function probe(env = process.env) {
  const candidates =
    process.platform === "win32" ? ["codex.cmd", "codex.exe", "codex"] : ["codex"];
  const res = findExecutableOnPath(candidates, env);
  if (!res.found) {
    return {
      available: false,
      bin: null,
      errorClass: ERROR_CLASSES.MISSING_CLI,
      reason: "codex CLI not found on PATH",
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
  outputFilePath = null,
  promptFilePath: _promptFilePath = null,
  workspaceRoot = process.cwd(),
  persistSession = true,
  extraDirs = [],
  allowedMcpTools = [],
  mcpEnvVars = {},
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "codex.cmd" : "codex");
  const sandboxMode = resolveSandboxMode(dispatchAction);
  const { reasoningEffort, serviceTier } = readModelOptions(target);

  const rawArgs = [
    "exec",
    "-s",
    sandboxMode,
    "--skip-git-repo-check",
    "--json",
    ...(persistSession ? [] : ["--ephemeral"]),
    ...(target?.model ? ["-m", String(target.model)] : []),
    ...(reasoningEffort ? ["-c", `model_reasoning_effort="${reasoningEffort}"`] : []),
    ...(serviceTier ? ["-c", `service_tier="${serviceTier}"`] : []),
    ...buildMcpConfigArgs(allowedMcpTools, mcpEnvVars),
    ...(outputSchemaPath ? ["--output-schema", outputSchemaPath] : []),
    ...(outputFilePath ? ["-o", outputFilePath] : []),
    ...buildExtraDirArgs(extraDirs, sandboxMode),
    "-C",
    workspaceRoot,
    "-",
  ];

  const spawnSpec = buildDirectSpawnSpec(bin, rawArgs, env);

  return {
    ...spawnSpec,
    rawArgs,
    cwd: workspaceRoot,
    env: { ...env, ...(spawnSpec.env || {}) },
    stdinText: String(promptText ?? ""),
    usesOutputFile: Boolean(outputFilePath),
  };
}

function buildResumeCommand({
  target,
  sessionId,
  followUpPrompt = "",
  outputSchemaPath = null,
  outputFilePath = null,
  promptFilePath: _promptFilePath = null,
  workspaceRoot = process.cwd(),
  allowedMcpTools = [],
  mcpEnvVars = {},
  env = process.env,
} = {}) {
  const probed = probe(env);
  const bin = probed.bin || (process.platform === "win32" ? "codex.cmd" : "codex");
  const { reasoningEffort, serviceTier } = readModelOptions(target);

  // Verified from `codex exec resume --help`: no -s and no -C; pass cwd: workspaceRoot
  const rawArgs = [
    "exec",
    "resume",
    "--skip-git-repo-check",
    "--json",
    ...(target?.model ? ["-m", String(target.model)] : []),
    ...(reasoningEffort ? ["-c", `model_reasoning_effort="${reasoningEffort}"`] : []),
    ...(serviceTier ? ["-c", `service_tier="${serviceTier}"`] : []),
    ...buildMcpConfigArgs(allowedMcpTools, mcpEnvVars),
    ...(outputSchemaPath ? ["--output-schema", outputSchemaPath] : []),
    ...(outputFilePath ? ["-o", outputFilePath] : []),
    String(sessionId),
    "-",
  ];

  const spawnSpec = buildDirectSpawnSpec(bin, rawArgs, env);

  return {
    ...spawnSpec,
    rawArgs,
    cwd: workspaceRoot,
    env: { ...env, ...(spawnSpec.env || {}) },
    stdinText: String(followUpPrompt ?? ""),
    usesOutputFile: Boolean(outputFilePath),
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

  if (obj.type === "thread.started" && obj.thread_id) {
    return [{ kind: "session", sessionId: String(obj.thread_id) }];
  }

  if (obj.type === "turn.started") {
    return [{ kind: "progress", phase: "turn_started", summary: "turn started" }];
  }

  if (
    obj.type === "item.started" ||
    obj.type === "item.updated" ||
    obj.type === "item.completed"
  ) {
    const item = obj.item && typeof obj.item === "object" ? obj.item : {};
    const itemType = String(item.type || "");
    const isCompleted = obj.type === "item.completed";

    if (itemType === "error") {
      const msg =
        formatErrorPayload({
          ...obj,
          ...item,
          error: item.error ?? obj.error,
          message: item.message ?? item.text ?? obj.message,
        }) || "codex item error";
      if (/deprecated/i.test(msg)) {
        return [{ kind: "warning", message: String(item.message || item.text || msg) }];
      }
      return [{ kind: "error", ...classifyErrorText(msg) }];
    }

    if (itemType === "agent_message") {
      const text = String(item.text ?? item.content ?? "");
      const events = [
        {
          kind: "progress",
          phase: "agent_message",
          summary: text.slice(0, 160) || "agent message",
        },
      ];
      if (isCompleted && text.trim().length > 0) {
        if (state && typeof state === "object") {
          state.lastFinalText = text;
        }
        events.push({ kind: "final_output", text });
      }
      return events;
    }

    if (itemType === "command_execution") {
      const command = String(item.command || "");
      const toolName = "command_execution";
      const toolSig = command ? `${toolName}:${command.slice(0, 120)}` : toolName;
      const evt = {
        kind: "progress",
        phase: "command_execution",
        summary: command.slice(0, 160) || "command execution",
        toolName,
        toolSig,
      };
      if (isCompleted) {
        evt.toolError = Boolean(
          (typeof item.exit_code === "number" && item.exit_code !== 0) ||
            item.status === "failed" ||
            item.status === "error"
        );
      }
      return [evt];
    }

    if (itemType === "mcp_tool_call") {
      const toolName = String(item.tool || item.name || item.server || "mcp_tool_call");
      let argHint = "";
      if (item.arguments !== undefined) {
        try {
          argHint = JSON.stringify(item.arguments).slice(0, 80);
        } catch {}
      }
      const toolSig = argHint ? `${toolName}:${argHint}` : toolName;
      const evt = {
        kind: "progress",
        phase: "mcp_tool_call",
        summary: toolName,
        toolName,
        toolSig,
      };
      if (isCompleted) {
        evt.toolError = Boolean(
          item.status === "failed" || item.status === "error" || Boolean(item.error)
        );
      }
      return [evt];
    }

    if (itemType === "file_change") {
      const paths = Array.isArray(item.changes)
        ? item.changes
            .map((c) => (c && typeof c === "object" ? c.path || "" : String(c || "")))
            .filter(Boolean)
            .join(", ")
        : String(item.path || "");
      const toolName = "file_change";
      const toolSig = paths ? `${toolName}:${paths.slice(0, 100)}` : toolName;
      const evt = {
        kind: "progress",
        phase: "file_change",
        summary: paths.slice(0, 160) || "file change",
        toolName,
        toolSig,
      };
      if (isCompleted) {
        evt.toolError = Boolean(item.status === "failed" || item.status === "error");
      }
      return [evt];
    }

    if (itemType === "reasoning") {
      return [
        {
          kind: "progress",
          phase: "reasoning",
          summary: String(item.text || "reasoning").slice(0, 160),
        },
      ];
    }

    return [
      {
        kind: "progress",
        phase: itemType || obj.type,
        summary: String(item.text || item.name || itemType || "item").slice(0, 160),
      },
    ];
  }

  if (obj.type === "turn.completed") {
    if (state && typeof state === "object" && obj.usage) {
      state.usage = obj.usage;
    }
    return [{ kind: "progress", phase: "turn_completed", summary: "turn completed" }];
  }

  if (obj.type === "turn.failed" || obj.type === "error") {
    const msg = formatErrorPayload(obj) || "codex turn failed";
    if (/deprecated/i.test(msg)) {
      return [{ kind: "warning", message: String(obj.message || obj.error?.message || msg) }];
    }
    return [{ kind: "error", ...classifyErrorText(msg) }];
  }

  return [];
}

function extractFinalOutput(opts = {}) {
  if (opts?.outputFilePath && fs.existsSync(opts.outputFilePath)) {
    try {
      const raw = fs.readFileSync(opts.outputFilePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = extractJsonFromText(raw);
      if (parsed) return parsed;
    } catch {}
  }

  const finalEvt = findLastFinalOutputEvent(opts);
  if (
    finalEvt?.structuredOutput &&
    typeof finalEvt.structuredOutput === "object" &&
    !Array.isArray(finalEvt.structuredOutput)
  ) {
    return finalEvt.structuredOutput;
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

export const CodexCliDriver = Object.freeze({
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
