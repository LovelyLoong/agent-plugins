/**
 * Runnable MockUnityDriver (Zero-Unity CI / Test Harness).
 *
 * Implements the locked 6-method UnityDriver contract:
 *   capabilities, probe, discoverProcesses, open, run (with AbortSignal & slow-step support), close.
 * Stores simulated processes strictly inside the isolated pool stateDir (never touches real OS Unity.exe).
 */
import fs from "node:fs";
import path from "node:path";
import { asyncSleep, isPidAlive, withStateLock, writeJsonAtomic } from "../broker/fs-lock.mjs";
import { makeProcessScanError, normKey, normSlash } from "../broker/process-scan.mjs";
import { UnityDriverBase } from "./driver-interface.mjs";

export class MockUnityDriver extends UnityDriverBase {
  constructor(options = {}) {
    super("mock", "Mock Unity Driver (Zero-Unity Test Harness)");
    this.stateBaseDir = options.stateBaseDir || null;
    this.failActions = new Set(options.failActions || []);
    this.simulatedDelayMs = Number(options.simulatedDelayMs ?? 10);
    this.openDelayMs = Math.max(0, Number(options.openDelayMs ?? 0));
    this.failProcessScan = Boolean(options.failProcessScan || process.env.MOCK_FAIL_PROCESS_SCAN === "1");
    this.failPlayModeExit = Boolean(options.failPlayModeExit);
  }

  capabilities(_projectRoot) {
    return {
      headlessOneShot: false,
      persistentEditor: true,
      attach: true,
      guiInteraction: true,
      artifactCapture: true,
      requiresPlugin: false,
    };
  }

  _procFile(baseDir) {
    const dir = baseDir || this.stateBaseDir || process.env.UNITY_POOL_STATE_DIR;
    if (!dir) throw new Error("MockUnityDriver requires stateBaseDir or UNITY_POOL_STATE_DIR.");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "_mock_procs.json");
  }

  _procLockDir(baseDir = null) {
    const dir = baseDir || this.stateBaseDir || process.env.UNITY_POOL_STATE_DIR;
    if (!dir) throw new Error("MockUnityDriver requires stateBaseDir or UNITY_POOL_STATE_DIR.");
    const lockBase = path.join(dir, "_mp");
    fs.mkdirSync(lockBase, { recursive: true });
    return lockBase;
  }

  _withProcLock(baseDir, fn) {
    return withStateLock(this._procLockDir(baseDir), fn);
  }

  _loadProcs(baseDir = null) {
    const f = this._procFile(baseDir);
    if (!fs.existsSync(f)) return [];
    try {
      return JSON.parse(fs.readFileSync(f, "utf8"));
    } catch {
      return [];
    }
  }

  _saveProcs(procs, baseDir = null) {
    writeJsonAtomic(this._procFile(baseDir), procs);
  }

  /** Test helper: inject a simulated external human GUI Editor on a slot (e.g. main). */
  seedExternalProcess({ slotPath, mode = "gui", pid = 420001, stateBaseDir = null }) {
    this._withProcLock(stateBaseDir, () => {
      const procs = this._loadProcs(stateBaseDir);
      const key = normKey(slotPath);
      const filtered = procs.filter((p) => p.projectKey !== key);
      filtered.push({
        pid,
        projectPath: normSlash(slotPath),
        projectKey: key,
        mode,
        endpoint: `mock-pipe://${key.slice(-8)}`,
        ready: true,
        external: true,
        alive: true,
      });
      this._saveProcs(filtered, stateBaseDir);
    });
  }

  async probe(slot, osProc = null) {
    if (!slot) return { ready: true, details: { driver: "mock", available: true } };
    if (osProc && osProc.projectKey === slot.key) {
      return { ready: Boolean(osProc.ready), details: { endpoint: osProc.endpoint, external: Boolean(osProc.external) } };
    }
    const procs = this._loadProcs();
    const found = procs.find((p) => p.projectKey === slot.key && p.alive !== false && (p.external || !p.pid || isPidAlive(p.pid)));
    return { ready: Boolean(found && found.ready), details: { endpoint: found?.endpoint || null } };
  }

  async discoverProcesses() {
    if (this.failProcessScan) {
      throw makeProcessScanError("Injected mock process scan outage");
    }
    return this._loadProcs().filter((p) => p.alive !== false && (p.external || !p.pid || isPidAlive(p.pid)));
  }

  async open(slot, _snapshot, mode = "headless", policy = {}) {
    if (this.openDelayMs > 0) {
      await asyncSleep(this.openDelayMs, policy.signal || null);
    }
    const procs = this._loadProcs().filter((p) => p.alive !== false && (p.external || !p.pid || isPidAlive(p.pid)));
    const existing = procs.find((p) => p.projectKey === slot.key);
    if (existing) {
      if (mode === "gui" && existing.mode !== "gui") {
        if (existing.external) {
          throw new Error(`Slot '${slot.slotId}' has an external headless Unity (PID ${existing.pid}); refusing to kill.`);
        }
        await this.close({ slotId: slot.slotId, slotPath: slot.path, pid: existing.pid }, "stop");
      } else {
        return {
          slotId: slot.slotId,
          slotPath: slot.path,
          pid: existing.pid,
          mode: existing.mode,
          driverId: this.id,
          endpoint: existing.endpoint,
          persistent: true,
          external: Boolean(existing.external),
          meta: { attached: true },
        };
      }
    }

    if (slot.kind === "main" && policy.mainPolicy === "attach-only") {
      const err = new Error(
        `Main slot '${slot.path}' has no running Unity Editor and mainPolicy='attach-only' forbids cold launch.`
      );
      err.code = "POLICY_BLOCKED";
      throw err;
    }

    const fakePid = process.pid;
    const endpoint = `mock-pipe://${slot.slotId}-${slot.key.slice(-6)}`;
    this._withProcLock(null, () => {
      const next = this._loadProcs().filter(
        (p) => p.projectKey !== slot.key && p.alive !== false && (p.external || !p.pid || isPidAlive(p.pid))
      );
      next.push({
        pid: fakePid,
        projectPath: slot.projectPath || slot.path,
        projectKey: slot.key,
        mode,
        endpoint,
        ready: true,
        external: false,
        alive: true,
      });
      this._saveProcs(next);
    });

    return {
      slotId: slot.slotId,
      slotPath: slot.path,
      pid: fakePid,
      mode,
      driverId: this.id,
      endpoint,
      persistent: true,
      external: false,
      meta: { attached: false },
    };
  }

  async run(handle, operation, params = {}, execOpts = {}) {
    const start = Date.now();
    const args = Array.isArray(params._rawArgs) ? params._rawArgs : [];
    const delayMs = Number(params.delayMs ?? this.simulatedDelayMs);
    const signal = execOpts.signal || null;

    if (delayMs > 0) {
      try {
        await asyncSleep(delayMs, signal);
      } catch {
        return {
          exitCode: 130,
          status: "aborted",
          executable: "mock-unity",
          argv: [operation, ...args],
          command: `mock-unity ${operation} ${args.join(" ")}`.trim(),
          stdout: "",
          stderr: "[MockUnityDriver] Operation aborted via signal.",
          durationMs: Math.max(1, Date.now() - start),
          semantic: { parserId: "mock", parserVersion: "1.0", assertionsPassed: false, failureReasons: ["Aborted"] },
        };
      }
    }

    const simulateFail =
      this.failActions.has(operation) ||
      args.includes("--simulate-fail") ||
      Boolean(params.simulateFail) ||
      (operation === "compile" && fs.existsSync(path.join(handle.slotPath, ".mock-fail-compile"))) ||
      (operation === "playmode_exit" && this.failPlayModeExit);
    const simulateZeroTests = args.includes("--simulate-zero-tests") || Boolean(params.simulateZeroTests);
    const exitCode = simulateFail ? 1 : 0;

    const argv = [operation, ...args];
    const command = `mock-unity ${argv.join(" ")}`.trim();

    let metrics;
    let semantic;
    if (operation === "compile") {
      metrics = { errors: exitCode === 0 ? 0 : 1, warnings: 0 };
      semantic = {
        parserId: "unity-compile",
        parserVersion: "1.0",
        assertionsPassed: exitCode === 0,
        ...(exitCode !== 0 ? { failureReasons: ["Simulated compiler error"] } : {}),
      };
    } else if (operation === "build_player_compile") {
      const target = String(params.target || "StandaloneWindows64");
      const assembliesCompiled = exitCode === 0 ? 20 : 0;
      metrics = { errors: exitCode === 0 ? 0 : 1, warnings: 0, assembliesCompiled };
      semantic = {
        parserId: "unity-build-player",
        parserVersion: "1.0",
        assertionsPassed: exitCode === 0 && assembliesCompiled > 0,
        actualTarget: target,
        ...(exitCode !== 0 ? { failureReasons: ["Simulated player build failure"] } : {}),
      };
    } else if (operation === "test_editmode" || operation === "test_playmode") {
      const executed = simulateZeroTests ? 0 : 5;
      const passed = exitCode === 0 ? executed : Math.max(0, executed - 1);
      const failed = exitCode === 0 ? 0 : Math.min(1, executed);
      const assertionsPassed = exitCode === 0 && failed === 0 && executed >= 1;
      metrics = { executed, passed, failed, skipped: 0 };
      semantic = {
        parserId: "nunit",
        parserVersion: "1.0",
        assertionsPassed,
        actualTarget: operation === "test_editmode" ? "EditMode" : "PlayMode",
        ...(!assertionsPassed
          ? { failureReasons: [executed === 0 ? "Zero tests executed" : "Simulated test failure"] }
          : {}),
      };
    } else if (operation === "playmode_enter" || operation === "playmode_exit") {
      semantic = {
        parserId: "unity-playmode",
        parserVersion: "1.0",
        assertionsPassed: exitCode === 0,
        ...(exitCode !== 0 ? { failureReasons: [`Simulated ${operation} error`] } : {}),
      };
    }

    const stdout =
      exitCode === 0
        ? JSON.stringify({ ok: true, driver: "mock", operation, slot: handle.slotId, metrics: metrics || {} })
        : "";
    const stderr = exitCode === 0 ? "" : `[MockUnityDriver] Simulated failure for '${operation}' on '${handle.slotId}'`;

    return {
      exitCode,
      status: exitCode === 0 ? "pass" : "fail",
      executable: "mock-unity",
      argv,
      command,
      stdout,
      stderr,
      durationMs: Math.max(1, Date.now() - start),
      ...(metrics ? { metrics } : {}),
      ...(semantic ? { semantic } : {}),
      extensions: { mockEndpoint: handle.endpoint || null },
    };
  }

  async close(handle, disposition = "release") {
    if (disposition === "release") {
      return { clean: true };
    }
    this._withProcLock(null, () => {
      const procs = this._loadProcs();
      const key = normKey(handle.projectPath || handle.slotPath);
      const next = procs.filter((p) => p.projectKey !== key);
      this._saveProcs(next);
    });
    return { clean: true };
  }
}
