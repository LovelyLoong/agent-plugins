#!/usr/bin/env node
/**
 * Generic Multi-Provider Agent Dispatch Middleware CLI.
 *
 * Subcommands:
 *   probe   [--allow-test-drivers] [--allow-mock] [--provider-driver <provider>=<driverId>]
 *   ask     [--repo <dir>] (--prompt <text> | --prompt-file <path>)
 *           [--role <roleId>] [--profile <name>] [--target <provider:model>] [--effort <level>]
 *           [--idle-timeout-ms <ms>] [--wall-timeout-ms <ms>] [--max-tool-errors <n>]
 *           [--isolation read-only|shared-write] [--fallback auto|none] [--review-receipt <true|false>]
 *           [--extra-dirs <dir>[<path-delimiter><dir>...]]
 *           [--dispatch-dir <dir>] [--provider-driver <provider>=<driverId>]
 *           [--allow-test-drivers] [--allow-mock] [--on-event-stderr]
 *   run     [--repo <dir>] [--slug <slug>] [--action <actionId>] [--action-file <path>]
 *           [--idle-timeout-ms <ms>] [--wall-timeout-ms <ms>] [--max-self-heals <0|1>]
 *           [--max-tool-errors <n>] [--max-transient-retries <n>] [--dispatch-dir <dir>]
 *           [--store-dir <id>=<dir>] [--provider-driver <provider>=<driverId>]
 *           [--allow-test-drivers] [--allow-mock] [--on-event-stderr] [--callback-cmd <cmd>]
 *   resume  [--repo <dir>] [--slug <slug>] [--action <actionId>] [--action-file <path>]
 *           --answer <text> [same runtime flags as run]
 *   status  [--repo <dir>] [--slug <slug>] [--action <actionId>] [--action-file <path>]
 *           [--dispatch-dir <dir>] [--tail <n>]
 *   cancel  [--repo <dir>] [--slug <slug>] [--action <actionId>] [--action-file <path>]
 *           [--dispatch-dir <dir>]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cancelDispatch,
  getDispatchCapabilities,
  getDispatchStatus,
  resumeDispatch,
  runDispatch,
  runStandaloneAsk,
} from "./dispatcher.mjs";
import { DISPATCH_EXIT_CODES } from "./driver-interface.mjs";
import { createDriverRegistry } from "./drivers/index.mjs";

const BOOLEAN_FLAGS = new Set([
  "allow-mock",
  "allow-test-drivers",
  "on-event-stderr",
  "use-role-prompt",
  "review-receipt",
]);

export function parseCliArgs(argv) {
  const pos = [];
  const flags = {};
  const storeDirs = {};
  const providerDriverMap = {};
  const parseErrors = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      let val;
      if (eq > 0) {
        val = arg.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(key)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          val = argv[++i];
        } else {
          val = true;
        }
      } else {
        val = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      }

      if (BOOLEAN_FLAGS.has(key)) {
        try {
          parseStrictBooleanFlag(val, key);
        } catch (err) {
          parseErrors.push(err?.message || String(err));
        }
      } else if (key === "max-self-heals") {
        try {
          parseMaxSelfHeals(val);
        } catch (err) {
          parseErrors.push(err?.message || String(err));
        }
      }

      if (key === "store-dir" && typeof val === "string") {
        const sep = val.indexOf("=");
        if (sep > 0) storeDirs[val.slice(0, sep)] = val.slice(sep + 1);
      } else if (key === "provider-driver" && typeof val === "string") {
        const sep = val.indexOf("=");
        if (sep > 0) providerDriverMap[val.slice(0, sep)] = val.slice(sep + 1);
      } else {
        flags[key] = val;
      }
    } else {
      pos.push(arg);
    }
  }
  return { pos, flags, storeDirs, providerDriverMap, parseErrors };
}

function parseStrictBooleanFlag(raw, flagName) {
  if (raw === undefined) return false;
  if (raw === true) return true;
  if (raw === false) return false;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  const err = new Error(
    `[INVALID_OPTION] Flag '--${flagName}' must be 'true' or 'false' (got ${JSON.stringify(raw)}).`
  );
  err.code = "INVALID_OPTION";
  throw err;
}

function parseIntOpt(raw, fallback) {
  if (raw === undefined || raw === null || raw === true || raw === false) return fallback;
  const n = Number.parseInt(String(raw), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseMaxSelfHeals(raw) {
  if (raw === undefined) return 1;
  if (typeof raw === "boolean" || !/^-?\d+$/.test(String(raw).trim())) {
    const err = new Error(`[INVALID_OPTION] '--max-self-heals' must be 0 or 1 (got ${JSON.stringify(raw)}).`);
    err.code = "INVALID_OPTION";
    throw err;
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (n < 0 || n > 1) {
    const err = new Error(`[INVALID_OPTION] '--max-self-heals' must be 0 or 1 (got ${n}).`);
    err.code = "INVALID_OPTION";
    throw err;
  }
  return n;
}

export async function runCli(argv, env = process.env) {
  const { pos, flags, storeDirs, providerDriverMap, parseErrors } = parseCliArgs(argv);
  const cmd = pos[0] || "probe";
  if (parseErrors.length > 0) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "INVALID_OPTION",
      error: parseErrors[0],
    };
  }
  if (pos.length > 1) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: "INVALID_OPTION",
      error: `[INVALID_OPTION] Unexpected positional argument(s): ${pos.slice(1).join(" ")}.`,
    };
  }
  const repoRoot = typeof flags.repo === "string" ? flags.repo : process.cwd();

  let allowTestDrivers;
  let onEventStderr;
  let maxSelfHeals;
  try {
    const allowMockFlag = parseStrictBooleanFlag(flags["allow-mock"], "allow-mock");
    const allowTestFlag = parseStrictBooleanFlag(flags["allow-test-drivers"], "allow-test-drivers");
    allowTestDrivers = allowMockFlag === true || allowTestFlag === true;
    onEventStderr = parseStrictBooleanFlag(flags["on-event-stderr"], "on-event-stderr");
    maxSelfHeals = parseMaxSelfHeals(flags["max-self-heals"]);
  } catch (err) {
    return {
      ok: false,
      exitCode: DISPATCH_EXIT_CODES.ERROR,
      errorCode: err?.code || "INVALID_OPTION",
      error: err?.message || String(err),
    };
  }

  const onEvent = onEventStderr
    ? (evt) => {
        try {
          process.stderr.write(`${JSON.stringify(evt)}\n`);
        } catch {}
      }
    : null;

  if (cmd === "probe") {
    const registry = createDriverRegistry({
      allowTestDrivers: allowTestDrivers === true,
      providerDriverMap,
    });
    const drivers = registry.probeAll(env);
    return {
      ok: true,
      exitCode: DISPATCH_EXIT_CODES.OK,
      drivers,
    };
  }

  const commonOpts = {
    slug: typeof flags.slug === "string" ? flags.slug : null,
    actionId: typeof flags.action === "string" ? flags.action : null,
    actionFile: typeof flags["action-file"] === "string" ? flags["action-file"] : null,
    dispatchBaseDir: typeof flags["dispatch-dir"] === "string" ? flags["dispatch-dir"] : null,
    storeDirs,
    providerDriverMap,
    allowTestDrivers: allowTestDrivers === true,
    idleTimeoutMs: parseIntOpt(flags["idle-timeout-ms"], 90_000),
    wallTimeoutMs: parseIntOpt(flags["wall-timeout-ms"], 600_000),
    maxSelfHeals,
    maxRepeatedToolErrors: parseIntOpt(flags["max-tool-errors"], 4),
    maxTransientRetries: parseIntOpt(flags["max-transient-retries"], 1),
    onEvent,
    callbackCmd: typeof flags["callback-cmd"] === "string" ? flags["callback-cmd"] : null,
    env,
  };

  if (cmd === "capabilities") {
    return getDispatchCapabilities(repoRoot, {
      providerDriverMap,
      allowTestDrivers: allowTestDrivers === true,
      env,
    });
  }

  if (cmd === "ask") {
    let useRolePrompt = false;
    let reviewReceipt = true;
    try {
      useRolePrompt = parseStrictBooleanFlag(flags["use-role-prompt"], "use-role-prompt");
      if (flags["review-receipt"] !== undefined) {
        reviewReceipt = parseStrictBooleanFlag(flags["review-receipt"], "review-receipt") !== false;
      }
    } catch (err) {
      return {
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: err?.code || "INVALID_OPTION",
        error: err?.message || String(err),
      };
    }
    return runStandaloneAsk(repoRoot, {
      prompt: typeof flags.prompt === "string" ? flags.prompt : null,
      promptFile: typeof flags["prompt-file"] === "string" ? flags["prompt-file"] : null,
      systemPrompt: typeof flags["system-prompt"] === "string" ? flags["system-prompt"] : null,
      useRolePrompt,
      roleId: typeof flags.role === "string" ? flags.role : "reviewer",
      tier: typeof flags.tier === "string" ? flags.tier : null,
      targetOverride: typeof flags.target === "string" ? flags.target : null,
      effortOverride: typeof flags.effort === "string" ? flags.effort : null,
      routingProfile: typeof flags.profile === "string" ? flags.profile : null,
      isolationMode: typeof flags.isolation === "string" ? flags.isolation : "read-only",
      dispatchBaseDir: commonOpts.dispatchBaseDir,
      providerDriverMap,
      allowTestDrivers: allowTestDrivers === true,
      idleTimeoutMs: commonOpts.idleTimeoutMs,
      wallTimeoutMs: commonOpts.wallTimeoutMs,
      maxRepeatedToolErrors: commonOpts.maxRepeatedToolErrors,
      // --extra-dirs takes a path-delimiter separated list (";" on Windows, ":" elsewhere).
      extraDirs:
        typeof flags["extra-dirs"] === "string"
          ? flags["extra-dirs"].split(path.delimiter).filter((d) => d.trim().length > 0)
          : [],
      fallback: typeof flags.fallback === "string" ? flags.fallback : "auto",
      reviewReceipt,
      onEvent,
      env,
    });
  }

  if (cmd === "run") {
    return runDispatch(repoRoot, commonOpts);
  }

  if (cmd === "resume") {
    return resumeDispatch(repoRoot, {
      ...commonOpts,
      answer: typeof flags.answer === "string" ? flags.answer : "",
    });
  }

  if (cmd === "status") {
    return getDispatchStatus(repoRoot, {
      slug: commonOpts.slug,
      actionId: commonOpts.actionId,
      actionFile: commonOpts.actionFile,
      dispatchBaseDir: commonOpts.dispatchBaseDir,
      tailEvents: parseIntOpt(flags.tail, 20),
      env,
    });
  }

  if (cmd === "cancel") {
    return cancelDispatch(repoRoot, {
      slug: commonOpts.slug,
      actionId: commonOpts.actionId,
      actionFile: commonOpts.actionFile,
      dispatchBaseDir: commonOpts.dispatchBaseDir,
      env,
    });
  }

  return {
    ok: false,
    exitCode: DISPATCH_EXIT_CODES.ERROR,
    errorCode: "UNKNOWN_COMMAND",
    error: `Unsupported dispatcher command '${cmd}'. Expected: probe | ask | run | resume | status | cancel.`,
  };
}

async function main() {
  try {
    const res = await runCli(process.argv.slice(2), process.env);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    const code =
      typeof res?.exitCode === "number"
        ? res.exitCode
        : res?.ok === false
        ? DISPATCH_EXIT_CODES.ERROR
        : DISPATCH_EXIT_CODES.OK;
    process.exitCode = code;
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        exitCode: DISPATCH_EXIT_CODES.ERROR,
        errorCode: err?.code || "DISPATCHER_CLI_ERROR",
        error: err?.message || String(err),
      })}\n`
    );
    process.exitCode = DISPATCH_EXIT_CODES.ERROR;
  }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectEntrypoint()) {
  main();
}
