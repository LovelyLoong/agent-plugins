/**
 * MCP Transport (`transport: "mcp"`).
 *
 * Newline-delimited stdio JSON-RPC 2.0 MCP client:
 *   initialize -> notifications/initialized -> tools/call
 *
 * Security & Windows invariants:
 * - NEVER uses `shell: true`; spawns via `findExecutableOnPath` + `buildDirectSpawnSpec` + `windowsHide: true`.
 * - Uses `readline` with `crlfDelay: Infinity` for CRLF safety.
 * - Immediately rejects pending RPC calls on early child exit, attaching bounded stderr.
 * - Enforces timeout + `terminateProcessTree` cleanup so no orphan MCP processes survive.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  buildDirectSpawnSpec,
  findExecutableOnPath,
  normSlash,
  terminateProcessTree,
} from "../core/dispatch-bridge.mjs";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_STDERR_BYTES = 32 * 1024;
const GRACEFUL_CLOSE_MS = 200;

function resolveServerBin(rawCommand, { baseDir, cwd, env }) {
  const cmd = String(rawCommand || "").trim();
  if (!cmd) {
    return { found: false, path: null, error: "MCP server config is missing 'command'." };
  }
  if (cmd === "node" || cmd === "${node}" || cmd === process.execPath) {
    return { found: true, path: process.execPath };
  }
  if (!path.isAbsolute(cmd) && (cmd.includes("/") || cmd.includes("\\"))) {
    for (const base of [baseDir, cwd].filter(Boolean)) {
      const candidate = path.resolve(base, cmd);
      const found = findExecutableOnPath(candidate, env);
      if (found.found) return found;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { found: true, path: candidate };
      }
    }
  }
  const found = findExecutableOnPath(cmd, env);
  if (found.found) return found;
  return { found: false, path: null, error: `MCP server command '${cmd}' not found on PATH.` };
}

function resolveServerArg(arg, { baseDir, cwd }) {
  const s = String(arg ?? "");
  if (s === "${node}") return process.execPath;
  if (!s || path.isAbsolute(s)) return s;

  const looksLikeScriptPath =
    s.startsWith("./") ||
    s.startsWith("../") ||
    s.startsWith(".\\") ||
    s.startsWith("..\\") ||
    /\.(?:mjs|cjs|js|ts|py|cmd|bat|ps1|sh)$/i.test(s);

  if (looksLikeScriptPath) {
    for (const base of [baseDir, cwd].filter(Boolean)) {
      const candidate = path.resolve(base, s);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return s;
}

function createStderrBuffer(maxBytes) {
  const chunks = [];
  let total = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (total >= maxBytes) return;
      const rem = maxBytes - total;
      if (buf.length <= rem) {
        chunks.push(buf);
        total += buf.length;
      } else {
        chunks.push(buf.subarray(0, rem));
        total += rem;
      }
    },
    text() {
      return Buffer.concat(chunks).toString("utf8").trim();
    },
  };
}

/**
 * Low-level stdio JSON-RPC 2.0 MCP tool call client.
 *
 * @param {object} opts
 * @param {object} opts.server - `{ command, args?, env?, cwd?, _source? }`
 * @param {string} opts.tool - MCP tool name
 * @param {object} [opts.args] - Tool arguments object
 * @param {string} [opts.cwd] - Working directory for spawned MCP process
 * @param {string} [opts.baseDir] - Base directory for resolving relative script arguments
 * @param {object} [opts.env] - Environment map
 * @param {number} [opts.timeoutMs] - Overall RPC timeout in milliseconds
 * @param {AbortSignal} [opts.signal] - Optional abort signal
 */
export async function callStdioMcpTool({
  server,
  tool,
  args = {},
  cwd = process.cwd(),
  baseDir = null,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = null,
} = {}) {
  if (!server || typeof server !== "object") {
    const err = new Error("MCP transport requires a valid server configuration.");
    err.code = "MCP_MISSING_SERVER";
    throw err;
  }
  if (typeof tool !== "string" || !tool.trim()) {
    const err = new Error("MCP transport requires a non-empty 'tool' name.");
    err.code = "MCP_MISSING_TOOL";
    throw err;
  }

  const effectiveCwd = server.cwd ? path.resolve(cwd, server.cwd) : path.resolve(cwd);
  const effectiveBaseDir = server._source
    ? path.dirname(path.resolve(server._source))
    : baseDir
    ? path.resolve(baseDir)
    : effectiveCwd;

  const spawnEnv = {
    ...(env || process.env),
    ...(server.env && typeof server.env === "object" ? server.env : {}),
  };

  const binRes = resolveServerBin(server.command, {
    baseDir: effectiveBaseDir,
    cwd: effectiveCwd,
    env: spawnEnv,
  });
  if (!binRes.found) {
    const err = new Error(binRes.error);
    err.code = "MCP_BIN_NOT_FOUND";
    throw err;
  }

  const rawArgs = Array.isArray(server.args) ? server.args : [];
  const resolvedArgs = rawArgs.map((a) =>
    resolveServerArg(a, { baseDir: effectiveBaseDir, cwd: effectiveCwd })
  );
  const spec = buildDirectSpawnSpec(binRes.path, resolvedArgs, spawnEnv);

  const effectiveTimeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : DEFAULT_TIMEOUT_MS;

  const child = spawn(spec.bin, spec.args, {
    cwd: effectiveCwd,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
    detached: process.platform !== "win32",
  });

  const stderrBuf = createStderrBuffer(MAX_STDERR_BYTES);
  const pending = new Map();
  let nextId = 1;
  let closed = false;
  let closeInfo = { code: null, signal: null };
  let timedOut = false;
  let aborted = false;

  const closePromise = new Promise((resolve) => {
    child.once("close", (code, sig) => {
      closed = true;
      closeInfo = { code, signal: sig };
      const stderrText = stderrBuf.text();
      if (pending.size > 0) {
        const suffix = stderrText ? ` | stderr: ${stderrText}` : "";
        const err = new Error(
          `MCP server exited prematurely (code=${code}, signal=${sig})${suffix}`
        );
        err.code = "MCP_EARLY_EXIT";
        err.exitCode = code;
        err.stderr = stderrText;
        for (const [, entry] of pending) {
          entry.reject(err);
        }
        pending.clear();
      }
      resolve(closeInfo);
    });
  });

  child.on("error", (spawnErr) => {
    const err = new Error(`MCP server spawn error: ${spawnErr?.message || String(spawnErr)}`);
    err.code = "MCP_SPAWN_ERROR";
    err.stderr = stderrBuf.text();
    for (const [, entry] of pending) {
      entry.reject(err);
    }
    pending.clear();
  });

  child.stdin?.on("error", () => {});
  child.stderr?.on("data", (chunk) => stderrBuf.push(chunk));

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.id === undefined || msg.id === null) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) {
      const rpcErr = new Error(
        `MCP JSON-RPC error (${msg.error.code ?? "unknown"}): ${msg.error.message || JSON.stringify(msg.error)}`
      );
      rpcErr.code = "MCP_RPC_ERROR";
      rpcErr.rpcCode = msg.error.code;
      rpcErr.rpcData = msg.error.data;
      rpcErr.stderr = stderrBuf.text();
      entry.reject(rpcErr);
    } else {
      entry.resolve(msg.result);
    }
  });

  const rejectAll = (err) => {
    for (const [, entry] of pending) {
      entry.reject(err);
    }
    pending.clear();
  };

  const timer = setTimeout(() => {
    timedOut = true;
    const stderrText = stderrBuf.text();
    const err = new Error(
      `MCP tool '${tool}' timed out after ${effectiveTimeout}ms${stderrText ? ` | stderr: ${stderrText}` : ""}`
    );
    err.code = "MCP_TIMEOUT";
    err.timedOut = true;
    err.stderr = stderrText;
    rejectAll(err);
    if (child.pid) {
      void terminateProcessTree(child.pid);
    }
  }, effectiveTimeout);
  timer.unref?.();

  const onAbort = () => {
    aborted = true;
    const err = new Error(`MCP tool '${tool}' aborted.`);
    err.code = "MCP_ABORTED";
    err.stderr = stderrBuf.text();
    rejectAll(err);
    if (child.pid) {
      void terminateProcessTree(child.pid);
    }
  };

  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const sendFrame = (payload) => {
    if (closed || !child.stdin || child.stdin.destroyed) {
      const stderrText = stderrBuf.text();
      const err = new Error(
        `Cannot write to closed MCP server stdin${stderrText ? ` | stderr: ${stderrText}` : ""}`
      );
      err.code = "MCP_EARLY_EXIT";
      err.stderr = stderrText;
      throw err;
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
  };

  const sendRequest = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (closed) {
        const stderrText = stderrBuf.text();
        const err = new Error(
          `MCP server already closed before '${method}'${stderrText ? ` | stderr: ${stderrText}` : ""}`
        );
        err.code = "MCP_EARLY_EXIT";
        err.stderr = stderrText;
        reject(err);
        return;
      }
      pending.set(id, { resolve, reject, method });
      try {
        sendFrame({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  };

  let callSucceeded = false;
  try {
    const initResult = await sendRequest("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "agent-flow", version: "1.0.0" },
    });

    sendFrame({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    });

    const toolResult = await sendRequest("tools/call", {
      name: tool,
      arguments: args && typeof args === "object" ? args : {},
    });

    callSucceeded = true;
    return {
      initResult,
      result: toolResult,
      stderr: stderrBuf.text(),
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      try {
        signal.removeEventListener("abort", onAbort);
      } catch {}
    }
    try {
      rl.close();
    } catch {}
    try {
      child.stdin?.end();
    } catch {}

    if (!closed && child.pid) {
      if (timedOut || aborted || !callSucceeded) {
        await terminateProcessTree(child.pid);
      } else {
        await Promise.race([
          closePromise,
          new Promise((resolve) => {
            const t = setTimeout(resolve, GRACEFUL_CLOSE_MS);
            t.unref?.();
          }),
        ]);
        if (!closed && child.pid) {
          await terminateProcessTree(child.pid);
        }
      }
    }
  }
}

function parseMcpToolResult(result) {
  if (!result || typeof result !== "object") {
    return { output: result ?? null, text: "" };
  }
  const contentList = Array.isArray(result.content) ? result.content : [];
  const textParts = [];
  for (const item of contentList) {
    if (item && item.type === "text" && typeof item.text === "string") {
      textParts.push(item.text);
    }
  }
  const joinedText = textParts.join("\n").trim();

  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { output: result.structuredContent, text: joinedText };
  }
  if (joinedText) {
    try {
      const parsed = JSON.parse(joinedText);
      return { output: parsed, text: joinedText };
    } catch {
      return { output: { text: joinedText, content: contentList }, text: joinedText };
    }
  }
  return { output: contentList.length > 0 ? { content: contentList } : {}, text: "" };
}

function substituteFixedArgValue(value, workspaceStr) {
  if (typeof value === "string") {
    if (value === "$workspace") return workspaceStr;
    return value.replace(/\$workspace\b/g, workspaceStr);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteFixedArgValue(item, workspaceStr));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteFixedArgValue(v, workspaceStr);
    }
    return out;
  }
  return value;
}

export async function execute(action, input = {}, ctx = {}) {
  const startedAt = Date.now();
  const workspaceDir = path.resolve(ctx.workspaceDir || process.cwd());
  const baseDir = action?._source ? path.dirname(path.resolve(action._source)) : workspaceDir;

  let serverConfig = action?.server && typeof action.server === "object" ? action.server : null;
  if (!serverConfig && action?.serverRef) {
    if (typeof ctx?.registry?.getMcpServerConfig === "function") {
      serverConfig = ctx.registry.getMcpServerConfig(action.serverRef);
    }
  }

  if (!serverConfig) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: action?.serverRef
        ? `MCP serverRef '${action.serverRef}' could not be resolved from registry.`
        : "MCP action requires either 'server' or 'serverRef'.",
      meta: {
        serverRef: action?.serverRef ?? null,
        tool: action?.tool ?? null,
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }

  const toolName = action?.tool || action?.toolName;
  if (typeof toolName !== "string" || !toolName.trim()) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "MCP action requires a non-empty 'tool' name.",
      meta: {
        serverRef: action?.serverRef ?? null,
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }

  const rawInput = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  let filteredInput = rawInput;
  if (Array.isArray(action.allowedInputKeys)) {
    const allowedSet = new Set(action.allowedInputKeys.map((k) => String(k)));
    filteredInput = {};
    for (const [k, v] of Object.entries(rawInput)) {
      if (allowedSet.has(k)) {
        filteredInput[k] = v;
      }
    }
  }
  const fixedArgs =
    action.fixedArgs && typeof action.fixedArgs === "object" && !Array.isArray(action.fixedArgs)
      ? substituteFixedArgValue(action.fixedArgs, normSlash(workspaceDir))
      : {};
  const toolArgs = {
    ...(action.defaultArgs && typeof action.defaultArgs === "object" ? action.defaultArgs : {}),
    ...filteredInput,
    ...fixedArgs,
  };

  const timeoutMs = Number(action.timeoutMs ?? ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const { result, stderr } = await callStdioMcpTool({
      server: serverConfig,
      tool: toolName,
      args: toolArgs,
      cwd: action.cwd ? path.resolve(workspaceDir, action.cwd) : workspaceDir,
      baseDir,
      env: ctx.env || process.env,
      timeoutMs,
      signal: ctx.signal || null,
    });

    const durationMs = Math.max(1, Date.now() - startedAt);
    const { output, text } = parseMcpToolResult(result);
    const isErrorFlag = Boolean(result?.isError);
    const explicitFail =
      output &&
      typeof output === "object" &&
      (output.outcome === "fail" || output.outcome === "error");

    if (isErrorFlag || explicitFail) {
      const outcome =
        output && typeof output === "object" && output.outcome === "error" ? "error" : "fail";
      const errMsg =
        (output && typeof output === "object" && typeof output.error === "string" && output.error) ||
        (output &&
          typeof output === "object" &&
          Array.isArray(output.errors) &&
          output.errors.length > 0 &&
          String(output.errors[0])) ||
        text ||
        `MCP tool '${toolName}' returned error.`;
      return {
        ok: false,
        output,
        outcome,
        error: errMsg,
        meta: {
          serverRef: action.serverRef ?? null,
          tool: toolName,
          isError: isErrorFlag,
          cwd: normSlash(workspaceDir),
          stderr,
          durationMs,
        },
      };
    }

    return {
      ok: true,
      output,
      outcome: "pass",
      meta: {
        serverRef: action.serverRef ?? null,
        tool: toolName,
        isError: false,
        cwd: normSlash(workspaceDir),
        stderr,
        durationMs,
      },
    };
  } catch (err) {
    const durationMs = Math.max(1, Date.now() - startedAt);
    const isTimeout = Boolean(err?.timedOut || err?.code === "MCP_TIMEOUT");
    return {
      ok: false,
      output: null,
      outcome: isTimeout ? "timeout" : "error",
      error: err?.message || String(err),
      meta: {
        code: err?.code ?? null,
        serverRef: action.serverRef ?? null,
        tool: toolName,
        timedOut: isTimeout,
        stderr: err?.stderr ?? "",
        durationMs,
      },
    };
  }
}
