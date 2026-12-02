#!/usr/bin/env node
/**
 * Thin CLI entry point sharing the exact same PoolBroker as mcp-server.mjs.
 * Preserves optional `~/.local/bin/unicli` PATH guard shim management.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BROKER_CODES, PoolBroker } from "./broker/pool-broker.mjs";
import { saveGlobalConfig, saveRepoConfig } from "./broker/slots.mjs";
import { createDriverByName } from "./drivers/index.mjs";
import { installShims, runUnicliShim, uninstallShims } from "./drivers/unicli-shim.mjs";

const __filename = fileURLToPath(import.meta.url);

const EXIT_CODE_MAP = Object.freeze({
  [BROKER_CODES.LEASE_REQUIRED]: 73,
  [BROKER_CODES.LEASE_LOST]: 73,
  [BROKER_CODES.LEASE_BUSY]: 74,
  [BROKER_CODES.QUEUE_TIMEOUT]: 75,
  [BROKER_CODES.POLICY_BLOCKED]: 77,
  [BROKER_CODES.DIRTY_SLOT_PROTECTED]: 77,
  [BROKER_CODES.SLOT_QUARANTINED]: 78,
  [BROKER_CODES.PROCESS_SCAN_UNAVAILABLE]: 79,
});

/** `--step-timeout <seconds>`: per-step execution timeout for steps without their own timeoutMs. */
export function parseStepTimeoutMs(raw) {
  if (raw === undefined || raw === null || raw === true) return undefined;
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec < 1) {
    throw Object.assign(new Error(`--step-timeout must be a number of seconds >= 1 (got ${JSON.stringify(raw)}).`), {
      code: BROKER_CODES.POLICY_BLOCKED,
    });
  }
  return Math.round(sec * 1000);
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  let doubleDash = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      doubleDash = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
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
    } else {
      pos.push(a);
    }
  }
  return { pos, flags, doubleDash };
}

function splitCsv(v) {
  if (!v) return undefined;
  return String(v)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main() {
  const { pos, flags, doubleDash } = parseArgs(process.argv.slice(2));
  const cmd = pos[0] || "status";

  try {
    if (cmd === "install-shims") {
      console.log(JSON.stringify(installShims(__filename), null, 2));
      return;
    }
    if (cmd === "uninstall-shims") {
      console.log(JSON.stringify(uninstallShims(), null, 2));
      return;
    }

    const stateBaseDir = flags["state-dir"] || process.env.UNITY_POOL_STATE_DIR || null;
    const receiptBaseDir = flags["receipt-dir"] || process.env.UNITY_POOL_RECEIPT_DIR || null;
    const driverName = flags.driver || process.env.UNITY_POOL_DRIVER || "auto";
    const driverInitOpts = { stateBaseDir };
    const driver = createDriverByName(driverName, driverInitOpts);

    const broker = new PoolBroker({
      driver,
      stateBaseDir,
      receiptBaseDir,
      sessionId: flags["session-id"] || process.env.UNITY_POOL_SESSION_ID || null,
      driverInitOpts,
    });

    if (cmd === "shim-unicli") {
      const res = await runUnicliShim(broker, doubleDash.length > 0 ? doubleDash : pos.slice(1));
      process.exit(res.exitCode);
    }

    if (cmd === "status") {
      console.log(JSON.stringify(await broker.status({ repo: flags.repo }), null, 2));
      return;
    }

    if (cmd === "doctor") {
      const res = await broker.doctor({
        repo: flags.repo,
        fix: flags.fix !== "false",
        includeMain: Boolean(flags["include-main"]),
        clearTainted: Boolean(flags["clear-tainted"]),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "config") {
      const ctx = broker.createContext(flags.repo);
      if (flags["max-concurrent"] !== undefined) {
        ctx.globalCfg.maxConcurrentUnity = Math.max(1, Number(flags["max-concurrent"]));
        saveGlobalConfig(ctx.quotaDir, ctx.globalCfg);
      }
      if (flags["max-worktrees"] !== undefined) ctx.cfg.maxWorktrees = Math.max(1, Number(flags["max-worktrees"]));
      if (flags["main-policy"] !== undefined) ctx.cfg.mainPolicy = String(flags["main-policy"]);
      if (flags["lease-ttl"] !== undefined) ctx.cfg.leaseTtlSeconds = Math.max(30, Number(flags["lease-ttl"]));
      if (flags["idle-keepalive"] !== undefined) ctx.cfg.idleKeepaliveSeconds = Math.max(0, Number(flags["idle-keepalive"]));
      if (flags["unity-exe"] !== undefined) ctx.cfg.unityExe = String(flags["unity-exe"]);
      saveRepoConfig(ctx.dataDir, ctx.cfg);
      console.log(JSON.stringify({ globalConfig: ctx.globalCfg, repoConfig: ctx.cfg }, null, 2));
      return;
    }

    if (cmd === "acquire") {
      const res = await broker.acquire({
        repo: flags.repo,
        slot: flags.slot,
        mode: flags.mode,
        waitSec: flags.wait,
        label: flags.label,
        syncFrom: flags["sync-from"],
        noSync: Boolean(flags["no-sync"]),
        forceSync: Boolean(flags["force-sync"]),
        hashIgnorePaths: splitCsv(flags["hash-ignore"]),
        crlfTolerantPaths: splitCsv(flags["crlf-tolerant"]),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "exec") {
      const subArgs = doubleDash.length > 0 ? doubleDash : pos.slice(1);
      const res = await broker.exec({
        repo: flags.repo,
        step: subArgs.join(" "),
        stepTimeoutMs: parseStepTimeoutMs(flags["step-timeout"]),
        leaseId: flags["lease-id"] || null,
        checkId: flags["check-id"] || null,
        challengeId: flags["challenge-id"] || null,
        hashIgnorePaths: splitCsv(flags["hash-ignore"]),
        crlfTolerantPaths: splitCsv(flags["crlf-tolerant"]),
      });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.exitCode);
    }

    if (cmd === "run") {
      const steps = doubleDash.length > 0 ? doubleDash : pos.slice(1);
      const res = await broker.run({
        repo: flags.repo,
        slot: flags.slot,
        mode: flags.mode,
        waitSec: flags.wait,
        label: flags.label,
        syncFrom: flags["sync-from"],
        noSync: Boolean(flags["no-sync"]),
        stopAfter: Boolean(flags.stop),
        keepGoing: Boolean(flags["keep-going"]),
        checkId: flags["check-id"] || null,
        challengeId: flags["challenge-id"] || null,
        hashIgnorePaths: splitCsv(flags["hash-ignore"]),
        crlfTolerantPaths: splitCsv(flags["crlf-tolerant"]),
        stepTimeoutMs: parseStepTimeoutMs(flags["step-timeout"]),
        steps,
      });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.exitCode);
    }

    if (cmd === "submit") {
      const steps = doubleDash.length > 0 ? doubleDash : pos.slice(1);
      const res = await broker.submit({
        repo: flags.repo,
        slot: flags.slot,
        mode: flags.mode,
        waitSec: flags.wait,
        checkId: flags["check-id"] || null,
        challengeId: flags["challenge-id"] || null,
        hashIgnorePaths: splitCsv(flags["hash-ignore"]),
        crlfTolerantPaths: splitCsv(flags["crlf-tolerant"]),
        stepTimeoutMs: parseStepTimeoutMs(flags["step-timeout"]),
        steps,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "job-status") {
      console.log(JSON.stringify(await broker.jobStatus({ repo: flags.repo, jobId: pos[1] || flags["job-id"] }), null, 2));
      return;
    }

    if (cmd === "cancel") {
      console.log(JSON.stringify(await broker.cancelJob({ repo: flags.repo, jobId: pos[1] || flags["job-id"] }), null, 2));
      return;
    }

    if (cmd === "release" || cmd === "force-release") {
      const res = await broker.release({
        repo: flags.repo,
        slot: flags.slot || pos[1] || null,
        leaseId: flags["lease-id"] || null,
        stop: Boolean(flags.stop),
        force: cmd === "force-release" || Boolean(flags.force),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "stop") {
      console.log(JSON.stringify(await broker.stopManaged({ repo: flags.repo, slot: pos[1] || flags.slot || "all" }), null, 2));
      return;
    }

    if (cmd === "receipts") {
      const limit = Number(flags.limit ?? 10);
      console.log(JSON.stringify(await broker.listReceipts({ repo: flags.repo, limit }), null, 2));
      return;
    }

    if (cmd === "get-receipt") {
      console.log(JSON.stringify(await broker.getReceipt({ repo: flags.repo, receiptId: pos[1] || flags.id }), null, 2));
      return;
    }

    console.error(`Unknown unity-pool-mcp command: ${cmd}`);
    process.exit(2);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, code: err.code || "ERROR", error: err.message || String(err) }, null, 2));
    process.exit(EXIT_CODE_MAP[err.code] || 1);
  }
}

if (
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()
) {
  main();
}
