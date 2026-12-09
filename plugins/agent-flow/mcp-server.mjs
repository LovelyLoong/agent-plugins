#!/usr/bin/env node
/**
 * Standard Standalone MCP Server (Stdio JSON-RPC 2.0) for Agent Flow (`agent-flow-mcp`).
 *
 * Exposes all 11 tools:
 *   flow_list_actions, flow_list_workflows, flow_save_action, flow_save_workflow,
 *   flow_validate, flow_test, flow_run, flow_submit, flow_resume, flow_status, flow_invoke_tool
 *
 * Guarantees:
 *  - Stdout purity: ONLY newline-delimited JSON-RPC 2.0 frames are written to process.stdout.
 *  - Non-blocking concurrent JSON-RPC dispatch via `inFlight` Promise Set so slow runs never
 *    block `ping`, `flow_status`, or `flow_invoke_tool`.
 *  - Standard MCP `notifications/progress` heartbeats when callers supply `_meta.progressToken`.
 *  - Scoped Capability Gateway (`flow_invoke_tool`) validates & consumes step-scoped lease
 *    tokens via `LeaseManager` and executes actions through `FlowEngine.execAction()` so
 *    RO guards, compensation hooks, and event-log provenance always apply.
 */
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { ArtifactBlackboard } from "./core/blackboard.mjs";
import { isPathInsideRoot, normKey, normSlash } from "./core/dispatch-bridge.mjs";
import { FlowEngine } from "./core/engine.mjs";
import {
  appendRunEvent,
  loadRunEvents,
  readRunMeta,
  replayRunState,
} from "./core/event-log.mjs";
import { runMockWorkflow } from "./core/mock-runner.mjs";
import { resolveRunsBaseDir } from "./core/paths.mjs";
import { assertSafeId, createDefaultRegistry } from "./core/registry.mjs";
import { validateAction, validateWorkflow } from "./core/validator.mjs";
import { computeActionDigest, LeaseManager } from "./gateway/lease-manager.mjs";
import { createDefaultPolicyResolver } from "./policies/index.mjs";

const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;
const PROGRESS_TRACKED_TOOLS = new Set(["flow_run", "flow_resume", "flow_invoke_tool", "flow_test"]);

function resolveProgressIntervalMs(override, env = process.env) {
  const raw = override ?? env?.AGENT_FLOW_PROGRESS_INTERVAL_MS;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) {
    return Math.max(50, Math.floor(n));
  }
  return DEFAULT_PROGRESS_INTERVAL_MS;
}

function createProgressReporter(progressToken, notify, { intervalMs = DEFAULT_PROGRESS_INTERVAL_MS, initialMessage = "running" } = {}) {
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
  let currentMessage = String(initialMessage || "running");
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

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = Object.freeze({
  name: "agent-flow-mcp",
  version: "1.0.0",
});

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: "flow_list_actions",
    description:
      "List available actions across the 3-tier overlay registry (builtin < user < project).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        workspaceDir: { type: "string", description: "Workspace directory for project overlay." },
        scope: {
          type: "string",
          enum: ["builtin", "user", "project"],
          description: "Optional scope filter.",
        },
        homeDir: { type: "string", description: "Optional user home override." },
      },
    },
  },
  {
    name: "flow_list_workflows",
    description:
      "List available workflow recipes across the 3-tier overlay registry (builtin < user < project).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        workspaceDir: { type: "string", description: "Workspace directory for project overlay." },
        scope: {
          type: "string",
          enum: ["builtin", "user", "project"],
          description: "Optional scope filter.",
        },
        homeDir: { type: "string", description: "Optional user home override." },
      },
    },
  },
  {
    name: "flow_save_action",
    description:
      "Validate and persist an action manifest to the user (default, zero repo writes) or project registry layer.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "object", description: "Action manifest JSON object." },
        scope: {
          type: "string",
          enum: ["user", "project"],
          default: "user",
          description: "Target registry layer (default: user).",
        },
        overwrite: { type: "boolean", default: false },
        workspaceDir: { type: "string" },
        homeDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_save_workflow",
    description:
      "Validate and persist a declarative workflow recipe to the user (default, zero repo writes) or project registry layer.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workflow"],
      properties: {
        workflow: { type: "object", description: "Workflow recipe JSON object." },
        scope: {
          type: "string",
          enum: ["user", "project"],
          default: "user",
          description: "Target registry layer (default: user).",
        },
        overwrite: { type: "boolean", default: false },
        workspaceDir: { type: "string" },
        homeDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_validate",
    description:
      "Statically validate a workflow (by ID or object) or action manifest (JSON Schema, DAG cycles, composite depth, input bindings).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        workflow: {
          oneOf: [{ type: "string", minLength: 1 }, { type: "object" }],
          description: "Workflow ID or inline workflow recipe object.",
        },
        action: { type: "object", description: "Inline action manifest object to validate." },
        maxCompositeDepth: { type: "integer", minimum: 1, default: 5 },
        workspaceDir: { type: "string" },
        homeDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_test",
    description:
      "Run a workflow through the zero-token --mock sandbox executor (validates first, zero external calls, zero workspace writes).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workflow"],
      properties: {
        workflow: {
          oneOf: [{ type: "string", minLength: 1 }, { type: "object" }],
          description: "Workflow ID or inline workflow recipe object.",
        },
        params: { type: "object", default: {} },
        mocks: { type: "object", default: {} },
        resumeSignals: { type: "array", default: [] },
        workspaceDir: { type: "string" },
        homeDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_run",
    description:
      "Execute a durable workflow recipe with CAS event logging, pluggable policies, RO guards, and HandoffCapsule v1 suspend support. Workflows with triggerMode='manual' (including built-in wf-multi-plan, wf-compile-fix-review, and wf-config-table) are experimental/manual-only and MUST NEVER be auto-triggered from semantic intent or hooks — only pass manualConfirm: true when the user explicitly requested running that workflow.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workflowId"],
      properties: {
        workflowId: { type: "string", minLength: 1 },
        params: { type: "object", default: {} },
        runId: { type: "string", minLength: 1 },
        harness: { type: "string", default: "mcp" },
        manualConfirm: {
          type: "boolean",
          default: false,
          description:
            "Required (true) to execute any workflow with triggerMode='manual'. Set true ONLY when the user explicitly requested running this workflow manually in the current conversation; NEVER set true proactively.",
        },
        workspaceDir: { type: "string" },
        runsDir: { type: "string" },
        homeDir: { type: "string" },
        maxCompositeDepth: { type: "integer", minimum: 1, default: 5 },
        allowExternalStateDir: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "flow_submit",
    description:
      "Submit a non-blocking durable workflow run in a detached background worker and return runId immediately (immune to client MCP call timeouts; poll with flow_status and resume with flow_resume). Workflows with triggerMode='manual' require manualConfirm: true ONLY when explicitly requested by the user.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workflowId"],
      properties: {
        workflowId: { type: "string", minLength: 1 },
        params: { type: "object", default: {} },
        runId: { type: "string", minLength: 1 },
        harness: { type: "string", default: "mcp" },
        manualConfirm: {
          type: "boolean",
          default: false,
          description:
            "Required (true) to submit any workflow with triggerMode='manual'. Set true ONLY when the user explicitly requested running this workflow manually in the current conversation; NEVER set true proactively.",
        },
        workspaceDir: { type: "string" },
        runsDir: { type: "string" },
        homeDir: { type: "string" },
        maxCompositeDepth: { type: "integer", minimum: 1, default: 5 },
        allowExternalStateDir: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "flow_resume",
    description:
      "Resume a suspended workflow run from any harness using only runId + signal (loads workflowId, params, and workspaceDir from meta.json; 100% CAS skip of completed steps).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", minLength: 1 },
        signal: { description: "Approval or decision signal payload." },
        harness: { type: "string", default: "mcp" },
        paramsOverride: { type: "object" },
        workspaceDir: { type: "string" },
        runsDir: { type: "string" },
        homeDir: { type: "string" },
        allowExternalStateDir: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "flow_status",
    description:
      "Inspect durable status, receipts, artifacts, recent events, and HandoffCapsule v1 of a workflow run.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", minLength: 1 },
        tail: { type: "integer", minimum: 1, default: 30 },
        artifactKey: { type: "string" },
        workspaceDir: { type: "string" },
        runsDir: { type: "string" },
        homeDir: { type: "string" },
        allowExternalStateDir: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "flow_invoke_tool",
    description:
      "Scoped Capability Gateway: verify & consume a step-scoped leaseToken, execute an allowlisted action through FlowEngine.execAction() (with RO guards, compensation, and provenance logging).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["leaseToken", "actionId"],
      properties: {
        leaseToken: { type: "string", minLength: 1 },
        actionId: { type: "string", minLength: 1 },
        input: { type: "object", default: {} },
        runsDir: { type: "string" },
        workspaceDir: { type: "string" },
        homeDir: { type: "string" },
        allowExternalStateDir: { type: "boolean", default: false },
      },
    },
  },
]);

function matchesPropSchema(val, propSchema) {
  if (!propSchema || typeof propSchema !== "object") return true;
  if (Array.isArray(propSchema.oneOf)) {
    return propSchema.oneOf.some((branch) => matchesPropSchema(val, branch));
  }
  if (propSchema.type === "string") {
    if (typeof val !== "string") return false;
    if (typeof propSchema.minLength === "number" && val.length < propSchema.minLength) return false;
    if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(val)) return false;
    return true;
  }
  if (propSchema.type === "boolean") {
    return typeof val === "boolean";
  }
  if (propSchema.type === "integer") {
    if (typeof val !== "number" || !Number.isInteger(val)) return false;
    if (typeof propSchema.minimum === "number" && val < propSchema.minimum) return false;
    return true;
  }
  if (propSchema.type === "number") {
    if (typeof val !== "number" || !Number.isFinite(val)) return false;
    if (typeof propSchema.minimum === "number" && val < propSchema.minimum) return false;
    return true;
  }
  if (propSchema.type === "object") {
    return val !== null && typeof val === "object" && !Array.isArray(val);
  }
  if (propSchema.type === "array") {
    return Array.isArray(val);
  }
  return true;
}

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
  const props = def.inputSchema.properties || {};
  const allowed = new Set(Object.keys(props));
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      const err = new Error(`Tool '${toolName}' received unexpected argument '${k}'.`);
      err.rpcCode = -32602;
      throw err;
    }
    const val = obj[k];
    if (val !== undefined && !matchesPropSchema(val, props[k])) {
      const err = new Error(
        `Tool '${toolName}' argument '${k}' has invalid type/value (expected ${props[k]?.type || "valid schema"}).`
      );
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
  return obj;
}

export class AgentFlowMcpServer {
  constructor({
    defaultWorkspaceDir = null,
    runsDir = null,
    homeDir = os.homedir(),
    env = process.env,
    policyResolver = null,
    leaseManager = null,
    agentHandler = null,
    extraLayers = null,
    allowExternalStateDir = false,
    progressIntervalMs = null,
  } = {}) {
    this.defaultWorkspaceDir = defaultWorkspaceDir ? path.resolve(defaultWorkspaceDir) : null;
    this.env = env || process.env;
    this.homeDir = homeDir || os.homedir();
    this.defaultRunsDir = runsDir
      ? path.resolve(runsDir)
      : leaseManager?.runsDir
        ? path.resolve(leaseManager.runsDir)
        : resolveRunsBaseDir({ homeDir: this.homeDir, env: this.env });
    this.runsDir = this.defaultRunsDir;
    this.policyResolver =
      typeof policyResolver === "function" ? policyResolver : createDefaultPolicyResolver();
    this.defaultLeaseManager =
      leaseManager || new LeaseManager({ runsDir: this.defaultRunsDir });
    this.agentHandler = agentHandler || null;
    this.extraLayers = extraLayers || null;
    this.allowExternalStateDir = Boolean(allowExternalStateDir);
    this.progressIntervalMs = resolveProgressIntervalMs(progressIntervalMs, this.env);
    this.initialized = false;
    this.activeRequests = new Map();
  }

  _resolveRunsDir(args = {}) {
    if (typeof args.runsDir === "string" && args.runsDir.trim()) {
      return path.resolve(args.runsDir);
    }
    if (typeof args.homeDir === "string" && args.homeDir.trim()) {
      return resolveRunsBaseDir({ homeDir: path.resolve(args.homeDir), env: this.env });
    }
    return this.defaultRunsDir;
  }

  _resolveHomeDir(args = {}) {
    if (typeof args.homeDir === "string" && args.homeDir.trim()) {
      return path.resolve(args.homeDir);
    }
    return this.homeDir;
  }

  _resolveWorkspaceDir(args = {}, fallbackDir = null) {
    if (typeof args.workspaceDir === "string" && args.workspaceDir.trim()) {
      return path.resolve(args.workspaceDir);
    }
    if (fallbackDir && typeof fallbackDir === "string" && fallbackDir.trim()) {
      return path.resolve(fallbackDir);
    }
    if (this.defaultWorkspaceDir) return this.defaultWorkspaceDir;
    return process.cwd();
  }

  _getLeaseManager(effectiveRunsDir, workspaceDir = null) {
    if (path.resolve(effectiveRunsDir) === path.resolve(this.defaultLeaseManager.runsDir)) {
      return this.defaultLeaseManager;
    }
    return new LeaseManager({ runsDir: effectiveRunsDir, defaultWorkspaceDir: workspaceDir });
  }

  _createRegistry({ workspaceDir, homeDir }) {
    return createDefaultRegistry({
      workspaceDir,
      homeDir,
      env: this.env,
      extraLayers: this.extraLayers || undefined,
    });
  }

  _peekRunMeta(runsDir, runId) {
    try {
      assertSafeId(runId, "runId");
      const runDir = path.resolve(path.join(runsDir, runId));
      if (!isPathInsideRoot(runDir, runsDir)) return null;
      return readRunMeta(runDir);
    } catch {
      return null;
    }
  }

  _createEngine({ registry, runsDir, workspaceDir, homeDir, allowExternalStateDir }) {
    const leaseManager = this._getLeaseManager(runsDir, workspaceDir);
    return new FlowEngine({
      registry,
      runsDir,
      workspaceDir,
      policyResolver: this.policyResolver,
      leaseManager,
      agentHandler: this.agentHandler,
      env: this.env,
      homeDir,
      allowExternalStateDir: Boolean(allowExternalStateDir || this.allowExternalStateDir),
    });
  }

  async invokeTool(toolName, rawArgs = {}, { signal = null, progress = null } = {}) {
    const args = validateToolArgs(toolName, rawArgs);
    const homeDir = this._resolveHomeDir(args);

    if (toolName === "flow_list_actions") {
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      let actions = registry.listActions();
      if (args.scope) {
        actions = actions.filter((a) => a._scope === args.scope);
      }
      return {
        ok: true,
        count: actions.length,
        actions: actions.map((a) => ({
          id: a.id,
          transport: a.transport,
          sideEffect: a.sideEffect || "read-only",
          scope: a._scope || null,
          description: a.description || "",
        })),
      };
    }

    if (toolName === "flow_list_workflows") {
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      let workflows = registry.listWorkflows();
      if (args.scope) {
        workflows = workflows.filter((w) => w._scope === args.scope);
      }
      return {
        ok: true,
        count: workflows.length,
        workflows: workflows.map((w) => ({
          id: w.id,
          triggerMode: w.triggerMode || "auto",
          steps: Array.isArray(w.steps) ? w.steps.length : 0,
          scope: w._scope || null,
          description: w.description || "",
        })),
      };
    }

    if (toolName === "flow_save_action") {
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      const check = validateAction(args.action);
      if (!check.valid) {
        return { ok: false, valid: false, errors: check.errors };
      }
      const saved = registry.saveAction(args.action, {
        scope: args.scope || "user",
        overwrite: args.overwrite === true,
      });
      return { ok: true, ...saved };
    }

    if (toolName === "flow_save_workflow") {
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      const check = validateWorkflow(args.workflow, registry);
      if (!check.valid) {
        return { ok: false, valid: false, errors: check.errors };
      }
      const saved = registry.saveWorkflow(args.workflow, {
        scope: args.scope || "user",
        overwrite: args.overwrite === true,
      });
      return { ok: true, ...saved };
    }

    if (toolName === "flow_validate") {
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      if (args.action) {
        const res = validateAction(args.action);
        return { ok: res.valid, kind: "action", ...res };
      }
      if (args.workflow !== undefined) {
        const wf =
          typeof args.workflow === "string"
            ? registry.getWorkflow(args.workflow)
            : args.workflow;
        if (!wf) {
          return {
            ok: false,
            valid: false,
            kind: "workflow",
            errors: [`Workflow '${args.workflow}' not found in registry.`],
            topoOrder: [],
          };
        }
        const res = validateWorkflow(wf, registry, {
          maxCompositeDepth: args.maxCompositeDepth ?? 5,
        });
        return { ok: res.valid, kind: "workflow", ...res };
      }
      const err = new Error("Tool 'flow_validate' requires either 'workflow' or 'action'.");
      err.rpcCode = -32602;
      throw err;
    }

    if (toolName === "flow_test") {
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      return await runMockWorkflow(args.workflow, {
        registry,
        params: args.params || {},
        mocks: args.mocks || {},
        resumeSignals: Array.isArray(args.resumeSignals) ? args.resumeSignals : [],
        policyResolver: this.policyResolver,
      });
    }

    if (toolName === "flow_run") {
      const runsDir = this._resolveRunsDir(args);
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      const engine = this._createEngine({
        registry,
        runsDir,
        workspaceDir,
        homeDir,
        allowExternalStateDir: args.allowExternalStateDir,
      });
      const effectiveRunId =
        typeof args.runId === "string" && args.runId.trim()
          ? args.runId.trim()
          : `run_${crypto.randomBytes(6).toString("hex")}`;
      progress?.setMessage(`flow_run runId=${effectiveRunId} workflow=${args.workflowId}`);
      const res = await engine.run(args.workflowId, {
        runId: effectiveRunId,
        params: args.params || {},
        harness: args.harness || "mcp",
        manualConfirm: args.manualConfirm === true,
        maxCompositeDepth: args.maxCompositeDepth ?? 5,
        abortSignal: signal,
        onProgress: progress
          ? (info) => {
              const msg = info?.message || `flow_run runId=${effectiveRunId} step=${info?.stepId || info?.phase || "running"}`;
              progress.emit(msg);
            }
          : null,
      });
      return {
        ok: res.status === "completed" || res.status === "suspended",
        ...res,
      };
    }

    if (toolName === "flow_submit") {
      const runsDir = this._resolveRunsDir(args);
      const workspaceDir = this._resolveWorkspaceDir(args);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      const engine = this._createEngine({
        registry,
        runsDir,
        workspaceDir,
        homeDir,
        allowExternalStateDir: args.allowExternalStateDir,
      });
      return engine.submit(args.workflowId, {
        runId: args.runId,
        params: args.params || {},
        harness: args.harness || "mcp",
        manualConfirm: args.manualConfirm === true,
        maxCompositeDepth: args.maxCompositeDepth ?? 5,
      });
    }

    if (toolName === "flow_resume") {
      const runsDir = this._resolveRunsDir(args);
      const meta = this._peekRunMeta(runsDir, args.runId);
      const workspaceDir = this._resolveWorkspaceDir(args, meta?.workspaceDir || null);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      const engine = this._createEngine({
        registry,
        runsDir,
        workspaceDir,
        homeDir,
        allowExternalStateDir: args.allowExternalStateDir,
      });
      progress?.setMessage(`flow_resume runId=${args.runId}`);
      const res = await engine.resume(args.runId, {
        signal: args.signal,
        harness: args.harness || "mcp",
        paramsOverride: args.paramsOverride || null,
        abortSignal: signal,
        onProgress: progress
          ? (info) => {
              const msg = info?.message || `flow_resume runId=${args.runId} step=${info?.stepId || info?.phase || "running"}`;
              progress.emit(msg);
            }
          : null,
      });
      return {
        ok: res.status === "completed" || res.status === "suspended",
        ...res,
      };
    }

    if (toolName === "flow_status") {
      const runsDir = this._resolveRunsDir(args);
      const meta = this._peekRunMeta(runsDir, args.runId);
      const workspaceDir = this._resolveWorkspaceDir(args, meta?.workspaceDir || null);
      const registry = this._createRegistry({ workspaceDir, homeDir });
      const engine = this._createEngine({
        registry,
        runsDir,
        workspaceDir,
        homeDir,
        allowExternalStateDir: args.allowExternalStateDir,
      });
      const status = engine.getRunStatus(args.runId, {
        tail: args.tail ?? 30,
        artifactKey: args.artifactKey || null,
      });
      return {
        ok: status.exists,
        ...status,
      };
    }

    if (toolName === "flow_invoke_tool") {
      progress?.setMessage(`flow_invoke_tool action=${args.actionId}`);
      const runsDir = this.runsDir;
      if (typeof args.runsDir === "string" && args.runsDir.trim()) {
        if (normKey(path.resolve(args.runsDir)) !== normKey(path.resolve(runsDir))) {
          return {
            ok: false,
            code: "LEASE_SCOPE_MISMATCH",
            error: "Caller runsDir override is not permitted on flow_invoke_tool.",
            actionId: args.actionId,
          };
        }
      }
      const leaseManager = this._getLeaseManager(runsDir);
      const leaseCheck = leaseManager.verifyAndConsumeLease(args.leaseToken, args.actionId);

      if (!leaseCheck.ok) {
        return {
          ok: false,
          code: leaseCheck.code,
          error: leaseCheck.error,
          actionId: args.actionId,
          leaseId: leaseCheck.leaseId ?? null,
        };
      }

      const { lease, callsRemaining } = leaseCheck;
      const runDir = path.resolve(path.join(runsDir, lease.runId));
      if (!isPathInsideRoot(runDir, runsDir)) {
        return {
          ok: false,
          code: "UNTRUSTED_STATE_DIR",
          error: `Run directory escapes runsDir for runId '${lease.runId}'.`,
          actionId: args.actionId,
        };
      }

      const meta = readRunMeta(runDir);
      const boundWs = lease.workspaceDir || meta?.workspaceDir || null;

      if (typeof args.homeDir === "string" && args.homeDir.trim()) {
        if (normKey(path.resolve(args.homeDir)) !== normKey(path.resolve(this.homeDir))) {
          appendRunEvent(runDir, {
            type: "gateway.denied",
            stepId: lease.stepId,
            leaseId: lease.leaseId,
            actionId: args.actionId,
            code: "LEASE_SCOPE_MISMATCH",
            reason: "Caller homeDir override does not match server homeDir.",
            callsRemaining,
          });
          return {
            ok: false,
            code: "LEASE_SCOPE_MISMATCH",
            error: "Caller homeDir override is not permitted on flow_invoke_tool.",
            actionId: args.actionId,
            leaseId: lease.leaseId,
            callsRemaining,
          };
        }
      }

      if (boundWs) {
        if (
          typeof args.workspaceDir === "string" &&
          args.workspaceDir.trim() &&
          normKey(path.resolve(args.workspaceDir)) !== normKey(path.resolve(boundWs))
        ) {
          appendRunEvent(runDir, {
            type: "gateway.denied",
            stepId: lease.stepId,
            leaseId: lease.leaseId,
            actionId: args.actionId,
            code: "LEASE_WORKSPACE_MISMATCH",
            reason: "Caller workspaceDir does not match lease-bound workspaceDir.",
            callsRemaining,
          });
          return {
            ok: false,
            code: "LEASE_WORKSPACE_MISMATCH",
            error: "Caller workspaceDir does not match lease-bound workspaceDir.",
            actionId: args.actionId,
            leaseId: lease.leaseId,
            callsRemaining,
          };
        }
      }

      const workspaceDir = boundWs
        ? path.resolve(boundWs)
        : this._resolveWorkspaceDir(args);
      const effectiveHomeDir = this.homeDir;
      const registry = this._createRegistry({ workspaceDir, homeDir: effectiveHomeDir });
      const action = registry.getAction(args.actionId);

      if (!action) {
        return {
          ok: false,
          code: "ACTION_NOT_FOUND",
          error: `Action '${args.actionId}' not found in registry.`,
          actionId: args.actionId,
          callsRemaining,
        };
      }

      // Verify action definition digest pinned at mintLease time (#15)
      const expectedDigest =
        lease.actionDigests && typeof lease.actionDigests === "object"
          ? lease.actionDigests[action.id]
          : null;
      if (expectedDigest) {
        const srvCfg =
          action.transport === "mcp"
            ? action.server && typeof action.server === "object"
              ? action.server
              : action.serverRef && typeof registry.getMcpServerConfig === "function"
                ? registry.getMcpServerConfig(action.serverRef)
                : null
            : null;
        const actualDigest = computeActionDigest(action, srvCfg, { workspaceDir });
        if (actualDigest !== expectedDigest) {
          appendRunEvent(runDir, {
            type: "gateway.denied",
            stepId: lease.stepId,
            leaseId: lease.leaseId,
            actionId: action.id,
            code: "LEASE_ACTION_TAMPERED",
            reason: "Action definition changed after lease was minted.",
            callsRemaining,
          });
          return {
            ok: false,
            code: "LEASE_ACTION_TAMPERED",
            error: `Action '${action.id}' definition changed after lease '${lease.leaseId}' was minted.`,
            actionId: action.id,
            callsRemaining,
          };
        }
      }

      const engine = this._createEngine({
        registry,
        runsDir,
        workspaceDir,
        homeDir: effectiveHomeDir,
        allowExternalStateDir: this.allowExternalStateDir,
      });

      const blackboard = new ArtifactBlackboard(runDir);
      const events = loadRunEvents(runDir);
      const replay = replayRunState(events);
      const inheritedLeasePolicies = Array.isArray(lease.policies) ? lease.policies : [];
      const actionPolicies = Array.isArray(action.policies) ? action.policies : [];
      const gatewayPolicies = [
        ...new Set([...inheritedLeasePolicies, ...actionPolicies]),
      ];
      // Only action-attached policies and inherited read-only guards attach directly to gatewayStep;
      // workflow/outer-step provenance & review gates must not prematurely deny the gateway call itself.
      const gatewayStepAttachedPolicies = [
        ...new Set([
          ...actionPolicies,
          ...inheritedLeasePolicies.filter(
            (p) => typeof p === "string" && (p === "read-only-guard" || p.startsWith("read-only-guard:"))
          ),
        ]),
      ];
      const gatewayStep = {
        id: lease.stepId,
        uses: action.id,
        policies: gatewayStepAttachedPolicies,
      };

      // Run action-level and inherited beforeStep policies if configured
      if (gatewayPolicies.length > 0 && typeof engine._runPolicies === "function") {
        const beforeVerdict = await engine._runPolicies("beforeStep", gatewayPolicies, {
          workflow: meta ? { id: meta.workflowId } : { id: "gateway" },
          step: gatewayStep,
          action,
          input: args.input || {},
          runId: lease.runId,
          params: meta?.params || {},
          harness: "gateway",
          workspaceDir,
          blackboard,
          receipts: replay.receipts,
          events,
          registry,
          engine,
          signal: undefined,
        });
        if (beforeVerdict && beforeVerdict.allow === false) {
          appendRunEvent(runDir, {
            type: "gateway.denied",
            stepId: lease.stepId,
            leaseId: lease.leaseId,
            actionId: action.id,
            code: beforeVerdict.code || "POLICY_DENIED",
            reason: beforeVerdict.reason || "Policy denied gateway invocation.",
            callsRemaining,
          });
          return {
            ok: false,
            code: beforeVerdict.code || "POLICY_DENIED",
            error: beforeVerdict.reason || "Policy denied gateway invocation.",
            actionId: action.id,
            callsRemaining,
          };
        }
      }

      const execRes = await engine.execAction(action, args.input || {}, {
        runId: lease.runId,
        runDir,
        stepId: `gateway.${lease.stepId}.${action.id}`,
        blackboard,
        receipts: replay.receipts,
        policies: gatewayPolicies,
        workflow: meta ? { id: meta.workflowId } : { id: "gateway" },
        params: meta?.params || {},
        harness: "gateway",
        events,
        signal,
        lease: null,
      });

      const gwReceiptKey = execRes.receipt?.stepId || `gateway.${lease.stepId}.${action.id}`;
      const afterReceipts = execRes.receipt
        ? {
            ...replay.receipts,
            [gwReceiptKey]: {
              ...execRes.receipt,
              viaGateway: true,
              parentStepId: lease.stepId,
              leaseId: lease.leaseId,
            },
          }
        : replay.receipts;

      if (gatewayPolicies.length > 0 && typeof engine._runPolicies === "function") {
        const afterVerdict = await engine._runPolicies("afterStep", gatewayPolicies, {
          workflow: meta ? { id: meta.workflowId } : { id: "gateway" },
          step: gatewayStep,
          action,
          input: args.input || {},
          res: execRes,
          receipt: execRes.receipt,
          runId: lease.runId,
          params: meta?.params || {},
          harness: "gateway",
          workspaceDir,
          blackboard,
          receipts: afterReceipts,
          events,
          registry,
          engine,
          signal: undefined,
        });
        if (afterVerdict && afterVerdict.allow === false) {
          const code = afterVerdict.code || "POLICY_DENIED";
          const reason = afterVerdict.reason || "Policy denied gateway result.";
          appendRunEvent(runDir, {
            type: "gateway.denied",
            stepId: lease.stepId,
            leaseId: lease.leaseId,
            actionId: action.id,
            code,
            reason,
            receipt: execRes.receipt,
            callsRemaining,
          });
          return {
            ok: false,
            code,
            error: reason,
            actionId: action.id,
            output: execRes.output,
            receipt: execRes.receipt,
            callsRemaining,
          };
        }
      }

      appendRunEvent(runDir, {
        type: "gateway.invoke",
        stepId: lease.stepId,
        leaseId: lease.leaseId,
        actionId: action.id,
        ok: Boolean(execRes.ok),
        outcome: execRes.receipt?.outcome || (execRes.ok ? "pass" : "fail"),
        violation: execRes.receipt?.violation ?? null,
        receipt: execRes.receipt,
        callsRemaining,
      });

      return {
        ok: Boolean(execRes.ok),
        actionId: action.id,
        output: execRes.output,
        receipt: execRes.receipt,
        callsRemaining,
        ...(execRes.receipt?.violation ? { code: execRes.receipt.violation } : {}),
        ...(execRes.receipt?.error ? { error: execRes.receipt.error } : {}),
      };
    }

    const err = new Error(`Unknown tool: ${toolName}`);
    err.rpcCode = -32601;
    throw err;
  }

  async handleMessage(msg, { notify = null } = {}) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }

    const { id, method, params = {} } = msg;
    const isNotification = id === undefined || id === null;

    if (method === "notifications/initialized") {
      return null;
    }

    if (method === "notifications/cancelled") {
      const reqId = params?.requestId;
      if (reqId !== undefined && reqId !== null) {
        const ctrl = this.activeRequests.get(reqId);
        if (ctrl) {
          ctrl.abort(new Error(params?.reason || "Cancelled by client"));
          this.activeRequests.delete(reqId);
        }
      }
      return null;
    }

    if (method === "initialize") {
      this.initialized = true;
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: params?.protocolVersion || MCP_PROTOCOL_VERSION,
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
      const toolArgs = params?.arguments;
      try {
        validateToolArgs(toolName, toolArgs);
      } catch (validationErr) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: validationErr.rpcCode || -32602,
            message: validationErr.message || String(validationErr),
          },
        };
      }

      const controller = new AbortController();
      this.activeRequests.set(id, controller);
      const progressToken = params?._meta?.progressToken;
      const progress = PROGRESS_TRACKED_TOOLS.has(toolName)
        ? createProgressReporter(progressToken, notify, {
            intervalMs: this.progressIntervalMs,
            initialMessage: toolName,
          })
        : null;
      let payload;
      let isError = false;
      try {
        payload = await this.invokeTool(toolName, toolArgs || {}, {
          signal: controller.signal,
          progress,
        });
        isError = Boolean(payload && payload.ok === false);
      } catch (toolErr) {
        isError = true;
        payload = {
          ok: false,
          code: toolErr?.code || "TOOL_EXECUTION_ERROR",
          error: toolErr?.message || String(toolErr),
        };
      } finally {
        progress?.stop();
        this.activeRequests.delete(id);
      }

      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
          isError,
        },
      };
    }

    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  async shutdown() {
    for (const [, ctrl] of this.activeRequests) {
      try {
        ctrl.abort(new Error("MCP server shutting down"));
      } catch {}
    }
    this.activeRequests.clear();
  }
}

function parseServerCliFlags(argv = []) {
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

export function startStdioServer(opts = {}) {
  const server = new AgentFlowMcpServer(opts);
  const writeFrame = (obj) => {
    if (!obj) return;
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  let shuttingDown = false;
  const inFlight = new Set();

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const doShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      rl.close();
    } catch {}
    await server.shutdown();
    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 2000);
          t.unref?.();
        }),
      ]);
    }
    process.exit(0);
  };

  // Non-blocking concurrent dispatch so slow runs never stall ping/flow_status/flow_invoke_tool
  rl.on("line", (line) => {
    if (shuttingDown) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    const p = (async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        writeFrame({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      try {
        const resp = await server.handleMessage(msg, { notify: writeFrame });
        if (resp) writeFrame(resp);
      } catch (err) {
        if (msg?.id !== undefined && msg?.id !== null) {
          writeFrame({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: err?.rpcCode || -32603, message: err?.message || String(err) },
          });
        }
      }
    })();
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
  });

  rl.on("close", () => void doShutdown());
  process.on("SIGINT", () => void doShutdown());
  process.on("SIGTERM", () => void doShutdown());
  return server;
}

export function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectEntrypoint()) {
  const flags = parseServerCliFlags(process.argv.slice(2));
  startStdioServer({
    defaultWorkspaceDir: typeof flags.workspace === "string" ? flags.workspace : null,
    runsDir: typeof flags["runs-dir"] === "string" ? flags["runs-dir"] : null,
    homeDir: typeof flags.home === "string" ? flags.home : os.homedir(),
    allowExternalStateDir: flags["allow-external-state-dir"] === true,
  });
}
