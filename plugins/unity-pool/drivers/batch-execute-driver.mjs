/**
 * BatchExecuteMethodDriver: Zero-plugin fallback UnityDriver for ANY Unity project.
 *
 * Implements the locked 6-method async UnityDriver contract:
 *  - Requires ZERO UPM packages (no UniCLI, no Unity MCP plugin).
 *  - Uses async `child_process.spawn` + `AbortSignal` (never freezes MCP stdio event loop!).
 *  - Flattens NUnit XML and Unity compiler-log results directly into flat `metrics` and `semantic`
 *    so `receipt-store.mjs` maps them losslessly into `AttestationReceipt v1.0.0`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { discoverUnityExe, killProcessTree, scanUnityProcessesAsync } from "../broker/process-scan.mjs";
import { UnityDriverBase } from "./driver-interface.mjs";

export function parseNUnitXml(xmlText, platform = "EditMode") {
  const m = String(xmlText || "").match(/<test-run\b([^>]*)>/i);
  if (!m) {
    return {
      metrics: { executed: 0, passed: 0, failed: 0, skipped: 0 },
      semantic: {
        parserId: "nunit-xml",
        parserVersion: "1.0",
        assertionsPassed: false,
        actualTarget: platform,
        failureReasons: ["Missing <test-run> root element in NUnit XML"],
      },
    };
  }
  const attrs = m[1];
  const getInt = (name) => {
    const hit = attrs.match(new RegExp(`\\b${name}="(\\d+)"`, "i"));
    return hit ? Number(hit[1]) : 0;
  };
  const passed = getInt("passed");
  const failed = getInt("failed");
  const skipped = getInt("skipped");
  // Exclude skipped tests so all-skipped NUnit runs report executed=0 and fail minTestsExecuted>=1!
  const executed = passed + failed;
  const assertionsPassed = failed === 0 && executed >= 1;
  const failureReasons = [];
  if (failed > 0) failureReasons.push(`${failed} NUnit test(s) failed`);
  if (executed === 0) failureReasons.push("Zero NUnit tests executed");

  return {
    metrics: { executed, passed, failed, skipped },
    semantic: {
      parserId: "nunit-xml",
      parserVersion: "1.0",
      assertionsPassed,
      actualTarget: platform,
      ...(failureReasons.length > 0 ? { failureReasons } : {}),
    },
  };
}

export function parseBatchCompileLog(logText, exitCode) {
  const errMatches = String(logText || "").match(/error CS\d{4}:/gi) || [];
  const warnMatches = String(logText || "").match(/warning CS\d{4}:/gi) || [];
  const hasCompilerErrFlag = /Scripts have compiler errors/i.test(String(logText || ""));
  const errors = Math.max(errMatches.length, hasCompilerErrFlag ? 1 : 0);
  const warnings = warnMatches.length;
  const assertionsPassed = exitCode === 0 && errors === 0;
  return {
    metrics: { errors, warnings },
    semantic: {
      parserId: "unity-batch-log",
      parserVersion: "1.0",
      assertionsPassed,
      ...(!assertionsPassed ? { failureReasons: [`Batch compile failed (exitCode=${exitCode}, errors=${errors})`] } : {}),
    },
  };
}

function mapFilterParams(params = {}) {
  const out = [];
  if (params.groupNames) out.push("-testFilter", String(params.groupNames));
  if (params.testNames) out.push("-testFilter", String(params.testNames));
  if (params.filter) out.push("-testFilter", String(params.filter));
  return out;
}

export class BatchExecuteMethodDriver extends UnityDriverBase {
  constructor(options = {}) {
    super("batch-execute", "Unity CLI Batchmode (-executeMethod / -runTests) Zero-Plugin Driver");
    this.configuredUnityExe = options.unityExe || null;
    this.compileMethod = options.compileMethod || null;
    this.logsDir = options.logsDir || null;
  }

  capabilities(_projectRoot) {
    return {
      headlessOneShot: true,
      persistentEditor: false,
      attach: false,
      guiInteraction: false,
      artifactCapture: true,
      requiresPlugin: false,
    };
  }

  buildBatchArgv(slotPath, operation, params = {}, { logPath, resultsXmlPath }) {
    const base = ["-batchmode", "-projectPath", slotPath, "-logFile", logPath];
    switch (operation) {
      case "compile":
      case "refresh":
        return this.compileMethod
          ? [...base, "-nographics", "-quit", "-executeMethod", this.compileMethod]
          : [...base, "-nographics", "-quit"];
      case "test_editmode":
        return [...base, "-nographics", "-runTests", "-testPlatform", "EditMode", "-testResults", resultsXmlPath, ...mapFilterParams(params)];
      case "test_playmode":
        return [...base, "-runTests", "-testPlatform", "PlayMode", "-testResults", resultsXmlPath, ...mapFilterParams(params)];
      case "custom": {
        const method = params.executeMethod || params._rawCommand;
        if (!method) throw new Error("BatchExecuteMethodDriver custom operation requires executeMethod.");
        return [...base, "-nographics", "-quit", "-executeMethod", String(method)];
      }
      case "build_player_compile":
        throw new Error(`BatchExecuteMethodDriver has no built-in player build step. Build players with operation 'custom' and params.executeMethod set to a static Editor method that calls BuildPipeline.BuildPlayer and throws when BuildReport.summary.result is not Succeeded (an exception makes the batch Editor exit non-zero).`);
      default:
        throw new Error(
          `BatchExecuteMethodDriver does not support interactive operation '${operation}'. Use a persistent driver (e.g. unicli).`
        );
    }
  }

  async probe(slot, _osProc = null) {
    try {
      const exe = discoverUnityExe(slot?.projectPath || slot?.path || process.cwd(), this.configuredUnityExe);
      return { ready: Boolean(exe && fs.existsSync(exe)), details: { unityExe: exe, zeroPlugin: true } };
    } catch (err) {
      return { ready: false, details: { error: err.message } };
    }
  }

  async discoverProcesses() {
    return scanUnityProcessesAsync();
  }

  async open(slot, _snapshot, mode = "headless", policy = {}) {
    if (mode === "gui") {
      const err = new Error("BatchExecuteMethodDriver only supports headless one-shot execution (mode='headless').");
      err.code = "POLICY_BLOCKED";
      throw err;
    }
    return {
      slotId: slot.slotId,
      slotPath: slot.path,
      projectPath: slot.projectPath || slot.path,
      pid: null,
      mode: "headless",
      driverId: this.id,
      endpoint: "batchmode://ephemeral",
      persistent: false,
      external: false,
      meta: {
        mainRepoRoot: policy.mainRepoRoot || slot.path,
        mainProjectPath: policy.mainProjectPath || slot.projectPath || slot.path,
        logsDir: policy.logsDir || this.logsDir || null, unityExe: policy.unityExe || null },
    };
  }

  async run(handle, operation, params = {}, execOpts = {}) {
    const projectPath = handle.projectPath || handle.slotPath;
    const unityExe = discoverUnityExe(handle.meta?.mainProjectPath || projectPath, this.configuredUnityExe || handle.meta?.unityExe);
    const logsDir = handle.meta?.logsDir || this.logsDir || path.join(os.tmpdir(), "unity-batch-logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const stamp = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const logPath = path.join(logsDir, `b-${handle.slotId}-${operation}-${stamp}.log`);
    const resultsXmlPath = path.join(logsDir, `n-${handle.slotId}-${operation}-${stamp}.xml`);
    const argv = this.buildBatchArgv(projectPath, operation, params, { logPath, resultsXmlPath });

    const start = Date.now();
    const spawnRes = await new Promise((resolve) => {
      const child = spawn(unityExe, argv, { cwd: projectPath, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stderr = "";
      let finished = false;
      let statusOverride = null;

      child.stderr?.on("data", (c) => {
        if (stderr.length < 2 * 1024 * 1024) stderr += c.toString("utf8");
      });

      const terminate = (kind) => {
        if (finished) return;
        statusOverride = kind;
        if (child.pid) void killProcessTree(child.pid);
      };

      const timer = execOpts.deadlineMs > 0 ? setTimeout(() => terminate("timeout"), execOpts.deadlineMs) : null;
      const onAbort = () => terminate("aborted");
      if (execOpts.signal) {
        if (execOpts.signal.aborted) onAbort();
        else execOpts.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.on("error", (err) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (execOpts.signal) execOpts.signal.removeEventListener("abort", onAbort);
        resolve({ exitCode: 1, status: statusOverride || "error", stderr: `${stderr}\n${err.message}`.trim() });
      });

      child.on("close", (code) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (execOpts.signal) execOpts.signal.removeEventListener("abort", onAbort);
        const exitCode = code ?? 1;
        resolve({ exitCode, status: statusOverride || (exitCode === 0 ? "pass" : "fail"), stderr });
      });
    });

    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    const artifactRefs = [];
    if (fs.existsSync(logPath)) {
      artifactRefs.push({
        kind: "unity-log",
        path: logPath.replace(/\\/g, "/"),
        sha256: `sha256:${crypto.createHash("sha256").update(fs.readFileSync(logPath)).digest("hex")}`,
      });
    }

    let metrics;
    let semantic;
    let finalExitCode = spawnRes.exitCode;

    if (operation === "test_editmode" || operation === "test_playmode") {
      const platform = operation === "test_editmode" ? "EditMode" : "PlayMode";
      const xmlText = fs.existsSync(resultsXmlPath) ? fs.readFileSync(resultsXmlPath, "utf8") : "";
      if (fs.existsSync(resultsXmlPath)) {
        artifactRefs.push({
          kind: "nunit-xml",
          path: resultsXmlPath.replace(/\\/g, "/"),
          sha256: `sha256:${crypto.createHash("sha256").update(fs.readFileSync(resultsXmlPath)).digest("hex")}`,
        });
      }
      const parsed = parseNUnitXml(xmlText, platform);
      metrics = parsed.metrics;
      semantic = parsed.semantic;
      if (metrics.failed > 0) finalExitCode = 1;
    } else if (operation === "compile" || operation === "refresh") {
      const parsed = parseBatchCompileLog(logText, finalExitCode);
      metrics = parsed.metrics;
      semantic = parsed.semantic;
      if (metrics.errors > 0) finalExitCode = 1;
    }

    const finalStatus =
      spawnRes.status === "aborted" || spawnRes.status === "timeout" || spawnRes.status === "error"
        ? spawnRes.status
        : finalExitCode === 0
          ? "pass"
          : "fail";

    return {
      exitCode: finalExitCode,
      status: finalStatus,
      executable: path.basename(unityExe),
      argv,
      command: `${path.basename(unityExe)} ${argv.join(" ")}`,
      stdout: logText.slice(-4000),
      stderr: spawnRes.stderr,
      durationMs: Math.max(1, Date.now() - start),
      ...(metrics ? { metrics } : {}),
      ...(semantic ? { semantic } : {}),
      ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
      fullLogPath: logPath.replace(/\\/g, "/"),
    };
  }

  async close(_handle, _disposition = "release") {
    return { clean: true };
  }
}
