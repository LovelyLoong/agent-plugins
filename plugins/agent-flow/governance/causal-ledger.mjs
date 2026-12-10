/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/governance/causal-ledger.mjs
 * Owner: Wave 2C (`governance`)
 * Sole State Sovereignty:
 *   High-level Spine-first causal projection, architectural hypothesis
 *   recording, chronological divergence candidate extraction, and bounded
 *   targeted Layer 2 Drawer retrieval atop `core/ledger-store.mjs`.
 * Strict Non-Goals:
 *   - NEVER bypass Layer 1 Spine size bounds or dump unfiltered raw logs to Critic.
 *   - NEVER mutate or delete historical Spine entries or Drawer files.
 *   - NEVER let raw stdout/stderr/stack traces leak into Layer 1 `spine.jsonl`.
 *   - NEVER evict earliest hypotheses or causal inflection anchors via recency-only truncation.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #3a (Two-layer causal evidence isolation & anti-recency-bias
 *     Spine projection preventing log-flooding blind spots; Redline #8)
 * ============================================================================
 */
import {
  DEFAULT_MAX_DRAWERS_PER_OPEN,
  FORBIDDEN_SPINE_RAW_KEYS,
  MAX_SPINE_HYPOTHESIS_CHARS,
  MAX_SPINE_SUMMARY_CHARS,
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  auditLedgerIntegrity,
  openTargetedDrawers,
  readSpine,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";

const VALID_SPINE_TYPE_SET = new Set(Object.values(SPINE_EVENT_TYPES));
const FORBIDDEN_RAW_KEY_SET = new Set(FORBIDDEN_SPINE_RAW_KEYS.map((k) => k.toLowerCase()));

const HIGH_SIGNAL_INFLECTION_TYPES = new Set([
  SPINE_EVENT_TYPES.LOCK_DENIED,
  SPINE_EVENT_TYPES.LOCK_REVOKED,
  SPINE_EVENT_TYPES.VERIFICATION_VERDICT,
  SPINE_EVENT_TYPES.REBRAIN_TRIGGERED,
  SPINE_EVENT_TYPES.PARALLEL_RACE_DECISION,
  SPINE_EVENT_TYPES.REFUTATION_PROBE_RESULT,
  SPINE_EVENT_TYPES.RULING_SUSPENDED,
  SPINE_EVENT_TYPES.RULING_AMENDED,
  SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED,
  SPINE_EVENT_TYPES.CRITIC_ATTRIBUTION,
]);

const EARLY_ANCHOR_TYPES = new Set([
  SPINE_EVENT_TYPES.ANCHOR_SEALED,
  SPINE_EVENT_TYPES.HYPOTHESIS_DECLARED,
]);

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function scanMetaForForbiddenRawKeys(obj, prefix = "") {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const hit = scanMetaForForbiddenRawKeys(obj[i], `${prefix}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_RAW_KEY_SET.has(k.toLowerCase())) {
      return prefix ? `${prefix}.${k}` : k;
    }
    const hit = scanMetaForForbiddenRawKeys(v, prefix ? `${prefix}.${k}` : k);
    if (hit) return hit;
  }
  return null;
}

function clipText(text, maxLen) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!Number.isFinite(maxLen) || maxLen <= 0) return "";
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 3)}...`;
}

function formatSpineEntryLine(entry) {
  const headParts = [`#${entry.seq}`];
  if (entry.stepRef) headParts.push(`step=${entry.stepRef}`);
  headParts.push(entry.type);
  if (entry.actorRole) headParts.push(`role=${entry.actorRole}`);
  if (entry.actorVendor) headParts.push(`vendor=${entry.actorVendor}`);
  if (entry.lockId) headParts.push(`lock=${entry.lockId}`);

  const bodyParts = [`[${headParts.join(" | ")}] ${entry.summary}`];
  if (entry.hypothesis) {
    bodyParts.push(`hypothesis: ${entry.hypothesis}`);
  }
  if (Array.isArray(entry.evidenceRefs) && entry.evidenceRefs.length > 0) {
    bodyParts.push(`evidence=[${entry.evidenceRefs.join(",")}]`);
  }
  if (entry.meta && typeof entry.meta === "object") {
    const compactMeta = [];
    for (const key of [
      "verdict",
      "blockingDefectCount",
      "code",
      "rulingId",
      "rootCauseStepSeq",
      "refuted",
      "action",
    ]) {
      if (entry.meta[key] !== undefined && entry.meta[key] !== null) {
        compactMeta.push(`${key}=${entry.meta[key]}`);
      }
    }
    if (compactMeta.length > 0) {
      bodyParts.push(`meta={${compactMeta.join(",")}}`);
    }
  }
  return bodyParts.join(" | ");
}

function toDivergenceCandidate(entry) {
  return {
    seq: entry.seq,
    at: entry.at || null,
    stepRef: entry.stepRef ?? null,
    type: entry.type,
    actorRole: entry.actorRole || null,
    actorVendor: entry.actorVendor || null,
    lockId: entry.lockId || null,
    summary: entry.summary,
    hypothesis: entry.hypothesis ?? null,
    evidenceRefs: Array.isArray(entry.evidenceRefs) ? [...entry.evidenceRefs] : [],
  };
}

/**
 * High-level Two-Layer Causal Evidence Ledger service (Subsystem 5a / Breaker #3a).
 */
export class CausalLedgerService {
  constructor({ runPaths, nowFn = Date.now } = {}) {
    this.runPaths = runPaths || null;
    this.nowFn = typeof nowFn === "function" ? nowFn : Date.now;
  }

  _assertRunPaths(methodName) {
    if (!this.runPaths || !this.runPaths.runDir || !this.runPaths.spinePath) {
      // 防退化因果说明: 缺少合法外部 runPaths 时必须 fail-closed 拒绝读写，防止账本退化为当前目录相对路径污染目标仓库。
      throw createCodedError(
        "MISSING_RUN_PATHS",
        `CausalLedgerService.${methodName}() requires a valid resolved runPaths object.`
      );
    }
  }

  _nowIso(explicitNowIso = null) {
    return explicitNowIso || new Date(this.nowFn()).toISOString();
  }

  /**
   * Seals optional raw hypothesis evidence into a write-once Layer 2 Drawer and
   * appends a compact `hypothesis_declared` inflection event onto Layer 1 Spine.
   */
  recordHypothesis({
    summary = "",
    hypothesis,
    actorRole = "host",
    actorVendor = null,
    stepRef = null,
    evidencePayload = null,
    evidenceId = null,
    evidenceKind = "hypothesis_evidence",
    evidenceRefs = [],
    meta = {},
    nowIso = null,
  } = {}) {
    this._assertRunPaths("recordHypothesis");
    const cleanHypothesis = String(hypothesis ?? "").trim();
    const cleanSummary = String(summary || cleanHypothesis).trim();
    if (!cleanHypothesis && !cleanSummary) {
      throw createCodedError(
        "INVALID_SPINE_EVENT",
        "recordHypothesis requires a non-empty hypothesis or summary."
      );
    }

    return this.recordInflection(
      {
        type: SPINE_EVENT_TYPES.HYPOTHESIS_DECLARED,
        summary: cleanSummary,
        hypothesis: cleanHypothesis || null,
        actorRole,
        actorVendor,
        stepRef,
        evidenceId,
        drawerKind: evidenceKind,
        drawerSource: actorRole || "host",
        evidenceRefs,
        meta,
        nowIso: this._nowIso(nowIso),
      },
      evidencePayload
    );
  }

  /**
   * Generic two-layer recording primitive: seals optional raw evidence exclusively
   * into Layer 2 Drawer (`drawers/<evidenceId>.json`) and appends a bounded Layer 1
   * Spine inflection record linked only by `evidenceRefs`.
   */
  recordInflection(eventInput = {}, rawDrawerPayload = null) {
    this._assertRunPaths("recordInflection");
    if (!eventInput || typeof eventInput !== "object") {
      throw createCodedError("INVALID_SPINE_EVENT", "eventInput must be a non-null object.");
    }

    const type = eventInput.type;
    if (!VALID_SPINE_TYPE_SET.has(type)) {
      throw createCodedError(
        "INVALID_SPINE_EVENT_TYPE",
        `Unsupported Spine event type '${String(type ?? "")}'.`
      );
    }

    const cleanMeta =
      eventInput.meta && typeof eventInput.meta === "object" && !Array.isArray(eventInput.meta)
        ? eventInput.meta
        : {};
    // 防退化因果说明: 写入 Layer 2 抽屉前先拦截 Layer 1 meta 中的原始日志键名，既防原始日志泄漏进顶层骨架，又避免失败调用留下孤儿抽屉文件（Breaker #3a）。
    const forbiddenKey = scanMetaForForbiddenRawKeys(cleanMeta);
    if (forbiddenKey) {
      throw createCodedError(
        "SPINE_RAW_PAYLOAD_FORBIDDEN",
        `Forbidden raw-log field '${forbiddenKey}' detected in Layer 1 Spine meta; pass raw payloads via rawDrawerPayload for Layer 2 storage.`
      );
    }

    const effectiveNowIso = this._nowIso(eventInput.nowIso);
    const effectiveSummary = String(eventInput.summary ?? "").trim();
    if (!effectiveSummary) {
      throw createCodedError("INVALID_SPINE_EVENT", "recordInflection requires a non-empty summary.");
    }
    if (effectiveSummary.length > MAX_SPINE_SUMMARY_CHARS) {
      throw createCodedError(
        "SPINE_ENTRY_OVERSIZED",
        `Spine summary length (${effectiveSummary.length}) exceeds MAX_SPINE_SUMMARY_CHARS (${MAX_SPINE_SUMMARY_CHARS}).`
      );
    }
    const effectiveHypothesis =
      eventInput.hypothesis !== null &&
      eventInput.hypothesis !== undefined &&
      String(eventInput.hypothesis).trim().length > 0
        ? String(eventInput.hypothesis).trim()
        : null;
    if (effectiveHypothesis && effectiveHypothesis.length > MAX_SPINE_HYPOTHESIS_CHARS) {
      throw createCodedError(
        "SPINE_ENTRY_OVERSIZED",
        `Spine hypothesis length (${effectiveHypothesis.length}) exceeds MAX_SPINE_HYPOTHESIS_CHARS (${MAX_SPINE_HYPOTHESIS_CHARS}).`
      );
    }

    const payloadToSeal =
      rawDrawerPayload !== null && rawDrawerPayload !== undefined
        ? rawDrawerPayload
        : eventInput.rawDrawerPayload ?? eventInput.evidencePayload ?? null;

    let sealedEvidenceId = null;
    const refs = Array.isArray(eventInput.evidenceRefs) ? [...eventInput.evidenceRefs] : [];

    if (payloadToSeal !== null && payloadToSeal !== undefined) {
      // 防退化因果说明: 原始报错/日志/工具输出严格封存进不可变 Layer 2 抽屉，绝不并入 Layer 1 骨架字段，彻底切断日志洪流对批判官的近因淹没（Redline #8）。
      const drawerRes = writeEvidenceDrawer(this.runPaths, {
        evidenceId: eventInput.evidenceId || null,
        kind: eventInput.drawerKind || type || "inflection_evidence",
        source: eventInput.drawerSource || eventInput.actorRole || "membrane",
        summary: eventInput.drawerSummary || effectiveSummary,
        payload: payloadToSeal,
        nowIso: effectiveNowIso,
      });
      sealedEvidenceId = drawerRes.evidenceId;
      refs.push(sealedEvidenceId);
    }

    const spineRecord = appendSpineEvent(this.runPaths, {
      type,
      summary: effectiveSummary,
      actorRole: eventInput.actorRole || "membrane",
      actorVendor: eventInput.actorVendor ?? null,
      hypothesis: effectiveHypothesis,
      stepRef: eventInput.stepRef ?? null,
      lockId: eventInput.lockId ?? null,
      evidenceRefs: refs,
      meta: cleanMeta,
      nowIso: effectiveNowIso,
    });

    return {
      spineRecord,
      evidenceId: sealedEvidenceId,
    };
  }

  /**
   * Reads & cryptographically verifies Layer 1 `spine.jsonl` and produces a
   * high-SNR text projection strictly bounded by `maxChars`.
   *
   * Anti-recency-bias guarantee: whenever truncation is necessary, earliest
   * hypotheses (`hypothesis_declared`) and structural inflection anchors are
   * prioritized BEFORE middle routine noise so early root causes (e.g., Step 6
   * in a 40-step failure chain) are NEVER silently truncated away.
   */
  buildSpineProjection({
    fromSeq = 1,
    toSeq = Infinity,
    types = null,
    maxChars = 12000,
  } = {}) {
    this._assertRunPaths("buildSpineProjection");
    const cap = Math.max(120, Math.floor(Number(maxChars) || 12000));
    const spineRes = readSpine(this.runPaths, { fromSeq, toSeq, types });
    const entries = spineRes.entries || [];

    const headerParts = [
      `[CAUSAL SPINE PROJECTION | runId=${this.runPaths.runId} | entries=${entries.length} | intact=${spineRes.intact}]`,
    ];
    if (!spineRes.intact) {
      headerParts.push(
        `[INTEGRITY_VIOLATIONS count=${spineRes.violations.length} codes=${spineRes.violations.map((v) => v.code).join(",")}]`
      );
    }
    const header = clipText(headerParts.join(" "), Math.min(cap, 260));

    if (entries.length === 0) {
      const emptyText = clipText(`${header}\n(no spine entries recorded)`, cap);
      return {
        ok: spineRes.ok,
        intact: spineRes.intact,
        count: 0,
        totalEntries: 0,
        truncated: false,
        text: emptyText,
        entries: [],
        violations: spineRes.violations,
      };
    }

    const formattedLines = entries.map((e) => formatSpineEntryLine(e));
    const fullText = [header, ...formattedLines].join("\n");
    if (fullText.length <= cap) {
      return {
        ok: spineRes.ok,
        intact: spineRes.intact,
        count: entries.length,
        totalEntries: entries.length,
        truncated: false,
        text: fullText,
        entries,
        violations: spineRes.violations,
      };
    }

    // 防退化因果说明: 投影超长时严禁做“仅保留末尾 N 条”的尾部滑窗截断；必须优先锁留最早的架构假设（hypothesis_declared）、封板锚点与关键因果拐点，同时保留终态表象锚点，根治 40 步长链路近因偏误（ARCHITECTURE.md §2.5 / Redline #8）。
    const selectedIndices = new Set();
    const renderCandidate = (indexSet) => {
      const sorted = [...indexSet].sort((a, b) => a - b);
      const out = [header];
      let prev = -1;
      for (const idx of sorted) {
        if (prev >= 0 && idx > prev + 1) {
          out.push(
            `... [${idx - prev - 1} routine spine event(s) omitted to preserve early root causes] ...`
          );
        }
        out.push(formattedLines[idx]);
        prev = idx;
      }
      if (sorted.length > 0 && sorted[sorted.length - 1] < entries.length - 1) {
        const omittedTail = entries.length - 1 - sorted[sorted.length - 1];
        out.push(`... [${omittedTail} trailing spine event(s) omitted] ...`);
      }
      return out.join("\n");
    };

    const tryAddIndex = (idx) => {
      if (idx < 0 || idx >= entries.length || selectedIndices.has(idx)) return false;
      selectedIndices.add(idx);
      if (renderCandidate(selectedIndices).length <= cap) {
        return true;
      }
      selectedIndices.delete(idx);
      return false;
    };

    // Priority 1: Earliest hypotheses and sealed anchor (earliest-first)
    for (let i = 0; i < entries.length; i++) {
      if (EARLY_ANCHOR_TYPES.has(entries[i].type) || Boolean(entries[i].hypothesis)) {
        tryAddIndex(i);
      }
    }

    // Priority 2: Earliest entry + latest terminal/surface symptom entry
    tryAddIndex(0);
    tryAddIndex(entries.length - 1);

    // Priority 3: High-signal inflection events (earliest-first)
    for (let i = 0; i < entries.length; i++) {
      if (HIGH_SIGNAL_INFLECTION_TYPES.has(entries[i].type)) {
        tryAddIndex(i);
      }
    }

    // Priority 4: Remaining chronological entries (earliest-first) as budget allows
    for (let i = 0; i < entries.length; i++) {
      tryAddIndex(i);
    }

    let finalSorted = [...selectedIndices].sort((a, b) => a - b);
    let finalText = finalSorted.length > 0 ? renderCandidate(selectedIndices) : "";

    // Edge case: very tight maxChars where even 1 full line didn't fit cleanly with header
    if (finalSorted.length === 0) {
      const firstPriorityIdx = entries.findIndex(
        (e) => e.type === SPINE_EVENT_TYPES.HYPOTHESIS_DECLARED || Boolean(e.hypothesis)
      );
      const pickIdx = firstPriorityIdx >= 0 ? firstPriorityIdx : 0;
      finalSorted = [pickIdx];
      const remainingBudget = Math.max(24, cap - header.length - 1);
      finalText = `${header}\n${clipText(formattedLines[pickIdx], remainingBudget)}`.slice(0, cap);
    } else if (finalText.length > cap) {
      finalText = clipText(finalText, cap);
    }

    const selectedEntries = finalSorted.map((idx) => entries[idx]);
    return {
      ok: spineRes.ok,
      intact: spineRes.intact,
      count: selectedEntries.length,
      totalEntries: entries.length,
      truncated: selectedEntries.length < entries.length || finalText.length < fullText.length,
      text: finalText,
      entries: selectedEntries,
      violations: spineRes.violations,
    };
  }

  /**
   * Opens strictly bounded, SHA-256 integrity-verified Layer 2 Raw Evidence Drawers.
   * Rejects bulk dumps (`evidenceIds.length > maxDrawers`) with `DRAWER_BULK_DUMP_FORBIDDEN`.
   */
  fetchTargetedEvidence(evidenceIds = [], { maxDrawers = DEFAULT_MAX_DRAWERS_PER_OPEN } = {}) {
    this._assertRunPaths("fetchTargetedEvidence");
    // 防退化因果说明: 统一经由 core/ledger-store.mjs 的 openTargetedDrawers 强控开抽屉上限并逐件校验内容与信封 SHA-256，禁止全量倾倒原始日志。
    return openTargetedDrawers(this.runPaths, evidenceIds, { maxDrawers });
  }

  /**
   * Runs full cryptographic audit of Layer 1 (`spine.jsonl`) and all Layer 2 Drawers.
   */
  verifyIntegrity() {
    this._assertRunPaths("verifyIntegrity");
    return auditLedgerIntegrity(this.runPaths);
  }

  /**
   * Categorizes verified Spine entries chronologically to guide the Neutral Critic's
   * Phase 1 Spine-only root-cause scan toward the earliest causal divergence point.
   */
  traceFirstDivergenceCandidates({ fromSeq = 1, toSeq = Infinity } = {}) {
    this._assertRunPaths("traceFirstDivergenceCandidates");
    const spineRes = readSpine(this.runPaths, { fromSeq, toSeq });
    const entries = spineRes.entries || [];

    const earlyHypotheses = [];
    const denialsAndRevocations = [];
    const verifications = [];
    const rebrains = [];
    const terminalEvents = [];
    const timeline = [];

    for (const entry of entries) {
      const candidate = toDivergenceCandidate(entry);
      timeline.push(candidate);

      if (entry.type === SPINE_EVENT_TYPES.HYPOTHESIS_DECLARED || Boolean(entry.hypothesis)) {
        earlyHypotheses.push(candidate);
      }
      if (
        entry.type === SPINE_EVENT_TYPES.LOCK_DENIED ||
        entry.type === SPINE_EVENT_TYPES.LOCK_REVOKED ||
        (entry.type === SPINE_EVENT_TYPES.REFUTATION_PROBE_RESULT &&
          (entry.meta?.refuted === true || entry.meta?.verdict === "REFUTED"))
      ) {
        denialsAndRevocations.push(candidate);
      }
      if (entry.type === SPINE_EVENT_TYPES.VERIFICATION_VERDICT) {
        verifications.push(candidate);
      }
      if (
        entry.type === SPINE_EVENT_TYPES.REBRAIN_TRIGGERED ||
        entry.type === SPINE_EVENT_TYPES.PARALLEL_RACE_DECISION
      ) {
        rebrains.push(candidate);
      }
      if (
        entry.type === SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED ||
        entry.type === SPINE_EVENT_TYPES.RULING_SUSPENDED ||
        entry.type === SPINE_EVENT_TYPES.CRITIC_ATTRIBUTION
      ) {
        terminalEvents.push(candidate);
      }
    }

    return {
      ok: spineRes.ok,
      intact: spineRes.intact,
      totalCount: spineRes.totalCount,
      earlyHypotheses,
      denialsAndRevocations,
      verifications,
      rebrains,
      terminalEvents,
      timeline,
      violations: spineRes.violations,
    };
  }
}
