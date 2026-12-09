/**
 * Fail-closed OS Unity process discovery, path normalization, Git root resolution, & Unity.exe discovery.
 *
 * CRITICAL INVARIANT: `scanUnityProcesses()` MUST NEVER swallow CIM/ps errors and return `[]`.
 * On scan failure it throws an Error with `code = "PROCESS_SCAN_UNAVAILABLE"` so the broker fails closed.
 */
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";

const TRANSIENT_GIT_ERRNO_CODES = new Set(["EAGAIN", "EMFILE", "ENFILE", "EBUSY"]);
const WIN32_DLL_INIT_FAILED_U32 = 0xc0000142;

function sleepSyncMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.floor(ms)));
}

function isTransientGitSpawnFailure(err, platform = process.platform) {
  if (!err || typeof err !== "object") return false;
  if (typeof err.code === "string" && TRANSIENT_GIT_ERRNO_CODES.has(err.code)) return true;
  if (Number.isInteger(err.status) && err.status !== 0) {
    const u32 = err.status >>> 0;
    if (u32 === WIN32_DLL_INIT_FAILED_U32) return true;
    if (platform === "win32" && u32 >= 0xc0000000) {
      const stderrText = Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : String(err.stderr || "").trim();
      const stdoutText = Buffer.isBuffer(err.stdout)
        ? err.stdout.toString("utf8").trim()
        : String(err.stdout || "").trim();
      if (!stderrText && !stdoutText) return true;
    }
  }
  return false;
}

export function execGitSync(args, options = {}) {
  const effectiveOpts = {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...options,
  };
  const backoffs = [25, 75, 150];
  for (let attempt = 0; ; attempt++) {
    try {
      return execFileSync("git", args, effectiveOpts);
    } catch (err) {
      if (attempt < backoffs.length && isTransientGitSpawnFailure(err)) {
        sleepSyncMs(backoffs[attempt]);
        continue;
      }
      throw err;
    }
  }
}

export function normSlash(p) {
  return path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
}

export function normKey(p) {
  const s = normSlash(p);
  return process.platform === "win32" ? s.toLowerCase() : s;
}

export function resolveGitRoots(startDir = process.cwd()) {
  try {
    const topRaw = execGitSync(["--no-optional-locks", "-C", startDir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim();
    const commonRaw = execGitSync(
      ["--no-optional-locks", "-C", startDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8" }
    ).trim();
    const cwdRoot = normSlash(topRaw);
    const commonGitDir = normSlash(commonRaw);
    const mainRepoRoot = commonGitDir.toLowerCase().endsWith("/.git")
      ? normSlash(path.dirname(commonGitDir))
      : cwdRoot;
    const isUnityProject =
      fs.existsSync(path.join(mainRepoRoot, "ProjectSettings", "ProjectVersion.txt")) &&
      fs.existsSync(path.join(mainRepoRoot, "Assets"));
    return { isGitRepo: true, isUnityProject, cwdRoot, mainRepoRoot, commonGitDir };
  } catch {
    return {
      isGitRepo: false,
      isUnityProject: false,
      cwdRoot: normSlash(startDir),
      mainRepoRoot: null,
      commonGitDir: null,
    };
  }
}

export function readProjectUnityVersion(projectRoot) {
  const verFile = path.join(projectRoot, "ProjectSettings", "ProjectVersion.txt");
  if (!fs.existsSync(verFile)) return null;
  try {
    const txt = fs.readFileSync(verFile, "utf8");
    const m = txt.match(/m_EditorVersion:\s*([^\r\n]+)/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

export function discoverUnityExe(projectRoot, configuredPath = null) {
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  if (process.env.UNITY_EXE && fs.existsSync(process.env.UNITY_EXE)) return process.env.UNITY_EXE;
  const ver = readProjectUnityVersion(projectRoot);
  if (!ver) {
    throw new Error(
      `Cannot determine Unity version from ${path.join(projectRoot, "ProjectSettings", "ProjectVersion.txt")}. Configure unityExe or UNITY_EXE.`
    );
  }
  if (process.platform === "win32") {
    const roots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      "C:\\Program Files",
      "D:\\Program Files",
      "E:\\Program Files",
    ].filter(Boolean);
    for (const r of roots) {
      const candidate = path.join(r, "Unity", "Hub", "Editor", ver, "Editor", "Unity.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
  } else if (process.platform === "darwin") {
    const candidate = `/Applications/Unity/Hub/Editor/${ver}/Unity.app/Contents/MacOS/Unity`;
    if (fs.existsSync(candidate)) return candidate;
  } else {
    const candidate = path.join(process.env.HOME || "", "Unity", "Hub", "Editor", ver, "Editor", "Unity");
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Cannot locate Unity Editor binary for version '${ver}'. Set unityExe in config or UNITY_EXE env.`);
}

export function extractProjectPathFromCmd(cmdLine) {
  if (!cmdLine) return null;
  const m = String(cmdLine).match(/-projectPath\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  const raw = m ? m[1] || m[2] || m[3] : null;
  return raw ? normSlash(raw) : null;
}

export function extractLogFileFromCmd(cmdLine) {
  if (!cmdLine) return null;
  const m = String(cmdLine).match(/-logFile\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  const raw = m ? m[1] || m[2] || m[3] : null;
  return raw ? normSlash(raw) : null;
}

/**
 * Returns true iff a Unity command line carries a `-logFile` placed inside
 * `<stateBaseDir>/<repoDir>/logs/unity-*.log` (i.e. spawned by the pool, not by a human).
 */
export function isPoolManagedCommandLine(cmdLine, stateBaseDir) {
  if (!cmdLine || !stateBaseDir) return false;
  const logFile = extractLogFileFromCmd(cmdLine);
  if (!logFile) return false;
  const baseKey = normKey(stateBaseDir);
  const logKey = normKey(logFile);
  const prefix = `${baseKey}/`;
  if (!logKey.startsWith(prefix)) return false;
  const rel = logKey.slice(prefix.length);
  return /^[^/]+\/logs\/unity-[^/]+\.log$/i.test(rel);
}

function parseWmiDateMs(raw) {
  if (!raw) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  const msMatch = s.match(/^\/Date\((\d+)\)\/$/);
  if (msMatch) return Number(msMatch[1]);
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

export function makeProcessScanError(detail) {
  const err = new Error(`OS Unity process scan failed (fail-closed): ${detail}`);
  err.code = "PROCESS_SCAN_UNAVAILABLE";
  return err;
}

/**
 * Async fail-closed OS Unity Editor process scanner.
 * Rejects with `code = "PROCESS_SCAN_UNAVAILABLE"` if OS process inspection fails.
 */
export function scanUnityProcessesAsync() {
  return new Promise((resolve, reject) => {
    if (process.platform === "win32") {
      const psScript =
        "Get-CimInstance Win32_Process -Filter \"Name = 'Unity.exe'\" | Select-Object ProcessId, ParentProcessId, CreationDate, CommandLine | ConvertTo-Json -Compress";
      execFile(
        "powershell.exe",
        ["-NoProfile", "-Command", psScript],
        { encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            reject(makeProcessScanError(stderr?.trim() || err.message || String(err)));
            return;
          }
          const raw = String(stdout || "").trim();
          if (!raw) {
            resolve([]);
            return;
          }
          try {
            const parsed = JSON.parse(raw);
            const items = Array.isArray(parsed) ? parsed : [parsed];
            const out = [];
            for (const item of items) {
              const cmd = String(item.CommandLine || "");
              if (/-adb2\b|AssetImportWorker|UnityShaderCompiler/i.test(cmd)) continue;
              const projectPath = extractProjectPathFromCmd(cmd);
              if (!projectPath) continue;
              out.push({
                pid: Number(item.ProcessId),
                ppid: Number(item.ParentProcessId || 0),
                projectPath,
                projectKey: normKey(projectPath),
                mode: /-batchmode\b|-nographics\b/i.test(cmd) ? "headless" : "gui",
                commandLine: cmd,
                startedAtMs: parseWmiDateMs(item.CreationDate),
              });
            }
            resolve(out);
          } catch (parseErr) {
            reject(makeProcessScanError(`invalid JSON from CIM: ${parseErr.message}`));
          }
        }
      );
      return;
    }

    // POSIX (macOS / Linux)
    execFile("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 8000 }, (err, stdout, stderr) => {
      if (err) {
        reject(makeProcessScanError(stderr?.trim() || err.message || String(err)));
        return;
      }
      const out = [];
      for (const line of String(stdout || "").split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        const cmd = m[3];
        if (!/\bUnity\b/i.test(cmd) || /-adb2\b|AssetImportWorker|UnityShaderCompiler/i.test(cmd)) continue;
        const projectPath = extractProjectPathFromCmd(cmd);
        if (!projectPath) continue;
        out.push({
          pid: Number(m[1]),
          ppid: Number(m[2]),
          projectPath,
          projectKey: normKey(projectPath),
          mode: /-batchmode\b|-nographics\b/i.test(cmd) ? "headless" : "gui",
          commandLine: cmd,
        });
      }
      resolve(out);
    });
  });
}

export function killProcessTree(pid, timeoutMs = 8000) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return Promise.resolve(false);
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      let child;
      try {
        child = spawn("taskkill", ["/PID", String(n), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        finish(false);
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish(false);
      }, Math.max(500, Number(timeoutMs || 8000)));
      if (typeof timer.unref === "function") timer.unref();
      child.on("error", () => finish(false));
      child.on("close", (code) => finish(code === 0));
    });
  }
  try {
    try {
      process.kill(-n, "SIGKILL");
    } catch {
      process.kill(n, "SIGKILL");
    }
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}
