/**
 * Append-only Durable Event Log (`events.jsonl`), Run Metadata (`meta.json`),
 * and deterministic CAS replay state builder.
 *
 * All writes are serialized under `withStateLock` so concurrent `forEach`
 * branches and cross-harness resumes remain race-free.
 */
import fs from "node:fs";
import path from "node:path";
import { readJsonSafe, withStateLock, writeJsonAtomic } from "./dispatch-bridge.mjs";

const EVENTS_FILENAME = "events.jsonl";
const META_FILENAME = "meta.json";

const FAILED_OUTCOMES = new Set(["fail", "error", "timeout", "denied"]);

export function appendRunEvent(runDir, evt) {
  if (!runDir) {
    throw new Error("appendRunEvent requires a runDir.");
  }
  const absRunDir = path.resolve(String(runDir));
  const record = {
    ts: typeof evt?.ts === "string" && evt.ts ? evt.ts : new Date().toISOString(),
    ...evt,
  };

  return withStateLock(absRunDir, () => {
    fs.mkdirSync(absRunDir, { recursive: true });
    const logPath = path.join(absRunDir, EVENTS_FILENAME);
    let prefix = "";
    if (fs.existsSync(logPath)) {
      const stat = fs.statSync(logPath);
      if (stat.size > 0) {
        const fd = fs.openSync(logPath, "r");
        try {
          const lastByte = Buffer.alloc(1);
          fs.readSync(fd, lastByte, 0, 1, stat.size - 1);
          if (lastByte[0] !== 0x0a) {
            prefix = "\n";
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    fs.appendFileSync(logPath, `${prefix}${JSON.stringify(record)}\n`, "utf8");
    return record;
  });
}

export function loadRunEvents(runDir) {
  if (!runDir) return [];
  const logPath = path.join(path.resolve(String(runDir)), EVENTS_FILENAME);
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, "utf8");
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore torn trailing line if a process crashed mid-append
    }
  }
  return events;
}

export function writeRunMeta(runDir, meta) {
  if (!runDir) {
    throw new Error("writeRunMeta requires a runDir.");
  }
  const absRunDir = path.resolve(String(runDir));
  return withStateLock(absRunDir, () => {
    fs.mkdirSync(absRunDir, { recursive: true });
    const metaPath = path.join(absRunDir, META_FILENAME);
    writeJsonAtomic(metaPath, meta);
    return meta;
  });
}

export function readRunMeta(runDir) {
  if (!runDir) return null;
  const metaPath = path.join(path.resolve(String(runDir)), META_FILENAME);
  return readJsonSafe(metaPath, null);
}

/**
 * Deterministically folds an event log into replayable run state for CAS
 * skip-on-resume, receipt inspection, and suspend/resume tracking.
 */
export function replayRunState(events = []) {
  const completed = new Map();
  const receipts = {};
  let status = "pending";
  let pausedAtStep = null;

  for (const evt of Array.isArray(events) ? events : []) {
    if (!evt || typeof evt !== "object") continue;
    const type = String(evt.type || "");
    const stepKey = evt.stepKey || evt.stepId || null;

    if (evt.receipt) {
      if (type === "gateway.invoke") {
        const gwKey =
          evt.receipt.stepId ||
          `gateway.${evt.stepId || "step"}.${evt.actionId || evt.receipt.actionId || "action"}`;
        receipts[gwKey] = {
          ...evt.receipt,
          viaGateway: true,
          parentStepId: evt.stepId || null,
          leaseId: evt.leaseId || null,
        };
      } else if (type === "gateway.denied" || type === "policy.denied") {
        // Never allow a denied invocation's raw receipt to populate passing receipts
      } else if (type === "step_denied" || type === "step.denied") {
        if (stepKey || evt.receipt.stepId) {
          const receiptKey = stepKey || evt.receipt.stepId;
          receipts[receiptKey] = { ...evt.receipt, outcome: "denied" };
        }
      } else if (stepKey || evt.receipt.stepId) {
        const receiptKey = stepKey || evt.receipt.stepId;
        receipts[receiptKey] = evt.receipt;
      }
    }

    switch (type) {
      case "run_started":
      case "run.started":
      case "run_resumed":
      case "run.resumed":
        status = "running";
        pausedAtStep = null;
        break;

      case "step_completed":
      case "step.completed":
      case "step_finished":
      case "action_completed": {
        const outcome = evt.outcome ?? evt.receipt?.outcome;
        const isFailure = evt.ok === false || (typeof outcome === "string" && FAILED_OUTCOMES.has(outcome));
        if (!isFailure && stepKey) {
          completed.set(stepKey, evt);
        }
        break;
      }

      case "step_skipped":
      case "step.skipped":
        if (stepKey) {
          completed.set(stepKey, evt);
        }
        break;

      case "suspend_resumed":
      case "step_resumed":
      case "step.resumed":
        if (stepKey) {
          completed.set(stepKey, evt);
        }
        pausedAtStep = null;
        if (status === "suspended") status = "running";
        break;

      case "step_failed":
      case "step.failed":
      case "step_denied":
      case "step.denied":
        // Receipt already captured above; do NOT mark step completed for CAS skip.
        break;

      case "run_suspended":
      case "run.suspended":
      case "step_suspended":
      case "step.suspended":
      case "suspended":
        status = "suspended";
        pausedAtStep = evt.pausedAtStep || evt.stepId || pausedAtStep;
        break;

      case "run_completed":
      case "run.completed":
        status = "completed";
        pausedAtStep = null;
        break;

      case "run_failed":
      case "run.failed":
        status = "failed";
        pausedAtStep = null;
        break;

      case "run_denied":
      case "run.denied":
        status = "denied";
        pausedAtStep = null;
        break;

      default:
        break;
    }
  }

  return {
    completed,
    receipts,
    status,
    pausedAtStep,
  };
}
