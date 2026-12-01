/**
 * Optional PATH guard shims (`~/.local/bin/unicli` & `unity-pool-mcp`) redirecting raw Agent
 * `unicli` calls through PoolBroker so unleased Agent invocations never cold-launch GUI Unity.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { discoverRealUnicliExe, computeUniCliPipe, listActiveUniCliPipes } from "./unicli-driver.mjs";
import { resolveGitRoots } from "../broker/process-scan.mjs";
import { resolveUnityProjectSubdir } from "../broker/slots.mjs";

export const EXIT_LEASE_REQUIRED = 73;

export function resolveShimActor(env = process.env) {
  const bypass = env.UNITY_POOL_BYPASS === "1";
  const markers = [
    env.UNITY_POOL_FORCE_AGENT === "1" ? "UNITY_POOL_FORCE_AGENT" : null,
    env.T3CODE_THREAD_ID ? "T3CODE_THREAD_ID" : null,
    env.ANTIGRAVITY_AGENT ? "ANTIGRAVITY_AGENT" : null,
    env.ANTIGRAVITY_CONVERSATION_ID ? "ANTIGRAVITY_CONVERSATION_ID" : null,
    env.CODEX_THREAD_ID ? "CODEX_THREAD_ID" : null,
    env.CLAUDECODE ? "CLAUDECODE" : null,
  ].filter(Boolean);
  const isAgent = !bypass && markers.length > 0;
  const sessionId =
    env.UNITY_POOL_SESSION_ID ||
    env.T3CODE_THREAD_ID ||
    env.ANTIGRAVITY_CONVERSATION_ID ||
    env.CODEX_THREAD_ID ||
    (isAgent ? `agent-ppid-${process.ppid}` : `human-${os.userInfo().username}`);
  return { isAgent, bypass, sessionId, markers };
}

export function installShims(cliScriptPath) {
  const binDir = path.join(os.homedir(), ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const cliWin = path.resolve(cliScriptPath);
  const cliPosix = cliWin.replace(/\\/g, "/");
  const realUnicli = discoverRealUnicliExe();

  const poolCmd = `@echo off\r\nnode "${cliWin}" %*\r\n`;
  const poolSh = `#!/usr/bin/env sh\nexec node "${cliPosix}" "$@"\n`;
  fs.writeFileSync(path.join(binDir, "unity-pool-mcp.cmd"), poolCmd, "utf8");
  fs.writeFileSync(path.join(binDir, "unity-pool-mcp"), poolSh, "utf8");

  const installedFiles = [path.join(binDir, "unity-pool-mcp.cmd"), path.join(binDir, "unity-pool-mcp")];
  if (realUnicli) {
    const realWin = path.resolve(realUnicli);
    const realPosix = realWin.replace(/\\/g, "/");
    const unicliCmd = `@echo off\r\nif "%UNITY_POOL_BYPASS%"=="1" (\r\n  "${realWin}" %*\r\n  exit /b %ERRORLEVEL%\r\n)\r\nnode "${cliWin}" shim-unicli -- %*\r\n`;
    const unicliSh = `#!/usr/bin/env sh\nif [ "$UNITY_POOL_BYPASS" = "1" ]; then\n  exec "${realPosix}" "$@"\nfi\nexec node "${cliPosix}" shim-unicli -- "$@"\n`;
    fs.writeFileSync(path.join(binDir, "unicli.cmd"), unicliCmd, "utf8");
    fs.writeFileSync(path.join(binDir, "unicli"), unicliSh, "utf8");
    installedFiles.push(path.join(binDir, "unicli.cmd"), path.join(binDir, "unicli"));
  }
  for (const f of installedFiles) {
    if (!f.endsWith(".cmd")) {
      try {
        fs.chmodSync(f, 0o755);
      } catch {}
    }
  }
  return { installed: true, binDir, cliPath: cliWin, realUnicli, files: installedFiles };
}

export function uninstallShims() {
  const binDir = path.join(os.homedir(), ".local", "bin");
  const removed = [];
  for (const name of ["unity-pool-mcp.cmd", "unity-pool-mcp", "unicli.cmd", "unicli"]) {
    const f = path.join(binDir, name);
    if (fs.existsSync(f)) {
      fs.rmSync(f, { force: true });
      removed.push(f);
    }
  }
  return { uninstalled: true, removed };
}

/**
 * Unity project folder for the shim's cwd, or null outside a Unity repo. Handles a project in a
 * repo subfolder; several projects (ambiguous) still count as a Unity repo so leases stay enforced.
 */
function resolveShimProjectRoot(roots) {
  if (!roots.isGitRepo) return null;
  try {
    const r = resolveUnityProjectSubdir({ mainRepoRoot: roots.mainRepoRoot, cwdRoot: roots.cwdRoot, hintDir: process.cwd() });
    if (r.source === "none") return null;
    return (r.subdir ? path.join(roots.cwdRoot, r.subdir) : roots.cwdRoot).replace(/\\/g, "/");
  } catch {
    return roots.cwdRoot;
  }
}

export async function runUnicliShim(broker, rawArgs) {
  const actor = resolveShimActor();
  const roots = resolveGitRoots(process.cwd());
  const realUnicli = discoverRealUnicliExe();
  const projectRoot = resolveShimProjectRoot(roots);

  if (!actor.isAgent || !projectRoot) {
    if (!realUnicli) throw new Error("Original unicli executable not found.");
    const res = spawnSync(realUnicli, rawArgs, { stdio: "inherit" });
    return { exitCode: res.status ?? 0 };
  }

  const sub = rawArgs[0] || "";
  if (["-h", "--help", "--version", "complete", "completions"].includes(sub)) {
    if (!realUnicli) throw new Error("Original unicli executable not found.");
    const res = spawnSync(realUnicli, rawArgs, { stdio: "inherit" });
    return { exitCode: res.status ?? 0 };
  }

  if (sub === "status") {
    const active = broker.findActiveLease(roots.cwdRoot);
    const targetRoot = active ? active.lease.projectPath || active.lease.slotPath : projectRoot;
    const pipe = computeUniCliPipe(targetRoot);
    if (!listActiveUniCliPipes().has(pipe.toLowerCase())) {
      process.stdout.write(
        `${JSON.stringify(
          {
            success: true,
            message: "UniCli server is not running on target slot (passive check; did NOT auto-launch Unity).",
            unityPool: { sessionId: actor.sessionId, hasLease: Boolean(active), targetProject: targetRoot, pipe, running: false },
          },
          null,
          2
        )}\n`
      );
      return { exitCode: 0 };
    }
    const res = spawnSync(realUnicli, rawArgs, {
      cwd: targetRoot,
      env: { ...process.env, UNICLI_PROJECT: targetRoot, UNITY_POOL_BYPASS: "1" },
      stdio: "inherit",
    });
    return { exitCode: res.status ?? 0 };
  }

  const active = broker.findActiveLease(roots.cwdRoot);
  if (!active) {
    process.stderr.write(
      `[unity-pool-mcp BLOCKED] Direct 'unicli ${rawArgs.join(" ")}' without an active lease is forbidden for Agent sessions (session=${actor.sessionId}). Use unity_pool_run / unity_pool_submit via MCP or unity-pool-mcp CLI.\n`
    );
    return { exitCode: EXIT_LEASE_REQUIRED };
  }

  const stepStr = rawArgs.join(" ");
  const execRes = await broker.exec({ repo: roots.cwdRoot, action: stepStr, leaseId: active.lease.leaseId });
  if (execRes.stdout) process.stdout.write(execRes.stdout);
  if (execRes.stderr) process.stderr.write(execRes.stderr);
  return { exitCode: execRes.exitCode };
}
