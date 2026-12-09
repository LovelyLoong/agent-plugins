#!/usr/bin/env node
/**
 * Agent Flow CLI (`agent-flow`)
 *
 * Subcommands:
 *   list-actions, list-workflows, save-action, save-workflow,
 *   validate, test (--mock / --dry-run), run, resume, status, doctor
 *
 * Outputs clean structured JSON on stdout.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getDispatchCapabilities, isPathInsideRoot, normKey, normSlash } from "./core/dispatch-bridge.mjs";
import { readRunMeta } from "./core/event-log.mjs";
import {
  assertRunsDirOutsideWorkspace,
  resolveBuiltinDir,
  resolveProjectFlowDir,
  resolveRunsBaseDir,
  resolveUserFlowHome,
} from "./core/paths.mjs";
import { assertSafeId, createDefaultRegistry } from "./core/registry.mjs";
import { validateAction, validateWorkflow } from "./core/validator.mjs";
import { FlowEngine } from "./core/engine.mjs";
import { runMockWorkflow } from "./core/mock-runner.mjs";
import { BUILTIN_POLICIES, createDefaultPolicyResolver } from "./policies/index.mjs";
import { LeaseManager } from "./gateway/lease-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BOOLEAN_FLAGS = new Set([
  "help",
  "mock",
  "dry-run",
  "overwrite",
  "allow-external-state-dir",
  "manual",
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
    throw new Error(`Invalid JSON for --${name}: ${err.message}`);
  }
}

function readJsonInput(flags, workspaceDir) {
  if (typeof flags.file === "string") {
    const abs = path.isAbsolute(flags.file)
      ? flags.file
      : path.resolve(workspaceDir, flags.file);
    return JSON.parse(fs.readFileSync(abs, "utf8"));
  }
  if (typeof flags.json === "string") {
    return parseJsonFlag(flags.json, "json");
  }
  throw new Error("Expected --file <path> or --json '<json>'");
}

function resolveWorkflowTarget(target, flags, registry, workspaceDir) {
  if (typeof flags.file === "string") {
    const abs = path.isAbsolute(flags.file)
      ? flags.file
      : path.resolve(workspaceDir, flags.file);
    return JSON.parse(fs.readFileSync(abs, "utf8"));
  }
  const idOrPath = target || (typeof flags.workflow === "string" ? flags.workflow : null);
  if (!idOrPath) {
    throw new Error("Missing workflow ID or --file <path>");
  }
  const byId = registry.getWorkflow(idOrPath);
  if (byId) return byId;
  const candidatePath = path.isAbsolute(idOrPath)
    ? idOrPath
    : path.resolve(workspaceDir, idOrPath);
  if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
    return JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  }
  return idOrPath;
}

export async function runCli(argv = [], opts = {}) {
  const parsed = parseCliArgs(argv);
  const { command, positionals, flags } = parsed;

  const env = opts.env || process.env;
  const homeDir =
    typeof flags.home === "string"
      ? path.resolve(flags.home)
      : opts.homeDir || os.homedir();
  const hasExplicitWorkspace =
    typeof flags.workspace === "string" || typeof opts.workspaceDir === "string";
  let workspaceDir =
    typeof flags.workspace === "string"
      ? path.resolve(flags.workspace)
      : path.resolve(opts.workspaceDir || process.cwd());
  const runsDir =
    typeof flags["runs-dir"] === "string"
      ? path.resolve(flags["runs-dir"])
      : opts.runsDir
        ? path.resolve(opts.runsDir)
        : resolveRunsBaseDir({ homeDir, env });
  const allowExternalStateDir =
    flags["allow-external-state-dir"] === true || opts.allowExternalStateDir === true;

  // Recover saved meta.workspaceDir for cold CLI resume/status (#13)
  if (command === "resume" || command === "status") {
    const peekRunId = typeof flags.run === "string" ? flags.run : positionals[0];
    if (typeof peekRunId === "string" && peekRunId.trim()) {
      try {
        assertSafeId(peekRunId, "runId");
        const peekDir = path.resolve(runsDir, peekRunId);
        if (isPathInsideRoot(peekDir, runsDir)) {
          const meta = readRunMeta(peekDir);
          if (meta?.workspaceDir) {
            const savedWs = path.resolve(meta.workspaceDir);
            if (hasExplicitWorkspace) {
              if (normKey(workspaceDir) !== normKey(savedWs)) {
                const err = new Error(
                  `[RUN_WORKSPACE_MISMATCH] Explicit --workspace '${normSlash(workspaceDir)}' does not match saved run workspace '${normSlash(savedWs)}'.`
                );
                err.code = "RUN_WORKSPACE_MISMATCH";
                throw err;
              }
            } else {
              workspaceDir = savedWs;
            }
          }
        }
      } catch (err) {
        if (err?.code === "RUN_WORKSPACE_MISMATCH") throw err;
      }
    }
  }

  const registry =
    opts.registry ||
    createDefaultRegistry({
      workspaceDir,
      homeDir,
      env,
      extraLayers: opts.extraLayers,
    });

  if (command === "help" || flags.help === true) {
    return {
      ok: true,
      command: "help",
      commands: [
        "list-actions",
        "list-workflows",
        "save-action",
        "save-workflow",
        "validate",
        "test",
        "run",
        "submit",
        "resume",
        "status",
        "doctor",
      ],
    };
  }

  if (command === "list-actions") {
    let actions = registry.listActions();
    if (typeof flags.scope === "string") {
      actions = actions.filter((a) => a._scope === flags.scope);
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

  if (command === "list-workflows") {
    let workflows = registry.listWorkflows();
    if (typeof flags.scope === "string") {
      workflows = workflows.filter((w) => w._scope === flags.scope);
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

  if (command === "save-action") {
    const action = readJsonInput(flags, workspaceDir);
    const check = validateAction(action);
    if (!check.valid) {
      return { ok: false, valid: false, errors: check.errors };
    }
    const scope = typeof flags.scope === "string" ? flags.scope : "user";
    const saved = registry.saveAction(action, {
      scope,
      overwrite: flags.overwrite === true,
    });
    return { ok: true, ...saved };
  }

  if (command === "save-workflow") {
    const workflow = readJsonInput(flags, workspaceDir);
    const check = validateWorkflow(workflow, registry);
    if (!check.valid) {
      return { ok: false, valid: false, errors: check.errors };
    }
    const scope = typeof flags.scope === "string" ? flags.scope : "user";
    const saved = registry.saveWorkflow(workflow, {
      scope,
      overwrite: flags.overwrite === true,
    });
    return { ok: true, ...saved };
  }

  if (command === "validate") {
    const target = resolveWorkflowTarget(positionals[0], flags, registry, workspaceDir);
    if (typeof target === "string") {
      return { ok: false, valid: false, errors: [`Unknown workflow: ${target}`] };
    }
    const res = validateWorkflow(target, registry);
    return { ok: res.valid, workflowId: target.id || null, ...res };
  }

  if (command === "test") {
    const target = resolveWorkflowTarget(positionals[0], flags, registry, workspaceDir);
    if (flags["dry-run"] === true && flags.mock !== true) {
      if (typeof target === "string") {
        return { ok: false, valid: false, errors: [`Unknown workflow: ${target}`] };
      }
      const res = validateWorkflow(target, registry);
      return { ok: res.valid, mode: "dry-run", workflowId: target.id || null, ...res };
    }
    const params = parseJsonFlag(flags.params, "params", {});
    const mocks = parseJsonFlag(flags.mocks, "mocks", {});
    const resumeSignals = parseJsonFlag(flags.signals, "signals", []);
    const res = await runMockWorkflow(target, {
      registry,
      params,
      mocks,
      resumeSignals: Array.isArray(resumeSignals) ? resumeSignals : [resumeSignals],
      policies: opts.policies || {},
      policyResolver: opts.policyResolver ?? createDefaultPolicyResolver({ homeDir, env }),
    });
    return { mode: "mock", ...res };
  }

  if (command === "run") {
    const workflowId =
      positionals[0] || (typeof flags.workflow === "string" ? flags.workflow : null);
    if (!workflowId) {
      throw new Error("Missing workflow ID for `run`");
    }
    const params = parseJsonFlag(flags.params, "params", {});
    const resumeSignal = parseJsonFlag(flags.signal, "signal", null);
    const engine = new FlowEngine({
      registry,
      runsDir,
      workspaceDir,
      policies: opts.policies || {},
      policyResolver: opts.policyResolver ?? createDefaultPolicyResolver({ homeDir, env }),
      leaseManager:
        opts.leaseManager ?? new LeaseManager({ runsDir, defaultWorkspaceDir: workspaceDir }),
      agentHandler: opts.agentHandler || null,
      env,
      homeDir,
      allowExternalStateDir,
    });
    const res = await engine.run(workflowId, {
      runId: typeof flags.run === "string" ? flags.run : undefined,
      params,
      resumeSignal,
      harness: typeof flags.harness === "string" ? flags.harness : "cli",
      manualConfirm: flags.manual === true,
    });
    return {
      ok: res.status === "completed" || res.status === "suspended",
      ...res,
    };
  }

  if (command === "submit") {
    const workflowId =
      positionals[0] || (typeof flags.workflow === "string" ? flags.workflow : null);
    if (!workflowId) {
      throw new Error("Missing workflow ID for `submit`");
    }
    const params = parseJsonFlag(flags.params, "params", {});
    const engine = new FlowEngine({
      registry,
      runsDir,
      workspaceDir,
      policies: opts.policies || {},
      policyResolver: opts.policyResolver ?? createDefaultPolicyResolver({ homeDir, env }),
      leaseManager:
        opts.leaseManager ?? new LeaseManager({ runsDir, defaultWorkspaceDir: workspaceDir }),
      agentHandler: opts.agentHandler || null,
      env,
      homeDir,
      allowExternalStateDir,
    });
    return engine.submit(workflowId, {
      runId: typeof flags.run === "string" ? flags.run : undefined,
      params,
      harness: typeof flags.harness === "string" ? flags.harness : "cli",
      manualConfirm: flags.manual === true,
    });
  }

  if (command === "resume") {
    const runId = typeof flags.run === "string" ? flags.run : positionals[0];
    if (!runId) {
      throw new Error("Missing --run <runId> for `resume`");
    }
    const signal = parseJsonFlag(flags.signal, "signal", null);
    const paramsOverride = parseJsonFlag(flags.params, "params", null);
    const engine = new FlowEngine({
      registry,
      runsDir,
      workspaceDir,
      policies: opts.policies || {},
      policyResolver: opts.policyResolver ?? createDefaultPolicyResolver({ homeDir, env }),
      leaseManager:
        opts.leaseManager ?? new LeaseManager({ runsDir, defaultWorkspaceDir: workspaceDir }),
      agentHandler: opts.agentHandler || null,
      env,
      homeDir,
      allowExternalStateDir,
    });
    const res = await engine.resume(runId, {
      signal,
      harness: typeof flags.harness === "string" ? flags.harness : "cli",
      paramsOverride,
    });
    return {
      ok: res.status === "completed" || res.status === "suspended",
      ...res,
    };
  }

  if (command === "status") {
    const runId = typeof flags.run === "string" ? flags.run : positionals[0];
    if (!runId) {
      throw new Error("Missing --run <runId> for `status`");
    }
    const engine = new FlowEngine({
      registry,
      runsDir,
      workspaceDir,
      env,
      homeDir,
      allowExternalStateDir,
    });
    const tail = flags.tail !== undefined ? Number(flags.tail) : 30;
    const artifactKey = typeof flags.artifact === "string" ? flags.artifact : null;
    const st = engine.getRunStatus(runId, { tail, artifactKey });
    return { ok: st.exists, ...st };
  }

  if (command === "doctor") {
    let runsDirSafe = true;
    let runsDirError = null;
    try {
      assertRunsDirOutsideWorkspace(runsDir, workspaceDir);
    } catch (err) {
      runsDirSafe = false;
      runsDirError = err.message;
    }

    let dispatchCaps = null;
    try {
      dispatchCaps = getDispatchCapabilities(workspaceDir, { homeDir, env });
    } catch {
      dispatchCaps = null;
    }

    const mcpServerAbs = path.resolve(__dirname, "mcp-server.mjs");

    return {
      ok: runsDirSafe && fs.existsSync(mcpServerAbs),
      nodeVersion: process.version,
      platform: process.platform,
      paths: {
        builtinDir: normSlash(resolveBuiltinDir()),
        userFlowHome: normSlash(resolveUserFlowHome({ homeDir, env })),
        projectFlowDir: normSlash(resolveProjectFlowDir(workspaceDir)),
        workspaceDir: normSlash(workspaceDir),
        runsDir: normSlash(runsDir),
        mcpServerEntry: normSlash(mcpServerAbs),
      },
      runsDirSafe,
      ...(runsDirError ? { runsDirError } : {}),
      mcpServerExists: fs.existsSync(mcpServerAbs),
      leaseGatewayReady: true,
      policies: [...BUILTIN_POLICIES],
      registry: {
        actionsCount: registry.listActions().length,
        workflowsCount: registry.listWorkflows().length,
      },
      dispatchAvailable: Boolean(dispatchCaps),
    };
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
        `${JSON.stringify({ ok: false, error: err?.message || String(err), code: err?.code || null }, null, 2)}\n`
      );
      process.exit(1);
    });
}
