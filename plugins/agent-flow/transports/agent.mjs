/**
 * Agent Transport (`transport: "agent"`).
 *
 * - Supports injectable `ctx.agentHandler` for deterministic unit tests and mock runs.
 * - Otherwise delegates to `runStandaloneAsk` from `../core/dispatch-bridge.mjs` with
 *   `isolationMode` derived from `action.sideEffect` (`workspace-write` -> `shared-write`,
 *   else `read-only`) and `reviewReceipt: false`.
 * - When `ctx.lease` is present (`{ token, allowedActions, maxCalls, ... }`), appends
 *   Scoped Capability Gateway instructions (`flow_invoke_tool` + `leaseToken`) to `systemPrompt`.
 */
import os from "node:os";
import path from "node:path";
import { runStandaloneAsk } from "../core/dispatch-bridge.mjs";

const TRANSPORT_CONTROL_KEYS = new Set([
  "prompt",
  "systemPrompt",
  "roleId",
  "routingProfile",
  "profile",
  "tier",
  "targetOverride",
  "target",
  "model",
  "effortOverride",
  "fallback",
  "extraDirs",
  "idleTimeoutMs",
  "wallTimeoutMs",
]);

const MAX_ARTIFACT_CONTENT_CHARS = 16384;
const TRUNCATED_SUFFIX = "...[truncated]";
const SHORTHAND_TIER_TARGET_RE =
  /^(codex|claude|antigravity|agy|gemini):(deep|deep-reasoning|balanced|fast)$/i;

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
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

function interpolateTemplate(template, input) {
  return String(template ?? "").replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, keyPath) => {
    const val = getByPath(input, keyPath);
    if (val === undefined || val === null) return "";
    if (typeof val === "object") {
      try {
        return JSON.stringify(val);
      } catch {
        return String(val);
      }
    }
    return String(val);
  });
}

function extractInterpolatedRootKeys(template) {
  const keys = new Set();
  const str = String(template ?? "");
  const re = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
  let match;
  while ((match = re.exec(str)) !== null) {
    const root = match[1].split(".")[0];
    if (root) keys.add(root);
  }
  return keys;
}

function boundArtifactContent(raw) {
  if (raw === null || raw === undefined) return raw;
  const maxBodyLen = MAX_ARTIFACT_CONTENT_CHARS - TRUNCATED_SUFFIX.length;
  if (typeof raw === "string") {
    return raw.length > MAX_ARTIFACT_CONTENT_CHARS
      ? `${raw.slice(0, maxBodyLen)}${TRUNCATED_SUFFIX}`
      : raw;
  }
  if (Buffer.isBuffer(raw)) {
    const text = raw.toString("utf8");
    return text.length > MAX_ARTIFACT_CONTENT_CHARS
      ? `${text.slice(0, maxBodyLen)}${TRUNCATED_SUFFIX}`
      : text;
  }
  if (typeof raw === "object") {
    let serialized;
    try {
      serialized = JSON.stringify(raw, null, 2);
    } catch {
      serialized = String(raw);
    }
    if (typeof serialized === "string" && serialized.length > MAX_ARTIFACT_CONTENT_CHARS) {
      return `${serialized.slice(0, maxBodyLen)}${TRUNCATED_SUFFIX}`;
    }
    return raw;
  }
  return raw;
}

function safeReadArtifact(blackboard, uri) {
  if (!blackboard || typeof blackboard.readByUri !== "function") return undefined;
  try {
    const content = blackboard.readByUri(uri);
    return content === null || content === undefined ? undefined : content;
  } catch {
    return undefined;
  }
}

function resolveContextValue(val, blackboard, depth = 0) {
  if (typeof val === "string" && val.startsWith("artifact://")) {
    const resolved = safeReadArtifact(blackboard, val);
    if (resolved !== undefined) {
      return { uri: val, content: boundArtifactContent(resolved) };
    }
    return val;
  }
  if (isPlainObject(val) && typeof val.uri === "string" && val.uri.startsWith("artifact://")) {
    const resolved = safeReadArtifact(blackboard, val.uri);
    if (resolved !== undefined) {
      return { ...val, content: boundArtifactContent(resolved) };
    }
    return val;
  }
  if (depth >= 4) return val;
  if (Array.isArray(val)) {
    return val.map((item) => resolveContextValue(item, blackboard, depth + 1));
  }
  if (isPlainObject(val)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined) continue;
      out[k] = resolveContextValue(v, blackboard, depth + 1);
    }
    return out;
  }
  return val;
}

function extractContextPayload(input, ctx, excludeKeys = null) {
  if (!isPlainObject(input)) return null;
  const blackboard = ctx?.blackboard || null;
  const payload = {};
  let count = 0;
  for (const [k, v] of Object.entries(input)) {
    if (TRANSPORT_CONTROL_KEYS.has(k)) continue;
    if (excludeKeys && excludeKeys.has(k)) continue;
    if (v === undefined) continue;
    payload[k] = resolveContextValue(v, blackboard, 0);
    count++;
  }
  return count > 0 ? payload : null;
}

function appendWorkflowStepContext(basePrompt, contextPayload) {
  if (!contextPayload) return basePrompt;
  return `${basePrompt}\n\n## Workflow Step Context\n\`\`\`json\n${JSON.stringify(contextPayload, null, 2)}\n\`\`\``;
}

export function buildPrompt(action, input, ctx = {}) {
  if (typeof input?.prompt === "string" && input.prompt.trim().length > 0) {
    const base = interpolateTemplate(input.prompt, input).trim();
    const contextPayload = extractContextPayload(input, ctx);
    return appendWorkflowStepContext(base, contextPayload);
  }
  if (typeof action?.promptTemplate === "string" && action.promptTemplate.trim().length > 0) {
    const base = interpolateTemplate(action.promptTemplate, input).trim();
    const usedKeys = extractInterpolatedRootKeys(action.promptTemplate);
    const contextPayload = extractContextPayload(input, ctx, usedKeys);
    return appendWorkflowStepContext(base, contextPayload);
  }
  if (typeof action?.prompt === "string" && action.prompt.trim().length > 0) {
    const base = interpolateTemplate(action.prompt, input).trim();
    const usedKeys = extractInterpolatedRootKeys(action.prompt);
    const contextPayload = extractContextPayload(input, ctx, usedKeys);
    return appendWorkflowStepContext(base, contextPayload);
  }
  if (typeof input === "string" && input.trim().length > 0) {
    return input.trim();
  }
  if (input && typeof input === "object" && Object.keys(input).length > 0) {
    const contextPayload = extractContextPayload(input, ctx);
    return JSON.stringify(contextPayload || input, null, 2);
  }
  return "";
}

export function buildLeaseGatewayPrompt(lease) {
  if (!lease || typeof lease !== "object" || !lease.token) return "";
  const allowed = Array.isArray(lease.allowedActions) ? lease.allowedActions : [];
  const lines = [
    "## Scoped Capability Gateway",
    "You have a step-scoped capability lease to invoke allowlisted workflow actions via the MCP tool `flow_invoke_tool`.",
    `- leaseToken: ${lease.token}`,
    `- allowedActions: ${allowed.length > 0 ? allowed.join(", ") : "(none)"}`,
  ];
  if (lease.maxCalls !== undefined && lease.maxCalls !== null) {
    lines.push(`- maxCalls: ${lease.maxCalls}`);
  }
  if (lease.expiresAt) {
    lines.push(`- expiresAt: ${lease.expiresAt}`);
  }
  if (Array.isArray(lease.actionSummaries) && lease.actionSummaries.length > 0) {
    lines.push("- actionSummaries:");
    for (const item of lease.actionSummaries) {
      lines.push(`  - ${typeof item === "string" ? item : JSON.stringify(item)}`);
    }
  }
  lines.push(
    'Call `flow_invoke_tool` with `{ "leaseToken": "<leaseToken>", "actionId": "<allowedAction>", "input": { ... } }`. Do not attempt actions outside `allowedActions`.'
  );
  return lines.join("\n");
}

function buildSystemPrompt(action, input, lease) {
  const parts = [];
  const base =
    typeof input?.systemPrompt === "string" && input.systemPrompt.trim()
      ? input.systemPrompt.trim()
      : typeof action?.systemPrompt === "string" && action.systemPrompt.trim()
      ? interpolateTemplate(action.systemPrompt, input).trim()
      : "";
  if (base) parts.push(base);

  const leaseBlock = buildLeaseGatewayPrompt(lease);
  if (leaseBlock) parts.push(leaseBlock);

  return parts.join("\n\n");
}

function normalizeHandlerResult(res, metaExtra) {
  if (
    res &&
    typeof res === "object" &&
    typeof res.ok === "boolean" &&
    typeof res.outcome === "string"
  ) {
    return {
      ...res,
      meta: { ...(res.meta || {}), ...metaExtra },
    };
  }
  if (res && typeof res === "object" && typeof res.ok === "boolean") {
    return {
      ok: res.ok,
      output: res.output ?? null,
      outcome: res.ok ? "pass" : "fail",
      ...(res.error ? { error: String(res.error) } : {}),
      meta: { ...(res.meta || {}), ...metaExtra },
    };
  }
  return {
    ok: true,
    output: typeof res === "string" ? { text: res } : res ?? {},
    outcome: "pass",
    meta: metaExtra,
  };
}

export function resolveAgentAskOptions(
  action,
  input = {},
  ctx = {},
  { prompt = "", systemPrompt = "", isolationMode = "read-only" } = {}
) {
  const rawTarget =
    input?.targetOverride ??
    input?.target ??
    input?.model ??
    action?.targetOverride ??
    action?.target ??
    action?.model ??
    null;

  let tier = input?.tier ?? action?.tier ?? null;
  let targetOverride = rawTarget;

  if (typeof rawTarget === "string") {
    const match = rawTarget.trim().match(SHORTHAND_TIER_TARGET_RE);
    if (match) {
      targetOverride = null;
      if (!tier) {
        const suffix = match[2].toLowerCase();
        tier = suffix === "deep" ? "deep-reasoning" : suffix;
      }
    }
  }

  const askOptions = {
    prompt,
    systemPrompt: systemPrompt || null,
    roleId: input?.roleId ?? action?.roleId ?? "reviewer",
    routingProfile:
      input?.routingProfile ??
      input?.profile ??
      action?.routingProfile ??
      action?.profile ??
      null,
    tier,
    targetOverride,
    effortOverride: input?.effortOverride ?? action?.effortOverride ?? null,
    isolationMode,
    fallback: input?.fallback ?? action?.fallback ?? "auto",
    reviewReceipt: false,
    extraDirs: Array.isArray(input?.extraDirs)
      ? input.extraDirs
      : Array.isArray(action?.extraDirs)
      ? action.extraDirs
      : [],
    homeDir: ctx.homeDir || os.homedir(),
    env: ctx.env || process.env,
    ...(ctx.signal ? { abortSignal: ctx.signal } : {}),
    ...(ctx.lease?.token
      ? {
          redactSecrets: [ctx.lease.token],
          allowedMcpTools: ["agent-flow-mcp/flow_invoke_tool"],
          mcpEnvVars: { "agent-flow-mcp": ["AGENT_FLOW_HOME", "AGENT_FLOW_STATE_DIR"] },
        }
      : {}),
  };

  const idleTimeoutMs = input?.idleTimeoutMs ?? action?.idleTimeoutMs;
  if (Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0) {
    askOptions.idleTimeoutMs = Number(idleTimeoutMs);
  }
  const wallTimeoutMs = input?.wallTimeoutMs ?? action?.wallTimeoutMs ?? ctx.timeoutMs;
  if (Number.isFinite(Number(wallTimeoutMs)) && Number(wallTimeoutMs) > 0) {
    askOptions.wallTimeoutMs = Number(wallTimeoutMs);
  }

  return askOptions;
}

export async function execute(action, input = {}, ctx = {}) {
  const startedAt = Date.now();
  const workspaceDir = path.resolve(ctx.workspaceDir || process.cwd());
  const isolationMode =
    action?.sideEffect === "workspace-write" ? "shared-write" : "read-only";

  const prompt = buildPrompt(action, input, ctx);
  if (!prompt) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "Agent action requires a non-empty prompt (via input.prompt, action.promptTemplate, or action.prompt).",
      meta: { isolationMode, durationMs: Math.max(1, Date.now() - startedAt) },
    };
  }

  const systemPrompt = buildSystemPrompt(action, input, ctx.lease || null);

  if (typeof ctx.agentHandler === "function") {
    try {
      const handlerRes = await ctx.agentHandler({
        action,
        input,
        prompt,
        systemPrompt,
        isolationMode,
        lease: ctx.lease || null,
        ctx,
      });
      return normalizeHandlerResult(handlerRes, {
        via: "agentHandler",
        isolationMode,
        hasLease: Boolean(ctx.lease?.token),
        durationMs: Math.max(1, Date.now() - startedAt),
      });
    } catch (err) {
      return {
        ok: false,
        output: null,
        outcome: "error",
        error: err?.message || String(err),
        meta: {
          via: "agentHandler",
          isolationMode,
          hasLease: Boolean(ctx.lease?.token),
          durationMs: Math.max(1, Date.now() - startedAt),
        },
      };
    }
  }

  const askOptions = resolveAgentAskOptions(action, input, ctx, {
    prompt,
    systemPrompt,
    isolationMode,
  });

  try {
    const res = await runStandaloneAsk(workspaceDir, askOptions);
    const durationMs = Math.max(1, Date.now() - startedAt);

    if (res?.ok) {
      const output =
        res.parsedOutput && typeof res.parsedOutput === "object" && !Array.isArray(res.parsedOutput)
          ? { text: res.outputText ?? "", ...res.parsedOutput }
          : { text: res.outputText ?? "" };
      return {
        ok: true,
        output,
        outcome: "pass",
        meta: {
          askId: res.askId ?? null,
          target: res.target ?? null,
          driver: res.driver ?? null,
          isolationMode,
          hasLease: Boolean(ctx.lease?.token),
          durationMs: res.durationMs ?? durationMs,
        },
      };
    }

    const isTimeout =
      res?.stopReason === "wall_timeout" ||
      res?.stopReason === "idle_stall" ||
      res?.errorCode === "WALL_TIMEOUT";

    return {
      ok: false,
      output: res?.outputText ? { text: res.outputText } : null,
      outcome: isTimeout ? "timeout" : "fail",
      error: res?.error || res?.errorCode || "Agent dispatch failed.",
      meta: {
        askId: res?.askId ?? null,
        errorCode: res?.errorCode ?? null,
        stopReason: res?.stopReason ?? null,
        attempts: res?.attempts ?? [],
        isolationMode,
        hasLease: Boolean(ctx.lease?.token),
        durationMs: res?.durationMs ?? durationMs,
      },
    };
  } catch (err) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: err?.message || String(err),
      meta: {
        isolationMode,
        hasLease: Boolean(ctx.lease?.token),
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }
}
