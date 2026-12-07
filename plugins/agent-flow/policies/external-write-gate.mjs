/**
 * External-Write Approval Gate (`external-write-gate`).
 *
 * Blocks any step whose action declares `sideEffect === "external-write"` unless:
 *   1. `params.allowExternalWrite === true`, OR
 *   2. A prior `suspend` step was resumed with a non-rejecting approval signal
 *      (verified via live `events` / `blackboard` / `receipts`).
 *
 * Denies with `EXTERNAL_WRITE_APPROVAL_REQUIRED`.
 */

const REJECT_SIGNAL_RE = /^(?:reject|rejected|deny|denied|no|cancel|cancelled|canceled|abort|aborted|rollback)$/i;
const AFFIRMATIVE_SIGNAL_RE =
  /^(?:approve|approved|accept|accepted|allow|allowed|yes|y|ok|okay|confirm|confirmed|publish|proceed|go|ship|continue|pass|true)$/i;

function isSignalExplicitlyRejected(signal) {
  if (signal === false) return true;
  if (typeof signal === "string") {
    return REJECT_SIGNAL_RE.test(signal.trim());
  }
  if (signal && typeof signal === "object") {
    if (signal.approved === false || signal.allow === false || signal.ok === false || signal.go === false) {
      return true;
    }
    const decision = signal.decision ?? signal.action ?? signal.verdict ?? signal.status ?? signal.choice ?? signal.answer;
    if (typeof decision === "string" && REJECT_SIGNAL_RE.test(decision.trim())) {
      return true;
    }
  }
  return false;
}

function isSignalExplicitlyApproved(signal) {
  if (signal === null || signal === undefined) return false;
  if (isSignalExplicitlyRejected(signal)) return false;
  if (signal === true) return true;
  if (typeof signal === "string") {
    return AFFIRMATIVE_SIGNAL_RE.test(signal.trim());
  }
  if (signal && typeof signal === "object" && !Array.isArray(signal)) {
    if (signal.approved === true || signal.allow === true || signal.ok === true || signal.go === true) {
      return true;
    }
    const decision = signal.decision ?? signal.action ?? signal.verdict ?? signal.status ?? signal.choice ?? signal.answer;
    if (typeof decision === "string" && AFFIRMATIVE_SIGNAL_RE.test(decision.trim())) {
      return true;
    }
  }
  return false;
}

function isSuspendCompletionEvent(evt) {
  if (!evt || typeof evt !== "object") return false;
  const t = String(evt.type || "");
  if (t === "suspend_resumed" || t === "step_resumed" || t === "step.resumed") {
    return true;
  }
  if (t === "step.completed" || t === "step_completed") {
    if (evt.receipt?.transport === "suspend" || evt.receipt?.actionId === "builtin.suspend") {
      return true;
    }
    if (typeof evt.stepKey === "string" && evt.stepKey.endsWith(":signal")) {
      return true;
    }
  }
  return false;
}

function readSuspendSignal(stepId, { workflow, blackboard, evt, fallbackSignal }) {
  // 1. Prefer immutable signal persisted directly in the suspend event (#3)
  if (evt && Object.prototype.hasOwnProperty.call(evt, "signal") && evt.signal !== undefined) {
    return evt.signal;
  }
  // 2. Otherwise verify immutable outputRef blob SHA-256 on blackboard if present
  if (
    evt?.outputRef &&
    blackboard &&
    typeof blackboard.hasRefBlob === "function" &&
    typeof blackboard.readByUri === "function" &&
    blackboard.hasRefBlob(evt.outputRef)
  ) {
    const byRef = blackboard.readByUri(evt.outputRef.uri);
    if (byRef !== null && byRef !== undefined) {
      return byRef;
    }
  }
  // 3. Fallback for legacy events without embedded signal/outputRef
  if (blackboard && typeof blackboard.readContent === "function") {
    const stepDef = Array.isArray(workflow?.steps) ? workflow.steps.find((s) => s.id === stepId) : null;
    const key = stepDef?.outputKey || stepId;
    const stored = blackboard.readContent(key);
    if (stored !== null && stored !== undefined) {
      return stored;
    }
    if (key !== stepId) {
      const byId = blackboard.readContent(stepId);
      if (byId !== null && byId !== undefined) return byId;
    }
  }
  return fallbackSignal;
}

function hasApprovedSuspendSignal(ctx) {
  const events = Array.isArray(ctx?.events) ? ctx.events : [];
  let foundApproval = false;

  for (const evt of events) {
    if (!isSuspendCompletionEvent(evt)) continue;
    const stepId = evt.stepId || (typeof evt.stepKey === "string" ? evt.stepKey.replace(/:signal$/, "") : null);
    const sig = readSuspendSignal(stepId, {
      workflow: ctx?.workflow,
      blackboard: ctx?.blackboard,
      evt,
      fallbackSignal: ctx?.signal,
    });
    if (isSignalExplicitlyApproved(sig)) {
      foundApproval = true;
    } else {
      foundApproval = false;
    }
  }

  if (foundApproval) return true;

  // Fallback for direct unit-test invocations passing receipts without full events array
  if (events.length === 0 && ctx?.receipts && typeof ctx.receipts === "object") {
    for (const [key, rec] of Object.entries(ctx.receipts)) {
      if (!rec || typeof rec !== "object") continue;
      if ((rec.transport === "suspend" || rec.actionId === "builtin.suspend") && rec.outcome === "pass") {
        const sig = readSuspendSignal(rec.stepId || key, {
          workflow: ctx?.workflow,
          blackboard: ctx?.blackboard,
          evt: null,
          fallbackSignal: ctx?.signal,
        });
        if (isSignalExplicitlyApproved(sig)) {
          return true;
        }
      }
    }
  }

  return false;
}

export function createExternalWriteGatePolicy() {
  return {
    id: "external-write-gate",

    beforeStep(ctx) {
      if (ctx?.action?.sideEffect !== "external-write") {
        return { allow: true };
      }

      if (ctx?.params?.allowExternalWrite === true) {
        return { allow: true };
      }

      if (hasApprovedSuspendSignal(ctx)) {
        return { allow: true };
      }

      return {
        allow: false,
        code: "EXTERNAL_WRITE_APPROVAL_REQUIRED",
        reason: `EXTERNAL_WRITE_APPROVAL_REQUIRED: external-write action '${ctx?.action?.id || ctx?.step?.id}' requires a prior approved suspend signal or params.allowExternalWrite === true.`,
      };
    },
  };
}

export const externalWriteGatePolicy = createExternalWriteGatePolicy();
