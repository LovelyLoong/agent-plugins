/**
 * Provider Driver Interface & Generic Dispatch Primitives.
 *
 * Zero external dependencies (Node 22 ESM). Strictly provider-neutral and domain-neutral:
 * defines exit codes, error classification, strict structured output schema generation,
 * pure-Node PATH lookup, external dispatch store resolution, process-tree termination,
 * and driver contract validation.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeRepoKey,
  execGitSync,
  formatGitExecError,
  normKey,
  normSlash,
  resolveGitRoots,
} from "../core/workspace-hash.mjs";

export const DISPATCH_EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  ALL_TARGETS_EXHAUSTED: 10,
  HANDOFF_REQUIRED: 20,
  GATE_DENIED: 30,
});

export const ERROR_CLASSES = Object.freeze({
  MISSING_CLI: "missing_cli",
  AUTH: "auth",
  QUOTA: "quota",
  RATE_LIMIT: "rate_limit",
  MODEL_UNAVAILABLE: "model_unavailable",
  TRANSIENT: "transient",
  FATAL: "fatal",
  // Dispatcher-side attempt outcomes (never emitted by drivers, never trigger cooldowns).
  DRIVER_NOT_FOUND: "driver_not_found",
  WALL_TIMEOUT: "wall_timeout",
  EXEC_FAILED: "exec_failed",
  EMPTY_OUTPUT: "empty_output",
  OUTPUT_TRUNCATED: "output_truncated",
  IDLE_STALL: "idle_stall",
  TOOL_LOOP: "tool_loop",
  UNSUPPORTED_OPTION: "unsupported_option",
});

export const FALLBACK_ERROR_CLASSES = new Set([
  ERROR_CLASSES.MISSING_CLI,
  ERROR_CLASSES.AUTH,
  ERROR_CLASSES.QUOTA,
  ERROR_CLASSES.RATE_LIMIT,
  ERROR_CLASSES.MODEL_UNAVAILABLE,
]);

export const COOLDOWN_TTL_MS = Object.freeze({
  quota: 900_000,
  rate_limit: 120_000,
  auth: 600_000,
  model_unavailable: 600_000,
});

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== "object") return "";
  if (env[key] !== undefined && env[key] !== null) return String(env[key]);
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined && v !== null) {
      return String(v);
    }
  }
  return "";
}

function isExecutableFile(filePath, isWin) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (!isWin) {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure Node PATH (+ Windows PATHEXT) executable lookup. NEVER spawns a shell.
 */
export function findExecutableOnPath(names, env = process.env) {
  const nameList = (Array.isArray(names) ? names : [names])
    .map((n) => String(n || "").trim())
    .filter(Boolean);
  if (nameList.length === 0) {
    return { found: false, path: null };
  }

  const isWin = process.platform === "win32";
  const pathSep = isWin ? ";" : path.delimiter;
  const rawPath = getEnvCaseInsensitive(env, "PATH");
  const pathDirs = [];
  const seenDirs = new Set();
  for (const entry of rawPath.split(pathSep)) {
    const cleaned = entry.trim().replace(/^"+|"+$/g, "");
    if (!cleaned) continue;
    const key = isWin ? cleaned.toLowerCase() : cleaned;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    pathDirs.push(cleaned);
  }

  const rawPathExt = isWin ? getEnvCaseInsensitive(env, "PATHEXT") : "";
  const pathExts = isWin
    ? (rawPathExt || ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean)
        .map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`))
    : [];

  // 1. Check explicit paths (containing separators or absolute) directly
  for (const name of nameList) {
    if (path.isAbsolute(name) || name.includes("/") || name.includes("\\")) {
      const resolved = path.resolve(name);
      if (isWin && !path.extname(resolved)) {
        for (const ext of pathExts) {
          const withExt = `${resolved}${ext}`;
          if (isExecutableFile(withExt, true)) {
            return { found: true, path: withExt };
          }
        }
      } else if (isExecutableFile(resolved, isWin)) {
        return { found: true, path: resolved };
      }
    }
  }

  // 2. Scan PATH directories in order; within each directory respect candidate priority order
  for (const dir of pathDirs) {
    for (const name of nameList) {
      if (path.isAbsolute(name) || name.includes("/") || name.includes("\\")) continue;
      if (isWin) {
        if (path.extname(name)) {
          const candidate = path.join(dir, name);
          if (isExecutableFile(candidate, true)) {
            return { found: true, path: candidate };
          }
        } else {
          for (const ext of pathExts) {
            const candidate = path.join(dir, `${name}${ext}`);
            if (isExecutableFile(candidate, true)) {
              return { found: true, path: candidate };
            }
          }
        }
      } else {
        const candidate = path.join(dir, name);
        if (isExecutableFile(candidate, false)) {
          return { found: true, path: candidate };
        }
      }
    }
  }

  return { found: false, path: null };
}

/**
 * On win32, inspects an existing npm-style .cmd/.bat shim for a Node JS entrypoint
 * under %~dp0 / %dp0% node_modules (ending in .js/.mjs/.cjs). When the target script
 * exists on disk, returns a direct Node spawn prefix so cmd.exe is bypassed completely.
 */
export function unwrapWindowsNpmCmd(binPath) {
  if (process.platform !== "win32") return null;
  if (typeof binPath !== "string" || !/\.(cmd|bat)$/i.test(binPath)) return null;
  const absBin = path.resolve(binPath);
  let content = "";
  try {
    const st = fs.statSync(absBin);
    if (!st.isFile() || st.size > 65_536) return null;
    content = fs.readFileSync(absBin, "utf8");
  } catch {
    return null;
  }

  const match = content.match(
    /["']?(?:%~dp0|%dp0%)[\\/]*(node_modules[\\/][^"'\r\n]+?\.(?:js|mjs|cjs))["']?(?=[\s\r\n]|$)/i
  );
  if (!match || !match[1]) return null;

  const relScript = match[1].replace(/[\\/]+/g, path.sep);
  const resolvedScriptPath = path.resolve(path.dirname(absBin), relScript);
  try {
    if (!fs.statSync(resolvedScriptPath).isFile()) return null;
  } catch {
    return null;
  }

  return {
    bin: process.execPath,
    prefixArgs: [resolvedScriptPath],
    shell: false,
  };
}

function escapeCmdQuoteParityMetachars(quoted) {
  let out = "";
  let inQuotes = false;
  for (let i = 0; i < quoted.length; i++) {
    const ch = quoted[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ch;
      continue;
    }
    if (!inQuotes && /[&|<>()^]/.test(ch)) {
      out += `^${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function formatWindowsDelayedCmdArg(rawArg) {
  const s = String(rawArg ?? "");
  const cEscaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  if (!s.includes('"')) {
    return cEscaped;
  }
  const parityProtected = escapeCmdQuoteParityMetachars(`"${cEscaped}"`);
  return parityProtected.slice(1, -1);
}

/**
 * Builds a shell: false spawn spec for any binary across POSIX and Windows:
 *   - Non-.cmd/.bat or POSIX: spawns directly with shell: false.
 *   - Windows npm .cmd shim: unwraps directly to process.execPath + script (zero cmd.exe).
 *   - Fallback Windows .cmd/.bat: wraps via ComSpec /d /v:on /s /c using delayed-expansion
 *     env slots (__WF_CMD_BIN, __WF_CMD_ARG_i) + windowsVerbatimArguments: true so %VAR%
 *     env expansion NEVER triggers on cmd.exe's /c command line while spaces, quotes, and
 *     metacharacters pass intact.
 */
export function buildDirectSpawnSpec(bin, args = [], env = process.env) {
  const binStr = String(bin || "");
  const argList = Array.isArray(args) ? args.map((a) => String(a ?? "")) : [];

  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(binStr)) {
    return {
      bin: binStr,
      args: argList,
      env: { ...env },
      shell: false,
      windowsVerbatimArguments: false,
    };
  }

  const unwrapped = unwrapWindowsNpmCmd(binStr);
  if (unwrapped) {
    return {
      bin: unwrapped.bin,
      args: [...unwrapped.prefixArgs, ...argList],
      env: { ...env },
      shell: false,
      windowsVerbatimArguments: false,
    };
  }

  const extraEnv = {
    __WF_CMD_BIN: binStr,
  };
  const cmdTokens = ['"!__WF_CMD_BIN!"'];
  for (let i = 0; i < argList.length; i++) {
    const rawArg = argList[i];
    if (rawArg.length === 0) {
      cmdTokens.push('""');
      continue;
    }
    const envKey = `__WF_CMD_ARG_${i}`;
    extraEnv[envKey] = formatWindowsDelayedCmdArg(rawArg);
    cmdTokens.push(`"!${envKey}!"`);
  }

  return {
    bin: getEnvCaseInsensitive(env, "ComSpec") || "cmd.exe",
    args: ["/d", "/v:on", "/s", "/c", `"${cmdTokens.join(" ")}"`],
    env: { ...env, ...extraEnv },
    extraEnv,
    shell: false,
    windowsVerbatimArguments: true,
  };
}

function parseRetryAfterMs(text) {
  const patterns = [
    /retry[-_\s]?after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?/i,
    /(?:retry|try again|wait|reset)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const value = Number.parseFloat(m[1]);
    if (!Number.isFinite(value) || value <= 0) continue;
    const unit = (m[2] || "s").toLowerCase();
    let mult = 1000;
    if (unit === "ms" || unit.startsWith("millisecond")) mult = 1;
    else if (unit === "m" || unit.startsWith("min")) mult = 60_000;
    return Math.round(value * mult);
  }
  return null;
}

function hasHttpStatusCode(text, codes) {
  const codeGroup = codes.join("|");
  if (new RegExp(`^\\s*(?:${codeGroup})\\s*$`).test(text)) {
    return true;
  }
  const ctxRe = new RegExp(
    `(?:^|[\\s(\\[])(?:http(?:\\/[\\d.]+)?|status(?:[_\\s-]?code)?|err(?:or)?|code|response|returned|responded(?:\\s+with)?|failed(?:\\s+with)?)\\s*[:=\\s(\\[#]*(?:${codeGroup})(?![\\d.:])(?!\\s*(?:ms|s|sec|secs|seconds?|tokens?|bytes?|chars?|lines?|files?|items?|kb|mb|gb)\\b)\\b`,
    "i"
  );
  if (ctxRe.test(text)) {
    return true;
  }
  const leadingRe = new RegExp(
    `^\\s*(?:${codeGroup})(?![\\d.:])(?:\\s*[:\\-\\u2013]|\\s+(?:unauthorized|forbidden|too\\s+many|rate|bad\\s+gateway|service\\s+unavailable|gateway\\s+timeout|error|failed))`,
    "i"
  );
  if (leadingRe.test(text)) {
    return true;
  }
  const reasonPairs = [];
  if (codes.includes(401)) reasonPairs.push("401\\s+unauthorized");
  if (codes.includes(403)) reasonPairs.push("403\\s+forbidden");
  if (codes.includes(429)) reasonPairs.push("429\\s+too\\s+many");
  if (codes.includes(502)) reasonPairs.push("502\\s+bad\\s+gateway");
  if (codes.includes(503)) reasonPairs.push("503\\s+service\\s+unavailable");
  if (codes.includes(504)) reasonPairs.push("504\\s+gateway\\s+timeout");
  if (reasonPairs.length > 0) {
    return new RegExp(`(?<![.:\\d])\\b(?:${reasonPairs.join("|")})\\b`, "i").test(text);
  }
  return false;
}

/**
 * Extracts a clean, human-readable text representation from structured error objects
 * (never returning "[object Object]") so classifyErrorText can classify nested status/type/code fields.
 */
export function formatErrorPayload(errLike, depth = 0) {
  if (errLike === null || errLike === undefined) return "";
  if (typeof errLike === "string") return errLike.trim();
  if (typeof errLike === "number" || typeof errLike === "boolean") return String(errLike);
  if (depth > 4) return "";
  if (Array.isArray(errLike)) {
    return errLike
      .map((item) => formatErrorPayload(item, depth + 1))
      .filter(Boolean)
      .join("; ");
  }
  if (typeof errLike === "object") {
    const parts = [];
    const pushPart = (p) => {
      const s = String(p || "").trim();
      if (s && !parts.includes(s)) parts.push(s);
    };

    if (errLike.type !== undefined && errLike.type !== null && String(errLike.type).trim()) {
      pushPart(String(errLike.type).trim());
    }
    if (errLike.code !== undefined && errLike.code !== null && String(errLike.code).trim()) {
      pushPart(`code=${String(errLike.code).trim()}`);
    }
    if (errLike.status !== undefined && errLike.status !== null && String(errLike.status).trim()) {
      pushPart(`status=${String(errLike.status).trim()}`);
    }
    const statusCode = errLike.status_code ?? errLike.statusCode;
    if (statusCode !== undefined && statusCode !== null && String(statusCode).trim()) {
      pushPart(`status_code=${String(statusCode).trim()}`);
    }
    if (errLike.message !== undefined && errLike.message !== null) {
      pushPart(formatErrorPayload(errLike.message, depth + 1));
    }
    if (errLike.detail !== undefined && errLike.detail !== null) {
      pushPart(formatErrorPayload(errLike.detail, depth + 1));
    }
    if (errLike.finished_reason !== undefined && errLike.finished_reason !== null) {
      pushPart(formatErrorPayload(errLike.finished_reason, depth + 1));
    }
    if (Array.isArray(errLike.errors) && errLike.errors.length > 0) {
      pushPart(formatErrorPayload(errLike.errors, depth + 1));
    }
    if (errLike.error !== undefined && errLike.error !== null) {
      pushPart(formatErrorPayload(errLike.error, depth + 1));
    }
    const retryAfter = errLike.retry_after ?? errLike.retryAfter;
    if (retryAfter !== undefined && retryAfter !== null && String(retryAfter).trim()) {
      pushPart(`retry-after: ${String(retryAfter).trim()}`);
    }

    if (parts.length > 0) {
      return parts.join("; ");
    }
    try {
      const serialized = JSON.stringify(errLike);
      return serialized && serialized !== "{}" ? serialized : "";
    } catch {
      return "";
    }
  }
  return String(errLike).trim();
}

/**
 * Classifies free-form error text (or structured error payload) into a normalized error class + optional retryAfterMs.
 */
export function classifyErrorText(text) {
  const message = formatErrorPayload(text);
  const retryAfterMs = parseRetryAfterMs(message);

  if (
    /insufficient[_ -]?quota|out of quota|\bquota\b|quota[_-]?(?:exhausted|exceeded|limit|reached)|credit(?:s)?[_ -]*(?:exhausted|depleted|insufficient)|billing|usage[_ -]+limit|exceeded your current quota/i.test(
      message
    )
  ) {
    return { errorClass: ERROR_CLASSES.QUOTA, retryAfterMs, message };
  }

  if (
    hasHttpStatusCode(message, [429]) ||
    /rate[_ -]*limit|too many requests|\boverloaded\b|resource[_ -]*exhausted/i.test(message)
  ) {
    return { errorClass: ERROR_CLASSES.RATE_LIMIT, retryAfterMs, message };
  }

  if (
    hasHttpStatusCode(message, [401, 403]) ||
    /unauthorized|unauthenticated|authentication|invalid[_ -]*api[_ -]*key|not logged in|login required|sign[\s-]?in required|token expired|invalid[_ -]*token/i.test(
      message
    )
  ) {
    return { errorClass: ERROR_CLASSES.AUTH, retryAfterMs: null, message };
  }

  if (
    /model[_ -]*not[_ -]*found|unsupported[_ -]*model|unknown[_ -]*model|model[_ -]*unavailable|model[\s]+['"`]?[^\s'"`]+['"`]?[\s]+(?:not found|does not exist|is not supported|unavailable)/i.test(
      message
    ) ||
    // e.g. "The 'gpt-x' model is not supported when using ... account" / "invalid model selection: model x is not recognized"
    /['"`][^\s'"`]+['"`][\s]+model[\s]+is[\s]+not[\s]+supported|invalid[_ -]*model[_ -]*selection|is not recognized as a known model/i.test(
      message
    )
  ) {
    return { errorClass: ERROR_CLASSES.MODEL_UNAVAILABLE, retryAfterMs: null, message };
  }

  if (
    hasHttpStatusCode(message, [502, 503, 504]) ||
    /empty conversation id|failed to start conversation|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|temporarily unavailable|socket hang up|service unavailable|bad gateway|gateway timeout/i.test(
      message
    )
  ) {
    return { errorClass: ERROR_CLASSES.TRANSIENT, retryAfterMs, message };
  }

  return { errorClass: ERROR_CLASSES.FATAL, retryAfterMs: null, message };
}

/**
 * Classifies a non-JSON stdout/stderr line safely:
 *   - Deprecation notices become warnings (never fatal errors).
 *   - Informational diagnostic log lines (INFO/DEBUG/TRACE/VERBOSE without ERROR/FATAL/PANIC) are ignored.
 *   - Known provider/network error lines emit normalized error events.
 */
export function parseNonJsonStreamLine(trimmed) {
  if (!trimmed) return [];
  if (/deprecated/i.test(trimmed)) {
    return [{ kind: "warning", message: trimmed }];
  }
  const isInformationalLog =
    /(?:^|[\s\[\(])(?:level\s*=\s*)?(?:INFO|DEBUG|TRACE|VERBOSE)\b/i.test(trimmed) ||
    /^[ID]\d{4}\s+\d{2}:\d{2}:\d{2}/.test(trimmed);
  if (isInformationalLog && !/\b(?:ERROR|FATAL|PANIC)\b/i.test(trimmed)) {
    return [];
  }
  const cls = classifyErrorText(trimmed);
  if (cls.errorClass !== ERROR_CLASSES.FATAL) {
    return [{ kind: "error", ...cls }];
  }
  return [];
}

/**
 * Builds a strict JSON Schema object (additionalProperties: false, all properties required)
 * compatible across structured-output CLI flags.
 */
export function buildReviewReportOutputSchema(dispatchAction = null) {
  const round = dispatchAction?.round;
  const attemptId = dispatchAction?.attemptId;
  const actionId = dispatchAction?.actionId;
  const checklistIds = Array.isArray(dispatchAction?.contextSlice?.checklistIds)
    ? dispatchAction.contextSlice.checklistIds
    : [];

  return {
    type: "object",
    additionalProperties: false,
    required: [
      "round",
      "attemptId",
      "actionId",
      "verdict",
      "summary",
      "handoffQuestion",
      "checklist",
      "findings",
      "attestations",
    ],
    properties: {
      round: {
        type: "integer",
        description:
          round !== undefined
            ? `Active review round number (must equal ${round}).`
            : "1-based active review round number.",
      },
      attemptId: {
        type: "string",
        description: attemptId
          ? `Active dispatch attempt identifier (must equal ${attemptId}).`
          : "Active dispatch attempt identifier.",
      },
      actionId: {
        type: "string",
        description: actionId
          ? `Active dispatch action identifier (must equal ${actionId}).`
          : "Active dispatch action identifier.",
      },
      verdict: {
        type: "string",
        enum: ["PASS", "FAIL", "BLOCKED", "BLOCKED_ENV", "BLOCKED_TOOL"],
        description: "Final review verdict.",
      },
      summary: {
        type: "string",
        description: "Concise summary of verification findings and decision rationale.",
      },
      handoffQuestion: {
        type: ["string", "null"],
        description:
          "Question requiring human/parent intervention when blocked; null when no handoff is needed.",
      },
      checklist: {
        type: "array",
        description:
          checklistIds.length > 0
            ? `Verification results covering all required checklist IDs: ${checklistIds.join(", ")}.`
            : "Verification results for every checklist item in spec.md.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "status", "evidence"],
          properties: {
            id: {
              type: "string",
              description: "Checklist item ID from spec.md.",
            },
            status: {
              type: "string",
              enum: ["pass", "fail", "blocked"],
              description: "Item verification outcome.",
            },
            evidence: {
              type: "string",
              description: "Concrete verification evidence supporting the item status.",
            },
          },
        },
      },
      findings: {
        type: "array",
        description: "Issues or observations discovered during review.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["severity", "title", "detail", "file"],
          properties: {
            severity: {
              type: "string",
              enum: ["P0", "P1", "P2", "P3"],
              description: "Finding severity (P0/P1 are blocking).",
            },
            title: {
              type: "string",
              description: "Short finding title.",
            },
            detail: {
              type: "string",
              description: "Detailed explanation and remediation guidance.",
            },
            file: {
              type: ["string", "null"],
              description: "Repo-relative file path associated with the finding, or null.",
            },
          },
        },
      },
      attestations: {
        type: "array",
        items: { type: "string" },
        description: "Verified external attestation receipt IDs (rcpt_...).",
      },
    },
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tryParsePlainObject(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extracts a JSON plain object from text:
 *   1. Direct JSON.parse
 *   2. Fenced ```json ... ``` (or ``` ... ```) blocks scanned from last to first
 *   3. Balanced {...} object spans scanned from end
 */
export function extractJsonFromText(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return null;

  // 1. Direct parse
  const direct = tryParsePlainObject(trimmed);
  if (direct) return direct;

  // 2. Fenced code blocks (prefer last valid JSON block)
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fencedCandidates = [];
  let match;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    if (match[1]) fencedCandidates.push(match[1]);
  }
  for (let i = fencedCandidates.length - 1; i >= 0; i--) {
    const parsed = tryParsePlainObject(fencedCandidates[i]);
    if (parsed) return parsed;
  }

  // 3. Balanced {...} scan respecting JSON strings & escapes
  const stack = [];
  const spans = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      stack.push(i);
    } else if (ch === "}" && stack.length > 0) {
      const start = stack.pop();
      spans.push({ start, end: i + 1, depth: stack.length });
    }
  }

  // First try top-level balanced spans from end to start
  for (let i = spans.length - 1; i >= 0; i--) {
    if (spans[i].depth !== 0) continue;
    const parsed = tryParsePlainObject(trimmed.slice(spans[i].start, spans[i].end));
    if (parsed) return parsed;
  }

  // Fallback for text with an unclosed leading '{': prefer latest-ending, widest span
  const nested = spans
    .filter((s) => s.depth > 0)
    .sort((a, b) => (b.end !== a.end ? b.end - a.end : a.start - b.start));
  for (const sp of nested) {
    const parsed = tryParsePlainObject(trimmed.slice(sp.start, sp.end));
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Strict variant for free-form answers (`dispatch_call` / `dispatch_submit` `parsedOutput`):
 * only accepts JSON that IS the answer, never an example object quoted somewhere inside a
 * long Markdown document.
 *   1. The whole answer parses as a JSON object, or
 *   2. The answer ends with a fenced code block whose body parses as a JSON object
 *      (prose followed by a final ```json verdict block).
 */
export function extractAnswerJsonObject(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.replace(/^﻿/, "").trim();
  if (!trimmed) return null;
  const direct = tryParsePlainObject(trimmed);
  if (direct) return direct;
  // The last fenced block must close the answer; its opener is the nearest fence line above.
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 3 || !/^ {0,3}`{3,}\s*$/.test(lines[lines.length - 1])) return null;
  for (let i = lines.length - 2; i >= 0; i--) {
    if (/^ {0,3}`{3,}/.test(lines[i])) {
      return tryParsePlainObject(lines.slice(i + 1, lines.length - 1).join("\n"));
    }
  }
  return null;
}

/**
 * Returns the opening fence of a Markdown code block that is never closed, or null.
 * An answer that stops inside a code block was cut off mid-output (output token limit).
 */
export function findUnclosedCodeFence(text) {
  if (typeof text !== "string" || !text) return null;
  let open = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    const fence = m[1];
    if (!open) {
      open = fence;
    } else if (fence[0] === open[0] && fence.length >= open.length && m[2].trim() === "") {
      open = null;
    }
  }
  return open;
}

const MAX_TOKENS_STOP_REASONS = new Set(["max_tokens", "max_output_tokens", "length", "token_limit"]);

/**
 * Detects a final answer that was cut off before the model finished.
 *   - `provider_max_tokens`: the CLI reported a max-token stop reason on its final event.
 *   - `unclosed_code_fence`: the answer ends inside a Markdown code block (some CLIs report
 *     plain success even when the output limit cut the answer off).
 * Returns { truncated: boolean, evidence: string | null }.
 */
export function detectTruncatedAnswer({ text = "", stopReason = null } = {}) {
  const reason = typeof stopReason === "string" ? stopReason.trim().toLowerCase() : "";
  if (reason && MAX_TOKENS_STOP_REASONS.has(reason)) {
    return { truncated: true, evidence: "provider_max_tokens" };
  }
  if (findUnclosedCodeFence(text)) {
    return { truncated: true, evidence: "unclosed_code_fence" };
  }
  return { truncated: false, evidence: null };
}

function sanitizePathSegment(raw, fallback) {
  const s = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  return s || fallback;
}

function isPathInsideOrEqual(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  const candKey = normKey(candidatePath);
  const rootKey = normKey(rootPath);
  return candKey === rootKey || candKey.startsWith(`${rootKey}/`);
}

function tryRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function tryRealpathDeepest(p) {
  if (!p) return null;
  let current = path.resolve(String(p));
  const trailing = [];
  while (true) {
    const real = tryRealpath(current);
    if (real) {
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    trailing.push(path.basename(current));
    current = parent;
  }
}

function hasValidDotGitEntry(dir) {
  if (!dir) return false;
  const dotGit = path.join(path.resolve(String(dir)), ".git");
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      return fs.existsSync(path.join(dotGit, "HEAD"));
    }
    if (st.isFile()) {
      const head = fs.readFileSync(dotGit, "utf8").slice(0, 256);
      return /^gitdir:\s*\S+/im.test(head);
    }
  } catch {}
  return false;
}

function listGitWorktreePaths(dir, { knownGitRepo = false } = {}) {
  if (!dir) return [];
  const absDir = path.resolve(String(dir));
  const inGitRepo = Boolean(knownGitRepo) || hasValidDotGitEntry(absDir);
  if (!fs.existsSync(absDir) && !inGitRepo) {
    return [];
  }
  try {
    const out = execGitSync(
      ["--no-optional-locks", "-C", absDir, "worktree", "list", "--porcelain"],
      { encoding: "utf8" }
    );
    const paths = [];
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        const wtPath = line.slice("worktree ".length).trim();
        if (wtPath) paths.push(path.resolve(wtPath));
      }
    }
    return paths;
  } catch (err) {
    const stderrText = Buffer.isBuffer(err?.stderr)
      ? err.stderr.toString("utf8")
      : String(err?.stderr || err?.message || "");
    const isGenuineNonGitDir =
      Number(err?.status) === 128 &&
      /not a git repository \(or any of the parent directories\): \.git/i.test(stderrText);
    if (!inGitRepo && isGenuineNonGitDir) {
      return [];
    }
    const diag = formatGitExecError(err);
    const failErr = new Error(
      `[DISPATCH_STORE_WORKTREE_SCAN_FAILED] Failed to enumerate git worktrees for '${normSlash(absDir)}': ${diag || "git worktree list failed"}`
    );
    failErr.code = "DISPATCH_STORE_WORKTREE_SCAN_FAILED";
    failErr.gitExitCode = Number.isInteger(err?.status) ? err.status : null;
    failErr.gitSignal = err?.signal || null;
    failErr.gitErrno = err?.code || null;
    failErr.gitAttempts = Number.isInteger(err?.gitAttempts) ? err.gitAttempts : 1;
    failErr.cause = err;
    throw failErr;
  }
}

/**
 * Resolves the external durable dispatch store directory OUTSIDE the repo tree:
 *   Precedence: dispatchBaseDir > env.AGENT_WF_DISPATCH_DIR > OS local app data
 *   Path: <base>/<repoKey>/<slug>/<actionId>
 *   Throws DISPATCH_STORE_INSIDE_REPO if the resolved directory or baseDir lies inside
 *   repoRoot, cwdRoot, mainRepoRoot, extraForbiddenRoots, or ANY linked git worktree.
 */
export function resolveDispatchStoreDir({
  repoRoot = null,
  slug,
  actionId,
  dispatchBaseDir = null,
  cwdRoot = null,
  extraForbiddenRoots = [],
  knownGitRoots = null,
  env = process.env,
}) {
  let baseDir;
  if (dispatchBaseDir && String(dispatchBaseDir).trim().length > 0) {
    baseDir = path.resolve(String(dispatchBaseDir));
  } else if (env?.AGENT_WF_DISPATCH_DIR && String(env.AGENT_WF_DISPATCH_DIR).trim().length > 0) {
    baseDir = path.resolve(String(env.AGENT_WF_DISPATCH_DIR));
  } else if (process.platform === "win32") {
    const localAppData =
      getEnvCaseInsensitive(env, "LOCALAPPDATA") || path.join(os.homedir(), "AppData", "Local");
    baseDir = path.join(localAppData, "agent-wf", "dispatches");
  } else {
    const xdgData =
      getEnvCaseInsensitive(env, "XDG_DATA_HOME") || path.join(os.homedir(), ".local", "share");
    baseDir = path.join(xdgData, "agent-wf", "dispatches");
  }

  const effectiveRoot = repoRoot
    ? path.resolve(String(repoRoot))
    : cwdRoot
    ? path.resolve(String(cwdRoot))
    : process.cwd();
  const repoKey = computeRepoKey(effectiveRoot);
  const safeSlug = sanitizePathSegment(slug, "default");
  const safeAction = sanitizePathSegment(actionId, "action");
  const resolvedDir = path.resolve(path.join(baseDir, repoKey, safeSlug, safeAction));

  const forbiddenMap = new Map();
  const addForbiddenRoot = (candidate) => {
    if (!candidate || typeof candidate !== "string") return;
    const abs = path.resolve(candidate);
    forbiddenMap.set(normKey(abs), abs);
    const real = tryRealpathDeepest(abs);
    if (real) forbiddenMap.set(normKey(real), real);
  };

  addForbiddenRoot(effectiveRoot);
  if (cwdRoot) addForbiddenRoot(String(cwdRoot));
  if (Array.isArray(extraForbiddenRoots)) {
    for (const extra of extraForbiddenRoots) {
      if (extra) addForbiddenRoot(String(extra));
    }
  }

  const seenSeedKeys = new Set();
  const gitSeeds = [];
  for (const seed of [effectiveRoot, cwdRoot ? path.resolve(String(cwdRoot)) : null]) {
    if (!seed) continue;
    const key = normKey(seed);
    if (seenSeedKeys.has(key)) continue;
    seenSeedKeys.add(key);
    gitSeeds.push(seed);
  }

  const scannedRepos = new Set();
  const knownMatchesSeed = (seed) => {
    if (!knownGitRoots || typeof knownGitRoots !== "object") return false;
    const seedKey = normKey(seed);
    if (knownGitRoots.isGitRepo) {
      return (
        (knownGitRoots.mainRepoRoot && normKey(knownGitRoots.mainRepoRoot) === seedKey) ||
        (knownGitRoots.cwdRoot && normKey(knownGitRoots.cwdRoot) === seedKey)
      );
    }
    return (
      seedKey === normKey(effectiveRoot) ||
      (knownGitRoots.cwdRoot && normKey(knownGitRoots.cwdRoot) === seedKey)
    );
  };

  for (const seed of gitSeeds) {
    const gitRoots = knownMatchesSeed(seed) ? knownGitRoots : resolveGitRoots(seed);
    if (gitRoots?.cwdRoot) addForbiddenRoot(gitRoots.cwdRoot);
    if (gitRoots?.mainRepoRoot) addForbiddenRoot(gitRoots.mainRepoRoot);
    const repoScanKey = gitRoots?.isGitRepo
      ? normKey(gitRoots.commonGitDir || gitRoots.mainRepoRoot || seed)
      : null;
    if (repoScanKey && scannedRepos.has(repoScanKey)) {
      continue;
    }
    if (repoScanKey) scannedRepos.add(repoScanKey);
    for (const wtPath of listGitWorktreePaths(seed, { knownGitRepo: Boolean(gitRoots?.isGitRepo) })) {
      addForbiddenRoot(wtPath);
    }
  }

  const candidates = [
    resolvedDir,
    baseDir,
    tryRealpathDeepest(resolvedDir),
    tryRealpathDeepest(baseDir),
  ].filter(Boolean);

  for (const root of forbiddenMap.values()) {
    for (const cand of candidates) {
      if (isPathInsideOrEqual(cand, root)) {
        const err = new Error(
          `[DISPATCH_STORE_INSIDE_REPO] Dispatch store '${normSlash(resolvedDir)}' must live outside repository root '${normSlash(root)}'.`
        );
        err.code = "DISPATCH_STORE_INSIDE_REPO";
        throw err;
      }
    }
  }

  return resolvedDir;
}

function isProcessAlivePosix(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

/**
 * Cross-platform process-tree termination. Never rejects if process is already dead.
 */
export async function terminateProcessTree(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return;

  if (process.platform === "win32") {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 5000);
      timer.unref?.();

      try {
        const killer = spawn("taskkill", ["/PID", String(numPid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("close", done);
        killer.on("error", () => {
          try {
            process.kill(numPid, "SIGKILL");
          } catch {}
          done();
        });
      } catch {
        try {
          process.kill(numPid, "SIGKILL");
        } catch {}
        done();
      }
    });
    return;
  }

  // POSIX: try process group first (-pid), fallback to direct pid
  const sendSig = (sig) => {
    try {
      process.kill(-numPid, sig);
      return;
    } catch {}
    try {
      process.kill(numPid, sig);
    } catch {}
  };

  sendSig("SIGTERM");
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (!isProcessAlivePosix(numPid)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (isProcessAlivePosix(numPid)) {
    sendSig("SIGKILL");
  }
}

/**
 * Shared helper for drivers to locate the last normalized final_output event from extractFinalOutput(opts).
 */
export function findLastFinalOutputEvent(opts = {}) {
  if (!opts || typeof opts !== "object") return null;
  if (opts.finalOutputEvent && typeof opts.finalOutputEvent === "object") {
    return opts.finalOutputEvent;
  }
  if (opts.lastFinalOutput && typeof opts.lastFinalOutput === "object") {
    return opts.lastFinalOutput;
  }
  if (Array.isArray(opts.finalOutputs) && opts.finalOutputs.length > 0) {
    return opts.finalOutputs[opts.finalOutputs.length - 1];
  }
  if (Array.isArray(opts.events)) {
    for (let i = opts.events.length - 1; i >= 0; i--) {
      if (opts.events[i]?.kind === "final_output") return opts.events[i];
    }
  }
  return null;
}

/**
 * Resolves the plain-text final answer of a free-form call (standalone ask / dispatch_call).
 *
 * Contract: every driver reports its final answer as the `text` of the last normalized
 * `final_output` event (plus `structuredOutput` when the CLI returned schema-constrained JSON);
 * `extractFinalOutput()` only ever returns a parsed structured report object.
 *
 * Precedence:
 *   1. The driver's output file (CLIs that write the last message to `-o <file>`).
 *   2. `final_output.text`.
 *   3. `final_output.structuredOutput`, pretty-printed as JSON.
 *   4. The driver's `extractFinalOutput()` structured report, pretty-printed as JSON.
 *
 * Raw stdout is deliberately never used: it is the provider's event stream, not the answer.
 * Returns "" when the provider produced no answer, so callers can fail the attempt.
 */
export function resolveFinalAnswerText({
  outputFilePath = null,
  events = [],
  lastFinalOutput = null,
  streamState = null,
  rawStdout = "",
  rawStderr = "",
  extractFinalOutput = null,
} = {}) {
  if (outputFilePath && fs.existsSync(outputFilePath)) {
    try {
      const fromFile = fs.readFileSync(outputFilePath, "utf8").replace(/^﻿/, "").trim();
      if (fromFile) return fromFile;
    } catch {}
  }

  const finalEvt = findLastFinalOutputEvent({ lastFinalOutput, events });
  if (typeof finalEvt?.text === "string" && finalEvt.text.trim()) {
    return finalEvt.text.trim();
  }
  const structured = finalEvt?.structuredOutput ?? streamState?.structuredOutput ?? null;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    return JSON.stringify(structured, null, 2);
  }
  if (typeof streamState?.lastFinalText === "string" && streamState.lastFinalText.trim()) {
    return streamState.lastFinalText.trim();
  }

  if (typeof extractFinalOutput === "function") {
    try {
      const report = extractFinalOutput({
        outputFilePath,
        events,
        lastFinalOutput,
        finalEvent: lastFinalOutput,
        streamState,
        rawStdout,
        rawStderr,
      });
      if (report && typeof report === "object" && !Array.isArray(report)) {
        return JSON.stringify(report, null, 2);
      }
    } catch {}
  }
  return "";
}

/**
 * Validates that a driver object conforms to the Provider Driver contract.
 */
export function validateDriverContract(driver) {
  const fail = (msg) => {
    const err = new Error(`[INVALID_DRIVER_CONTRACT] ${msg}`);
    err.code = "INVALID_DRIVER_CONTRACT";
    throw err;
  };

  if (!driver || typeof driver !== "object") {
    fail("Driver must be a non-null object.");
  }
  if (typeof driver.id !== "string" || driver.id.trim().length === 0) {
    fail("Driver 'id' must be a non-empty string.");
  }
  if (
    !Array.isArray(driver.supportsProviders) ||
    driver.supportsProviders.length === 0 ||
    !driver.supportsProviders.every((p) => typeof p === "string" && p.trim().length > 0)
  ) {
    fail(`Driver '${driver.id}' must declare a non-empty string array 'supportsProviders'.`);
  }
  if (typeof driver.supportsResume !== "boolean") {
    fail(`Driver '${driver.id}' must declare boolean 'supportsResume'.`);
  }
  if (driver.isTestOnly !== undefined && typeof driver.isTestOnly !== "boolean") {
    fail(`Driver '${driver.id}' optional 'isTestOnly' must be a boolean.`);
  }
  if (driver.supportsExtraDirs !== undefined && typeof driver.supportsExtraDirs !== "boolean") {
    fail(`Driver '${driver.id}' optional 'supportsExtraDirs' must be a boolean.`);
  }
  const requiredFns = [
    "probe",
    "buildCommand",
    "buildResumeCommand",
    "parseStreamLine",
    "extractFinalOutput",
  ];
  for (const fn of requiredFns) {
    if (typeof driver[fn] !== "function") {
      fail(`Driver '${driver.id}' is missing required method '${fn}()'.`);
    }
  }
  return driver;
}
