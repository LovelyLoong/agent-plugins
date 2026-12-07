/**
 * HTTP Transport (`transport: "http"`).
 *
 * Features & safety invariants:
 * - Uses Node built-in `fetch` + `AbortSignal.timeout(timeoutMs)`.
 * - Supports `${env.VAR}` substitution in `url`, `headers`, and `body` (plus `{{var}}` from `input`).
 * - Strictly redacts every resolved `${env.VAR}` secret and sensitive header/query value
 *   from `meta`, `error`, and logged URLs.
 * - Enforces read-only method guard: when `action.sideEffect === "read-only"`, only `GET`/`HEAD`
 *   are permitted unless `action.allowReadOnlyPost === true` (which also allows `POST`).
 * - Supports `expectStatus` (single status code or array of status codes; default 200-299).
 */

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|cookie|set-cookie|token|secret|password|credential)$/i;
const SENSITIVE_QUERY_KEY_RE =
  /(?:token|key|secret|password|passwd|auth|signature|sig|credential)/i;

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

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function substituteString(template, { env, input, secrets, missingEnv, allowEnv = true }) {
  let out = String(template ?? "");

  if (allowEnv) {
    out = out.replace(/\$\{env\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, varName) => {
      const val = env && Object.prototype.hasOwnProperty.call(env, varName) ? env[varName] : undefined;
      if (val === undefined || val === null || String(val) === "") {
        missingEnv.add(varName);
        return "";
      }
      const strVal = String(val);
      secrets.add(strVal);
      return strVal;
    });
  }

  out = out.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, keyPath) => {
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

  return out;
}

function substituteDeep(value, ctx) {
  if (typeof value === "string") {
    return substituteString(value, ctx);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteDeep(item, ctx));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteDeep(v, ctx);
    }
    return out;
  }
  return value;
}

function redactText(text, secrets) {
  let out = String(text ?? "");
  if (!out) return out;

  // Replace longer secrets first so partial matches don't leak substrings.
  const ordered = [...secrets]
    .filter((s) => typeof s === "string" && s.length > 0)
    .sort((a, b) => b.length - a.length);

  for (const secret of ordered) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      out = out.replace(new RegExp(escapeRegExp(encoded), "g"), "[REDACTED]");
    }
  }
  return out;
}

function sanitizeUrlForMeta(rawUrl, secrets) {
  let sanitized = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) parsed.username = "REDACTED";
    if (parsed.password) parsed.password = "REDACTED";
    for (const [key] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    sanitized = parsed.toString();
  } catch {
    // Keep raw string and still apply secret redaction below.
  }
  return redactText(sanitized, secrets);
}

function sanitizeResponseHeaders(headers, secrets) {
  const safe = {};
  if (!headers || typeof headers.forEach !== "function") return safe;
  headers.forEach((value, key) => {
    if (SENSITIVE_HEADER_RE.test(key)) {
      safe[key] = "[REDACTED]";
    } else {
      safe[key] = redactText(value, secrets);
    }
  });
  return safe;
}

function isStatusExpected(status, expectStatus) {
  if (expectStatus === undefined || expectStatus === null) {
    return status >= 200 && status < 300;
  }
  if (Array.isArray(expectStatus)) {
    return expectStatus.map(Number).includes(status);
  }
  return status === Number(expectStatus);
}

async function readBoundedResponseText(response, maxBytes) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    const raw = await response.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.length <= maxBytes) return { text: raw, truncated: false };
    return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (total + chunk.length > maxBytes) {
        const rem = maxBytes - total;
        if (rem > 0) chunks.push(chunk.subarray(0, rem));
        truncated = true;
        try {
          await reader.cancel();
        } catch {}
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

function buildAbortSignal(timeoutMs, externalSignal) {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSig;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSig, externalSignal]);
  }
  return timeoutSig;
}

export async function execute(action, input = {}, ctx = {}) {
  const startedAt = Date.now();
  const env = ctx.env || process.env;
  const secrets = new Set();
  const missingEnv = new Set();

  const method = String(action?.method || input?.method || "GET").trim().toUpperCase();
  const sideEffect = action?.sideEffect || "read-only";

  // Read-only method guard BEFORE any substitution/network call
  if (sideEffect === "read-only") {
    const allowed =
      method === "GET" ||
      method === "HEAD" ||
      (method === "POST" && action?.allowReadOnlyPost === true);
    if (!allowed) {
      return {
        ok: false,
        output: null,
        outcome: "error",
        error: `HTTP method '${method}' is blocked for read-only action '${action?.id || "http"}'. Use GET/HEAD or set allowReadOnlyPost: true for read-only POST.`,
        meta: {
          code: "READ_ONLY_METHOD_BLOCKED",
          method,
          sideEffect,
          durationMs: Math.max(1, Date.now() - startedAt),
        },
      };
    }
  }

  const hasActionUrl = typeof action?.url === "string" && action.url.trim().length > 0;
  const hasInputUrl = typeof input?.url === "string" && input.url.trim().length > 0;
  if (!hasActionUrl && !hasInputUrl) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "HTTP action requires a non-empty 'url'.",
      meta: { method, durationMs: Math.max(1, Date.now() - startedAt) },
    };
  }

  const subCtx = { env, input, secrets, missingEnv, allowEnv: true };
  // Expand ${env.*} ONLY on trusted manifest fields; caller-supplied input.* values are literal data.
  const resolvedUrl = hasActionUrl
    ? substituteString(action.url.trim(), subCtx)
    : input.url.trim();

  const resolvedHeaders = {};
  const secretHeaders = new Set();
  const recordHeader = (key, resolvedVal, hadEnvSecret = false) => {
    resolvedHeaders[key] = resolvedVal;
    if (hadEnvSecret || SENSITIVE_HEADER_RE.test(key)) {
      secretHeaders.add(key.toLowerCase());
    }
    if (SENSITIVE_HEADER_RE.test(key) && resolvedVal) {
      secrets.add(resolvedVal);
      // Also redact bare token after "Bearer " or "Basic " prefix.
      const parts = resolvedVal.trim().split(/\s+/);
      if (parts.length === 2 && parts[1]) {
        secrets.add(parts[1]);
      }
    }
  };
  if (action?.headers && typeof action.headers === "object") {
    for (const [key, val] of Object.entries(action.headers)) {
      if (val === undefined || val === null) continue;
      const beforeSecrets = secrets.size;
      const hasEnvPattern = /\$\{env\.[A-Za-z_][A-Za-z0-9_]*\}/.test(String(val));
      const resolvedVal = substituteString(String(val), subCtx);
      recordHeader(key, resolvedVal, hasEnvPattern || secrets.size > beforeSecrets);
    }
  }
  if (input?.headers && typeof input.headers === "object") {
    for (const [key, val] of Object.entries(input.headers)) {
      if (val === undefined || val === null) continue;
      recordHeader(key, String(val), false);
    }
  }

  let resolvedBody;
  let bodyHasSecrets = false;
  if (method !== "GET" && method !== "HEAD") {
    if (action?.body !== undefined) {
      const beforeBodySecrets = secrets.size;
      const rawBodyStr = typeof action.body === "string" ? action.body : JSON.stringify(action.body);
      const hasEnvInBody = /\$\{env\.[A-Za-z_][A-Za-z0-9_]*\}/.test(rawBodyStr || "");
      resolvedBody = substituteDeep(action.body, subCtx);
      bodyHasSecrets = hasEnvInBody || secrets.size > beforeBodySecrets;
    } else if (input?.body !== undefined) {
      resolvedBody = input.body;
    }
  }

  const safeUrl = sanitizeUrlForMeta(resolvedUrl, secrets);

  if (missingEnv.size > 0) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: `Missing required environment variable(s) for HTTP action: ${[...missingEnv].join(", ")}`,
      meta: {
        code: "MISSING_ENV_VAR",
        method,
        url: safeUrl,
        missingEnv: [...missingEnv],
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }

  let fetchBody;
  if (resolvedBody !== undefined) {
    if (typeof resolvedBody === "string") {
      fetchBody = resolvedBody;
    } else {
      fetchBody = JSON.stringify(resolvedBody);
      const hasContentType = Object.keys(resolvedHeaders).some(
        (k) => k.toLowerCase() === "content-type"
      );
      if (!hasContentType) {
        resolvedHeaders["content-type"] = "application/json";
      }
    }
  }
  if (!bodyHasSecrets && typeof fetchBody === "string") {
    for (const s of secrets) {
      if (s && fetchBody.includes(s)) {
        bodyHasSecrets = true;
        break;
      }
    }
  }

  const timeoutMsRaw = Number(action?.timeoutMs ?? ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : DEFAULT_TIMEOUT_MS;

  try {
    const signal = buildAbortSignal(timeoutMs, ctx.signal || null);
    let currentUrl = resolvedUrl;
    let currentMethod = method;
    let currentHeaders = { ...resolvedHeaders };
    let currentBody = fetchBody;
    let response = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      response = await fetch(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        redirect: "manual",
        signal,
      });

      if (!REDIRECT_STATUSES.has(response.status)) {
        break;
      }
      const loc = response.headers.get("location");
      if (!loc) break;
      if (hop === MAX_REDIRECTS) {
        try {
          await response.body?.cancel?.();
        } catch {}
        return {
          ok: false,
          output: null,
          outcome: "error",
          error: `HTTP ${method} ${safeUrl} exceeded maximum redirect limit (${MAX_REDIRECTS}).`,
          meta: {
            code: "TOO_MANY_REDIRECTS",
            method,
            url: safeUrl,
            durationMs: Math.max(1, Date.now() - startedAt),
          },
        };
      }

      try {
        await response.body?.cancel?.();
      } catch {}

      const prevOrigin = new URL(currentUrl).origin;
      const nextParsed = new URL(loc, currentUrl);
      const willPreserveBody = !(
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === "POST")
      );
      if (nextParsed.origin !== prevOrigin) {
        if (currentBody !== undefined && bodyHasSecrets && willPreserveBody) {
          return {
            ok: false,
            output: null,
            outcome: "error",
            error: `HTTP ${method} ${safeUrl} blocked cross-origin redirect that would forward secret-bearing request body.`,
            meta: {
              code: "CROSS_ORIGIN_CREDENTIAL_REDIRECT",
              method,
              url: safeUrl,
              durationMs: Math.max(1, Date.now() - startedAt),
            },
          };
        }
        const strippedHeaders = {};
        for (const [hk, hv] of Object.entries(currentHeaders)) {
          if (SENSITIVE_HEADER_RE.test(hk) || secretHeaders.has(hk.toLowerCase())) continue;
          strippedHeaders[hk] = hv;
        }
        currentHeaders = strippedHeaders;
      }
      if (!willPreserveBody) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      currentUrl = nextParsed.toString();
    }

    const durationMs = Math.max(1, Date.now() - startedAt);
    const { text: rawBounded, truncated } =
      currentMethod === "HEAD"
        ? { text: "", truncated: false }
        : await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
    const boundedText = redactText(rawBounded, secrets);

    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    let output;
    if (method === "HEAD") {
      output = { status: response.status, headers: sanitizeResponseHeaders(response.headers, secrets) };
    } else if (boundedText.trim().length > 0) {
      let parsed = null;
      if (contentType.includes("json") || boundedText.trim().startsWith("{") || boundedText.trim().startsWith("[")) {
        try {
          parsed = JSON.parse(boundedText);
        } catch {
          parsed = null;
        }
      }
      output = parsed !== null ? parsed : { text: boundedText };
    } else {
      output = { text: "" };
    }

    const ok = isStatusExpected(response.status, action?.expectStatus);
    const safeHeaders = sanitizeResponseHeaders(response.headers, secrets);
    const safeSummary = `HTTP ${method} ${safeUrl} -> ${response.status} (${Buffer.byteLength(boundedText, "utf8")}B)`;

    if (!ok) {
      return {
        ok: false,
        output,
        outcome: "fail",
        error: redactText(
          `HTTP ${method} ${safeUrl} returned unexpected status ${response.status} (${response.statusText || "error"}).`,
          secrets
        ),
        meta: {
          status: response.status,
          statusText: response.statusText,
          method,
          url: safeUrl,
          headers: safeHeaders,
          summary: safeSummary,
          truncated,
          durationMs,
        },
      };
    }

    return {
      ok: true,
      output,
      outcome: "pass",
      meta: {
        status: response.status,
        statusText: response.statusText,
        method,
        url: safeUrl,
        headers: safeHeaders,
        summary: safeSummary,
        truncated,
        durationMs,
      },
    };
  } catch (err) {
    const durationMs = Math.max(1, Date.now() - startedAt);
    const errName = String(err?.name || "");
    const isTimeout =
      errName === "TimeoutError" ||
      (errName === "AbortError" && !ctx.signal?.aborted) ||
      /timed?\s*out/i.test(String(err?.message || ""));

    const rawMsg = err?.cause?.message
      ? `${err.message}: ${err.cause.message}`
      : err?.message || String(err);

    return {
      ok: false,
      output: null,
      outcome: isTimeout ? "timeout" : "error",
      error: redactText(
        isTimeout ? `HTTP ${method} ${safeUrl} timed out after ${timeoutMs}ms.` : rawMsg,
        secrets
      ),
      meta: {
        method,
        url: safeUrl,
        timedOut: isTimeout,
        durationMs,
      },
    };
  }
}
