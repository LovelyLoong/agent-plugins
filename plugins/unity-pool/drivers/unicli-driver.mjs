/**
 * UniCliDriver: Async Persistent UnityDriver Adapter over UniCLI named pipes.
 *
 * Implements the locked 6-method UnityDriver contract:
 *  - Uses async `child_process.spawn` wired to `AbortSignal` & `deadlineMs` (NEVER blocks stdio event loop!).
 *  - Fail-closed `discoverProcesses()` via `scanUnityProcessesAsync()` (throws PROCESS_SCAN_UNAVAILABLE on error).
 *  - Parses UniCLI JSON/text outputs into flat `metrics` & `semantic` fields directly on `run()`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { asyncSleep, isPidAlive } from "../broker/fs-lock.mjs";
import {
  discoverUnityExe,
  isPoolManagedCommandLine,
  killProcessTree,
  normKey,
  normSlash,
  scanUnityProcessesAsync,
} from "../broker/process-scan.mjs";
import { UnityDriverBase } from "./driver-interface.mjs";

const OP_TO_UNICLI = Object.freeze({
  compile: "Compile",
  test_editmode: "TestRunner.RunEditMode",
  test_playmode: "TestRunner.RunPlayMode",
  playmode_enter: "PlayMode.Enter",
  playmode_exit: "PlayMode.Exit",
  refresh: "AssetDatabase.Refresh",
  console_clear: "Console.Clear",
  console_get_log: "Console.GetLog",
  build_player_compile: "BuildPlayer.Compile",
});

export function computeUniCliPipe(projectRoot) {
  const assetsPath = `${normSlash(projectRoot)}/Assets`;
  const normalized = process.platform === "win32" ? assetsPath.toLowerCase() : assetsPath;
  const hash = crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 8);
  return `unicli-${hash}`;
}

export function listActiveUniCliPipes() {
  if (process.platform !== "win32") return new Set();
  try {
    return new Set(
      fs
        .readdirSync("\\\\.\\pipe\\")
        .filter((n) => n.toLowerCase().startsWith("unicli-"))
        .map((n) => n.toLowerCase())
    );
  } catch {
    return new Set();
  }
}

export function discoverRealUnicliExe(configuredPath = null) {
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  if (process.env.UNICLI_REAL_EXE && fs.existsSync(process.env.UNICLI_REAL_EXE)) return process.env.UNICLI_REAL_EXE;
  const shimDirKey = normKey(path.join(os.homedir(), ".local", "bin"));
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const std = path.join(localAppData, "Programs", "UniCli", "bin", process.platform === "win32" ? "unicli.exe" : "unicli");
  if (fs.existsSync(std)) return std;
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    if (normKey(dir) === shimDirKey) continue;
    const exe = path.join(dir, process.platform === "win32" ? "unicli.exe" : "unicli");
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

function spawnAsyncCaptured(exe, argv, { cwd, env, deadlineMs = 240000, signal = null }) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(exe, argv, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    let statusOverride = null;

    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4 * 1024 * 1024) stderr += chunk.toString("utf8");
    });

    const terminate = (kind) => {
      if (finished) return;
      statusOverride = kind;
      if (child.pid) void killProcessTree(child.pid);
    };

    const timer = deadlineMs > 0 ? setTimeout(() => terminate("timeout"), deadlineMs) : null;
    const onAbort = () => terminate("aborted");
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode: 1,
        status: statusOverride || "error",
        stdout,
        stderr: `${stderr}\n${err.message || err}`.trim(),
        durationMs: Math.max(1, Date.now() - start),
      });
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const exitCode = code ?? 1;
      resolve({
        exitCode,
        status: statusOverride || (exitCode === 0 ? "pass" : "fail"),
        stdout,
        stderr,
        durationMs: Math.max(1, Date.now() - start),
      });
    });
  });
}

export function parseUniCliResult(operation, exitCode, stdout, stderr, params = {}) {
  const combined = `${stdout || ""}\n${stderr || ""}`;
  let parsedJson = null;
  try {
    const trimmed = String(stdout || "").trim();
    if (trimmed.startsWith("{")) parsedJson = JSON.parse(trimmed);
  } catch {}

  if (operation === "compile") {
    const errMatches = combined.match(/error CS\d{4}:/gi) || [];
    const errors = parsedJson?.data?.errorCount ?? errMatches.length;
    const warnings = parsedJson?.data?.warningCount ?? 0;
    const ok = exitCode === 0 && errors === 0 && !/Scripts have compiler errors/i.test(combined);
    return {
      metrics: { errors, warnings },
      semantic: {
        parserId: "unicli-compile",
        parserVersion: "1.0",
        assertionsPassed: ok,
        ...(!ok ? { failureReasons: [`Compile failed (exitCode=${exitCode}, errors=${errors})`] } : {}),
      },
    };
  }

  if (operation === "build_player_compile") {
    // Parse actual target strictly from output/JSON — NEVER fall back to requested params.target (fail closed!)
    const forTargetM = combined.match(/compilation\s+(?:succeeded|failed)\s+for\s+([A-Za-z0-9_]+)/i);
    const kvTargetM = combined.match(/(?:target|buildTarget)\s*[:=]\s*([A-Za-z0-9_]+)/i);
    const actualTarget = parsedJson?.data?.target || forTargetM?.[1] || kvTargetM?.[1] || undefined;
    const asmM = combined.match(/(\d+)\s+assembl(?:y|ies)\b/i);
    const errCountM = combined.match(/(\d+)\s+errors?\b/i);
    const warnCountM = combined.match(/(\d+)\s+warnings?\b/i);
    const assembliesCompiled = Number(
      parsedJson?.data?.assemblyCount ?? parsedJson?.data?.assembliesCompiled ?? (asmM ? Number(asmM[1]) : 0)
    );
    const errors = Number(
      parsedJson?.data?.errorCount ?? (errCountM ? Number(errCountM[1]) : (combined.match(/error CS\d{4}:/gi) || []).length)
    );
    const warnings = Number(parsedJson?.data?.warningCount ?? (warnCountM ? Number(warnCountM[1]) : 0));
    const assertionsPassed = exitCode === 0 && errors === 0 && assembliesCompiled >= 1 && Boolean(actualTarget);
    const failureReasons = [];
    if (exitCode !== 0) failureReasons.push(`Non-zero exitCode ${exitCode}`);
    if (!actualTarget) failureReasons.push("Missing actual build target in output");
    if (errors > 0) failureReasons.push(`${errors} compiler error(s)`);
    if (assembliesCompiled < 1) failureReasons.push("Zero assemblies compiled");
    return {
      metrics: { errors, warnings, assembliesCompiled },
      semantic: {
        parserId: "unicli-build-player",
        parserVersion: "1.0",
        assertionsPassed,
        ...(actualTarget ? { actualTarget } : {}),
        ...(failureReasons.length > 0 ? { failureReasons } : {}),
      },
    };
  }

  if (operation === "test_editmode" || operation === "test_playmode") {
    const d = parsedJson?.data || parsedJson || {};
    // Match "<N> passed/failed/skipped" FIRST (real UniCLI output: "Tests failed: 141 passed, 2 failed, 0 skipped (143 total)")
    const passed = Number.isInteger(d.passed)
      ? d.passed
      : Number(combined.match(/(\d+)\s+passed\b/i)?.[1] ?? combined.match(/\bpassed\s*[:=]\s*(\d+)/i)?.[1] ?? 0);
    const failed = Number.isInteger(d.failed)
      ? d.failed
      : Number(combined.match(/(\d+)\s+failed\b/i)?.[1] ?? combined.match(/\bfailed\s*[:=]\s*(\d+)/i)?.[1] ?? 0);
    const skipped = Number.isInteger(d.skipped)
      ? d.skipped
      : Number(combined.match(/(\d+)\s+skipped\b/i)?.[1] ?? combined.match(/\bskipped\s*[:=]\s*(\d+)/i)?.[1] ?? 0);
    // Exclude skipped tests so all-skipped test runs report executed=0 and fail minTestsExecuted>=1!
    const executed = passed + failed;
    const assertionsPassed = exitCode === 0 && failed === 0 && executed >= 1;
    const failureReasons = [];
    if (exitCode !== 0) failureReasons.push(`Non-zero exitCode ${exitCode}`);
    if (failed > 0) failureReasons.push(`${failed} test(s) failed`);
    if (executed === 0) failureReasons.push("Zero tests executed");
    return {
      metrics: { executed, passed, failed, skipped },
      semantic: {
        parserId: "unicli-testrunner",
        parserVersion: "1.0",
        assertionsPassed,
        actualTarget: operation === "test_editmode" ? "EditMode" : "PlayMode",
        ...(failureReasons.length > 0 ? { failureReasons } : {}),
      },
    };
  }

  if (operation === "playmode_enter" || operation === "playmode_exit") {
    return {
      semantic: {
        parserId: "unicli-playmode",
        parserVersion: "1.0",
        assertionsPassed: exitCode === 0,
        ...(exitCode !== 0 ? { failureReasons: [`${operation} failed (exitCode=${exitCode})`] } : {}),
      },
    };
  }

  return {};
}

export class UniCliDriver extends UnityDriverBase {
  constructor(options = {}) {
    super("unicli", "UniCLI Named-Pipe Persistent Driver");
    this.configuredUnicliExe = options.unicliExe || null;
    this.configuredUnityExe = options.unityExe || null;
    this.logsDir = options.logsDir || null;
  }

  capabilities(_projectRoot) {
    return {
      headlessOneShot: false,
      persistentEditor: true,
      attach: true,
      guiInteraction: true,
      artifactCapture: true,
      requiresPlugin: true,
    };
  }

  mapOperationToArgv(operation, params = {}) {
    const cmdName = OP_TO_UNICLI[operation] || params._rawCommand || operation;
    const rawArgs = Array.isArray(params._rawArgs) ? [...params._rawArgs] : [];
    const argv = ["exec", cmdName];
    if (rawArgs.length > 0) {
      argv.push(...rawArgs);
    } else {
      for (const [k, v] of Object.entries(params)) {
        if (k.startsWith("_") || v === undefined || v === null) continue;
        argv.push(`--${k}`, String(v));
      }
    }
    return argv;
  }

  async probe(slot, osProc = null) {
    const exe = discoverRealUnicliExe(this.configuredUnicliExe);
    if (!slot) {
      return { ready: Boolean(exe), details: { unicliExe: exe } };
    }
    const pipe = osProc?.endpoint || computeUniCliPipe(slot.projectPath || slot.path);
    const pipeReady = listActiveUniCliPipes().has(pipe.toLowerCase());
    return { ready: Boolean(exe && pipeReady), details: { unicliExe: exe, pipe, pipeReady } };
  }

  async discoverProcesses() {
    const procs = await scanUnityProcessesAsync();
    const pipes = listActiveUniCliPipes();
    return procs.map((p) => {
      const pipe = computeUniCliPipe(p.projectPath);
      return { ...p, endpoint: pipe, ready: pipes.has(pipe.toLowerCase()) };
    });
  }

  async open(slot, _snapshot, mode = "headless", policy = {}) {
    const procs = await this.discoverProcesses();
    let proc = procs.find((p) => p.projectKey === slot.key);
    const pipe = computeUniCliPipe(slot.projectPath || slot.path);
    const isManagedExisting = Boolean(
      proc &&
        ((typeof policy.isManagedPid === "function" && policy.isManagedPid(proc.pid, proc)) ||
          (policy.stateBaseDir && isPoolManagedCommandLine(proc.commandLine, policy.stateBaseDir)))
    );

    if (proc && mode === "gui" && proc.mode !== "gui") {
      if (!isManagedExisting) {
        throw new Error(`Slot '${slot.slotId}' has an external headless Unity (PID ${proc.pid}); refusing to stop.`);
      }
      await this.close(
        { slotId: slot.slotId, slotPath: slot.path, projectPath: slot.projectPath, pid: proc.pid, endpoint: pipe },
        "stop"
      );
      proc = null;
    }

    let external = Boolean(proc) && !isManagedExisting;
    let spawnedFresh = false;
    if (!proc) {
      if (slot.kind === "main" && policy.mainPolicy === "attach-only") {
        const err = new Error(
          `Main slot '${slot.path}' has no running Unity Editor and mainPolicy='attach-only' forbids cold launch.`
        );
        err.code = "POLICY_BLOCKED";
        throw err;
      }

      const unityExe = discoverUnityExe(policy.mainProjectPath || slot.projectPath || slot.path, this.configuredUnityExe || policy.unityExe);
      const logsDir = policy.logsDir || this.logsDir || path.join(os.tmpdir(), "unity-pool-logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const logPath = path.join(logsDir, `unity-${slot.slotId.replace(/[^a-zA-Z0-9_-]/g, "_")}.log`);
      const args = ["-projectPath", slot.projectPath || slot.path, "-logFile", logPath];
      if (mode === "headless") args.push("-batchmode", "-nographics");

      const child = spawn(unityExe, args, {
        cwd: slot.projectPath || slot.path,
        detached: true,
        stdio: "ignore",
        windowsHide: mode === "headless",
      });
      child.unref();
      proc = { pid: child.pid, mode, endpoint: pipe, ready: false };
      external = false;
      spawnedFresh = true;
    }

    const waitBootMs = Number(policy.waitBootMs || 240000);
    const deadline = Date.now() + waitBootMs;
    try {
      while (Date.now() < deadline) {
        if (listActiveUniCliPipes().has(pipe.toLowerCase())) {
          return {
            slotId: slot.slotId,
            slotPath: slot.path,
            projectPath: slot.projectPath || slot.path,
            pid: proc.pid,
            mode: proc.mode,
            driverId: this.id,
            endpoint: pipe,
            persistent: true,
            external,
            meta: { pipe },
          };
        }
        if (!isPidAlive(proc.pid)) {
          throw new Error(`Unity process (PID ${proc.pid}) exited before UniCli pipe '${pipe}' became ready.`);
        }
        await asyncSleep(350, policy.signal || null);
      }
      throw new Error(`Timed out waiting for UniCli pipe '${pipe}' on '${slot.path}' (PID ${proc.pid}).`);
    } catch (err) {
      if (spawnedFresh && proc?.pid && isPidAlive(proc.pid)) {
        try {
          await killProcessTree(proc.pid);
        } catch {}
      }
      throw err;
    }
  }

  async run(handle, operation, params = {}, execOpts = {}) {
    const exe = discoverRealUnicliExe(this.configuredUnicliExe);
    if (!exe) {
      const err = new Error("UniCLI executable not found. Configure unicliExe or UNICLI_REAL_EXE.");
      err.code = "DRIVER_UNAVAILABLE";
      throw err;
    }

    const pipe = handle.endpoint || computeUniCliPipe(handle.projectPath || handle.slotPath);
    const pipeWaitDeadline = Date.now() + 45000;
    while (!listActiveUniCliPipes().has(pipe.toLowerCase()) && Date.now() < pipeWaitDeadline) {
      if (handle.pid && !isPidAlive(handle.pid)) break;
      await asyncSleep(250, execOpts.signal || null);
    }
    if (!listActiveUniCliPipes().has(pipe.toLowerCase())) {
      const err = new Error(`UniCli pipe '${pipe}' is not listening on '${handle.slotPath}'.`);
      err.code = "DRIVER_NOT_READY";
      throw err;
    }

    const argv = this.mapOperationToArgv(operation, params);
    const env = { ...process.env, UNICLI_PROJECT: handle.projectPath || handle.slotPath, UNITY_POOL_BYPASS: "1" };
    let res = await spawnAsyncCaptured(exe, argv, {
      cwd: handle.projectPath || handle.slotPath,
      env,
      deadlineMs: execOpts.deadlineMs || 240000,
      signal: execOpts.signal || null,
    });

    // Retry once on transient domain-reload pipe disconnect
    if (
      res.status === "fail" &&
      /pipe|connect|busy|reload|disconnected|timeout/i.test(`${res.stdout}\n${res.stderr}`) &&
      !(execOpts.signal?.aborted)
    ) {
      await asyncSleep(500, execOpts.signal || null);
      if (listActiveUniCliPipes().has(pipe.toLowerCase())) {
        res = await spawnAsyncCaptured(exe, argv, {
          cwd: handle.projectPath || handle.slotPath,
          env,
          deadlineMs: execOpts.deadlineMs || 240000,
          signal: execOpts.signal || null,
        });
      }
    }

    const parsed = parseUniCliResult(operation, res.exitCode, res.stdout, res.stderr, params);
    return {
      exitCode: res.exitCode,
      status: res.status,
      executable: path.basename(exe),
      argv,
      command: `${path.basename(exe)} ${argv.join(" ")}`,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
      ...(parsed.metrics ? { metrics: parsed.metrics } : {}),
      ...(parsed.semantic ? { semantic: parsed.semantic } : {}),
      extensions: { pipe },
    };
  }

  async close(handle, disposition = "release") {
    const exe = discoverRealUnicliExe(this.configuredUnicliExe);
    const pipe = handle.endpoint || computeUniCliPipe(handle.projectPath || handle.slotPath);

    if (disposition === "release") {
      if (exe && listActiveUniCliPipes().has(pipe.toLowerCase())) {
        const pmRes = await spawnAsyncCaptured(exe, ["exec", "PlayMode.Exit"], {
          cwd: handle.projectPath || handle.slotPath,
          env: { ...process.env, UNICLI_PROJECT: handle.projectPath || handle.slotPath, UNITY_POOL_BYPASS: "1" },
          deadlineMs: 10000,
        });
        return { clean: pmRes.exitCode === 0, ...(pmRes.exitCode !== 0 ? { error: pmRes.stderr || "PlayMode.Exit failed" } : {}) };
      }
      return { clean: true };
    }

    // "stop" or "abort"
    if (handle.pid && isPidAlive(handle.pid)) {
      if (disposition === "stop" && exe && listActiveUniCliPipes().has(pipe.toLowerCase())) {
        await spawnAsyncCaptured(exe, ["exec", "Eval", "--code", "UnityEditor.EditorApplication.Exit(0); return true;"], {
          cwd: handle.projectPath || handle.slotPath,
          env: { ...process.env, UNICLI_PROJECT: handle.projectPath || handle.slotPath, UNITY_POOL_BYPASS: "1" },
          deadlineMs: 6000,
        });
        const waitUntil = Date.now() + 8000;
        while (Date.now() < waitUntil && isPidAlive(handle.pid)) {
          await asyncSleep(200);
        }
      }
      if (isPidAlive(handle.pid)) {
        await killProcessTree(handle.pid);
        const waitKill = Date.now() + 5000;
        while (Date.now() < waitKill && isPidAlive(handle.pid)) {
          await asyncSleep(150);
        }
      }
    }
    const dead = !handle.pid || !isPidAlive(handle.pid);
    if (dead && handle.slotPath) {
      const lockfile = path.join(handle.projectPath || handle.slotPath, "Temp", "UnityLockfile");
      try {
        if (fs.existsSync(lockfile)) fs.rmSync(lockfile, { force: true });
      } catch {}
    }
    return { clean: dead, ...(dead ? {} : { error: `Unity PID ${handle.pid} still alive after force kill` }) };
  }
}
