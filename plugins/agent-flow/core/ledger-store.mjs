/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/core/ledger-store.mjs
 * Sole State Sovereignty:
 *   Immutable Two-Layer Causal Evidence Ledger persisted strictly outside the
 *   repository:
 *     - Layer 1 (`spine.jsonl`): Size-bounded, SHA-256 hash-chained Causal
 *       Inflection Spine (high-SNR decisions, hypotheses, lock events, verdicts).
 *     - Layer 2 (`drawers/<evidenceId>.json`): Write-once SHA-256 verified Raw
 *       Evidence Drawers storing full tool stdout/stderr/receipts/error traces.
 * Strict Non-Goals:
 *   - NEVER allow raw tool stdout/stderr dumps into Layer 1 `spine.jsonl`.
 *   - NEVER overwrite an existing Layer 2 Drawer (`DRAWER_IMMUTABLE_CONFLICT`).
 *   - NEVER bulk-dump unbounded Layer 2 Drawers into a Critic prompt.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #3 (Two-layer evidence isolation preventing recency-bias log
 *     flooding so Critic locks onto earliest causal divergence first)
 * ============================================================================
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  canonicalJson,
  codepointCmp,
  isPathInsideRoot,
  normSlash,
  normalizeVendor,
  sha256Digest,
  withStateLock,
  writeJsonAtomic,
} from "./dispatch-adapter.mjs";
import { assertSafeId } from "./paths.mjs";

export const SPINE_GENESIS_HASH = "GENESIS";
export const MAX_SPINE_SUMMARY_CHARS = 512;
export const MAX_SPINE_HYPOTHESIS_CHARS = 320;
export const MAX_SPINE_META_BYTES = 2048;
export const MAX_SPINE_ENTRY_BYTES = 4096;
export const DEFAULT_MAX_DRAWERS_PER_OPEN = 8;

export const FORBIDDEN_SPINE_RAW_KEYS = Object.freeze([
  "stdout",
  "stderr",
  "rawStdout",
  "rawStderr",
  "rawOutput",
  "rawLog",
  "fullLog",
  "stackTrace",
]);

export const SPINE_EVENT_TYPES = Object.freeze({
  ANCHOR_SEALED: "anchor_sealed",
  DISPATCH_INTENT: "dispatch_intent",
  HYPOTHESIS_DECLARED: "hypothesis_declared",
  LOCK_UNLOCKED: "lock_unlocked",
  LOCK_DENIED: "lock_denied",
  LOCK_REVOKED: "lock_revoked",
  ANCHOR_FROZEN: "anchor_frozen",
  VERIFICATION_VERDICT: "verification_verdict",
  REBRAIN_TRIGGERED: "rebrain_triggered",
  PARALLEL_RACE_DECISION: "parallel_race_decision",
  REFUTATION_PROBE_RESULT: "refutation_probe_result",
  RULING_SUSPENDED: "ruling_suspended",
  RULING_AMENDED: "ruling_amended",
  CIRCUIT_BREAKER_TRIPPED: "circuit_breaker_tripped",
  CRITIC_ATTRIBUTION: "critic_attribution",
});

const VALID_SPINE_TYPES = new Set(Object.values(SPINE_EVENT_TYPES));
const FORBIDDEN_RAW_KEY_SET = new Set(FORBIDDEN_SPINE_RAW_KEYS.map((k) => k.toLowerCase()));

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function scanForbiddenRawKeys(obj, pathPrefix = "") {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const hit = scanForbiddenRawKeys(obj[i], `${pathPrefix}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_RAW_KEY_SET.has(k.toLowerCase())) {
      return pathPrefix ? `${pathPrefix}.${k}` : k;
    }
    const hit = scanForbiddenRawKeys(v, pathPrefix ? `${pathPrefix}.${k}` : k);
    if (hit) return hit;
  }
  return null;
}

/**
 * Computes canonical SHA-256 record hash for a Layer 1 Spine entry.
 */
export function computeSpineRecordHash(record) {
  const copy = { ...record };
  delete copy.recordSha256;
  return sha256Digest(Buffer.from(canonicalJson(copy), "utf8"));
}

/**
 * Computes both `contentSha256` (payload digest) and `recordSha256` (envelope digest)
 * for a Layer 2 Raw Evidence Drawer.
 */
export function computeDrawerHashes(drawer) {
  const payload = drawer?.payload ?? null;
  const contentSha256 = sha256Digest(Buffer.from(canonicalJson(payload), "utf8"));
  const envelope = { ...drawer, contentSha256 };
  delete envelope.recordSha256;
  const recordSha256 = sha256Digest(Buffer.from(canonicalJson(envelope), "utf8"));
  return { contentSha256, recordSha256 };
}

function readRawSpineLines(spinePath) {
  if (!spinePath || !fs.existsSync(spinePath)) return [];
  return fs
    .readFileSync(spinePath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
}

/**
 * Appends a size-bounded, hash-chained Causal Inflection event to Layer 1 (`spine.jsonl`).
 */
export function appendSpineEvent(
  runPaths,
  {
    type,
    summary,
    actorRole = "membrane",
    actorVendor = null,
    hypothesis = null,
    stepRef = null,
    lockId = null,
    evidenceRefs = [],
    meta = {},
    nowIso = new Date().toISOString(),
  } = {}
) {
  if (!VALID_SPINE_TYPES.has(type)) {
    throw createCodedError(
      "INVALID_SPINE_EVENT_TYPE",
      `Unsupported Spine event type '${String(type ?? "")}'.`
    );
  }

  const cleanSummary = String(summary ?? "").trim();
  if (!cleanSummary) {
    throw createCodedError("INVALID_SPINE_EVENT", "Spine event requires a non-empty summary.");
  }
  if (cleanSummary.length > MAX_SPINE_SUMMARY_CHARS) {
    // 防退化因果说明: 顶层因果拐点骨架严控摘要长度，杜绝将冗长工具堆栈塞入骨架层诱发近因淹没（Breaker #3 / Redline #8）。
    throw createCodedError(
      "SPINE_ENTRY_OVERSIZED",
      `Spine summary length (${cleanSummary.length}) exceeds MAX_SPINE_SUMMARY_CHARS (${MAX_SPINE_SUMMARY_CHARS}).`
    );
  }

  const cleanHypothesis =
    hypothesis !== null && hypothesis !== undefined && String(hypothesis).trim().length > 0
      ? String(hypothesis).trim()
      : null;
  if (cleanHypothesis && cleanHypothesis.length > MAX_SPINE_HYPOTHESIS_CHARS) {
    throw createCodedError(
      "SPINE_ENTRY_OVERSIZED",
      `Spine hypothesis length (${cleanHypothesis.length}) exceeds MAX_SPINE_HYPOTHESIS_CHARS (${MAX_SPINE_HYPOTHESIS_CHARS}).`
    );
  }

  const cleanMeta = meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
  // 防退化因果说明: 禁止在 Layer 1 骨架元信息中夹带 stdout/stderr/rawLog 等原始流水账键名；原始输出必须封存于 Layer 2 抽屉后按编号引用。
  const forbiddenKey = scanForbiddenRawKeys(cleanMeta);
  if (forbiddenKey) {
    throw createCodedError(
      "SPINE_RAW_PAYLOAD_FORBIDDEN",
      `Forbidden raw-log field '${forbiddenKey}' detected in Layer 1 Spine meta; store raw payloads in Layer 2 Drawers and reference via evidenceRefs.`
    );
  }

  const metaBytes = Buffer.byteLength(canonicalJson(cleanMeta), "utf8");
  if (metaBytes > MAX_SPINE_META_BYTES) {
    throw createCodedError(
      "SPINE_ENTRY_OVERSIZED",
      `Spine meta (${metaBytes} bytes) exceeds MAX_SPINE_META_BYTES (${MAX_SPINE_META_BYTES}).`
    );
  }

  const refs = [
    ...new Set(
      (Array.isArray(evidenceRefs) ? evidenceRefs : [])
        .map((id) => assertSafeId(id, "evidenceRef"))
    ),
  ];

  fs.mkdirSync(runPaths.runDir, { recursive: true });

  return withStateLock(runPaths.runDir, () => {
    const lines = readRawSpineLines(runPaths.spinePath);
    let seq = 1;
    let prevSha256 = SPINE_GENESIS_HASH;
    if (lines.length > 0) {
      const last = JSON.parse(lines[lines.length - 1]);
      seq = Number(last.seq || lines.length) + 1;
      prevSha256 = last.recordSha256 || "__BROKEN__";
    }

    const payloadWithoutHash = {
      schemaVersion: "2.0.0",
      seq,
      at: nowIso,
      runId: runPaths.runId,
      type,
      actorRole: String(actorRole || "membrane"),
      actorVendor: normalizeVendor(actorVendor),
      stepRef: stepRef !== null && stepRef !== undefined ? String(stepRef) : null,
      lockId: lockId ? String(lockId) : null,
      summary: cleanSummary,
      hypothesis: cleanHypothesis,
      evidenceRefs: refs,
      meta: cleanMeta,
      prevSha256,
    };

    const recordSha256 = computeSpineRecordHash(payloadWithoutHash);
    const fullRecord = { ...payloadWithoutHash, recordSha256 };
    const lineStr = JSON.stringify(fullRecord);
    const entryBytes = Buffer.byteLength(lineStr, "utf8");
    if (entryBytes > MAX_SPINE_ENTRY_BYTES) {
      throw createCodedError(
        "SPINE_ENTRY_OVERSIZED",
        `Serialized Spine record (${entryBytes} bytes) exceeds MAX_SPINE_ENTRY_BYTES (${MAX_SPINE_ENTRY_BYTES}).`
      );
    }

    fs.appendFileSync(runPaths.spinePath, `${lineStr}\n`, "utf8");
    return fullRecord;
  });
}

/**
 * Persists a write-once, SHA-256 integrity-verified Raw Evidence Drawer in Layer 2
 * (`drawers/<evidenceId>.json`).
 */
export function writeEvidenceDrawer(
  runPaths,
  {
    evidenceId = null,
    kind = "tool_output",
    source = "membrane",
    summary = "",
    payload = {},
    nowIso = new Date().toISOString(),
  } = {}
) {
  const safeId = evidenceId
    ? assertSafeId(evidenceId, "evidenceId")
    : `ev_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

  fs.mkdirSync(runPaths.drawersDir, { recursive: true });
  const drawerPath = path.resolve(path.join(runPaths.drawersDir, `${safeId}.json`));
  if (!isPathInsideRoot(drawerPath, runPaths.drawersDir)) {
    throw createCodedError("INVALID_IDENTIFIER", `Drawer path escapes drawersDir for '${safeId}'.`);
  }

  return withStateLock(runPaths.runDir, () => {
    // 防退化因果说明: Layer 2 原始物证抽屉严格遵循一次写入不可变原则（write-once），杜绝执行者覆写洗白历史失败物证。
    if (fs.existsSync(drawerPath)) {
      throw createCodedError(
        "DRAWER_IMMUTABLE_CONFLICT",
        `Evidence drawer '${safeId}' already exists and is immutable.`
      );
    }

    const baseEnvelope = {
      schemaVersion: "2.0.0",
      evidenceId: safeId,
      runId: runPaths.runId,
      kind: String(kind || "tool_output"),
      createdAt: nowIso,
      source: String(source || "membrane"),
      summary: String(summary || "").trim(),
      payload: payload === undefined ? null : payload,
    };

    const { contentSha256, recordSha256 } = computeDrawerHashes(baseEnvelope);
    const fullDrawer = {
      ...baseEnvelope,
      contentSha256,
      recordSha256,
    };

    writeJsonAtomic(drawerPath, fullDrawer);
    const byteSize = fs.statSync(drawerPath).size;
    return {
      evidenceId: safeId,
      drawerPath: normSlash(drawerPath),
      contentSha256,
      recordSha256,
      byteSize,
    };
  });
}

/**
 * Reads and cryptographically verifies Layer 1 `spine.jsonl`.
 */
export function readSpine(
  runPaths,
  { fromSeq = 1, toSeq = Infinity, types = null, limit = null } = {}
) {
  const lines = readRawSpineLines(runPaths.spinePath);
  const totalBytes = runPaths.spinePath && fs.existsSync(runPaths.spinePath)
    ? fs.statSync(runPaths.spinePath).size
    : 0;

  const typeFilter = Array.isArray(types) && types.length > 0 ? new Set(types) : null;
  const entries = [];
  const violations = [];
  let expectedPrev = SPINE_GENESIS_HASH;
  let expectedSeq = 1;
  let intact = true;

  for (let i = 0; i < lines.length; i++) {
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch (err) {
      intact = false;
      violations.push({
        layer: "spine",
        line: i + 1,
        code: "SPINE_JSON_CORRUPTED",
        message: `Corrupted JSON at spine line ${i + 1}: ${err.message}`,
      });
      expectedPrev = "__BROKEN__";
      expectedSeq += 1;
      continue;
    }

    const recomputed = computeSpineRecordHash(rec);
    // 防退化因果说明: 逐条校验 seq 连续性、prevSha256 哈希链衔接与 recordSha256 摘要，任何删改或插入均可被瞬间识破。
    if (rec.seq !== expectedSeq) {
      intact = false;
      violations.push({
        layer: "spine",
        line: i + 1,
        seq: rec.seq,
        code: "SPINE_SEQ_GAP",
        message: `Expected seq ${expectedSeq}, got ${rec.seq}.`,
      });
    }
    if (rec.prevSha256 !== expectedPrev) {
      intact = false;
      violations.push({
        layer: "spine",
        line: i + 1,
        seq: rec.seq,
        code: "SPINE_HASH_CHAIN_BROKEN",
        message: `Hash chain broken at seq ${rec.seq}: expected prevSha256 '${expectedPrev}', got '${rec.prevSha256}'.`,
      });
    }
    if (rec.recordSha256 !== recomputed) {
      intact = false;
      violations.push({
        layer: "spine",
        line: i + 1,
        seq: rec.seq,
        code: "SPINE_RECORD_TAMPERED",
        message: `Record hash mismatch at seq ${rec.seq}.`,
      });
    }

    expectedPrev = typeof rec.recordSha256 === "string" ? rec.recordSha256 : "__BROKEN__";
    expectedSeq = Number.isInteger(rec.seq) ? rec.seq + 1 : expectedSeq + 1;

    if (rec.seq < fromSeq || rec.seq > toSeq) continue;
    if (typeFilter && !typeFilter.has(rec.type)) continue;
    entries.push(rec);
  }

  const sliced =
    Number.isInteger(limit) && limit > 0 && entries.length > limit
      ? entries.slice(entries.length - limit)
      : entries;

  return {
    ok: intact,
    intact,
    count: sliced.length,
    totalCount: lines.length,
    totalBytes,
    entries: sliced,
    violations,
  };
}

/**
 * Reads and verifies a single targeted Layer 2 Raw Evidence Drawer by `evidenceId`.
 */
export function readEvidenceDrawer(
  runPaths,
  evidenceId,
  { verifyIntegrity = true, throwOnTamper = true } = {}
) {
  const safeId = assertSafeId(evidenceId, "evidenceId");
  const drawerPath = path.resolve(path.join(runPaths.drawersDir, `${safeId}.json`));
  if (!isPathInsideRoot(drawerPath, runPaths.drawersDir)) {
    throw createCodedError("INVALID_IDENTIFIER", `Drawer path escapes drawersDir for '${safeId}'.`);
  }
  if (!fs.existsSync(drawerPath)) {
    const err = createCodedError(
      "EVIDENCE_DRAWER_NOT_FOUND",
      `Evidence drawer '${safeId}' does not exist.`
    );
    if (throwOnTamper) throw err;
    return {
      ok: false,
      evidenceId: safeId,
      drawer: null,
      integrityValid: false,
      errorCode: "EVIDENCE_DRAWER_NOT_FOUND",
      error: err.message,
    };
  }

  let drawer;
  try {
    drawer = JSON.parse(fs.readFileSync(drawerPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    const tamperErr = createCodedError(
      "EVIDENCE_DRAWER_TAMPERED",
      `Evidence drawer '${safeId}' is corrupted JSON: ${err.message}`
    );
    if (throwOnTamper) throw tamperErr;
    return {
      ok: false,
      evidenceId: safeId,
      drawer: null,
      integrityValid: false,
      errorCode: "EVIDENCE_DRAWER_TAMPERED",
      error: tamperErr.message,
    };
  }

  let integrityValid = true;
  let errorMsg = null;
  if (verifyIntegrity) {
    const { contentSha256, recordSha256 } = computeDrawerHashes(drawer);
    // 防退化因果说明: 读取底层原始物证抽屉前强制重算 payload 内容哈希与信封哈希，确保批判官与验收官采信的原始物证未被篡改。
    if (drawer.evidenceId !== safeId) {
      integrityValid = false;
      errorMsg = `Drawer evidenceId '${drawer.evidenceId}' does not match filename '${safeId}'.`;
    } else if (drawer.contentSha256 !== contentSha256) {
      integrityValid = false;
      errorMsg = `Drawer '${safeId}' contentSha256 mismatch (payload tampered).`;
    } else if (drawer.recordSha256 !== recordSha256) {
      integrityValid = false;
      errorMsg = `Drawer '${safeId}' recordSha256 mismatch (envelope tampered).`;
    }
  }

  if (!integrityValid) {
    const tamperErr = createCodedError("EVIDENCE_DRAWER_TAMPERED", errorMsg);
    if (throwOnTamper) throw tamperErr;
    return {
      ok: false,
      evidenceId: safeId,
      drawer,
      integrityValid: false,
      errorCode: "EVIDENCE_DRAWER_TAMPERED",
      error: errorMsg,
    };
  }

  return {
    ok: true,
    evidenceId: safeId,
    drawer,
    integrityValid: true,
    errorCode: null,
    error: null,
  };
}

/**
 * Spine-first targeted Layer 2 Drawer retrieval API (Breaker #3).
 * Refuses bulk raw-log dumping (`evidenceIds.length > maxDrawers`).
 */
export function openTargetedDrawers(
  runPaths,
  evidenceIds = [],
  { maxDrawers = DEFAULT_MAX_DRAWERS_PER_OPEN } = {}
) {
  const uniqueIds = [...new Set((Array.isArray(evidenceIds) ? evidenceIds : []).filter(Boolean))];
  const cap = Math.max(1, Math.floor(Number(maxDrawers) || DEFAULT_MAX_DRAWERS_PER_OPEN));
  if (uniqueIds.length > cap) {
    // 防退化因果说明: 限制单次定向开抽屉上限，强迫批判官先在 Layer 1 因果骨架锁定偏航点再按编号抽查，禁止一次性倾倒全部原始日志触发近因淹没（ARCHITECTURE.md §2.5 / Redline #8）。
    throw createCodedError(
      "DRAWER_BULK_DUMP_FORBIDDEN",
      `Requested ${uniqueIds.length} drawers, exceeding bounded maxDrawers cap (${cap}). Inspect Layer 1 Spine first and open targeted evidenceIds only.`
    );
  }

  const drawers = {};
  for (const id of uniqueIds) {
    const res = readEvidenceDrawer(runPaths, id, { verifyIntegrity: true, throwOnTamper: true });
    drawers[res.evidenceId] = res.drawer;
  }

  return {
    ok: true,
    count: uniqueIds.length,
    drawers,
  };
}

/**
 * Full cryptographic audit of Layer 1 (`spine.jsonl`) AND every Layer 2 Drawer (`drawers/*.json`).
 */
export function auditLedgerIntegrity(runPaths) {
  const spineRes = readSpine(runPaths);
  const violations = [...spineRes.violations];
  const referencedSet = new Set();

  for (const entry of spineRes.entries) {
    for (const ref of entry.evidenceRefs || []) {
      referencedSet.add(ref);
    }
  }

  const diskDrawerIds = [];
  if (runPaths.drawersDir && fs.existsSync(runPaths.drawersDir)) {
    for (const ent of fs.readdirSync(runPaths.drawersDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      diskDrawerIds.push(ent.name.slice(0, -".json".length));
    }
  }
  diskDrawerIds.sort(codepointCmp);
  const diskSet = new Set(diskDrawerIds);

  const missingDrawers = [];
  for (const ref of [...referencedSet].sort(codepointCmp)) {
    if (!diskSet.has(ref)) {
      missingDrawers.push(ref);
      violations.push({
        layer: "drawer",
        evidenceId: ref,
        code: "EVIDENCE_DRAWER_NOT_FOUND",
        message: `Spine references missing drawer '${ref}'.`,
      });
    }
  }

  const orphanDrawers = diskDrawerIds.filter((id) => !referencedSet.has(id));
  let drawersIntact = missingDrawers.length === 0;

  for (const id of diskDrawerIds) {
    const res = readEvidenceDrawer(runPaths, id, { verifyIntegrity: true, throwOnTamper: false });
    if (!res.integrityValid) {
      drawersIntact = false;
      violations.push({
        layer: "drawer",
        evidenceId: id,
        code: res.errorCode || "EVIDENCE_DRAWER_TAMPERED",
        message: res.error || `Drawer '${id}' failed integrity check.`,
      });
    }
  }

  return {
    ok: spineRes.intact && drawersIntact && violations.length === 0,
    spineIntact: spineRes.intact,
    drawersIntact,
    spineCount: spineRes.totalCount,
    drawerCount: diskDrawerIds.length,
    referencedEvidenceIds: [...referencedSet].sort(codepointCmp),
    missingDrawers,
    orphanDrawers,
    violations,
  };
}
