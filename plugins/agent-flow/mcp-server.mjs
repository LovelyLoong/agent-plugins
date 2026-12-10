#!/usr/bin/env node
/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/mcp-server.mjs
 * Owner: Wave 2A (`membrane`)
 * Sole State Sovereignty:
 *   Stdio JSON-RPC 2.0 MCP transport surface (`agent-flow-mcp` v2.0.0)
 *   exposing the 9 locked control-plane tools with non-blocking concurrent
 *   dispatch, `notifications/progress` heartbeats, and clean constructor DI.
 * Strict Non-Goals:
 *   - NEVER pollute `process.stdout` with non-JSON-RPC log bytes.
 *   - NEVER bypass `core/paths.mjs` external state isolation or `core/state-machine.mjs`
 *     transition invariants.
 *   - NEVER ship v1 legacy DAG/template tools (`flow_list_actions`, etc.).
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1, #2, #3 (Transport entry surface enforcing argument validation
 *     and routing strictly through the v2 control-plane subsystems)
 * ============================================================================
 */
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { createDispatchAdapter } from "./core/dispatch-adapter.mjs";
import { auditLedgerIntegrity, openTargetedDrawers, readSpine } from "./core/ledger-store.mjs";
import { resolveRunPaths } from "./core/paths.mjs";
import { loadRunState } from "./core/state-machine.mjs";
import {
  compileAnchorDraft,
  reviseAnchorDraft,
  sealAnchorContractToRun,
} from "./membrane/anchor-compiler.mjs";
import { CapabilityMembrane } from "./membrane/capability-membrane.mjs";
import { WorktreeAnchorManager } from "./worktree/anchor-manager.mjs";
import { HeterogeneousScheduler } from "./scheduler/heterogeneous-scheduler.mjs";
import { CausalLedgerService } from "./governance/causal-ledger.mjs";
import { RulingCriticHub } from "./governance/ruling-critic-hub.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = Object.freeze({
  name: "agent-flow-mcp",
  version: "2.0.0",
});

const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: "flow_anchor_compile",
    description:
      "Compile natural-language intent and hard constraints into a minimal 2-5 rigid capability lock draft (or revise an existing draft) for Master confirmation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        intent: { type: "string", minLength: 1 },
        constraints: { type: "array", items: { type: "string" } },
        forbiddenZones: { type: "array", items: { type: "string" } },
        vendorConstraints: { type: "object" },
        exitCriteria: { type: "array" },
        draft: { type: "object" },
        revisions: { type: "object" },
        workspaceDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_anchor_seal",
    description:
      "Seal a Master-confirmed 2-5 lock anchor contract into external run state and open the Stateful Capability Token Membrane.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["contract"],
      properties: {
        runId: { type: "string", minLength: 1 },
        contract: { type: "object" },
        hostVendor: { type: "string" },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_membrane_status",
    description:
      "Inspect live 5-state lifecycle status, unlocked/locked/revoked capability tokens, entropy budget, write-polluted vendors, worktree anchors, and active Master ruling suspension.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", minLength: 1 },
        auditArtifacts: { type: "boolean", default: false },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_tool_invoke",
    description:
      "Invoke a managed tool through the Capability Membrane (enforces prerequisite locks, semantic assertions, artifact fingerprinting, cleanroom anchoring, and Drawer evidence logging).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "lockId", "toolName"],
      properties: {
        runId: { type: "string", minLength: 1 },
        lockId: { type: "string", minLength: 1 },
        toolName: { type: "string", minLength: 1 },
        args: { type: "object", default: {} },
        targetPaths: { type: "array", items: { type: "string" } },
        actorRole: { type: "string" },
        actorVendor: { type: "string" },
        receiptId: { type: "string" },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_dispatch_subtask",
    description:
      "Dispatch an autonomous cross-vendor subtask via agent-dispatch (open from t=0; automatically tracks write-polluted vendors for shared-write calls).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "prompt"],
      properties: {
        runId: { type: "string", minLength: 1 },
        prompt: { type: "string", minLength: 1 },
        systemPrompt: { type: "string" },
        isolationMode: { type: "string", enum: ["read-only", "shared-write"], default: "read-only" },
        roleId: { type: "string" },
        tier: { type: "string" },
        targetOverride: { type: "string" },
        targetPaths: { type: "array", items: { type: "string" } },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_verify_gate",
    description:
      "Trigger milestone or final heterogeneous blind verification on a frozen read-only worktree anchor with polluted-vendor avoidance, 2-strike forced re-brain, and monotonic defect circuit breaking.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", minLength: 1 },
        scope: { type: "string", enum: ["milestone", "final"], default: "final" },
        hostClaim: { type: "string" },
        requiredLockIds: { type: "array", items: { type: "string" } },
        autoRebrain: { type: "boolean", default: false },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_escalate_conflict",
    description:
      "Submit an explicit user-constraint conflict or irreversible business fork to the 3-stage anti-interruption funnel and heterogeneous read-only refutation probe.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "claimType", "proposition"],
      properties: {
        runId: { type: "string", minLength: 1 },
        claimType: { type: "string", minLength: 1 },
        proposition: { type: "string", minLength: 1 },
        userConstraintRef: { type: "string" },
        claimedDeadlock: { type: "string" },
        evidenceSummary: { type: "string" },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_inject_ruling",
    description:
      "Hot-inject a Master ruling amendment (or terminate the run) from zero-compute awaiting_ruling suspension and resume seamlessly from the frozen anchor.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "rulingId"],
      properties: {
        runId: { type: "string", minLength: 1 },
        rulingId: { type: "string", minLength: 1 },
        action: { type: "string", enum: ["amend", "terminate"], default: "amend" },
        selectedOptionId: { type: "string" },
        masterDirective: { type: "string" },
        waivedLockIds: { type: "array", items: { type: "string" } },
        addedLocks: { type: "array" },
        updatedForbiddenZones: { type: "array", items: { type: "string" } },
        updatedVendorConstraints: { type: "object" },
        overrideAllowCleanSelfCheck: { type: "boolean", default: false },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
  {
    name: "flow_audit_ledger",
    description:
      "Inspect the immutable Two-Layer Causal Evidence Ledger (Layer 1 Spine projection, cryptographic integrity audit, bounded targeted Layer 2 Drawer opening, or Neutral Critic report).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", minLength: 1 },
        mode: { type: "string", enum: ["spine", "integrity", "drawers", "critic"], default: "spine" },
        evidenceIds: { type: "array", items: { type: "string" } },
        fromSeq: { type: "integer", minimum: 1 },
        toSeq: { type: "integer", minimum: 1 },
        types: { type: "array", items: { type: "string" } },
        workspaceDir: { type: "string" },
        stateDir: { type: "string" },
      },
    },
  },
]);

function makeRpcError(rpcCode, message) {
  const err = new Error(message);
  err.rpcCode = rpcCode;
  return err;
}

function validatePropValue(toolName, key, val, schema) {
  if (val === undefined) return;
  if (!schema || typeof schema !== "object") return;

  if (schema.type === "string") {
    if (typeof val !== "string") {
      throw makeRpcError(-32602, `Tool '${toolName}' argument '${key}' must be a string.`);
    }
    if (typeof schema.minLength === "number" && val.trim().length < schema.minLength) {
      throw makeRpcError(
        -32602,
        `Tool '${toolName}' argument '${key}' must have length >= ${schema.minLength}.`
      );
    }
  } else if (schema.type === "boolean") {
    if (typeof val !== "boolean") {
      throw makeRpcError(-32602, `Tool '${toolName}' argument '${key}' must be a boolean.`);
    }
  } else if (schema.type === "integer") {
    if (!Number.isInteger(val)) {
      throw makeRpcError(-32602, `Tool '${toolName}' argument '${key}' must be an integer.`);
    }
    if (typeof schema.minimum === "number" && val < schema.minimum) {
      throw makeRpcError(-32602, `Tool '${toolName}' argument '${key}' must be >= ${schema.minimum}.`);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(val)) {
      throw makeRpcError(-32602, `Tool '${toolName}' argument '${key}' must be an array.`);
    }
  } else if (schema.type === "object") {
    if (val === null || typeof val !== "object" || Array.isArray(val)) {
      throw makeRpcError(-32602, `Tool '${toolName}' argument '${key}' must be a JSON object.`);
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(val)) {
    throw makeRpcError(
      -32602,
      `Tool '${toolName}' argument '${key}' must be one of [${schema.enum.join(", ")}].`
    );
  }
}

function validateToolArgs(toolName, rawArgs) {
  const def = TOOL_DEFINITIONS.find((t) => t.name === toolName);
  if (!def) {
    throw makeRpcError(-32601, `Unknown tool: ${toolName}`);
  }
  const obj = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (typeof obj !== "object" || Array.isArray(obj)) {
    throw makeRpcError(-32602, `Tool '${toolName}' arguments must be a JSON object.`);
  }
  const props = def.inputSchema.properties || {};
  const allowed = new Set(Object.keys(props));
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) continue;
    // 防退化因果说明: 严格拒绝未声明参数与非法枚举值，防止绕过 MCP 工具边界注入未受控字段。
    if (!allowed.has(key)) {
      throw makeRpcError(-32602, `Tool '${toolName}' received unexpected argument '${key}'.`);
    }
    validatePropValue(toolName, key, obj[key], props[key]);
  }
  for (const req of def.inputSchema.required || []) {
    if (obj[req] === undefined || obj[req] === null) {
      throw makeRpcError(-32602, `Tool '${toolName}' missing required argument '${req}'.`);
    }
  }
  if (toolName === "flow_anchor_compile") {
    const hasRevision = Boolean(obj.draft && obj.revisions);
    const hasIntent = typeof obj.intent === "string" && obj.intent.trim().length > 0;
    if (!hasRevision && !hasIntent) {
      throw makeRpcError(
        -32602,
        "Tool 'flow_anchor_compile' requires either non-empty 'intent' or both 'draft' and 'revisions'."
      );
    }
  }
  return obj;
}

export class AgentFlowMcpServer {
  constructor({
    defaultWorkspaceDir = null,
    stateDir = null,
    homeDir = os.homedir(),
    env = process.env,
    dispatchAdapter = null,
    toolExecutor = null,
    worktreeManager = null,
    scheduler = null,
    criticHub = null,
    causalLedger = null,
    membrane = null,
    receiptStoreDirs = null,
    nowFn = Date.now,
    progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
    onProgress = null,
  } = {}) {
    this.defaultWorkspaceDir = defaultWorkspaceDir ? path.resolve(defaultWorkspaceDir) : null;
    this.stateDir = stateDir ? path.resolve(stateDir) : null;
    this.homeDir = homeDir || os.homedir();
    this.env = env || process.env;
    this.dispatchAdapter =
      dispatchAdapter || createDispatchAdapter({ homeDir: this.homeDir, env: this.env });
    this.toolExecutor = toolExecutor || null;
    this.worktreeManagerOverride = worktreeManager || null;
    this.schedulerOverride = scheduler || null;
    this.criticHubOverride = criticHub || null;
    this.causalLedgerOverride = causalLedger || null;
    this.membraneOverride = membrane || null;
    this.receiptStoreDirs = receiptStoreDirs || null;
    this.nowFn = typeof nowFn === "function" ? nowFn : Date.now;
    this.progressIntervalMs = Math.max(
      10,
      Number.isFinite(Number(progressIntervalMs)) ? Number(progressIntervalMs) : DEFAULT_PROGRESS_INTERVAL_MS
    );
    this.onProgress = typeof onProgress === "function" ? onProgress : null;
    this.initialized = false;
  }

  _resolveWorkspace(args = {}) {
    if (typeof args.workspaceDir === "string" && args.workspaceDir.trim()) {
      return path.resolve(args.workspaceDir);
    }
    return this.defaultWorkspaceDir || process.cwd();
  }

  _resolveRunPaths(runId, args = {}) {
    return resolveRunPaths({
      runId,
      stateDir: args.stateDir || this.stateDir,
      workspaceDir: this._resolveWorkspace(args),
      homeDir: this.homeDir,
      env: this.env,
    });
  }

  _resolveCollaborator(override, defaultFactory, ctx) {
    if (typeof override === "function") return override(ctx);
    if (override && typeof override === "object") return override;
    return defaultFactory(ctx);
  }

  _buildWorktreeManager(runPaths) {
    return this._resolveCollaborator(
      this.worktreeManagerOverride,
      () => new WorktreeAnchorManager({ runPaths, nowFn: this.nowFn }),
      { runPaths }
    );
  }

  _buildCausalLedger(runPaths) {
    return this._resolveCollaborator(
      this.causalLedgerOverride,
      () => new CausalLedgerService({ runPaths }),
      { runPaths }
    );
  }

  _buildMembrane(runPaths, worktreeManager = null) {
    return this._resolveCollaborator(
      this.membraneOverride,
      () =>
        new CapabilityMembrane({
          runPaths,
          toolExecutor: this.toolExecutor,
          dispatchAdapter: this.dispatchAdapter,
          worktreeManager,
          receiptStoreDirs: this.receiptStoreDirs,
          env: this.env,
          nowFn: this.nowFn,
        }),
      { runPaths, worktreeManager, dispatchAdapter: this.dispatchAdapter, toolExecutor: this.toolExecutor }
    );
  }

  _buildCriticHub(runPaths, worktreeManager = null) {
    const causalLedger = this._buildCausalLedger(runPaths);
    return this._resolveCollaborator(
      this.criticHubOverride,
      () =>
        new RulingCriticHub({
          runPaths,
          dispatchAdapter: this.dispatchAdapter,
          worktreeManager,
          causalLedger,
          nowFn: this.nowFn,
        }),
      { runPaths, dispatchAdapter: this.dispatchAdapter, worktreeManager, causalLedger }
    );
  }

  _buildScheduler(runPaths, worktreeManager, membrane, criticHub) {
    return this._resolveCollaborator(
      this.schedulerOverride,
      () =>
        new HeterogeneousScheduler({
          runPaths,
          dispatchAdapter: this.dispatchAdapter,
          worktreeManager,
          membrane,
          criticHub,
          nowFn: this.nowFn,
        }),
      { runPaths, dispatchAdapter: this.dispatchAdapter, worktreeManager, membrane, criticHub }
    );
  }

  async invokeTool(toolName, rawArgs = {}) {
    const args = validateToolArgs(toolName, rawArgs);

    if (toolName === "flow_anchor_compile") {
      if (args.draft && args.revisions) {
        return { ok: true, draft: reviseAnchorDraft(args.draft, args.revisions) };
      }
      return {
        ok: true,
        draft: compileAnchorDraft({
          intent: args.intent,
          constraints: args.constraints || [],
          forbiddenZones: args.forbiddenZones || [],
          vendorConstraints: args.vendorConstraints || {},
          exitCriteria: args.exitCriteria || [],
          workspaceDir: this._resolveWorkspace(args),
        }),
      };
    }

    if (toolName === "flow_anchor_seal") {
      const runId = args.runId || `flow_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const runPaths = this._resolveRunPaths(runId, args);
      return sealAnchorContractToRun(runPaths, args.contract, {
        hostVendor: args.hostVendor || null,
        nowIso: new Date(Number(this.nowFn()) || Date.now()).toISOString(),
      });
    }

    if (toolName === "flow_membrane_status") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const membrane = this._buildMembrane(runPaths, null);
      let artifactAudit = null;
      if (args.auditArtifacts === true) {
        artifactAudit = membrane.auditPostUnlockArtifacts({ mode: "revoke" });
      }
      const state = loadRunState(runPaths);
      const capabilitySurface = state.anchorContract?.sealed ? membrane.getCapabilitySurface() : null;
      return {
        ok: true,
        runId: state.runId,
        status: state.status,
        subPhase: state.subPhase,
        anchorContract: state.anchorContract,
        tokens: state.tokens,
        entropyBudget: state.entropyBudget,
        writePollutedVendors: state.writePollutedVendors,
        verification: state.verification,
        worktreeAnchors: state.worktreeAnchors,
        rulingSuspension: state.rulingSuspension,
        amendments: state.amendments,
        capabilitySurface,
        ...(artifactAudit ? { artifactAudit } : {}),
      };
    }

    if (toolName === "flow_tool_invoke") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = this._buildWorktreeManager(runPaths);
      const membrane = this._buildMembrane(runPaths, worktreeManager);
      return membrane.invokeManagedTool({
        lockId: args.lockId,
        toolName: args.toolName,
        args: args.args || {},
        targetPaths: args.targetPaths || [],
        actorRole: args.actorRole || "host",
        actorVendor: args.actorVendor || null,
        receiptId: args.receiptId || null,
      });
    }

    if (toolName === "flow_dispatch_subtask") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const membrane = this._buildMembrane(runPaths, null);
      return membrane.dispatchAutonomousSubtask({
        prompt: args.prompt,
        systemPrompt: args.systemPrompt ?? null,
        isolationMode: args.isolationMode || "read-only",
        roleId: args.roleId || "researcher",
        tier: args.tier ?? null,
        targetOverride: args.targetOverride ?? null,
        targetPaths: args.targetPaths || [],
      });
    }

    if (toolName === "flow_verify_gate") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = this._buildWorktreeManager(runPaths);
      const membrane = this._buildMembrane(runPaths, worktreeManager);
      const criticHub = this._buildCriticHub(runPaths, worktreeManager);
      const scheduler = this._buildScheduler(runPaths, worktreeManager, membrane, criticHub);
      return scheduler.runBlindVerification({
        scope: args.scope || "final",
        hostClaim: args.hostClaim || "",
        requiredLockIds: args.requiredLockIds ?? null,
        autoRebrain: args.autoRebrain === true,
      });
    }

    if (toolName === "flow_escalate_conflict") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = this._buildWorktreeManager(runPaths);
      const hub = this._buildCriticHub(runPaths, worktreeManager);
      return hub.evaluateEscalationRequest({
        claimType: args.claimType,
        proposition: args.proposition,
        userConstraintRef: args.userConstraintRef ?? null,
        claimedDeadlock: args.claimedDeadlock || "",
        evidenceSummary: args.evidenceSummary || "",
      });
    }

    if (toolName === "flow_inject_ruling") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = this._buildWorktreeManager(runPaths);
      const hub = this._buildCriticHub(runPaths, worktreeManager);
      return hub.applyMasterRuling({
        rulingId: args.rulingId,
        action: args.action || "amend",
        selectedOptionId: args.selectedOptionId ?? null,
        masterDirective: args.masterDirective || "",
        waivedLockIds: args.waivedLockIds || [],
        addedLocks: args.addedLocks || [],
        updatedForbiddenZones: args.updatedForbiddenZones ?? null,
        updatedVendorConstraints: args.updatedVendorConstraints ?? null,
        overrideAllowCleanSelfCheck: args.overrideAllowCleanSelfCheck === true,
      });
    }

    if (toolName === "flow_audit_ledger") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const mode = args.mode || "spine";
      if (mode === "integrity") return auditLedgerIntegrity(runPaths);
      if (mode === "drawers") return openTargetedDrawers(runPaths, args.evidenceIds || []);
      if (mode === "critic") {
        const hub = this._buildCriticHub(runPaths, null);
        return hub.generateNeutralCriticReport({});
      }
      return readSpine(runPaths, {
        fromSeq: args.fromSeq ?? 1,
        toSeq: args.toSeq ?? Infinity,
        types: args.types || null,
      });
    }

    throw makeRpcError(-32601, `Unhandled tool: ${toolName}`);
  }

  async handleJsonRpcMessage(msg, { notify = null } = {}) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    try {
      if (method === "initialize") {
        this.initialized = true;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return null;
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: TOOL_DEFINITIONS },
        };
      }
      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const progressToken = params?._meta?.progressToken;
        const emitProgress = typeof notify === "function" ? notify : this.onProgress;

        let heartbeatTimer = null;
        let tick = 0;
        const startMs = Date.now();
        if (progressToken !== undefined && progressToken !== null && typeof emitProgress === "function") {
          heartbeatTimer = setInterval(() => {
            tick += 1;
            emitProgress({
              jsonrpc: "2.0",
              method: "notifications/progress",
              params: {
                progressToken,
                progress: tick,
                message: `agent-flow: ${String(toolName || "tool")} running (${Date.now() - startMs}ms)`,
              },
            });
          }, this.progressIntervalMs);
          if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
        }

        let data;
        try {
          data = await this.invokeTool(toolName, toolArgs);
        } finally {
          if (heartbeatTimer) clearInterval(heartbeatTimer);
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            isError: data?.ok === false,
          },
        };
      }
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      if (isNotification) return null;
      if (typeof err?.rpcCode === "number") {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: err.rpcCode, message: err.message },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: false, code: err?.code || "INTERNAL_ERROR", error: err?.message || String(err) },
                null,
                2
              ),
            },
          ],
          isError: true,
        },
      };
    }
  }
}

export function startStdioServer(opts = {}) {
  const { input = process.stdin, output = process.stdout, ...serverOpts } = opts;
  const server = new AgentFlowMcpServer(serverOpts);
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set();

  // 防退化因果说明: process.stdout 严禁输出任何非 JSON-RPC 2.0 帧文本，否则将直接破坏宿主 MCP 客户端协议解析。
  const writeFrame = (frame) => {
    if (!frame || output.writableEnded) return;
    output.write(`${JSON.stringify(frame)}\n`);
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeFrame({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    // 防退化因果说明: 通过非阻塞并发 inFlight 集合派发每个 JSON-RPC 请求，防止慢工具调用阻塞 ping/status 等并发探活请求导致宿主误判 MCP 假死。
    const task = server
      .handleJsonRpcMessage(parsed, { notify: writeFrame })
      .then(writeFrame)
      .catch((err) => {
        if (parsed?.id !== undefined) {
          writeFrame({
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: -32603, message: err?.message || "Internal server error" },
          });
        }
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  });

  server.waitForIdle = () => Promise.allSettled([...inFlight]);
  server.close = () => rl.close();
  return server;
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectEntrypoint()) {
  startStdioServer();
}
