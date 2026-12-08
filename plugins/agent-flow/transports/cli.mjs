/**
 * CLI Transport (`transport: "cli"`).
 *
 * Security & Windows invariants:
 * - NEVER uses `shell: true`.
 * - Interpolates `{{var}}` per-argument (never shell-joined).
 * - Resolves binaries via `findExecutableOnPath` + `buildDirectSpawnSpec` (unwrapping
 *   npm `.cmd` shims directly to `process.execPath` or using delayed-expansion `ComSpec`).
 * - Always passes `windowsHide: true`.
 * - Bounded stdout/stderr capture.
 * - Full process-tree termination via `terminateProcessTree` on timeout or abort.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  buildDirectSpawnSpec,
  findExecutableOnPath,
  normSlash,
  terminateProcessTree,
} from "../core/dispatch-bridge.mjs";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const CLI_RESERVED_META_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "exitCode",
  "signal",
  "timedOut",
  "aborted",
  "durationMs",
  "stderr",
  "stdoutTruncated",
  "stderrTruncated",
  "bin",
  "cwd",
]);

function extractForwardedOutputMeta(action, parsedOutput) {
  const mode = action?.forwardOutputMeta;
  if (mode !== true && !Array.isArray(mode)) return null;
  if (!parsedOutput || typeof parsedOutput !== "object" || Array.isArray(parsedOutput)) return null;
  const rawMeta = parsedOutput.meta;
  if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) return null;

  const allowSet = Array.isArray(mode)
    ? new Set(mode.filter((k) => typeof k === "string" && k.trim().length > 0))
    : null;

  const merged = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(rawMeta)) {
    if (CLI_RESERVED_META_KEYS.has(k)) continue;
    if (allowSet && !allowSet.has(k)) continue;
    if (v === undefined) continue;
    merged[k] = v;
    hasAny = true;
  }
  return hasAny ? merged : null;
}

function getByPath(obj, keyPath) {
  if (!obj || typeof obj !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, keyPath)) {
    return obj[keyPath];
  }
  const parts = String(keyPath).split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function formatInterpolatedValue(val) {
  if (val === undefined || val === null) return "";
  if (typeof val === "object") {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

function interpolateArg(template, input, builtins) {
  let str = String(template ?? "");
  str = str.replace(/\$\{(node|workspace|actionDir)\}/g, (_, token) => {
    if (token === "node") return builtins.node;
    if (token === "workspace") return builtins.workspace;
    if (token === "actionDir") return builtins.actionDir;
    return "";
  });
  return str.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, keyPath) => {
    return formatInterpolatedValue(getByPath(input, keyPath));
  });
}

function createBoundedCollector(maxBytes) {
  const chunks = [];
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        totalBytes += buf.length;
      } else {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      }
    },
    toString() {
      return Buffer.concat(chunks).toString("utf8");
    },
    get truncated() {
      return truncated;
    },
    get bytes() {
      return totalBytes;
    },
  };
}

function resolveExecutable(rawBin, { actionDir, cwd, env }) {
  const trimmed = String(rawBin || "").trim();
  if (!trimmed) {
    return { found: false, path: null, error: "CLI action has an empty executable." };
  }
  if (trimmed === "node" || trimmed === "${node}" || trimmed === process.execPath) {
    return { found: true, path: process.execPath };
  }

  // Relative path with separators: try resolving against actionDir first, then cwd.
  if (!path.isAbsolute(trimmed) && (trimmed.includes("/") || trimmed.includes("\\"))) {
    const bases = [actionDir, cwd].filter(Boolean);
    for (const base of bases) {
      const candidate = path.resolve(base, trimmed);
      const found = findExecutableOnPath(candidate, env);
      if (found.found) return found;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { found: true, path: candidate };
      }
    }
  }

  const direct = findExecutableOnPath(trimmed, env);
  if (direct.found) return direct;

  return {
    found: false,
    path: null,
    error: `Executable '${trimmed}' was not found on PATH.`,
  };
}

function parseCliOutput(rawStdout, parseJson) {
  const trimmed = rawStdout.replace(/^\uFEFF/, "").trim();
  if (parseJson !== false && trimmed.length > 0) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall back to plain text wrapper below.
    }
  }
  return { text: trimmed };
}

export async function execute(action, input = {}, ctx = {}) {
  const startedAt = Date.now();
  const workspaceDir = path.resolve(ctx.workspaceDir || process.cwd());
  const actionDir = action?._source ? path.dirname(path.resolve(action._source)) : workspaceDir;
  const builtins = {
    node: process.execPath,
    workspace: workspaceDir,
    actionDir,
  };

  const explicitBin =
    typeof action?.bin === "string" && action.bin.trim().length > 0
      ? action.bin.trim()
      : typeof action?.command === "string" && action.command.trim().length > 0
      ? action.command.trim()
      : null;

  let rawBinToken;
  let rawArgs;
  if (explicitBin) {
    rawBinToken = explicitBin;
    rawArgs = Array.isArray(action?.args)
      ? action.args
      : Array.isArray(action?.argv)
      ? action.argv
      : [];
  } else if (Array.isArray(action?.argv) && action.argv.length > 0) {
    rawBinToken = String(action.argv[0] ?? "").trim();
    rawArgs = action.argv.slice(1);
  } else {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "CLI action requires 'bin'/'command' (with optional 'args'/'argv') or a non-empty 'argv' array.",
      meta: { durationMs: Math.max(1, Date.now() - startedAt) },
    };
  }

  const baseEnv = ctx.env ? { ...ctx.env } : { ...process.env };
  const spawnEnv = { ...baseEnv };
  if (action.env && typeof action.env === "object") {
    for (const [k, v] of Object.entries(action.env)) {
      if (v !== undefined && v !== null) {
        spawnEnv[k] = interpolateArg(v, input, builtins);
      }
    }
  }

  const cwd = action.cwd
    ? path.resolve(workspaceDir, interpolateArg(action.cwd, input, builtins))
    : workspaceDir;

  const interpolatedBin =
    rawBinToken === "node" || rawBinToken === "${node}"
      ? process.execPath
      : interpolateArg(rawBinToken, input, builtins);

  const binRes = resolveExecutable(interpolatedBin, { actionDir, cwd, env: spawnEnv });
  if (!binRes.found) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: binRes.error,
      meta: {
        bin: interpolatedBin,
        cwd: normSlash(cwd),
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }

  const interpolatedArgs = rawArgs.map((arg) => interpolateArg(arg, input, builtins));
  const spec = buildDirectSpawnSpec(binRes.path, interpolatedArgs, spawnEnv);

  const timeoutMsRaw = Number(action.timeoutMs ?? ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : DEFAULT_TIMEOUT_MS;
  const maxOutputBytesRaw = Number(action.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const maxOutputBytes =
    Number.isFinite(maxOutputBytesRaw) && maxOutputBytesRaw > 0
      ? maxOutputBytesRaw
      : DEFAULT_MAX_OUTPUT_BYTES;

  const hasStdinPayload = action.stdin !== undefined && action.stdin !== null;

  return await new Promise((resolve) => {
    const stdoutCol = createBoundedCollector(maxOutputBytes);
    const stderrCol = createBoundedCollector(maxOutputBytes);

    let child;
    try {
      child = spawn(spec.bin, spec.args, {
        cwd,
        env: spec.env,
        stdio: [hasStdinPayload ? "pipe" : "ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolve({
        ok: false,
        output: null,
        outcome: "error",
        error: `Failed to spawn CLI process: ${err?.message || String(err)}`,
        meta: {
          bin: normSlash(binRes.path),
          cwd: normSlash(cwd),
          durationMs: Math.max(1, Date.now() - startedAt),
        },
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killStarted = false;

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (ctx.signal && onAbort) {
        try {
          ctx.signal.removeEventListener("abort", onAbort);
        } catch {}
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(result);
    };

    const triggerTermination = async (reason) => {
      if (killStarted) return;
      killStarted = true;
      if (reason === "timeout") timedOut = true;
      if (reason === "abort") aborted = true;

      if (child.pid) {
        await terminateProcessTree(child.pid);
      }

      // Ensure we never hang if stdout/stderr pipes stay open after tree kill.
      const graceTimer = setTimeout(() => {
        const stderrText = stderrCol.toString().trim();
        const stdoutText = stdoutCol.toString();
        finish({
          ok: false,
          output: parseCliOutput(stdoutText, action.parseJson),
          outcome: timedOut ? "timeout" : "error",
          error: timedOut
            ? `CLI action timed out after ${timeoutMs}ms.`
            : "CLI action was aborted.",
          meta: {
            exitCode: child.exitCode,
            signal: child.signalCode,
            timedOut,
            aborted,
            durationMs: Math.max(1, Date.now() - startedAt),
            stderr: stderrText,
            stdoutTruncated: stdoutCol.truncated,
            stderrTruncated: stderrCol.truncated,
          },
        });
      }, 500);
      graceTimer.unref?.();
    };

    const timer = setTimeout(() => {
      void triggerTermination("timeout");
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      void triggerTermination("abort");
    };
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        void triggerTermination("abort");
      } else {
        ctx.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (hasStdinPayload && child.stdin) {
      child.stdin.on("error", () => {});
      try {
        const payload =
          action.stdin === "json"
            ? JSON.stringify(input ?? {})
            : interpolateArg(action.stdin, input, builtins);
        child.stdin.end(payload, "utf8");
      } catch {
        try {
          child.stdin.end();
        } catch {}
      }
    }

    child.stdout?.on("data", (chunk) => stdoutCol.push(chunk));
    child.stderr?.on("data", (chunk) => stderrCol.push(chunk));

    child.on("error", (err) => {
      finish({
        ok: false,
        output: null,
        outcome: "error",
        error: `CLI spawn error: ${err?.message || String(err)}`,
        meta: {
          bin: normSlash(binRes.path),
          cwd: normSlash(cwd),
          durationMs: Math.max(1, Date.now() - startedAt),
          stderr: stderrCol.toString().trim(),
        },
      });
    });

    child.on("close", (exitCode, signal) => {
      const durationMs = Math.max(1, Date.now() - startedAt);
      const stdoutText = stdoutCol.toString();
      const stderrText = stderrCol.toString().trim();
      const parsedOutput = parseCliOutput(stdoutText, action.parseJson);

      if (timedOut) {
        finish({
          ok: false,
          output: parsedOutput,
          outcome: "timeout",
          error: `CLI action timed out after ${timeoutMs}ms.`,
          meta: {
            exitCode,
            signal,
            timedOut: true,
            durationMs,
            stderr: stderrText,
            stdoutTruncated: stdoutCol.truncated,
            stderrTruncated: stderrCol.truncated,
          },
        });
        return;
      }

      if (aborted) {
        finish({
          ok: false,
          output: parsedOutput,
          outcome: "error",
          error: "CLI action was aborted.",
          meta: {
            exitCode,
            signal,
            aborted: true,
            durationMs,
            stderr: stderrText,
            stdoutTruncated: stdoutCol.truncated,
            stderrTruncated: stderrCol.truncated,
          },
        });
        return;
      }

      const ok = exitCode === 0;
      const forwardedMeta = extractForwardedOutputMeta(action, parsedOutput);
      finish({
        ok,
        output: parsedOutput,
        outcome: ok ? "pass" : "fail",
        ...(ok
          ? {}
          : {
              error:
                stderrText ||
                (signal
                  ? `CLI process terminated by signal ${signal}.`
                  : `CLI process exited with code ${exitCode}.`),
            }),
        meta: {
          ...(forwardedMeta || {}),
          exitCode,
          signal,
          durationMs,
          stderr: stderrText,
          stdoutTruncated: stdoutCol.truncated,
          stderrTruncated: stderrCol.truncated,
        },
      });
    });
  });
}
