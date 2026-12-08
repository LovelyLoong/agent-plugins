/**
 * Agent Transport (`transport: "agent"`).
 *
 * - Supports injectable `ctx.agentHandler` for deterministic unit tests and mock runs.
 * - Otherwise delegates to `runStandaloneAsk` from `../core/dispatch-bridge.mjs` with
 *   `isolationMode` derived from `action.sideEffect` (`workspace-write` -> `shared-write`,
 *   else `read-only`), opt-in `reviewReceipt`, and optional structured review verdict evaluation.
 * - When `ctx.lease` is present (`{ token, allowedActions, maxCalls, ... }`), appends
 *   Scoped Capability Gateway instructions (`flow_invoke_tool` + `leaseToken`) to `systemPrompt`.
 */
import os from "node:os";
import path from "node:path";
import {
  computeSafeWorkspaceHash,
  computeWorkspaceDiffSnapshot,
  detectBlockingIssuesFromOutput,
  extractJsonFromText,
  inferHostVendor,
  inferModelVendor,
  runStandaloneAsk,
} from "../core/dispatch-bridge.mjs";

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
  "reviewReceipt",
  "enforceVerdict",
  "hostVendor",
  "dispatchBaseDir",
]);

const BLOCKING_SEVERITIES = new Set(["p0", "p1", "blocking", "blocker", "critical"]);
const EMPTY_BLOCKING_BODY_RE =
  /^(?:none(?:\s+found)?|nil|null|n\/a|0|no\s+(?:blocking\s+)?issues?(?:\s+found)?|无|没有|未发现)[.!。，,;；\s]*$/i;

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

function formatIssueEntry(item) {
  if (typeof item === "string") return item.trim();
  if (!item || typeof item !== "object") return String(item ?? "").trim();
  const sev = item.severity || item.level || "";
  const loc = item.file || item.path || item.filePath || "";
  const line = item.line !== undefined && item.line !== null ? `:${item.line}` : "";
  const msg =
    item.message || item.summary || item.title || item.description || item.reason || "";
  const prefixParts = [];
  if (sev) prefixParts.push(`[${String(sev).toUpperCase()}]`);
  if (loc) prefixParts.push(`${loc}${line}`);
  const prefix = prefixParts.join(" ");
  if (prefix && msg) return `${prefix}: ${msg}`;
  if (msg) return String(msg);
  if (prefix) return prefix;
  try {
    return JSON.stringify(item);
  } catch {
    return String(item);
  }
}

function extractMarkdownBlockingLines(outputText = "") {
  const text = String(outputText || "");
  if (!text.trim()) return [];
  const findings = [];
  const lines = text.split(/\r?\n/);
  let inBlockingSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const headingMatch = line.match(/^#{1,6}\s*(.+)$/);
    if (headingMatch) {
      inBlockingSection = /^(?:P0|P1|BLOCKING)\b/i.test(headingMatch[1].trim());
      continue;
    }
    if (inBlockingSection) {
      const stripped = line.replace(/^[-*•\d.)]+\s*/, "").trim();
      if (stripped.length > 0 && !EMPTY_BLOCKING_BODY_RE.test(stripped)) {
        findings.push(stripped);
      }
      continue;
    }
    const inlineMatch = line.match(
      /^(?:[-*•]\s*)?(?:\*{0,2}\[?\s*(P0|P1|BLOCKING)\s*\]?\*{0,2})\s*[:：-]\s*(.+)$/i
    );
    if (!inlineMatch) continue;
    const body = inlineMatch[2].trim();
    if (body.length > 0 && !EMPTY_BLOCKING_BODY_RE.test(body)) {
      findings.push(`[${inlineMatch[1].toUpperCase()}] ${body}`);
    }
  }
  return findings;
}

export function evaluateReviewVerdict({
  outputText = "",
  parsedOutput = null,
  guardReceipt = null,
} = {}) {
  let verdictObj = null;
  if (isPlainObject(parsedOutput)) {
    verdictObj = parsedOutput;
  } else if (typeof outputText === "string" && outputText.trim().length > 0) {
    const extracted = extractJsonFromText(outputText);
    if (isPlainObject(extracted)) {
      verdictObj = extracted;
    }
  }

  const rawVerdict =
    typeof verdictObj?.verdict === "string" && verdictObj.verdict.trim()
      ? verdictObj.verdict.trim().toUpperCase()
      : typeof verdictObj?.reviewOutcome === "string" && verdictObj.reviewOutcome.trim()
        ? verdictObj.reviewOutcome.trim().toUpperCase()
        : null;

  const explicitFailVerdict = rawVerdict === "FAIL" || rawVerdict === "BLOCKED";
  const explicitBlockingFlag = verdictObj?.blockingIssuesFound === true;
  const detectedBlocking = detectBlockingIssuesFromOutput(outputText || "", verdictObj);
  const blockingIssuesFound = Boolean(
    guardReceipt?.blockingIssuesFound === true ||
      explicitFailVerdict ||
      explicitBlockingFlag ||
      detectedBlocking
  );
  const failed = explicitFailVerdict || blockingIssuesFound;

  const errors = [];
  const files = [];
  const seenFiles = new Set();
  const addFile = (rawFile) => {
    if (typeof rawFile !== "string") return;
    const trimmed = rawFile.trim();
    if (!trimmed || seenFiles.has(trimmed)) return;
    seenFiles.add(trimmed);
    files.push(trimmed);
  };

  if (failed) {
    if (Array.isArray(verdictObj?.files)) {
      for (const f of verdictObj.files) addFile(f);
    }

    const blockingIssueItems = [];
    if (Array.isArray(verdictObj?.blockingIssues)) {
      for (const item of verdictObj.blockingIssues) {
        blockingIssueItems.push(item);
      }
    }
    if (Array.isArray(verdictObj?.issues)) {
      for (const item of verdictObj.issues) {
        const sev = String(item?.severity || item?.level || "").toLowerCase();
        if (BLOCKING_SEVERITIES.has(sev)) {
          blockingIssueItems.push(item);
        }
      }
    }

    for (const item of blockingIssueItems) {
      if (item && typeof item === "object") {
        addFile(item.file || item.path || item.filePath);
      }
    }

    if (Array.isArray(verdictObj?.errors) && verdictObj.errors.length > 0) {
      for (const errItem of verdictObj.errors) {
        const formatted = formatIssueEntry(errItem);
        if (formatted) errors.push(formatted);
      }
    } else if (blockingIssueItems.length > 0) {
      for (const item of blockingIssueItems) {
        const formatted = formatIssueEntry(item);
        if (formatted) errors.push(formatted);
      }
    } else if (typeof verdictObj?.summary === "string" && verdictObj.summary.trim()) {
      errors.push(verdictObj.summary.trim());
    } else if (typeof verdictObj?.reason === "string" && verdictObj.reason.trim()) {
      errors.push(verdictObj.reason.trim());
    } else {
      const mdLines = extractMarkdownBlockingLines(outputText);
      if (mdLines.length > 0) {
        errors.push(...mdLines);
      } else {
        errors.push(
          rawVerdict
            ? `Review verdict was ${rawVerdict}.`
            : "Review reported blocking issues (verdict: FAIL)."
        );
      }
    }
  }

  return {
    blockingIssuesFound,
    failed,
    verdict: rawVerdict,
    errors,
    files,
  };
}

function resolveReviewSettings(action, input, isolationMode) {
  const requestedReviewReceipt =
    input?.reviewReceipt !== undefined
      ? Boolean(input.reviewReceipt)
      : Boolean(action?.reviewReceipt);
  const reviewReceipt = isolationMode === "read-only" && requestedReviewReceipt;
  const enforceVerdict =
    input?.enforceVerdict !== undefined
      ? Boolean(input.enforceVerdict)
      : action?.enforceVerdict !== undefined
        ? Boolean(action.enforceVerdict)
        : reviewReceipt;
  return { reviewReceipt, enforceVerdict };
}

function resolveEffectiveHostVendor(action, input, ctx) {
  const explicit =
    input?.hostVendor ?? action?.hostVendor ?? ctx?.params?.hostVendor ?? null;
  if (typeof explicit === "string" && explicit.trim()) {
    return inferHostVendor({ hostVendor: explicit.trim(), env: {} });
  }
  if (typeof ctx?.harness === "string" && ctx.harness.trim()) {
    return inferHostVendor({ host: ctx.harness.trim(), env: {} });
  }
  return "unknown";
}

function attachVerdictDiagnosticsToOutput(rawOutput, verdict) {
  const base = isPlainObject(rawOutput) ? { ...rawOutput } : { value: rawOutput };
  if (!Array.isArray(base.errors) || base.errors.length === 0) {
    base.errors = verdict.errors;
  }
  if (verdict.files.length > 0 && (!Array.isArray(base.files) || base.files.length === 0)) {
    base.files = verdict.files;
  }
  return base;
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

  const { reviewReceipt } = resolveReviewSettings(action, input, isolationMode);
  const dispatchBaseDir =
    input?.dispatchBaseDir ?? action?.dispatchBaseDir ?? ctx?.params?.dispatchBaseDir ?? null;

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
    reviewReceipt,
    ...(typeof dispatchBaseDir === "string" && dispatchBaseDir.trim()
      ? { dispatchBaseDir: dispatchBaseDir.trim() }
      : {}),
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
  const { reviewReceipt, enforceVerdict } = resolveReviewSettings(action, input, isolationMode);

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
      const normalized = normalizeHandlerResult(handlerRes, {
        via: "agentHandler",
        isolationMode,
        hasLease: Boolean(ctx.lease?.token),
        durationMs: Math.max(1, Date.now() - startedAt),
      });
      if (reviewReceipt || enforceVerdict) {
        const verdict = evaluateReviewVerdict({
          outputText: typeof normalized.output?.text === "string" ? normalized.output.text : "",
          parsedOutput: normalized.output,
          guardReceipt: null,
        });
        const blockingIssuesFound = Boolean(
          normalized.meta?.blockingIssuesFound === true || verdict.blockingIssuesFound
        );
        normalized.meta = {
          ...(normalized.meta || {}),
          blockingIssuesFound,
        };
        if (normalized.ok && normalized.outcome === "pass" && enforceVerdict && verdict.failed) {
          return {
            ...normalized,
            ok: false,
            outcome: "fail",
            output: attachVerdictDiagnosticsToOutput(normalized.output, verdict),
            error:
              normalized.error ||
              verdict.errors[0] ||
              "Review verdict failed with blocking issues.",
          };
        }
      }
      return normalized;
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

  const askRunner =
    typeof ctx.standaloneAsk === "function" ? ctx.standaloneAsk : runStandaloneAsk;

  let preSnap = null;
  let preNonGitHash = null;
  if (reviewReceipt) {
    try {
      preSnap = computeWorkspaceDiffSnapshot(workspaceDir);
      if (!preSnap.isGitRepo) {
        preNonGitHash = computeSafeWorkspaceHash(workspaceDir).hash;
      }
    } catch {
      preSnap = null;
      preNonGitHash = null;
    }
  }

  try {
    const res = await askRunner(workspaceDir, askOptions);
    const durationMs = Math.max(1, Date.now() - startedAt);

    if (res?.ok) {
      const output =
        res.parsedOutput && typeof res.parsedOutput === "object" && !Array.isArray(res.parsedOutput)
          ? { text: res.outputText ?? "", ...res.parsedOutput }
          : { text: res.outputText ?? "" };

      const meta = {
        askId: res.askId ?? null,
        target: res.target ?? null,
        driver: res.driver ?? null,
        isolationMode,
        hasLease: Boolean(ctx.lease?.token),
        durationMs: res.durationMs ?? durationMs,
      };

      if (reviewReceipt || enforceVerdict) {
        const verdict = evaluateReviewVerdict({
          outputText: res.outputText ?? "",
          parsedOutput: res.parsedOutput ?? null,
          guardReceipt: res.guardReceipt ?? null,
        });

        if (reviewReceipt) {
          let diffHash = res.guardReceipt?.diffHash ?? null;
          if (!diffHash && preSnap && !preSnap.isGitRepo && preNonGitHash) {
            try {
              const postNonGitHash = computeSafeWorkspaceHash(workspaceDir).hash;
              if (postNonGitHash === preNonGitHash) {
                diffHash = postNonGitHash;
              }
            } catch {}
          }
          const reviewerVendor =
            res.guardReceipt?.reviewerVendor ||
            inferModelVendor({
              provider: res.target?.provider ?? null,
              model: res.target?.model ?? null,
              vendor: res.target?.vendor ?? null,
            });
          const hostVendor = resolveEffectiveHostVendor(action, input, ctx);
          const hasKnownReviewer = Boolean(reviewerVendor && reviewerVendor !== "unknown");
          const hasKnownHost = Boolean(hostVendor && hostVendor !== "unknown");
          const crossVendor =
            hasKnownReviewer && hasKnownHost ? reviewerVendor !== hostVendor : null;

          meta.reviewReceipt = true;
          meta.reviewReceiptId = res.guardReceipt?.receiptId ?? null;
          meta.diffHash = diffHash;
          meta.reviewerVendor = reviewerVendor;
          meta.crossVendor = crossVendor;
          meta.blockingIssuesFound = verdict.blockingIssuesFound;
        } else {
          meta.blockingIssuesFound = verdict.blockingIssuesFound;
        }

        if (enforceVerdict && verdict.failed) {
          const enrichedOutput = attachVerdictDiagnosticsToOutput(output, verdict);
          return {
            ok: false,
            output: enrichedOutput,
            outcome: "fail",
            error: verdict.errors[0] || "Review verdict failed with blocking issues.",
            meta,
          };
        }
      }

      return {
        ok: true,
        output,
        outcome: "pass",
        meta,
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
