#!/usr/bin/env node
/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/cli.mjs
 * Owner: Wave 2A (`membrane`)
 * Sole State Sovereignty:
 *   Structured JSON CLI entrypoint (`agent-flow` v2.0.0) mirroring the 10 MCP
 *   control-plane operations plus `help` and environment `doctor` diagnostics.
 * Strict Non-Goals:
 *   - NEVER embed business rules or bypass CapabilityMembrane / StateMachine.
 *   - NEVER emit v1 legacy commands (`list-actions`, `save-workflow`, etc.).
 * Linked Pre-Mortem Breakers:
 *   - External State Isolation (`doctor` validates stateBaseDir outside workspace)
 * ============================================================================
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getDispatchCapabilities, normSlash } from "./core/dispatch-adapter.mjs";
import {
  assertStateDirOutsideWorkspace,
  resolveStateBaseDir,
  resolveUserFlowHome,
} from "./core/paths.mjs";
import { AgentFlowMcpServer } from "./mcp-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BOOLEAN_FLAGS = new Set([
  "help",
  "audit-artifacts",
  "auto-rebrain",
  "parallel-race",
  "allow-peer-cross-review",
  "override-self-check",
  "overwrite",
  "adopt-worktree",
  "keep-worktree",
]);

export function parseCliArgs(argv = []) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const key = eq > 0 ? token.slice(2, eq) : token.slice(2);
    let val;
    if (eq > 0) {
      const raw = token.slice(eq + 1);
      val = BOOLEAN_FLAGS.has(key)
        ? raw === "true" || raw === "1"
          ? true
          : raw === "false" || raw === "0"
            ? false
            : raw
        : raw;
    } else if (BOOLEAN_FLAGS.has(key)) {
      val = true;
    } else {
      val = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    }
    flags[key] = val;
  }

  return {
    command: positionals[0] || "help",
    positionals: positionals.slice(1),
    flags,
  };
}

function parseJsonFlag(raw, name, fallback = undefined) {
  if (raw === undefined || raw === null || raw === false) return fallback;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch (err) {
    const parseErr = new Error(`Invalid JSON for --${name}: ${err.message}`);
    parseErr.code = "INVALID_CLI_JSON";
    throw parseErr;
  }
}

function parseOptionalIntFlag(raw, name) {
  if (raw === undefined || raw === null || raw === false) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    const err = new Error(`Invalid integer for --${name}: '${String(raw)}'`);
    err.code = "INVALID_CLI_ARG";
    throw err;
  }
  return num;
}

function stripUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function loadJsonFileFlag(filePath, flagName) {
  const abs = path.resolve(String(filePath));
  if (!fs.existsSync(abs)) {
    const err = new Error(`File not found for --${flagName}: ${normSlash(abs)}`);
    err.code = "CLI_FILE_NOT_FOUND";
    throw err;
  }
  return parseJsonFlag(fs.readFileSync(abs, "utf8").replace(/^\uFEFF/, ""), flagName);
}

export async function runCli(argv = [], opts = {}) {
  const { command, positionals, flags } = parseCliArgs(argv);
  const env = opts.env || process.env;
  const homeDir =
    typeof flags.home === "string" ? path.resolve(flags.home) : opts.homeDir || os.homedir();
  const workspaceDir =
    typeof flags.workspace === "string"
      ? path.resolve(flags.workspace)
      : path.resolve(opts.workspaceDir || process.cwd());
  const stateDir =
    typeof flags["state-dir"] === "string"
      ? path.resolve(flags["state-dir"])
      : opts.stateDir
        ? path.resolve(opts.stateDir)
        : resolveStateBaseDir({ homeDir, env });

  if (command === "help" || flags.help === true) {
    return {
      ok: true,
      version: "2.0.0",
      command: "help",
      commands: [
        "help",
        "doctor",
        "blueprint",
        "anchor-compile",
        "anchor-seal",
        "status",
        "invoke",
        "dispatch",
        "verify",
        "escalate",
        "ruling",
        "audit",
      ],
    };
  }

  if (command === "doctor") {
    let stateDirSafe = true;
    let stateDirError = null;
    try {
      // 防退化因果说明: doctor 启动前即校验外部状态目录严格位于工作区与所有关联 worktree 之外，提前暴露误配置。
      assertStateDirOutsideWorkspace(stateDir, workspaceDir);
    } catch (err) {
      stateDirSafe = false;
      stateDirError = err.message;
    }

    let dispatchCaps = null;
    try {
      dispatchCaps = opts.dispatchAdapter
        ? opts.dispatchAdapter.getCapabilities(workspaceDir, { homeDir, env })
        : getDispatchCapabilities(workspaceDir, { homeDir, env });
    } catch {
      dispatchCaps = null;
    }

    const mcpServerAbs = path.resolve(__dirname, "mcp-server.mjs");
    return {
      ok: stateDirSafe && fs.existsSync(mcpServerAbs),
      version: "2.0.0",
      architecture: "Capability Membrane & Lightweight Worktree Control Plane",
      nodeVersion: process.version,
      platform: process.platform,
      paths: {
        userFlowHome: normSlash(resolveUserFlowHome({ homeDir, env })),
        workspaceDir: normSlash(workspaceDir),
        stateBaseDir: normSlash(stateDir),
        mcpServerEntry: normSlash(mcpServerAbs),
      },
      stateDirSafe,
      ...(stateDirError ? { stateDirError } : {}),
      mcpServerExists: fs.existsSync(mcpServerAbs),
      dispatchAvailable: Boolean(dispatchCaps),
    };
  }

  const server = new AgentFlowMcpServer({
    defaultWorkspaceDir: workspaceDir,
    stateDir,
    homeDir,
    env,
    dispatchAdapter: opts.dispatchAdapter || null,
    toolExecutor: opts.toolExecutor || null,
    worktreeManager: opts.worktreeManager || null,
    scheduler: opts.scheduler || null,
    criticHub: opts.criticHub || null,
    causalLedger: opts.causalLedger || null,
    membrane: opts.membrane || null,
    receiptStoreDirs: opts.receiptStoreDirs || null,
    nowFn: opts.nowFn || Date.now,
  });

  const explicitWorkspaceArg =
    typeof flags.workspace === "string" ? path.resolve(flags.workspace) : undefined;

  if (command === "blueprint") {
    const action = typeof flags.action === "string" ? flags.action : positionals[0] || "list";
    const ref = flags.ref !== undefined ? flags.ref : positionals[1];
    const contract =
      typeof flags["contract-file"] === "string"
        ? loadJsonFileFlag(flags["contract-file"], "contract-file")
        : parseJsonFlag(flags.contract, "contract", undefined);
    const toolScripts =
      typeof flags["tool-scripts-file"] === "string"
        ? loadJsonFileFlag(flags["tool-scripts-file"], "tool-scripts-file")
        : parseJsonFlag(flags["tool-scripts"], "tool-scripts", undefined);
    const executionTopology = parseJsonFlag(flags.topology, "topology", undefined);

    return server.invokeTool(
      "flow_blueprint",
      stripUndefined({
        action,
        ref: ref !== undefined ? String(ref) : undefined,
        blueprintId: typeof flags.id === "string" ? flags.id : undefined,
        name: typeof flags.name === "string" ? flags.name : undefined,
        description: typeof flags.description === "string" ? flags.description : undefined,
        aliases: parseJsonFlag(flags.aliases, "aliases", undefined),
        tags: parseJsonFlag(flags.tags, "tags", undefined),
        intent: typeof flags.intent === "string" ? flags.intent : undefined,
        constraints: parseJsonFlag(flags.constraints, "constraints", undefined),
        forbiddenZones: parseJsonFlag(flags["forbidden-zones"], "forbidden-zones", undefined),
        vendorConstraints: parseJsonFlag(flags["vendor-constraints"], "vendor-constraints", undefined),
        exitCriteria: parseJsonFlag(flags["exit-criteria"], "exit-criteria", undefined),
        contract,
        toolScripts,
        executionTopology,
        overwrite: typeof flags.overwrite === "boolean" ? flags.overwrite : undefined,
        tag: typeof flags.tag === "string" ? flags.tag : undefined,
        query: typeof flags.query === "string" ? flags.query : undefined,
        runId: typeof flags.run === "string" ? flags.run : undefined,
        intentOverride:
          typeof flags["intent-override"] === "string" ? flags["intent-override"] : undefined,
        extraForbiddenZones: parseJsonFlag(
          flags["extra-forbidden-zones"],
          "extra-forbidden-zones",
          undefined
        ),
        hostVendor: typeof flags["host-vendor"] === "string" ? flags["host-vendor"] : undefined,
        externalWriteVendors: parseJsonFlag(
          flags["external-write-vendors"],
          "external-write-vendors",
          undefined
        ),
        workspaceDir,
        stateDir,
      })
    );
  }

  if (command === "status") {
    const runId = typeof flags.run === "string" ? flags.run : positionals[0];
    return server.invokeTool(
      "flow_membrane_status",
      stripUndefined({
        runId,
        auditArtifacts: flags["audit-artifacts"] === true,
        externalWriteVendors: parseJsonFlag(
          flags["external-write-vendors"],
          "external-write-vendors",
          undefined
        ),
        workspaceDir: explicitWorkspaceArg,
        stateDir,
      })
    );
  }

  if (command === "audit") {
    const runId = typeof flags.run === "string" ? flags.run : positionals[0];
    return server.invokeTool(
      "flow_audit_ledger",
      stripUndefined({
        runId,
        mode: typeof flags.mode === "string" ? flags.mode : "spine",
        evidenceIds: parseJsonFlag(flags["evidence-ids"], "evidence-ids", undefined),
        fromSeq: parseOptionalIntFlag(flags["from-seq"], "from-seq"),
        toSeq: parseOptionalIntFlag(flags["to-seq"], "to-seq"),
        types: parseJsonFlag(flags.types, "types", undefined),
        workspaceDir,
        stateDir,
      })
    );
  }

  if (command === "anchor-compile") {
    const draft =
      typeof flags["draft-file"] === "string"
        ? loadJsonFileFlag(flags["draft-file"], "draft-file")
        : parseJsonFlag(flags.draft, "draft", undefined);
    const revisions = parseJsonFlag(flags.revisions, "revisions", undefined);
    const intent = typeof flags.intent === "string" ? flags.intent : positionals[0];

    return server.invokeTool(
      "flow_anchor_compile",
      stripUndefined({
        intent: intent || undefined,
        constraints: parseJsonFlag(flags.constraints, "constraints", undefined),
        forbiddenZones: parseJsonFlag(flags["forbidden-zones"], "forbidden-zones", undefined),
        vendorConstraints: parseJsonFlag(flags["vendor-constraints"], "vendor-constraints", undefined),
        exitCriteria: parseJsonFlag(flags["exit-criteria"], "exit-criteria", undefined),
        draft,
        revisions,
        workspaceDir,
      })
    );
  }

  if (command === "anchor-seal") {
    const contract =
      typeof flags["contract-file"] === "string"
        ? loadJsonFileFlag(flags["contract-file"], "contract-file")
        : parseJsonFlag(flags.contract, "contract", undefined);
    return server.invokeTool(
      "flow_anchor_seal",
      stripUndefined({
        runId: typeof flags.run === "string" ? flags.run : undefined,
        contract,
        hostVendor: typeof flags["host-vendor"] === "string" ? flags["host-vendor"] : undefined,
        externalWriteVendors: parseJsonFlag(
          flags["external-write-vendors"],
          "external-write-vendors",
          undefined
        ),
        workspaceDir,
        stateDir,
      })
    );
  }

  if (command === "invoke") {
    return server.invokeTool(
      "flow_tool_invoke",
      stripUndefined({
        runId: typeof flags.run === "string" ? flags.run : positionals[0],
        lockId: typeof flags.lock === "string" ? flags.lock : positionals[1],
        toolName: typeof flags.tool === "string" ? flags.tool : positionals[2],
        args: parseJsonFlag(flags.args, "args", {}),
        targetPaths: parseJsonFlag(flags["target-paths"], "target-paths", undefined),
        actorRole: typeof flags["actor-role"] === "string" ? flags["actor-role"] : undefined,
        actorVendor: typeof flags["actor-vendor"] === "string" ? flags["actor-vendor"] : undefined,
        receiptId: typeof flags["receipt-id"] === "string" ? flags["receipt-id"] : undefined,
        externalWriteVendors: parseJsonFlag(
          flags["external-write-vendors"],
          "external-write-vendors",
          undefined
        ),
        workspaceDir: explicitWorkspaceArg,
        stateDir,
      })
    );
  }

  if (command === "dispatch") {
    return server.invokeTool(
      "flow_dispatch_subtask",
      stripUndefined({
        runId: typeof flags.run === "string" ? flags.run : positionals[0],
        prompt: typeof flags.prompt === "string" ? flags.prompt : positionals[1],
        systemPrompt: typeof flags["system-prompt"] === "string" ? flags["system-prompt"] : undefined,
        isolationMode: typeof flags.isolation === "string" ? flags.isolation : undefined,
        roleId: typeof flags.role === "string" ? flags.role : undefined,
        tier: typeof flags.tier === "string" ? flags.tier : undefined,
        preferredVendor:
          typeof flags["preferred-vendor"] === "string" ? flags["preferred-vendor"] : undefined,
        targetOverride: typeof flags.target === "string" ? flags.target : undefined,
        targetPaths: parseJsonFlag(flags["target-paths"], "target-paths", undefined),
        adoptWorktreeChanges:
          typeof flags["adopt-worktree"] === "boolean" ? flags["adopt-worktree"] : undefined,
        keepWorktree:
          typeof flags["keep-worktree"] === "boolean" ? flags["keep-worktree"] : undefined,
        workspaceDir: explicitWorkspaceArg,
        stateDir,
      })
    );
  }

  if (command === "verify") {
    return server.invokeTool(
      "flow_verify_gate",
      stripUndefined({
        runId: typeof flags.run === "string" ? flags.run : positionals[0],
        scope: typeof flags.scope === "string" ? flags.scope : "final",
        hostClaim: typeof flags.claim === "string" ? flags.claim : undefined,
        requiredLockIds: parseJsonFlag(flags["required-locks"], "required-locks", undefined),
        autoRebrain:
          typeof flags["auto-rebrain"] === "boolean" ? flags["auto-rebrain"] : undefined,
        rebrainStrategy:
          typeof flags["rebrain-strategy"] === "string" ? flags["rebrain-strategy"] : undefined,
        triggerParallelRace: flags["parallel-race"] === true,
        raceProblemBrief:
          typeof flags["race-brief"] === "string" ? flags["race-brief"] : undefined,
        raceCheckCommand:
          typeof flags["race-command"] === "string" ? flags["race-command"] : undefined,
        allowPeerCrossReview:
          typeof flags["allow-peer-cross-review"] === "boolean"
            ? flags["allow-peer-cross-review"]
            : undefined,
        externalWriteVendors: parseJsonFlag(
          flags["external-write-vendors"],
          "external-write-vendors",
          undefined
        ),
        workspaceDir: explicitWorkspaceArg,
        stateDir,
      })
    );
  }

  if (command === "escalate") {
    return server.invokeTool(
      "flow_escalate_conflict",
      stripUndefined({
        runId: typeof flags.run === "string" ? flags.run : positionals[0],
        claimType: typeof flags.type === "string" ? flags.type : "constraint_conflict",
        proposition: typeof flags.proposition === "string" ? flags.proposition : positionals[1],
        userConstraintRef: typeof flags["constraint-ref"] === "string" ? flags["constraint-ref"] : undefined,
        claimedDeadlock: typeof flags.deadlock === "string" ? flags.deadlock : undefined,
        evidenceSummary: typeof flags["evidence-summary"] === "string" ? flags["evidence-summary"] : undefined,
        workspaceDir,
        stateDir,
      })
    );
  }

  if (command === "ruling") {
    return server.invokeTool(
      "flow_inject_ruling",
      stripUndefined({
        runId: typeof flags.run === "string" ? flags.run : positionals[0],
        rulingId: typeof flags["ruling-id"] === "string" ? flags["ruling-id"] : positionals[1],
        action: typeof flags.action === "string" ? flags.action : "amend",
        selectedOptionId: typeof flags.option === "string" ? flags.option : undefined,
        masterDirective: typeof flags.directive === "string" ? flags.directive : "",
        waivedLockIds: parseJsonFlag(flags["waive-locks"], "waive-locks", undefined),
        addedLocks: parseJsonFlag(flags["add-locks"], "add-locks", undefined),
        updatedForbiddenZones: parseJsonFlag(flags["forbidden-zones"], "forbidden-zones", undefined),
        updatedVendorConstraints: parseJsonFlag(flags["vendor-constraints"], "vendor-constraints", undefined),
        overrideAllowCleanSelfCheck: flags["override-self-check"] === true,
        workspaceDir,
        stateDir,
      })
    );
  }

  const err = new Error(`Unknown command: ${command}`);
  err.code = "UNKNOWN_CLI_COMMAND";
  throw err;
}

export function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  let a;
  let b;
  try {
    a = fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    a = path.resolve(process.argv[1]);
  }
  try {
    b = fs.realpathSync(path.resolve(fileURLToPath(import.meta.url)));
  } catch {
    b = path.resolve(fileURLToPath(import.meta.url));
  }
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectEntrypoint()) {
  runCli(process.argv.slice(2))
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (res && res.ok === false) process.exit(1);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code: err?.code || null, error: err?.message || String(err) }, null, 2)}\n`
      );
      process.exit(1);
    });
}
