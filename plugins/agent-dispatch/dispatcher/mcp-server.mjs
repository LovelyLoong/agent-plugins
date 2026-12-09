#!/usr/bin/env node
/**
 * Standard Standalone MCP Server (Stdio JSON-RPC 2.0) for Generic Multi-Provider Agent Dispatch.
 *
 * Exposes 7 universal cross-model tools usable by ANY MCP-compatible Agent or CLI:
 *   - dispatch_list_capabilities : Probe available provider CLIs, preset roles, routing recommendations & cooldowns
 *   - dispatch_call              : Synchronous cross-model call (any provider/model/role/profile/tier)
 *   - dispatch_submit            : Non-blocking async cross-model job (enables parallel multi-model fan-out)
 *   - dispatch_job_status        : Poll async job progress and retrieve final output
 *   - dispatch_cancel            : Cancel and terminate a running async job process tree
 *   - dispatch_workflow_run      : Execute or resume a stateful workflow DispatchAction (run / resume)
 *   - dispatch_policy            : Inspect or hot-update guard workflow policies (e.g. cross-review)
 *
 * Guarantees:
 *   - Zero provider/model/project hardcoding; reads live drivers & routing configs dynamically.
 *   - Stdout purity: ONLY newline-delimited JSON-RPC 2.0 frames are written to process.stdout.
 *   - Non-blocking JSON-RPC dispatch. Async jobs run in detached workers and outlive this server:
 *     closing the host session does not cancel them (results stay readable via dispatch_job_status
 *     from any later session). Set AGENT_WF_CANCEL_JOBS_ON_EXIT=1 to cancel jobs submitted through
 *     this server when it shuts down.
 */
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  listBuiltInWorkflows,
  loadGuardWorkflowConfig,
  saveGuardWorkflowConfig,
} from "../core/workflows.mjs";
import {
  cancelStandaloneJob,
  getDispatchCapabilities,
  getStandaloneJobStatus,
  resumeDispatch,
  runDispatch,
  runStandaloneAsk,
  STANDALONE_CALL_DEFAULTS,
  STANDALONE_JOB_DEFAULTS,
  submitStandaloneAsk,
} from "./dispatcher.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = Object.freeze({
  name: "agent-dispatch-mcp",
  version: "1.0.0",
});

const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;
const PROGRESS_TRACKED_TOOLS = new Set(["dispatch_call", "dispatch_workflow_run"]);

function resolveProgressIntervalMs(override, env = process.env) {
  const raw = override ?? env?.AGENT_DISPATCH_PROGRESS_INTERVAL_MS;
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

const COMMON_CALL_PROPS = {
  repo: { type: "string", description: "Optional repository/workspace directory (defaults to process cwd)." },
  prompt: { type: "string", description: "Prompt / task instructions for the target model." },
  promptFile: { type: "string", description: "Optional UTF-8 file path containing long prompt instructions." },
  systemPrompt: { type: "string", description: "Optional extra role/system guidance prepended to the prompt." },
  useRolePrompt: {
    type: "boolean",
    default: false,
    description: "If true, prepends the Markdown body of the preset role card (.agents/roles/<role>.md).",
  },
  role: {
    type: "string",
    default: "reviewer",
    description: "Preset role id used for routing lookup (e.g. 'reviewer', 'implementer', or any custom role in routing.json).",
  },
  profile: {
    type: "string",
    description: "Optional named routing profile defined under the role (e.g. 'critical' for elevated reasoning effort).",
  },
  tier: {
    type: "string",
    description: "Optional abstract routing tier ('deep-reasoning' | 'balanced' | 'fast' | 'specialist') matching tierDefaults.",
  },
  target: {
    type: "string",
    description: "Optional explicit '<provider>:<model>' override to call a specific vendor/model directly.",
  },
  effort: {
    type: "string",
    description: "Optional reasoning effort override (e.g. 'low' | 'medium' | 'high' | 'xhigh').",
  },
  isolation: {
    type: "string",
    enum: ["read-only", "shared-write"],
    default: "read-only",
    description: "Sandbox isolation mode. Defaults to 'read-only' for safe analysis/review; pass 'shared-write' only for intentional edits.",
  },
  idleTimeoutMs: {
    type: "integer",
    minimum: 5000,
    default: STANDALONE_CALL_DEFAULTS.idleTimeoutMs,
    description: "Abort when the model CLI prints nothing for this long (any output line counts as activity).",
  },
  wallTimeoutMs: {
    type: "integer",
    minimum: 5000,
    default: STANDALONE_CALL_DEFAULTS.wallTimeoutMs,
    description: "Total time budget across all attempts.",
  },
  maxRepeatedToolErrors: { type: "integer", minimum: 1, default: 4 },
  extraDirs: {
    type: "array",
    items: { type: "string", minLength: 1 },
    description:
      "Extra directories outside the repo the model may access (read-only calls: read; shared-write calls: read and edit). Each must exist. Targets whose driver cannot grant directory access are skipped.",
  },
  fallback: {
    type: "string",
    enum: ["auto", "none"],
    default: "auto",
    description:
      "'auto' tries routed fallback targets when an attempt fails (a shared-write attempt that already ran never falls back). 'none' uses only the resolved primary target, e.g. when the answer must come from that exact model.",
  },
  reviewReceipt: {
    type: "boolean",
    default: true,
    description:
      "Read-only calls on a Git repo stamp a cross-review receipt for the current diff. Pass false for calls that are not code reviews (planning, brainstorming) so they never count as a review.",
  },
};

const SUBMIT_CALL_PROPS = {
  ...COMMON_CALL_PROPS,
  idleTimeoutMs: { ...COMMON_CALL_PROPS.idleTimeoutMs, default: STANDALONE_JOB_DEFAULTS.idleTimeoutMs },
  wallTimeoutMs: { ...COMMON_CALL_PROPS.wallTimeoutMs, default: STANDALONE_JOB_DEFAULTS.wallTimeoutMs },
};

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: "dispatch_list_capabilities",
    description:
      "Inspect available local provider CLI drivers, preset role cards, configured routing recommendations (primary, named profiles, fallbacks, tierDefaults), and active cooldowns before calling another model.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repo: { type: "string", description: "Optional repository root path." },
      },
    },
  },
  {
    name: "dispatch_call",
    description:
      "Invoke another model synchronously (read-only by default) with automatic 3-tier routing, named profiles, cooldown/fallback failover, watchdogs, and zero repo pollution. Suitable for cross-model consultation, design second-opinion, blind review, debugging, or delegated tasks.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      anyOf: [{ required: ["prompt"] }, { required: ["promptFile"] }],
      properties: COMMON_CALL_PROPS,
    },
  },
  {
    name: "dispatch_submit",
    description:
      "Launch a non-blocking async cross-model job in a detached worker subprocess so the caller can run multiple models in parallel and poll via dispatch_job_status. Jobs outlive the calling session; defaults allow long high-effort runs (20 min idle, 90 min total).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      anyOf: [{ required: ["prompt"] }, { required: ["promptFile"] }],
      properties: SUBMIT_CALL_PROPS,
    },
  },
  {
    name: "dispatch_job_status",
    description:
      "Inspect status, progress events, and final output of an async job started by dispatch_submit. Terminal statuses: completed, failed (see errorCode; OUTPUT_TRUNCATED keeps the partial outputText), exhausted, cancelled.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        repo: { type: "string" },
        jobId: { type: "string", minLength: 1 },
        tailEvents: { type: "integer", minimum: 1, maximum: 200, default: 20 },
      },
    },
  },
  {
    name: "dispatch_cancel",
    description: "Cancel a running async cross-model job and terminate its worker and child process tree.",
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
    name: "dispatch_workflow_run",
    description:
      "Run or resume a stateful workflow DispatchAction prepared by workflow core plan-dispatch (supports handoff resume via answer).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repo: { type: "string" },
        slug: { type: "string" },
        actionId: { type: "string" },
        answer: { type: "string", description: "If provided, resumes a HANDOFF_REQUIRED dispatch with this answer." },
        idleTimeoutMs: { type: "integer", minimum: 5000, default: 90000 },
        wallTimeoutMs: { type: "integer", minimum: 5000, default: 600000 },
        maxSelfHeals: { type: "integer", minimum: 0, maximum: 1, default: 1 },
      },
    },
  },
  {
    name: "dispatch_policy",
    description:
      "Inspect, list, hot-update, or reset guard workflow policies (such as 'cross-review') stored in user-home ~/.config/agent-wf/workflows/<id>.json or optional project override .agent-wf/workflows/<id>.json.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: ["get", "set", "reset", "list"],
          default: "get",
          description: "Operation: 'get' effective merged config, 'set' partial patch, 'reset' to defaults, or 'list' built-in guard workflows.",
        },
        workflow: {
          type: "string",
          default: "cross-review",
          description: "Guard workflow id (defaults to 'cross-review').",
        },
        scope: {
          type: "string",
          enum: ["user", "project"],
          default: "user",
          description: "Target scope for 'set' or 'reset' ('user' writes ~/.config/agent-wf/workflows/<id>.json; 'project' writes <repo>/.agent-wf/workflows/<id>.json).",
        },
        repo: {
          type: "string",
          description: "Optional repository root path (used to resolve project-level overrides).",
        },
        patch: {
          type: "object",
          description: "Partial policy fields to merge when action is 'set' (e.g. { enabled: true, enforcement: 'hook', trigger: { minChangedLines: 20 } }).",
        },
      },
    },
  },
]);

export class AgentDispatchMcpServer {
  constructor({
    defaultRepo = process.cwd(),
    dispatchBaseDir = null,
    homeDir = os.homedir(),
    allowTestDrivers = false,
    providerDriverMap = {},
    env = process.env,
    progressIntervalMs = null,
  } = {}) {
    this.defaultRepo = defaultRepo;
    this.dispatchBaseDir = dispatchBaseDir;
    this.homeDir = homeDir;
    this.allowTestDrivers = allowTestDrivers === true;
    this.providerDriverMap = providerDriverMap;
    this.env = env;
    this.progressIntervalMs = resolveProgressIntervalMs(progressIntervalMs, this.env);
    this.ownedJobs = new Map(); // jobId -> { repo }
  }

  _buildCallOpts(args = {}, defaults = STANDALONE_CALL_DEFAULTS) {
    return {
      prompt: args.prompt ?? null,
      promptFile: args.promptFile ?? null,
      systemPrompt: args.systemPrompt ?? null,
      useRolePrompt: Boolean(args.useRolePrompt),
      roleId: args.role || "reviewer",
      tier: args.tier ?? null,
      targetOverride: args.target ?? null,
      effortOverride: args.effort ?? null,
      routingProfile: args.profile ?? null,
      isolationMode: args.isolation === "shared-write" ? "shared-write" : "read-only",
      dispatchBaseDir: this.dispatchBaseDir,
      homeDir: this.homeDir,
      providerDriverMap: this.providerDriverMap,
      allowTestDrivers: this.allowTestDrivers,
      idleTimeoutMs: args.idleTimeoutMs ?? defaults.idleTimeoutMs,
      wallTimeoutMs: args.wallTimeoutMs ?? defaults.wallTimeoutMs,
      maxRepeatedToolErrors: args.maxRepeatedToolErrors ?? 4,
      extraDirs: Array.isArray(args.extraDirs) ? args.extraDirs : [],
      fallback: typeof args.fallback === "string" ? args.fallback : "auto",
      reviewReceipt: args.reviewReceipt !== false,
      env: this.env,
    };
  }

  async invokeTool(name, rawArgs = {}, { progress = null } = {}) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const repo = args.repo || this.defaultRepo;

    if (name === "dispatch_list_capabilities") {
      return getDispatchCapabilities(repo, {
        providerDriverMap: this.providerDriverMap,
        allowTestDrivers: this.allowTestDrivers,
        homeDir: this.homeDir,
        env: this.env,
      });
    }

    if (name === "dispatch_policy") {
      const action = typeof args.action === "string" ? args.action : "get";
      const workflowId = typeof args.workflow === "string" && args.workflow.trim() ? args.workflow.trim() : "cross-review";
      if (action === "list") {
        return {
          ok: true,
          guardWorkflows: listBuiltInWorkflows({ mode: "guard" }).map((w) => ({
            id: w.id,
            name: w.name,
            summary: w.summary,
            events: w.events,
          })),
        };
      }
      if (action === "set") {
        return saveGuardWorkflowConfig(workflowId, args.patch || {}, {
          scope: args.scope === "project" ? "project" : "user",
          repoRoot: repo,
          homeDir: this.homeDir,
          env: this.env,
          reset: false,
        });
      }
      if (action === "reset") {
        return saveGuardWorkflowConfig(workflowId, {}, {
          scope: args.scope === "project" ? "project" : "user",
          repoRoot: repo,
          homeDir: this.homeDir,
          env: this.env,
          reset: true,
        });
      }
      return {
        ok: true,
        ...loadGuardWorkflowConfig(workflowId, {
          repoRoot: repo,
          homeDir: this.homeDir,
          env: this.env,
        }),
      };
    }

    if (name === "dispatch_call") {
      const opts = this._buildCallOpts(args);
      if (progress?.active) {
        opts.onEvent = (evt) => {
          const label = evt?.phase || evt?.kind || "running";
          const drv = evt?.driverId ? ` driver=${evt.driverId}` : "";
          progress.setMessage(`dispatch_call${drv} phase=${label}`);
        };
      }
      return runStandaloneAsk(repo, opts);
    }

    if (name === "dispatch_submit") {
      const res = submitStandaloneAsk(repo, this._buildCallOpts(args, STANDALONE_JOB_DEFAULTS));
      if (res?.ok && res.jobId) {
        this.ownedJobs.set(res.jobId, { repo });
      }
      return res;
    }

    if (name === "dispatch_job_status") {
      const res = getStandaloneJobStatus(repo, {
        jobId: args.jobId,
        dispatchBaseDir: this.dispatchBaseDir,
        tailEvents: args.tailEvents ?? 20,
        env: this.env,
      });
      if (res?.job && ["completed", "failed", "cancelled", "exhausted"].includes(res.job.status)) {
        this.ownedJobs.delete(args.jobId);
      }
      return res;
    }

    if (name === "dispatch_cancel") {
      const res = await cancelStandaloneJob(repo, {
        jobId: args.jobId,
        dispatchBaseDir: this.dispatchBaseDir,
        env: this.env,
      });
      this.ownedJobs.delete(args.jobId);
      return res;
    }

    if (name === "dispatch_workflow_run") {
      const common = {
        slug: args.slug || null,
        actionId: args.actionId || null,
        dispatchBaseDir: this.dispatchBaseDir,
        providerDriverMap: this.providerDriverMap,
        allowTestDrivers: this.allowTestDrivers,
        idleTimeoutMs: args.idleTimeoutMs ?? 90_000,
        wallTimeoutMs: args.wallTimeoutMs ?? 600_000,
        maxSelfHeals: args.maxSelfHeals ?? 1,
        env: this.env,
        ...(progress?.active
          ? {
              onEvent: (evt) => {
                const label = evt?.phase || evt?.kind || "running";
                progress.setMessage(`dispatch_workflow_run phase=${label}`);
              },
            }
          : {}),
      };
      if (typeof args.answer === "string" && args.answer.trim().length > 0) {
        return resumeDispatch(repo, { ...common, answer: args.answer });
      }
      return runDispatch(repo, common);
    }

    const err = new Error(`Unknown tool '${name}'.`);
    err.code = -32601;
    throw err;
  }

  async handleJsonRpc(msg, { notify = null } = {}) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }

    const { id, method, params = {} } = msg;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: { listChanged: false } },
              serverInfo: SERVER_INFO,
            },
          };
    }

    if (method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            result: { tools: TOOL_DEFINITIONS },
          };
    }

    if (method === "tools/call") {
      if (isNotification) return null;
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const progressToken = params?._meta?.progressToken;
      const progress = PROGRESS_TRACKED_TOOLS.has(toolName)
        ? createProgressReporter(progressToken, notify, {
            intervalMs: this.progressIntervalMs,
            initialMessage: toolName,
          })
        : null;
      try {
        const data = await this.invokeTool(toolName, toolArgs, { progress });
        const isErr = data && data.ok === false;
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
                structuredContent: data,
                isError: Boolean(isErr),
              },
            };
      } catch (err) {
        const payload = { ok: false, errorCode: err?.code || "TOOL_ERROR", error: err?.message || String(err) };
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
                structuredContent: payload,
                isError: true,
              },
            };
      } finally {
        progress?.stop();
      }
    }

    return isNotification
      ? null
      : {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
  }

  async shutdown() {
    // Detached jobs are meant to outlive the host session (long model runs must survive a session
    // restart). Cancelling them on exit is opt-in.
    const cancelOnExit = /^(1|true|yes)$/i.test(String(this.env?.AGENT_WF_CANCEL_JOBS_ON_EXIT ?? ""));
    if (!cancelOnExit) {
      this.ownedJobs.clear();
      return;
    }
    for (const [jobId, meta] of [...this.ownedJobs.entries()]) {
      try {
        await cancelStandaloneJob(meta.repo, {
          jobId,
          dispatchBaseDir: this.dispatchBaseDir,
          env: this.env,
        });
      } catch {}
      this.ownedJobs.delete(jobId);
    }
  }
}

export function startStdioServer(opts = {}) {
  const server = new AgentDispatchMcpServer(opts);
  const writeFrame = (obj) => {
    if (!obj) return;
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  let shuttingDown = false;
  const inFlight = new Set();
  const doShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    await server.shutdown();
    process.exit(0);
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const p = server
      .handleJsonRpc(msg, { notify: writeFrame })
      .then((res) => writeFrame(res))
      .catch((err) => {
        if (msg?.id !== undefined) {
          writeFrame({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: err?.message || String(err) },
          });
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  });

  rl.on("close", () => void doShutdown());
  process.on("SIGINT", () => void doShutdown());
  process.on("SIGTERM", () => void doShutdown());
  return server;
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectEntrypoint()) {
  const allowTestDrivers = process.argv.includes("--allow-test-drivers") || process.argv.includes("--allow-mock");
  const dispatchDirIdx = process.argv.indexOf("--dispatch-dir");
  const dispatchBaseDir =
    dispatchDirIdx > 0 && process.argv[dispatchDirIdx + 1] ? process.argv[dispatchDirIdx + 1] : null;
  startStdioServer({ allowTestDrivers, dispatchBaseDir });
}
