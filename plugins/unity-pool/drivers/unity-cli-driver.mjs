/**
 * UnityCliDriver: drives the Unity Editor through Unity's official `unity` CLI (Unity 6+).
 * Docs: https://docs.unity.com/en-us/unity-cli  (install on Windows: `winget install Unity.CLI`).
 *
 * Headless one-shot operations need nothing inside the project:
 *   compile / refresh            -> `unity run <project> --log-file <log> --no-tail -- -nographics`
 *                                   (the CLI adds -batchmode -quit itself and rejects a forwarded -quit)
 *   test_editmode / test_playmode -> `unity test <project> --mode EditMode|PlayMode --output <xml>`
 *   custom                        -> `unity run <project> --command <name> -- <args>` (registered Editor command)
 *                                   or `unity run <project> -- -executeMethod <Method>`
 *
 * GUI mode attaches to an Editor the user already has open. Talking to a live Editor goes through the
 * Unity Pipeline package (com.unity.pipeline), which the project owner installs with `unity pipeline install`;
 * this driver never adds packages to a project on its own.
 *   compile            -> `unity recompile --project-path <project>`
 *   refresh / playmode -> `unity command --project-path <project> eval "<C#>"`
 *   custom             -> `unity command --project-path <project> <name> [args]`
 *
 * Every invocation passes `--format json`, so results are read from the CLI's
 * `{ success, command, data, errors, warnings }` envelope rather than from localized text.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { killProcessTree, normSlash, scanUnityProcessesAsync } from "../broker/process-scan.mjs";
import { parseNUnitXml } from "./batch-execute-driver.mjs";
import { UnityDriverBase } from "./driver-interface.mjs";

const CLI_ENV = Object.freeze({
  UNITY_NON_INTERACTIVE: "1",
  UNITY_NO_PAGER: "1",
  UNITY_NO_BANNER: "1",
  NO_COLOR: "1",
});

const GUI_EVAL_SNIPPETS = Object.freeze({
  refresh: "UnityEditor.AssetDatabase.Refresh(); return true;",
  playmode_enter: "UnityEditor.EditorApplication.EnterPlaymode(); return true;",
  playmode_exit: "UnityEditor.EditorApplication.ExitPlaymode(); return true;",
  console_clear:
    'System.Type.GetType("UnityEditor.LogEntries, UnityEditor").GetMethod("Clear").Invoke(null, null); return true;',
});

function isEditorBinary(candidate) {
  // Unity Editor installs also ship a Unity.exe; the CLI never lives in an `Editor` folder next to `Data`.
  const dir = path.dirname(candidate);
  return path.basename(dir).toLowerCase() === "editor" && fs.existsSync(path.join(dir, "Data"));
}

/**
 * True when a file or link exists. `winget install Unity.CLI` puts `unity.exe` in WindowsApps as an
 * app-execution alias: it runs fine, but stat() on it fails (EACCES), so fs.existsSync() says false.
 */
function pathPresent(p) {
  if (fs.existsSync(p)) return true;
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the official Unity CLI. Order: explicit path -> UNITY_CLI_EXE -> PATH -> the winget
 * app-execution alias -> the install script's UNITY_CLI_HOME/bin (default ~/.unity/bin).
 */
export function discoverUnityCliExe(configuredPath = null, env = process.env) {
  if (configuredPath && pathPresent(configuredPath)) return configuredPath;
  if (env.UNITY_CLI_EXE && pathPresent(env.UNITY_CLI_EXE)) return env.UNITY_CLI_EXE;
  const names = process.platform === "win32" ? ["unity.exe", "unity.cmd"] : ["unity"];
  for (const dir of String(env.PATH || env.Path || "").split(path.delimiter).filter(Boolean)) {
    for (const n of names) {
      const p = path.join(dir, n);
      if (pathPresent(p) && !isEditorBinary(p)) return p;
    }
  }
  const extra = [];
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    extra.push(path.join(localAppData, "Microsoft", "WindowsApps", "unity.exe"));
  }
  const cliHome = env.UNITY_CLI_HOME || path.join(os.homedir(), ".unity");
  extra.push(path.join(cliHome, "bin", process.platform === "win32" ? "unity.exe" : "unity"));
  return extra.find((p) => pathPresent(p)) || null;
}

/** Pull the JSON envelope out of CLI stdout, tolerating notice lines printed around it. */
export function parseCliEnvelope(stdout) {
  const text = String(stdout || "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(text.slice(start, end + 1));
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    return null;
  }
}

/** Compile result from an Editor log: unique `error CS` diagnostics plus Unity's own failure banner. */
export function parseCompileLog(logText, exitCode, parserId = "unity-cli-compile") {
  const text = String(logText || "");
  const uniq = (re) => new Set((text.match(re) || []).map((l) => l.trim())).size;
  const errorLines = uniq(/^.*error CS\d{4}:.*$/gim);
  const warnings = uniq(/^.*warning CS\d{4}:.*$/gim);
  const hasCompilerErrFlag = /Scripts have compiler errors/i.test(text);
  const errors = Math.max(errorLines, hasCompilerErrFlag ? 1 : 0);
  const assertionsPassed = exitCode === 0 && errors === 0;
  return {
    metrics: { errors, warnings },
    semantic: {
      parserId,
      parserVersion: "1.0",
      assertionsPassed,
      ...(!assertionsPassed ? { failureReasons: [`Compile failed (exitCode=${exitCode}, errors=${errors})`] } : {}),
    },
  };
}

/**
 * The CLI starts the Editor with `-accessToken <token>`, and Unity echoes its command line at the top
 * of the log. Strip the value before any log text leaves the machine-local log file (results, receipts).
 */
export function redactEditorSecrets(text) {
  return String(text || "").replace(/(-accessToken)(\s+)("[^"]*"|\S+)/gi, "$1$2[redacted]");
}

function cliErrorText(envelope) {
  const errs = Array.isArray(envelope?.errors) ? envelope.errors : [];
  return errs.map((e) => [e?.code, e?.message].filter(Boolean).join(": ")).join("; ");
}

function spawnCli(exe, argv, { cwd, deadlineMs = 0, signal = null }) {
  return new Promise((resolve) => {
    const start = Date.now();
    // A Node script path (used by the test suite's fake CLI) runs under the current Node binary.
    const isScript = /\.(?:mjs|cjs|js)$/i.test(exe);
    const child = spawn(isScript ? process.execPath : exe, isScript ? [exe, ...argv] : argv, {
      cwd,
      env: { ...process.env, ...CLI_ENV },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    let statusOverride = null;
    child.stdout?.on("data", (c) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c) => {
      if (stderr.length < 2 * 1024 * 1024) stderr += c.toString("utf8");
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
    const done = (exitCode, extraErr = "") => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        status: statusOverride || (exitCode === 0 ? "pass" : "fail"),
        stdout,
        stderr: extraErr ? `${stderr}\n${extraErr}`.trim() : stderr,
        durationMs: Math.max(1, Date.now() - start),
      });
    };
    child.on("error", (err) => done(1, err.message || String(err)));
    child.on("close", (code) => done(code ?? 1));
  });
}

function sha256File(p) {
  return `sha256:${crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")}`;
}

export class UnityCliDriver extends UnityDriverBase {
  constructor(options = {}) {
    super("unity-cli", "Unity Official CLI (unity) Driver");
    this.configuredCliExe = options.unityCliExe || null;
    this.configuredUnityExe = options.unityExe || null;
    this.logsDir = options.logsDir || null;
  }

  capabilities(_projectRoot) {
    return {
      headlessOneShot: true,
      persistentEditor: false,
      attach: true,
      guiInteraction: true,
      artifactCapture: true,
      requiresPlugin: false,
    };
  }

  cliExe() {
    const exe = discoverUnityCliExe(this.configuredCliExe);
    if (!exe) {
      const err = new Error("Unity CLI ('unity') not found. Install it with `winget install Unity.CLI` (Windows) or see https://docs.unity.com/en-us/unity-cli.");
      err.code = "DRIVER_UNAVAILABLE";
      throw err;
    }
    return exe;
  }

  editorPathArgs(handle) {
    const exe = this.configuredUnityExe || handle?.meta?.unityExe || null;
    return exe ? ["--editor-path", exe] : [];
  }

  async probe(slot, _osProc = null) {
    const exe = discoverUnityCliExe(this.configuredCliExe);
    const projectPath = slot ? slot.projectPath || slot.path : null;
    const projectOk = projectPath ? fs.existsSync(path.join(projectPath, "ProjectSettings", "ProjectVersion.txt")) : true;
    return { ready: Boolean(exe) && projectOk, details: { unityCliExe: exe, ...(projectPath ? { projectPath } : {}) } };
  }

  async discoverProcesses() {
    return scanUnityProcessesAsync();
  }

  /** Live Editors the CLI can reach for this project (needs com.unity.pipeline in that project). */
  async connectedEditors(projectPath, { deadlineMs = 30000, signal = null } = {}) {
    const res = await spawnCli(this.cliExe(), ["status", "--project-path", projectPath, "--format", "json"], {
      cwd: projectPath,
      deadlineMs,
      signal,
    });
    // Real shape: { success, data: { count, instances: [...], items: [...] } }; with no Editor it is
    // success:false + STATUS_NO_INSTANCES (exit 12), which simply means "nothing to attach to".
    const env = parseCliEnvelope(res.stdout);
    const data = env?.data;
    const list = Array.isArray(data)
      ? data
      : [data?.instances, data?.items, data?.editors].find((v) => Array.isArray(v) && v.length > 0) || [];
    return { ok: Boolean(env?.success), editors: list, envelope: env };
  }

  async open(slot, _snapshot, mode = "headless", policy = {}) {
    const projectPath = slot.projectPath || slot.path;
    const meta = {
      mainRepoRoot: policy.mainRepoRoot || slot.path,
      logsDir: policy.logsDir || this.logsDir || null,
      unityExe: policy.unityExe || null,
    };
    if (mode !== "gui") {
      return {
        slotId: slot.slotId,
        slotPath: slot.path,
        projectPath,
        pid: null,
        mode: "headless",
        driverId: this.id,
        endpoint: "unity-cli://batchmode",
        persistent: false,
        external: false,
        meta,
      };
    }

    const { editors } = await this.connectedEditors(projectPath, { signal: policy.signal || null });
    const editor = editors[0] || null;
    if (!editor) {
      const err = new Error(
        `No Unity Editor reachable through the Unity CLI for '${projectPath}'. GUI mode attaches to an Editor you already opened, ` +
          "and needs the Unity Pipeline package in that project (`unity pipeline install`). Use mode='headless' to compile or test without it."
      );
      err.code = "POLICY_BLOCKED";
      throw err;
    }
    return {
      slotId: slot.slotId,
      slotPath: slot.path,
      projectPath,
      pid: Number(editor.pid ?? editor.processId) || null,
      mode: "gui",
      driverId: this.id,
      endpoint: editor.port ? `unity-cli://port/${editor.port}` : "unity-cli://attached",
      persistent: true,
      external: true,
      meta: { ...meta, port: editor.port ?? null },
    };
  }

  buildHeadlessArgv(projectPath, operation, params, { logPath, resultsXmlPath, timeoutSec, editorArgs }) {
    const common = ["--format", "json", ...editorArgs, ...(timeoutSec > 0 ? ["--timeout", String(timeoutSec)] : [])];
    switch (operation) {
      case "compile":
      case "refresh":
        return ["run", projectPath, ...common, "--log-file", logPath, "--no-tail", "--", "-nographics"];
      case "test_editmode":
      case "test_playmode": {
        const filter = params.filter || params.testNames || params.groupNames;
        return [
          "test",
          projectPath,
          "--mode",
          operation === "test_editmode" ? "EditMode" : "PlayMode",
          "--output",
          resultsXmlPath,
          ...(filter ? ["--filter", String(filter)] : []),
          ...common,
          "--",
          ...(operation === "test_editmode" ? ["-nographics"] : []),
          "-logFile",
          logPath,
        ];
      }
      case "custom": {
        if (params.command) {
          const args = Array.isArray(params._rawArgs) ? params._rawArgs.map(String) : [];
          return ["run", projectPath, ...common, "--command", String(params.command), "--log-file", logPath, "--no-tail", "--", ...args];
        }
        const method = params.executeMethod || params._rawCommand;
        if (!method) throw new Error("unity-cli custom operation needs params.command (registered Editor command) or params.executeMethod.");
        return ["run", projectPath, ...common, "--log-file", logPath, "--no-tail", "--", "-nographics", "-executeMethod", String(method)];
      }
      case "build_player_compile": {
        const err = new Error(`unity-cli has no built-in player build step. Build players with operation 'custom' and params.executeMethod set to a static Editor method that calls BuildPipeline.BuildPlayer and throws when BuildReport.summary.result is not Succeeded (an exception makes the batch Editor exit non-zero).`);
        err.code = "POLICY_BLOCKED";
        throw err;
      }
      default: {
        const err = new Error(
          `unity-cli headless mode does not support '${operation}'. Play Mode and console operations need mode='gui' with an open Editor.`
        );
        err.code = "POLICY_BLOCKED";
        throw err;
      }
    }
  }

  buildGuiArgv(projectPath, operation, params, { timeoutSec }) {
    const target = ["--project-path", projectPath, "--format", "json"];
    const t = timeoutSec > 0 ? ["--timeout", String(timeoutSec)] : [];
    if (operation === "compile") return ["recompile", ...target, ...t];
    if (GUI_EVAL_SNIPPETS[operation]) return ["command", ...target, ...t, "eval", GUI_EVAL_SNIPPETS[operation]];
    if (operation === "custom") {
      const name = params.command || params._rawCommand;
      if (!name) throw new Error("unity-cli custom operation needs params.command.");
      const args = Array.isArray(params._rawArgs) ? params._rawArgs.map(String) : [];
      return ["command", ...target, ...t, String(name), ...args];
    }
    const err = new Error(
      `unity-cli GUI mode does not support '${operation}' yet. Run tests with mode='headless' (unity test) instead.`
    );
    err.code = "POLICY_BLOCKED";
    throw err;
  }

  async run(handle, operation, params = {}, execOpts = {}) {
    const exe = this.cliExe();
    const projectPath = handle.projectPath || handle.slotPath;
    const logsDir = handle.meta?.logsDir || this.logsDir || path.join(os.tmpdir(), "unity-pool-logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const stamp = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    // `unity-<slot>-...log` under the pool state dir marks the Editor process as pool-managed for the reaper.
    const logPath = path.join(logsDir, `unity-${String(handle.slotId).replace(/[^a-zA-Z0-9_-]/g, "_")}-${operation}-${stamp}.log`);
    const resultsXmlPath = path.join(logsDir, `nunit-${handle.slotId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${operation}-${stamp}.xml`);
    // Give the CLI its own timeout a little inside ours so it can stop Unity cleanly first.
    const timeoutSec = execOpts.deadlineMs > 0 ? Math.max(30, Math.floor(execOpts.deadlineMs / 1000) - 15) : 0;
    const argv =
      handle.mode === "gui"
        ? this.buildGuiArgv(projectPath, operation, params, { timeoutSec })
        : this.buildHeadlessArgv(projectPath, operation, params, {
            logPath,
            resultsXmlPath,
            timeoutSec,
            editorArgs: this.editorPathArgs(handle),
          });

    const res = await spawnCli(exe, argv, { cwd: projectPath, deadlineMs: execOpts.deadlineMs || 0, signal: execOpts.signal || null });
    const envelope = parseCliEnvelope(res.stdout);
    const cliOk = res.exitCode === 0 && envelope?.success !== false;
    let exitCode = cliOk ? 0 : res.exitCode || 1;

    const artifactRefs = [];
    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    if (fs.existsSync(logPath)) artifactRefs.push({ kind: "unity-log", path: normSlash(logPath), sha256: sha256File(logPath) });

    let metrics;
    let semantic;
    if (operation === "test_editmode" || operation === "test_playmode") {
      const platform = operation === "test_editmode" ? "EditMode" : "PlayMode";
      const xmlPath = envelope?.data?.reports?.nunit || envelope?.data?.output || resultsXmlPath;
      const xmlText = xmlPath && fs.existsSync(xmlPath) ? fs.readFileSync(xmlPath, "utf8") : "";
      if (xmlText) artifactRefs.push({ kind: "nunit-xml", path: normSlash(xmlPath), sha256: sha256File(xmlPath) });
      const parsed = parseNUnitXml(xmlText, platform);
      metrics = parsed.metrics;
      semantic = { ...parsed.semantic, parserId: "unity-cli-test" };
      if (metrics.failed > 0) exitCode = exitCode || 1;
      if (!xmlText && exitCode === 0) exitCode = 1;
    } else if (operation === "compile" && handle.mode === "gui") {
      // Unity CLI 1.1.0: data = { status, compiling, failed, errors: [], warnings: [], summary: { errors, warnings } }
      const data = envelope?.data || {};
      const errors = Number(data.summary?.errors ?? data.errorCount ?? data.errors?.length ?? (cliOk ? 0 : 1));
      const warnings = Number(data.summary?.warnings ?? data.warningCount ?? data.warnings?.length ?? 0);
      const ok = cliOk && errors === 0 && data.failed !== true && data.compilationFailed !== true;
      metrics = { errors, warnings };
      semantic = {
        parserId: "unity-cli-recompile",
        parserVersion: "1.0",
        assertionsPassed: ok,
        ...(!ok ? { failureReasons: [cliErrorText(envelope) || `Recompile failed (exitCode=${res.exitCode})`] } : {}),
      };
      if (!ok) exitCode = exitCode || 1;
    } else if ((operation === "compile" || operation === "refresh") && handle.mode !== "gui") {
      const parsed = parseCompileLog(logText, exitCode);
      metrics = parsed.metrics;
      semantic = parsed.semantic;
      if (metrics.errors > 0) exitCode = exitCode || 1;
    } else if (operation === "playmode_enter" || operation === "playmode_exit") {
      semantic = {
        parserId: "unity-cli-playmode",
        parserVersion: "1.0",
        assertionsPassed: cliOk,
        ...(!cliOk ? { failureReasons: [cliErrorText(envelope) || `${operation} failed (exitCode=${res.exitCode})`] } : {}),
      };
    }

    const status =
      res.status === "aborted" || res.status === "timeout" ? res.status : exitCode === 0 ? "pass" : "fail";
    const cliErr = cliErrorText(envelope);
    return {
      exitCode,
      status,
      executable: path.basename(exe),
      argv,
      command: `unity ${argv.join(" ")}`,
      stdout: redactEditorSecrets(logText || res.stdout).slice(-4000),
      stderr: redactEditorSecrets([res.stderr, cliErr].filter(Boolean).join("\n")).slice(-4000),
      durationMs: res.durationMs,
      ...(envelope ? { cliResult: { success: envelope.success, data: envelope.data ?? null, errors: envelope.errors || [] } } : {}),
      ...(metrics ? { metrics } : {}),
      ...(semantic ? { semantic } : {}),
      ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
      fullLogPath: fs.existsSync(logPath) ? normSlash(logPath) : null,
    };
  }

  async close(_handle, _disposition = "release") {
    // Headless runs exit on their own; GUI mode only ever attaches to an Editor the user opened.
    return { clean: true };
  }
}
