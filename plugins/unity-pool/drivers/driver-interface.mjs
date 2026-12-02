/**
 * Locked 6-Method Async UnityDriver Adapter Interface & Canonical Operation Normalizer.
 *
 * Methods:
 *   1. capabilities(projectRoot) -> { headlessOneShot, persistentEditor, attach, guiInteraction, artifactCapture, requiresPlugin }
 *   2. async probe(slot, osProc) -> { ready: boolean, details?: object }
 *   3. async discoverProcesses() -> ProcessInfo[]  (MUST throw Error with code="PROCESS_SCAN_UNAVAILABLE" on error — fail CLOSED!)
 *   4. async open(slot, snapshot, mode, policy) -> DriverHandle ({ slotId, slotPath, pid, mode, driverId, endpoint, persistent, external, meta })
 *   5. async run(handle, operation, params, { deadlineMs, signal }) -> RunResult (flat metrics + semantic!)
 *   6. async close(handle, disposition) -> { clean: boolean, error?: string }   (disposition: "release" | "stop" | "abort")
 */

export const CANONICAL_OPERATIONS = Object.freeze([
  "compile",
  "test_editmode",
  "test_playmode",
  "playmode_enter",
  "playmode_exit",
  "refresh",
  "console_clear",
  "console_get_log",
  "build_player_compile",
  "custom",
]);

export function splitCommandTokens(cmdStr) {
  const out = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmdStr)) !== null) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\"/g, '"'));
    else if (m[2] !== undefined) out.push(m[2].replace(/\\'/g, "'"));
    else out.push(m[3]);
  }
  return out;
}

function mapAlias(token) {
  const lower = String(token || "").toLowerCase();
  switch (lower) {
    case "compile":
      return { operation: "compile", rawCommand: "Compile" };
    case "test_editmode":
    case "testrunner.runeditmode":
      return { operation: "test_editmode", rawCommand: "TestRunner.RunEditMode" };
    case "test_playmode":
    case "testrunner.runplaymode":
      return { operation: "test_playmode", rawCommand: "TestRunner.RunPlayMode" };
    case "playmode_enter":
    case "playmode.enter":
      return { operation: "playmode_enter", rawCommand: "PlayMode.Enter" };
    case "playmode_exit":
    case "playmode.exit":
      return { operation: "playmode_exit", rawCommand: "PlayMode.Exit" };
    case "refresh":
    case "assetdatabase.refresh":
      return { operation: "refresh", rawCommand: "AssetDatabase.Refresh" };
    case "console_clear":
    case "console.clear":
      return { operation: "console_clear", rawCommand: "Console.Clear" };
    case "console_get_log":
    case "console.getlog":
      return { operation: "console_get_log", rawCommand: "Console.GetLog" };
    case "build_player_compile":
    case "buildplayer.compile":
      return { operation: "build_player_compile", rawCommand: "BuildPlayer.Compile" };
    default:
      return { operation: "custom", rawCommand: String(token || "custom") };
  }
}

function parseFlagArgsToParams(args = []) {
  const params = {};
  const extraArgs = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--groupNames" && args[i + 1]) {
      params.groupNames = String(args[++i]);
    } else if (a === "--testNames" && args[i + 1]) {
      params.testNames = String(args[++i]);
    } else if (a === "--target" && args[i + 1]) {
      params.target = String(args[++i]);
    } else {
      extraArgs.push(a);
    }
  }
  return { params, extraArgs };
}

/** Per-step execution timeout used when neither the step nor the caller sets one. */
export const DEFAULT_STEP_TIMEOUT_MS = 240_000;

/**
 * Normalize either a shorthand string ("Compile", "TestRunner.RunEditMode --groupNames Foo")
 * or a structured object ({ operation|action, params, args, checkId, challengeId, timeoutMs }).
 * `defaultTimeoutMs` applies to string steps and to objects without their own `timeoutMs`
 * (callers pass it from `stepTimeoutMs` / CLI `--step-timeout`, e.g. for long first imports or builds).
 */
export function normalizeStep(step, { defaultTimeoutMs = DEFAULT_STEP_TIMEOUT_MS } = {}) {
  const fallbackTimeoutMs =
    Number.isFinite(Number(defaultTimeoutMs)) && Number(defaultTimeoutMs) >= 1000
      ? Number(defaultTimeoutMs)
      : DEFAULT_STEP_TIMEOUT_MS;
  if (step && typeof step === "object" && !Array.isArray(step)) {
    const rawOp = String(step.operation || step.action || "custom").trim();
    const mapped = mapAlias(rawOp);
    const rawArgs = Array.isArray(step.args) ? step.args.map(String) : [];
    const parsed = parseFlagArgsToParams(rawArgs);
    const mergedParams = { ...parsed.params, ...(step.params && typeof step.params === "object" ? step.params : {}) };
    return {
      operation: mapped.operation,
      rawCommand: mapped.rawCommand,
      params: mergedParams,
      args: rawArgs,
      checkId: step.checkId || null,
      challengeId: step.challengeId || null,
      checkDefinitionDigest: step.checkDefinitionDigest || null,
      timeoutMs: Number(step.timeoutMs || fallbackTimeoutMs),
    };
  }

  const tokens = splitCommandTokens(String(step || "").trim());
  if (tokens.length === 0) throw new Error("Empty Unity driver step.");
  const first = tokens[0] === "exec" && tokens.length > 1 ? tokens[1] : tokens[0];
  const rest = tokens[0] === "exec" && tokens.length > 1 ? tokens.slice(2) : tokens.slice(1);
  const mapped = mapAlias(first);
  const parsed = parseFlagArgsToParams(rest);
  return {
    operation: mapped.operation,
    rawCommand: first,
    params: parsed.params,
    args: rest,
    checkId: null,
    challengeId: null,
    checkDefinitionDigest: null,
    timeoutMs: fallbackTimeoutMs,
  };
}

export class UnityDriverBase {
  constructor(id, displayName) {
    this.id = id;
    this.displayName = displayName;
  }

  capabilities(_projectRoot) {
    throw new Error(`${this.id}: capabilities() not implemented`);
  }

  async probe(_slot, _osProc) {
    throw new Error(`${this.id}: probe() not implemented`);
  }

  async discoverProcesses() {
    throw new Error(`${this.id}: discoverProcesses() not implemented`);
  }

  async open(_slot, _snapshot, _mode, _policy) {
    throw new Error(`${this.id}: open() not implemented`);
  }

  async run(_handle, _operation, _params, _execOpts) {
    throw new Error(`${this.id}: run() not implemented`);
  }

  async close(_handle, _disposition) {
    throw new Error(`${this.id}: close() not implemented`);
  }
}

export function assertValidDriver(driver) {
  const required = ["capabilities", "probe", "discoverProcesses", "open", "run", "close"];
  for (const fn of required) {
    if (!driver || typeof driver[fn] !== "function") {
      throw new Error(`Invalid UnityDriver '${driver?.id || "unknown"}': missing locked method '${fn}()'`);
    }
  }
  return driver;
}
