#!/usr/bin/env node
/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/cli.mjs
 * Owner: Wave 2A (`membrane`) — Wave 1 v2-aligned shell
 * Sole State Sovereignty:
 *   Structured JSON CLI entrypoint (`agent-flow` v2.0.0) mirroring the 9 MCP
 *   control-plane operations plus environment `doctor` diagnostics.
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

const BOOLEAN_FLAGS = new Set(["help", "audit-artifacts", "auto-rebrain", "override-self-check"]);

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
    throw new Error(`Invalid JSON for --${name}: ${err.message}`);
  }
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
      dispatchCaps = getDispatchCapabilities(workspaceDir, { homeDir, env });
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
  });

  if (command === "status") {
    const runId = typeof flags.run === "string" ? flags.run : positionals[0];
    return server.invokeTool("flow_membrane_status", {
      runId,
      auditArtifacts: flags["audit-artifacts"] === true,
      workspaceDir,
      stateDir,
    });
  }

  if (command === "audit") {
    const runId = typeof flags.run === "string" ? flags.run : positionals[0];
    return server.invokeTool("flow_audit_ledger", {
      runId,
      mode: typeof flags.mode === "string" ? flags.mode : "spine",
      evidenceIds: parseJsonFlag(flags["evidence-ids"], "evidence-ids", undefined),
      workspaceDir,
      stateDir,
    });
  }

  if (command === "anchor-compile") {
    return server.invokeTool("flow_anchor_compile", {
      intent: typeof flags.intent === "string" ? flags.intent : positionals[0] || "",
      constraints: parseJsonFlag(flags.constraints, "constraints", []),
      forbiddenZones: parseJsonFlag(flags["forbidden-zones"], "forbidden-zones", []),
      vendorConstraints: parseJsonFlag(flags["vendor-constraints"], "vendor-constraints", {}),
      exitCriteria: parseJsonFlag(flags["exit-criteria"], "exit-criteria", []),
      workspaceDir,
    });
  }

  if (command === "anchor-seal") {
    return server.invokeTool("flow_anchor_seal", {
      runId: typeof flags.run === "string" ? flags.run : undefined,
      contract: parseJsonFlag(flags.contract, "contract"),
      hostVendor: typeof flags["host-vendor"] === "string" ? flags["host-vendor"] : undefined,
      workspaceDir,
      stateDir,
    });
  }

  if (command === "invoke") {
    return server.invokeTool("flow_tool_invoke", {
      runId: typeof flags.run === "string" ? flags.run : positionals[0],
      lockId: typeof flags.lock === "string" ? flags.lock : positionals[1],
      toolName: typeof flags.tool === "string" ? flags.tool : positionals[2],
      args: parseJsonFlag(flags.args, "args", {}),
      targetPaths: parseJsonFlag(flags["target-paths"], "target-paths", undefined),
      workspaceDir,
      stateDir,
    });
  }

  if (command === "dispatch") {
    return server.invokeTool("flow_dispatch_subtask", {
      runId: typeof flags.run === "string" ? flags.run : positionals[0],
      prompt: typeof flags.prompt === "string" ? flags.prompt : positionals[1],
      isolationMode: typeof flags.isolation === "string" ? flags.isolation : "read-only",
      roleId: typeof flags.role === "string" ? flags.role : undefined,
      targetOverride: typeof flags.target === "string" ? flags.target : undefined,
      workspaceDir,
      stateDir,
    });
  }

  if (command === "verify") {
    return server.invokeTool("flow_verify_gate", {
      runId: typeof flags.run === "string" ? flags.run : positionals[0],
      scope: typeof flags.scope === "string" ? flags.scope : "final",
      hostClaim: typeof flags.claim === "string" ? flags.claim : undefined,
      autoRebrain: flags["auto-rebrain"] === true,
      workspaceDir,
      stateDir,
    });
  }

  if (command === "escalate") {
    return server.invokeTool("flow_escalate_conflict", {
      runId: typeof flags.run === "string" ? flags.run : positionals[0],
      claimType: typeof flags.type === "string" ? flags.type : "explicit_constraint_conflict",
      proposition: typeof flags.proposition === "string" ? flags.proposition : positionals[1],
      userConstraintRef: typeof flags["constraint-ref"] === "string" ? flags["constraint-ref"] : undefined,
      claimedDeadlock: typeof flags.deadlock === "string" ? flags.deadlock : undefined,
      workspaceDir,
      stateDir,
    });
  }

  if (command === "ruling") {
    return server.invokeTool("flow_inject_ruling", {
      runId: typeof flags.run === "string" ? flags.run : positionals[0],
      rulingId: typeof flags["ruling-id"] === "string" ? flags["ruling-id"] : positionals[1],
      action: typeof flags.action === "string" ? flags.action : "amend",
      selectedOptionId: typeof flags.option === "string" ? flags.option : undefined,
      masterDirective: typeof flags.directive === "string" ? flags.directive : "",
      waivedLockIds: parseJsonFlag(flags["waive-locks"], "waive-locks", undefined),
      overrideAllowCleanSelfCheck: flags["override-self-check"] === true,
      workspaceDir,
      stateDir,
    });
  }

  throw new Error(`Unknown command: ${command}`);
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
