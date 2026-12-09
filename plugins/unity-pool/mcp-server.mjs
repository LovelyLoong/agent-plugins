#!/usr/bin/env node
/**
 * Standard Standalone MCP Server (Stdio JSON-RPC 2.0) for the Unity Parallel Pool.
 *
 * Exposes all 10 locked tools:
 *   unity_pool_status, unity_pool_run, unity_pool_acquire, unity_pool_exec, unity_pool_release,
 *   unity_pool_doctor, unity_pool_submit, unity_pool_job_status, unity_pool_cancel, unity_pool_get_receipt.
 *
 * Guarantees:
 *  - Stdout purity: ONLY newline-delimited JSON-RPC 2.0 frames are written to process.stdout.
 *  - Non-blocking async JSON-RPC dispatch: concurrent requests (e.g. ping / job_status / cancel) never stall.
 *  - Multi-repo EOF cleanup: releases ALL leases acquired across any repo when stdin closes or SIGTERM/SIGINT fires.
 */
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { PoolBroker } from "./broker/pool-broker.mjs";
import { createDriverByName } from "./drivers/index.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = Object.freeze({
  name: "unity-pool-mcp",
  version: "1.0.0",
});

const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;
const PROGRESS_TRACKED_TOOLS = new Set([
  "unity_pool_run",
  "unity_pool_acquire",
  "unity_pool_exec",
  "unity_pool_doctor",
  "unity_pool_release",
]);

function resolveProgressIntervalMs(override, env = process.env) {
  const raw = override ?? env?.UNITY_POOL_PROGRESS_INTERVAL_MS;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) {
    return Math.max(50, Math.floor(n));
  }
  return DEFAULT_PROGRESS_INTERVAL_MS;
}

function createProgressReporter(progressToken, notify, { intervalMs = DEFAULT_PROGRESS_INTERVAL_MS, initialMessage = "working" } = {}) {
  const validToken = typeof progressToken === "string" || typeof progressToken === "number";
  if (!validToken || typeof notify !== "function") {
    return {
      active: false,
      emit() {},
      setMessage() {},
      stop() {},
    };
  }
  let seq = 0;
  let stopped = false;
  let currentMessage = String(initialMessage || "working");
  const startedAt = Date.now();

  const emit = (message) => {
    if (stopped) return;
    if (typeof message === "string" && message.trim()) {
      currentMessage = message.trim();
    }
    seq += 1;
    const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    try {
      notify({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken,
          progress: seq,
          message: `${currentMessage} (${elapsedSec}s)`,
        },
      });
    } catch {}
  };

  const setMessage = (message) => {
    if (typeof message === "string" && message.trim()) {
      currentMessage = message.trim();
    }
  };

  const timer = setInterval(() => emit(), Math.max(50, Math.floor(intervalMs)));
  timer.unref?.();

  return {
    active: true,
    emit,
    setMessage,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

const STEP_SCHEMA = {
  oneOf: [
    { type: "string", minLength: 1 },
    {
      type: "object",
      anyOf: [{ required: ["operation"] }, { required: ["action"] }],
      additionalProperties: false,
      properties: {
        operation: { type: "string", minLength: 1 },
        action: { type: "string", minLength: 1 },
        params: { type: "object" },
        args: { type: "array", items: { type: "string" } },
        checkId: { type: "string" },
        challengeId: { type: "string" },
        checkDefinitionDigest: { type: "string" },
        timeoutMs: { type: "integer", minimum: 1000 },
      },
    },
  ],
};

const STEP_TIMEOUT_PROP = {
  stepTimeoutMs: {
    type: "integer",
    minimum: 1000,
    description:
      "Execution timeout for each step that does not set its own timeoutMs (default 240000). Raise it for long first imports, builds, or test runs.",
  },
};

const HASH_POLICY_PROPS = {
  hashIgnorePaths: {
    type: "array",
    items: { type: "string" },
    description: "Caller-supplied ws-hash/v1 ignorePaths stamped into workspaceSnapshot.hashPolicyDigest.",
  },
  crlfTolerantPaths: {
    type: "array",
    items: { type: "string" },
    description: "Caller-supplied ws-hash/v1 crlfTolerantPaths stamped into workspaceSnapshot.hashPolicyDigest.",
  },
};

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: "unity_pool_status",
    description:
      "Inspect Unity Parallel Pool slots, global machine quota, leases, quarantine status, queue, and UnityDriver capabilities.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repo: { type: "string", description: "Optional Git repository root path." },
      },
    },
  },
  {
    name: "unity_pool_run",
    description:
      "Acquire a Unity slot, mirror uncommitted changes if needed, run ordered canonical Unity operations, emit AttestationReceipt v1.0.0 records, and release the slot.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["steps"],
      properties: {
        repo: { type: "string" },
        slot: { type: "string", default: "auto" },
        mode: { type: "string", enum: ["headless", "gui"], default: "headless" },
        steps: { type: "array", minItems: 1, items: STEP_SCHEMA },
        waitSec: { type: "number", minimum: 0 },
        syncFrom: { type: "string" },
        noSync: { type: "boolean", default: false },
        stopAfter: { type: "boolean", default: false },
        keepGoing: { type: "boolean", default: false },
        slug: { type: "string" },
        attemptId: { type: "string" },
        actionId: { type: "string" },
        checkId: { type: "string" },
        challengeId: { type: "string" },
        label: { type: "string" },
        ...STEP_TIMEOUT_PROP,
        ...HASH_POLICY_PROPS,
      },
    },
  },
  {
    name: "unity_pool_acquire",
    description: "Acquire an exclusive Unity slot lease for multi-step interactive sessions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repo: { type: "string" },
        slot: { type: "string", default: "auto" },
        mode: { type: "string", enum: ["headless", "gui"], default: "headless" },
        waitSec: { type: "number", minimum: 0 },
        syncFrom: { type: "string" },
        noSync: { type: "boolean", default: false },
        forceSync: { type: "boolean", default: false },
        label: { type: "string" },
        ...HASH_POLICY_PROPS,
      },
    },
  },
  {
    name: "unity_pool_exec",
    description:
      "Execute a single canonical Unity operation inside an active session lease and emit an AttestationReceipt v1.0.0.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repo: { type: "string" },
        operation: { type: "string", minLength: 1 },
        action: { type: "string", minLength: 1 },
        params: { type: "object" },
        args: { type: "array", items: { type: "string" } },
        leaseId: { type: "string" },
        slug: { type: "string" },
        attemptId: { type: "string" },
        actionId: { type: "string" },
        checkId: { type: "string" },
        challengeId: { type: "string" },
        timeoutMs: { type: "integer", minimum: 1000 },
        ...HASH_POLICY_PROPS,
      },
    },
  },
  {
    name: "unity_pool_release",
    description: "Release active Unity slot lease(s) owned by this session and truthfully reset any borrowed mirror slot.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repo: { type: "string" },
        slot: { type: "string" },
        leaseId: { type: "string" },
        stop: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "unity_pool_doctor",
    description:
      "Diagnose and repair orphan UnityLockfile files, quarantined tainted slots, side-effects, and Windows longpaths hygiene.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repo: { type: "string" },
        fix: { type: "boolean", default: true },
        includeMain: { type: "boolean", default: false },
        clearTainted: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "unity_pool_submit",
    description:
      "Submit a non-blocking background Unity job in a detached worker process and return a jobId immediately.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["steps"],
      properties: {
        repo: { type: "string" },
        slot: { type: "string", default: "auto" },
        mode: { type: "string", enum: ["headless", "gui"], default: "headless" },
        steps: { type: "array", minItems: 1, items: STEP_SCHEMA },
        waitSec: { type: "number", minimum: 0 },
        syncFrom: { type: "string" },
        noSync: { type: "boolean", default: false },
        stopAfter: { type: "boolean", default: false },
        keepGoing: { type: "boolean", default: false },
        slug: { type: "string" },
        attemptId: { type: "string" },
        actionId: { type: "string" },
        checkId: { type: "string" },
        challengeId: { type: "string" },
        label: { type: "string" },
        ...STEP_TIMEOUT_PROP,
        ...HASH_POLICY_PROPS,
      },
    },
  },
  {
    name: "unity_pool_job_status",
    description: "Poll status and receipt results of an async Unity job submitted via unity_pool_submit.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        repo: { type: "string" },
        jobId: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "unity_pool_cancel",
    description: "Cancel a queued or running async Unity job and terminate its detached worker/child process.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        repo: { type: "string" },
        jobId: { type: "string", minLength: 1 },
        graceMs: { type: "integer", minimum: 100 },
      },
    },
  },
  {
    name: "unity_pool_get_receipt",
    description: "Fetch an immutable AttestationReceipt v1.0.0 by receiptId via full reverse-scan of the external trusted store.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["receiptId"],
      properties: {
        repo: { type: "string" },
        receiptId: { type: "string", minLength: 1 },
      },
    },
  },
]);

function validateToolArgs(toolName, args) {
  const def = TOOL_DEFINITIONS.find((t) => t.name === toolName);
  if (!def) {
    const err = new Error(`Unknown tool: ${toolName}`);
    err.rpcCode = -32601;
    throw err;
  }
  const obj = args === undefined || args === null ? {} : args;
  if (typeof obj !== "object" || Array.isArray(obj)) {
    const err = new Error(`Tool '${toolName}' arguments must be a JSON object.`);
    err.rpcCode = -32602;
    throw err;
  }
  const allowed = new Set(Object.keys(def.inputSchema.properties || {}));
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      const err = new Error(`Tool '${toolName}' received unexpected argument '${k}'.`);
      err.rpcCode = -32602;
      throw err;
    }
  }
  for (const req of def.inputSchema.required || []) {
    if (obj[req] === undefined || obj[req] === null) {
      const err = new Error(`Tool '${toolName}' missing required argument '${req}'.`);
      err.rpcCode = -32602;
      throw err;
    }
  }
  if (toolName === "unity_pool_exec" && !obj.operation && !obj.action) {
    const err = new Error(`Tool 'unity_pool_exec' requires 'operation' (or 'action').`);
    err.rpcCode = -32602;
    throw err;
  }
  if ((toolName === "unity_pool_run" || toolName === "unity_pool_submit") && (!Array.isArray(obj.steps) || obj.steps.length === 0)) {
    const err = new Error(`Tool '${toolName}' requires non-empty 'steps' array.`);
    err.rpcCode = -32602;
    throw err;
  }
  if (obj.mode !== undefined && !["headless", "gui"].includes(obj.mode)) {
    const err = new Error(`Tool '${toolName}' argument 'mode' must be 'headless' or 'gui'.`);
    err.rpcCode = -32602;
    throw err;
  }
  return obj;
}

export class UnityPoolMcpServer {
  constructor({ broker, defaultRepo = null, progressIntervalMs = null }) {
    this.broker = broker;
    this.defaultRepo = defaultRepo;
    this.progressIntervalMs = resolveProgressIntervalMs(progressIntervalMs, process.env);
    this.initialized = false;
  }

  async handleMessage(msg, { notify = null } = {}) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }

    const isNotification = msg.id === undefined || msg.id === null;

    try {
      if (msg.method === "initialize") {
        this.initialized = true;
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
        return null;
      }
      if (msg.method === "ping") {
        return isNotification ? null : { jsonrpc: "2.0", id: msg.id, result: {} };
      }
      if (msg.method === "tools/list") {
        return { jsonrpc: "2.0", id: msg.id, result: { tools: TOOL_DEFINITIONS } };
      }
      if (msg.method === "tools/call") {
        const toolName = msg.params?.name;
        const toolArgs = validateToolArgs(toolName, msg.params?.arguments);
        const merged = { ...(this.defaultRepo ? { repo: this.defaultRepo } : {}), ...toolArgs };
        const progressToken = msg.params?._meta?.progressToken;
        const progress = PROGRESS_TRACKED_TOOLS.has(toolName)
          ? createProgressReporter(progressToken, notify, {
              intervalMs: this.progressIntervalMs,
              initialMessage: toolName,
            })
          : null;
        let payload;
        let isError = false;

        try {
          switch (toolName) {
            case "unity_pool_status":
              payload = await this.broker.status(merged);
              break;
            case "unity_pool_run":
              payload = await this.broker.run({
                ...merged,
                ...(progress?.active
                  ? {
                      onPhase: (phase, meta = null) => {
                        const slot = meta?.slotId ? ` slot=${meta.slotId}` : "";
                        progress.setMessage(`unity_pool_run phase=${phase}${slot}`);
                      },
                    }
                  : {}),
              });
              isError = !payload.ok;
              break;
            case "unity_pool_acquire":
              payload = await this.broker.acquire(merged);
              break;
            case "unity_pool_exec":
              payload = await this.broker.exec(merged);
              isError = !payload.ok;
              break;
            case "unity_pool_release":
              payload = await this.broker.release(merged);
              break;
            case "unity_pool_doctor":
              payload = await this.broker.doctor(merged);
              break;
            case "unity_pool_submit":
              payload = await this.broker.submit(merged);
              break;
            case "unity_pool_job_status":
              payload = await this.broker.jobStatus(merged);
              break;
            case "unity_pool_cancel":
              payload = await this.broker.cancelJob(merged);
              break;
            case "unity_pool_get_receipt":
              payload = await this.broker.getReceipt(merged);
              break;
          }
        } catch (toolErr) {
          isError = true;
          payload = {
            ok: false,
            code: toolErr.code || "TOOL_EXECUTION_ERROR",
            error: toolErr.message || String(toolErr),
            details: toolErr.details || {},
          };
        } finally {
          progress?.stop();
        }

        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError,
          },
        };
      }

      if (isNotification) return null;
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    } catch (err) {
      if (isNotification) return null;
      return { jsonrpc: "2.0", id: msg.id, error: { code: err.rpcCode || -32603, message: err.message || String(err) } };
    }
  }
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    }
  }
  return flags;
}

export function startStdioServer(argv = process.argv.slice(2)) {
  const flags = parseCliFlags(argv);
  const stateBaseDir = flags["state-dir"] || process.env.UNITY_POOL_STATE_DIR || null;
  const receiptBaseDir = flags["receipt-dir"] || process.env.UNITY_POOL_RECEIPT_DIR || null;
  const driverName = flags.driver || process.env.UNITY_POOL_DRIVER || "auto";
  const failActions = flags["mock-fail"] ? String(flags["mock-fail"]).split(",").filter(Boolean) : [];
  const driverInitOpts = {
    stateBaseDir,
    failActions,
    simulatedDelayMs: flags["mock-delay-ms"] !== undefined ? Number(flags["mock-delay-ms"]) : 5,
    openDelayMs: flags["mock-open-delay-ms"] !== undefined ? Number(flags["mock-open-delay-ms"]) : 0,
    failProcessScan: Boolean(flags["mock-fail-scan"]),
  };
  const driver = createDriverByName(driverName, driverInitOpts);

  const repoConfigOverrides = {};
  const globalConfigOverrides = {};
  if (flags["max-concurrent"] !== undefined) globalConfigOverrides.maxConcurrentUnity = Number(flags["max-concurrent"]);
  if (flags["max-worktrees"] !== undefined) repoConfigOverrides.maxWorktrees = Number(flags["max-worktrees"]);
  if (flags["main-policy"] !== undefined) repoConfigOverrides.mainPolicy = String(flags["main-policy"]);

  const broker = new PoolBroker({
    driver,
    stateBaseDir,
    receiptBaseDir,
    sessionId: flags["session-id"] || process.env.UNITY_POOL_SESSION_ID || null,
    repoConfigOverrides,
    globalConfigOverrides,
    driverInitOpts,
  });

  const server = new UnityPoolMcpServer({ broker, defaultRepo: flags.repo || null });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inflight = new Set();

  const writeFrame = (obj) => {
    if (!obj) return;
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  // Dispatch JSON-RPC requests concurrently so slow tools NEVER block ping / status / job_status / cancel!
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const p = (async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      const resp = await server.handleMessage(msg, { notify: writeFrame });
      if (resp) writeFrame(resp);
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  });

  let shuttingDown = false;
  const onShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.allSettled([...inflight]);
    await broker.shutdown();
    process.exit(0);
  };

  rl.on("close", onShutdown);
  process.on("SIGINT", onShutdown);
  process.on("SIGTERM", onShutdown);
}

if (
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()
) {
  startStdioServer();
}
