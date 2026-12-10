#!/usr/bin/env node
/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/mcp-server.mjs
 * Owner: Wave 2A (`membrane`) — Wave 1 v2-aligned shell
 * Sole State Sovereignty:
 *   Stdio JSON-RPC 2.0 MCP transport surface (`agent-flow-mcp` v2.0.0)
 *   exposing the 9 locked control-plane tools without mutating business logic.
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

function validateToolArgs(toolName, rawArgs) {
  const def = TOOL_DEFINITIONS.find((t) => t.name === toolName);
  if (!def) {
    const err = new Error(`Unknown tool: ${toolName}`);
    err.rpcCode = -32601;
    throw err;
  }
  const obj = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (typeof obj !== "object" || Array.isArray(obj)) {
    const err = new Error(`Tool '${toolName}' arguments must be a JSON object.`);
    err.rpcCode = -32602;
    throw err;
  }
  const allowed = new Set(Object.keys(def.inputSchema.properties || {}));
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const err = new Error(`Tool '${toolName}' received unexpected argument '${key}'.`);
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
    stateDir = null,
    homeDir = os.homedir(),
    env = process.env,
    dispatchAdapter = null,
    toolExecutor = null,
  } = {}) {
    this.defaultWorkspaceDir = defaultWorkspaceDir ? path.resolve(defaultWorkspaceDir) : null;
    this.stateDir = stateDir ? path.resolve(stateDir) : null;
    this.homeDir = homeDir || os.homedir();
    this.env = env || process.env;
    this.dispatchAdapter =
      dispatchAdapter || createDispatchAdapter({ homeDir: this.homeDir, env: this.env });
    this.toolExecutor = toolExecutor || null;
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
      const runId = args.runId || `flow_${Date.now().toString(36)}`;
      const runPaths = this._resolveRunPaths(runId, args);
      return sealAnchorContractToRun(runPaths, args.contract, {
        hostVendor: args.hostVendor || null,
      });
    }

    if (toolName === "flow_membrane_status") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const state = loadRunState(runPaths);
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
      };
    }

    if (toolName === "flow_tool_invoke") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = new WorktreeAnchorManager({ runPaths });
      const membrane = new CapabilityMembrane({
        runPaths,
        toolExecutor: this.toolExecutor,
        dispatchAdapter: this.dispatchAdapter,
        worktreeManager,
      });
      return membrane.invokeManagedTool(args);
    }

    if (toolName === "flow_dispatch_subtask") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const membrane = new CapabilityMembrane({
        runPaths,
        dispatchAdapter: this.dispatchAdapter,
      });
      return membrane.dispatchAutonomousSubtask(args);
    }

    if (toolName === "flow_verify_gate") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = new WorktreeAnchorManager({ runPaths });
      const membrane = new CapabilityMembrane({
        runPaths,
        toolExecutor: this.toolExecutor,
        dispatchAdapter: this.dispatchAdapter,
        worktreeManager,
      });
      const criticHub = new RulingCriticHub({
        runPaths,
        dispatchAdapter: this.dispatchAdapter,
        worktreeManager,
        causalLedger: new CausalLedgerService({ runPaths }),
      });
      const scheduler = new HeterogeneousScheduler({
        runPaths,
        dispatchAdapter: this.dispatchAdapter,
        worktreeManager,
        membrane,
        criticHub,
      });
      return scheduler.runBlindVerification(args);
    }

    if (toolName === "flow_escalate_conflict") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = new WorktreeAnchorManager({ runPaths });
      const hub = new RulingCriticHub({
        runPaths,
        dispatchAdapter: this.dispatchAdapter,
        worktreeManager,
        causalLedger: new CausalLedgerService({ runPaths }),
      });
      return hub.evaluateEscalationRequest(args);
    }

    if (toolName === "flow_inject_ruling") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const worktreeManager = new WorktreeAnchorManager({ runPaths });
      const hub = new RulingCriticHub({
        runPaths,
        dispatchAdapter: this.dispatchAdapter,
        worktreeManager,
        causalLedger: new CausalLedgerService({ runPaths }),
      });
      return hub.applyMasterRuling(args);
    }

    if (toolName === "flow_audit_ledger") {
      const runPaths = this._resolveRunPaths(args.runId, args);
      const mode = args.mode || "spine";
      if (mode === "integrity") return auditLedgerIntegrity(runPaths);
      if (mode === "drawers") return openTargetedDrawers(runPaths, args.evidenceIds || []);
      if (mode === "critic") {
        const hub = new RulingCriticHub({
          runPaths,
          dispatchAdapter: this.dispatchAdapter,
          causalLedger: new CausalLedgerService({ runPaths }),
        });
        return hub.generateNeutralCriticReport({});
      }
      return readSpine(runPaths, {
        fromSeq: args.fromSeq ?? 1,
        toSeq: args.toSeq ?? Infinity,
        types: args.types || null,
      });
    }

    const err = new Error(`Unhandled tool: ${toolName}`);
    err.rpcCode = -32601;
    throw err;
  }

  async handleJsonRpcMessage(msg) {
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
        const data = await this.invokeTool(toolName, toolArgs);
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
  const server = new AgentFlowMcpServer(opts);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inFlight = new Set();

  // 防退化因果说明: process.stdout 严禁输出任何非 JSON-RPC 2.0 帧文本，否则将直接破坏宿主 MCP 客户端协议解析。
  const writeFrame = (frame) => {
    if (!frame) return;
    process.stdout.write(`${JSON.stringify(frame)}\n`);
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
    const task = server
      .handleJsonRpcMessage(parsed)
      .then(writeFrame)
      .catch(() => {})
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  });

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
