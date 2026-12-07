/**
 * Typed `handoff-capsule/v1` builder with strict <= 2048 UTF-8 byte budget.
 *
 * Designed for cross-harness suspend/resume handoff: always fits inside a
 * compact 2KB envelope regardless of question length, artifact count, or
 * receipt count, via progressive compaction.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normSlash } from "./dispatch-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY_PATH = normSlash(path.resolve(__dirname, "..", "cli.mjs"));

export const CAPSULE_SCHEMA_VERSION = "handoff-capsule/v1";
export const CAPSULE_MAX_BYTES = 2048;

function utf8Bytes(str) {
  return Buffer.byteLength(String(str), "utf8");
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting
 * multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
function truncateUtf8(raw, maxBytes) {
  const str = String(raw ?? "");
  if (maxBytes <= 0) return "";
  if (utf8Bytes(str) <= maxBytes) return str;

  const ellipsis = maxBytes >= 4 ? "..." : "";
  const budget = maxBytes - utf8Bytes(ellipsis);
  let acc = "";
  let used = 0;

  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > budget) break;
    acc += ch;
    used += chBytes;
  }
  return `${acc}${ellipsis}`;
}

function normalizeArtifacts(blackboard) {
  if (!blackboard) return [];
  let refs = [];
  if (typeof blackboard.listRefs === "function") {
    refs = blackboard.listRefs();
  } else if (Array.isArray(blackboard)) {
    refs = blackboard;
  } else if (typeof blackboard === "object") {
    refs = Object.values(blackboard);
  }

  return refs
    .filter((r) => r && typeof r === "object" && (r.key || r.uri))
    .map((r) => {
      const entry = {
        key: String(r.key || "artifact"),
        uri: String(r.uri || ""),
      };
      if (typeof r.summary === "string" && r.summary.trim()) {
        entry.summary = r.summary.trim();
      }
      return entry;
    });
}

function normalizeReceipts(receipts) {
  if (!receipts) return [];
  const list = Array.isArray(receipts)
    ? receipts
    : typeof receipts === "object"
      ? Object.entries(receipts).map(([k, v]) => ({ stepId: k, ...(v && typeof v === "object" ? v : {}) }))
      : [];

  return list
    .filter((r) => r && typeof r === "object")
    .map((r) => {
      const entry = {
        stepId: String(r.stepId || r.stepKey || "unknown"),
        outcome: String(r.outcome || (r.ok === false ? "fail" : "pass")),
      };
      if (typeof r.actionId === "string" && r.actionId) entry.actionId = r.actionId;
      if (typeof r.receiptId === "string" && r.receiptId) entry.receiptId = r.receiptId;
      return entry;
    });
}

function serializeCandidate(capsule, pretty) {
  const json = pretty ? JSON.stringify(capsule, null, 2) : JSON.stringify(capsule);
  return { capsule, json, bytes: utf8Bytes(json) };
}

/**
 * Builds a schema-valid `handoff-capsule/v1` object guaranteed to serialize
 * within `CAPSULE_MAX_BYTES` (2048 UTF-8 bytes) under all inputs.
 */
export function buildHandoffCapsule({
  runId,
  workflowId,
  pausedAtStep,
  question = "",
  options = [],
  blackboard = null,
  receipts = {},
  nextCommand = "",
} = {}) {
  const safeRunId = String(runId || "unknown-run");
  const safeWorkflowId = String(workflowId || "unknown-workflow");
  const safePausedStep = String(pausedAtStep || "suspend");
  const safeQuestion = String(question ?? "");
  const safeOptions = Array.isArray(options) ? options.map((o) => String(o ?? "")) : [];
  const safeNextCmd =
    typeof nextCommand === "string" && nextCommand.trim()
      ? nextCommand.trim()
      : `node "${CLI_ENTRY_PATH}" resume --run ${safeRunId} --signal '<json>'`;
  const createdAt = new Date().toISOString();

  const allArtifacts = normalizeArtifacts(blackboard);
  const allEvidence = normalizeReceipts(receipts);

  const buildBase = ({
    rId = safeRunId,
    wfId = safeWorkflowId,
    pStep = safePausedStep,
    q = safeQuestion,
    opts = safeOptions,
    arts = allArtifacts,
    ev = allEvidence,
    cmd = safeNextCmd,
    truncated = false,
    includeCreatedAt = true,
  }) => {
    const cap = {
      schemaVersion: CAPSULE_SCHEMA_VERSION,
      runId: rId,
      workflowId: wfId,
      pausedAtStep: pStep,
      question: q,
      options: opts,
      artifacts: arts,
      verifiedEvidence: ev,
      nextCommand: cmd,
    };
    if (truncated) cap.truncated = true;
    if (includeCreatedAt) cap.createdAt = createdAt;
    return cap;
  };

  // Stage 0: Full pretty JSON
  let candidate = serializeCandidate(buildBase({}), true);
  if (candidate.bytes <= CAPSULE_MAX_BYTES) return candidate;

  // Stage 1: Trim verbose summaries & cap counts, try pretty then compact
  const stage1Arts = allArtifacts.slice(0, 12).map((a) => {
    const out = {
      key: truncateUtf8(a.key, 64),
      uri: truncateUtf8(a.uri, 64),
    };
    if (a.summary) out.summary = truncateUtf8(a.summary, 64);
    return out;
  });
  const stage1Ev = allEvidence.slice(-12).map((e) => {
    const out = { stepId: truncateUtf8(e.stepId, 48), outcome: truncateUtf8(e.outcome, 16) };
    if (e.actionId) out.actionId = truncateUtf8(e.actionId, 48);
    return out;
  });
  const stage1Opts = safeOptions.slice(0, 8).map((o) => truncateUtf8(o, 64));
  const stage1Q = truncateUtf8(safeQuestion, 400);
  const stage1Cmd = truncateUtf8(safeNextCmd, 240);

  candidate = serializeCandidate(
    buildBase({
      q: stage1Q,
      opts: stage1Opts,
      arts: stage1Arts,
      ev: stage1Ev,
      cmd: stage1Cmd,
      truncated: true,
    }),
    true
  );
  if (candidate.bytes <= CAPSULE_MAX_BYTES) return candidate;

  // Stage 2: Compact JSON with Stage 1 payload
  candidate = serializeCandidate(candidate.capsule, false);
  if (candidate.bytes <= CAPSULE_MAX_BYTES) return candidate;

  // Stage 3: Progressive budget ladder in compact JSON
  const ladder = [
    { maxArts: 8, withSummary: false, maxEv: 8, maxOpts: 6, qBytes: 320, cmdBytes: 200 },
    { maxArts: 5, withSummary: false, maxEv: 5, maxOpts: 4, qBytes: 220, cmdBytes: 160 },
    { maxArts: 3, withSummary: false, maxEv: 3, maxOpts: 3, qBytes: 140, cmdBytes: 120 },
    { maxArts: 1, withSummary: false, maxEv: 2, maxOpts: 2, qBytes: 96, cmdBytes: 96 },
    { maxArts: 0, withSummary: false, maxEv: 0, maxOpts: 0, qBytes: 64, cmdBytes: 80 },
  ];

  for (const step of ladder) {
    const arts =
      step.maxArts > 0
        ? allArtifacts.slice(0, step.maxArts).map((a) => ({
            key: truncateUtf8(a.key, 48),
            uri: truncateUtf8(a.uri, 48),
          }))
        : [];
    const ev =
      step.maxEv > 0
        ? allEvidence.slice(-step.maxEv).map((e) => ({
            stepId: truncateUtf8(e.stepId, 40),
            outcome: truncateUtf8(e.outcome, 16),
          }))
        : [];
    const opts = step.maxOpts > 0 ? safeOptions.slice(0, step.maxOpts).map((o) => truncateUtf8(o, 40)) : [];
    candidate = serializeCandidate(
      buildBase({
        q: truncateUtf8(safeQuestion, step.qBytes),
        opts,
        arts,
        ev,
        cmd: truncateUtf8(safeNextCmd, step.cmdBytes),
        truncated: true,
      }),
      false
    );
    if (candidate.bytes <= CAPSULE_MAX_BYTES) return candidate;
  }

  // Stage 4: Hard floor (protects against adversarial multi-KB runId/workflowId/pausedAtStep)
  candidate = serializeCandidate(
    buildBase({
      rId: truncateUtf8(safeRunId, 128),
      wfId: truncateUtf8(safeWorkflowId, 128),
      pStep: truncateUtf8(safePausedStep, 96),
      q: truncateUtf8(safeQuestion, 128),
      opts: [],
      arts: [],
      ev: [],
      cmd: truncateUtf8(safeNextCmd, 128),
      truncated: true,
      includeCreatedAt: false,
    }),
    false
  );
  return candidate;
}
