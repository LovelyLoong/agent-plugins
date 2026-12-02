/**
 * Mock CLI Provider Driver (mock-cli).
 *
 * Fail-closed by default: throws [MOCK_DRIVER_FORBIDDEN] unless explicitly enabled via
 * strict boolean `allowMockDriver === true` (or `allowTestDrivers === true`).
 * Spawns a real Node subprocess running mock-agent-worker.mjs for full E2E middleware testing.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ERROR_CLASSES,
  classifyErrorText,
  extractJsonFromText,
  findLastFinalOutputEvent,
} from "../driver-interface.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, "mock-agent-worker.mjs");
const ID = "mock-cli";
const SUPPORTS_PROVIDERS = Object.freeze(["mock", "mock-a", "mock-b", "mock-c"]);

function createForbiddenError() {
  const err = new Error(
    "[MOCK_DRIVER_FORBIDDEN] mock-cli driver is disabled unless allowMockDriver === true."
  );
  err.code = "MOCK_DRIVER_FORBIDDEN";
  err.isTestOnly = true;
  err.isTestDriverForbidden = true;
  return err;
}

function buildWorkerConfig({
  target,
  dispatchAction = null,
  sessionId = null,
  outputSchemaPath = null,
  outputFilePath = null,
  promptFilePath = null,
  workspaceRoot = process.cwd(),
  isResume = false,
  extraDirs = [],
}) {
  const opts = target?.options && typeof target.options === "object" ? target.options : {};
  const mockConfig =
    opts.mockConfig && typeof opts.mockConfig === "object" ? opts.mockConfig : {};
  const scenario = String(opts.mockScenario || mockConfig.scenario || "pass");
  const actionId = dispatchAction?.actionId || mockConfig.actionId || null;
  const resolvedSessionId =
    sessionId ||
    mockConfig.sessionId ||
    `mock-sess-${String(actionId || "default").replace(/[^a-zA-Z0-9._-]/g, "_")}`;

  return {
    scenario,
    isResume,
    sessionId: resolvedSessionId,
    round: dispatchAction?.round ?? mockConfig.round ?? null,
    attemptId: dispatchAction?.attemptId ?? mockConfig.attemptId ?? null,
    actionId,
    checklistIds: Array.isArray(dispatchAction?.contextSlice?.checklistIds)
      ? dispatchAction.contextSlice.checklistIds
      : Array.isArray(mockConfig.checklistIds)
      ? mockConfig.checklistIds
      : null,
    outputSchemaPath,
    outputFilePath,
    promptFilePath,
    workspaceRoot,
    extraDirs: Array.isArray(extraDirs) ? extraDirs : [],
    mockConfig,
  };
}

export function createMockCliDriver({ allowMockDriver = false, allowTestDrivers = false } = {}) {
  const enabled = allowMockDriver === true || allowTestDrivers === true;

  function probe(_env = process.env) {
    if (!enabled) {
      return {
        available: false,
        bin: null,
        errorClass: ERROR_CLASSES.MISSING_CLI,
        reason: "[MOCK_DRIVER_FORBIDDEN] mock-cli is disabled unless allowMockDriver === true",
      };
    }
    const ok = Boolean(process.execPath && fs.existsSync(process.execPath) && fs.existsSync(WORKER_SCRIPT));
    return {
      available: ok,
      bin: ok ? process.execPath : null,
      errorClass: ok ? null : ERROR_CLASSES.MISSING_CLI,
      reason: ok ? null : "Node executable or mock-agent-worker.mjs missing",
    };
  }

  function buildCommand(opts = {}) {
    if (!enabled && opts?.allowMockDriver !== true && opts?.allowTestDrivers !== true) {
      throw createForbiddenError();
    }
    const {
      target,
      dispatchAction = null,
      promptText = "",
      outputSchemaPath = null,
      outputFilePath = null,
      promptFilePath = null,
      workspaceRoot = process.cwd(),
      extraDirs = [],
      env = process.env,
    } = opts;

    const workerCfg = buildWorkerConfig({
      target,
      dispatchAction,
      outputSchemaPath,
      outputFilePath,
      promptFilePath,
      workspaceRoot,
      isResume: false,
      extraDirs,
    });

    return {
      bin: process.execPath,
      args: [WORKER_SCRIPT],
      rawArgs: [WORKER_SCRIPT],
      cwd: workspaceRoot,
      env: {
        ...env,
        MOCK_AGENT_CONFIG: JSON.stringify(workerCfg),
      },
      shell: false,
      windowsVerbatimArguments: false,
      stdinText: String(promptText ?? ""),
      usesOutputFile: Boolean(outputFilePath),
    };
  }

  function buildResumeCommand(opts = {}) {
    if (!enabled && opts?.allowMockDriver !== true && opts?.allowTestDrivers !== true) {
      throw createForbiddenError();
    }
    const {
      target,
      dispatchAction = null,
      sessionId,
      followUpPrompt = "",
      outputSchemaPath = null,
      outputFilePath = null,
      promptFilePath = null,
      workspaceRoot = process.cwd(),
      env = process.env,
    } = opts;

    const workerCfg = buildWorkerConfig({
      target,
      dispatchAction,
      sessionId,
      outputSchemaPath,
      outputFilePath,
      promptFilePath,
      workspaceRoot,
      isResume: true,
    });

    return {
      bin: process.execPath,
      args: [WORKER_SCRIPT],
      rawArgs: [WORKER_SCRIPT],
      cwd: workspaceRoot,
      env: {
        ...env,
        MOCK_AGENT_CONFIG: JSON.stringify(workerCfg),
      },
      shell: false,
      windowsVerbatimArguments: false,
      stdinText: String(followUpPrompt ?? ""),
      usesOutputFile: Boolean(outputFilePath),
    };
  }

  function parseStreamLine(line, state = {}) {
    const trimmed = String(line ?? "").replace(/^\uFEFF/, "").trim();
    if (!trimmed) return [];

    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      const cls = classifyErrorText(trimmed);
      if (cls.errorClass !== ERROR_CLASSES.FATAL) {
        return [{ kind: "error", ...cls }];
      }
      return [];
    }

    if (!obj || typeof obj !== "object" || Array.isArray(obj) || !obj.kind) return [];

    if (obj.kind === "final_output" && state && typeof state === "object") {
      if (obj.structuredOutput && typeof obj.structuredOutput === "object") {
        state.structuredOutput = obj.structuredOutput;
      }
      if (typeof obj.text === "string") {
        state.lastFinalText = obj.text;
      }
    }

    return [obj];
  }

  function extractFinalOutput(opts = {}) {
    if (opts?.outputFilePath && fs.existsSync(opts.outputFilePath)) {
      try {
        const raw = fs.readFileSync(opts.outputFilePath, "utf8").replace(/^\uFEFF/, "");
        const parsed = extractJsonFromText(raw);
        if (parsed) return parsed;
      } catch {}
    }

    const finalEvt = findLastFinalOutputEvent(opts);
    if (
      finalEvt?.structuredOutput &&
      typeof finalEvt.structuredOutput === "object" &&
      !Array.isArray(finalEvt.structuredOutput)
    ) {
      return finalEvt.structuredOutput;
    }
    if (
      opts?.streamState?.structuredOutput &&
      typeof opts.streamState.structuredOutput === "object" &&
      !Array.isArray(opts.streamState.structuredOutput)
    ) {
      return opts.streamState.structuredOutput;
    }
    if (typeof finalEvt?.text === "string" && finalEvt.text.trim().length > 0) {
      const parsed = extractJsonFromText(finalEvt.text);
      if (parsed) return parsed;
    }
    if (
      typeof opts?.streamState?.lastFinalText === "string" &&
      opts.streamState.lastFinalText.trim().length > 0
    ) {
      const parsed = extractJsonFromText(opts.streamState.lastFinalText);
      if (parsed) return parsed;
    }
    return null;
  }

  return Object.freeze({
    id: ID,
    supportsProviders: SUPPORTS_PROVIDERS,
    supportsResume: true,
    supportsExtraDirs: true,
    isTestOnly: true,
    probe,
    buildCommand,
    buildResumeCommand,
    parseStreamLine,
    extractFinalOutput,
  });
}

export const MockCliDriver = createMockCliDriver({ allowMockDriver: false });
