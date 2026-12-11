/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/governance/ruling-critic-hub.mjs
 * Owner: Wave 2C (`governance`)
 * Sole State Sovereignty:
 *   3-stage anti-interruption escalation funnel (Stage 1 routine internal
 *   absorption -> Stage 2 heterogeneous read-only refutation probe with false-
 *   conflict entropy penalty -> Stage 3 zero-code Master Ruling Card),
 *   zero-compute indefinite `awaiting_ruling` suspension & hot-injected
 *   amendment resume preserving unlocked tokens, fail-closed `no_clean_verifier`
 *   escalation, and Two-Phase Spine-First Neutral Critic attribution.
 * Strict Non-Goals:
 *   - NEVER interrupt the Master for routine tool/compile/test/config/subpath errors.
 *   - NEVER route Refutation Probe or Neutral Critic to any write-polluted vendor.
 *   - NEVER emit Markdown code fences, raw stack traces, unified diffs, or raw
 *     multi-line source code snippets into Master-facing Ruling Cards or Critic Reports.
 *   - NEVER start background polling timers or auto-timeout an `awaiting_ruling`
 *     indefinite zero-compute silent freeze.
 *   - NEVER bulk-dump Layer 2 Drawers into Neutral Critic Phase 1.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #3b (3-stage anti-interruption funnel, refutation probe penalty,
 *     indefinite zero-compute silent freeze + hot-injection resume, and
 *     Two-Phase Spine-First Neutral Critic; Redlines #7 & #8)
 * ============================================================================
 */
import crypto from "node:crypto";
import {
  computeSafeWorkspaceHash,
  extractAnswerJsonObject,
  extractJsonFromText,
  normalizeVendor,
} from "../core/dispatch-adapter.mjs";
import {
  FLOW_STATES,
  FLOW_SUBPHASES,
  INDEPENDENCE_POLICIES,
  TOKEN_STATES,
  deductEntropyBudget,
  injectMasterRulingAmendment,
  loadRunState,
  mutateRunState,
  suspendForMasterRuling,
  transitionRunState,
} from "../core/state-machine.mjs";
import {
  DEFAULT_MAX_DRAWERS_PER_OPEN,
  MAX_SPINE_SUMMARY_CHARS,
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";
import { CausalLedgerService } from "./causal-ledger.mjs";

const DEFAULT_FALSE_CONFLICT_ENTROPY_DELTA = 30;
const DEFAULT_MAX_SPINE_PROJECTION_CHARS = 12000;

const CANONICAL_ESCALATION_CLAIM_TYPES = Object.freeze({
  constraint_conflict: "constraint_conflict",
  explicit_constraint_conflict: "constraint_conflict",
  irreversible_tradeoff: "irreversible_tradeoff",
});

// Zero-code boundary detection patterns (Master Abstraction Layer Redline)
const CODE_FENCE_PATTERNS = [
  { id: "markdown_backtick_fence", re: /```/ },
  { id: "markdown_tilde_fence", re: /^\s*~~~/m },
];

const STACK_TRACE_PATTERNS = [
  {
    id: "js_or_jvm_stack_frame_line",
    re: /^\s*at\s+(?:async\s+)?(?:[A-Za-z0-9_$.<>[\]/]+\s+)?(?:\([^()\n]+:\d+(?::\d+)?\)|(?:file:\/\/|[A-Za-z]:\\|\/)[^\s:()]+:\d+(?::\d+)?)/m,
  },
  {
    id: "inline_stack_frame",
    re: /\bat\s+[A-Za-z0-9_$.<>[\]]+\s+\([^()\n]+:\d+(?::\d+)?\)/,
  },
  {
    id: "error_header_with_stack",
    re: /\b[A-Za-z]*(?:Error|Exception)\s*:[^\n]*\r?\n\s+at\s+/,
  },
  {
    id: "python_traceback_header",
    re: /Traceback\s*\(most recent call last\):/i,
  },
  {
    id: "python_traceback_frame",
    re: /^\s*File\s+"[^"]+",\s+line\s+\d+/m,
  },
  {
    id: "go_or_rust_stack_trace",
    re: /(?:^goroutine\s+\d+\s+\[[^\]]+\]:|^stack backtrace:)/im,
  },
];

const UNIFIED_DIFF_PATTERNS = [
  { id: "git_diff_header", re: /^diff\s+--git\s+/m },
  { id: "unified_diff_hunk", re: /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m },
  { id: "unified_diff_file_pair", re: /^---\s+a\/\S+\r?\n\+\+\+\s+b\/\S+/m },
];

const SOURCE_CODE_DECLARATION_PATTERNS = [
  {
    id: "esm_import_statement",
    re: /^\s*import\s+(?:type\s+)?(?:\{[^}\n]+\}|\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\s+from\s+["'][^"'\n]+["']\s*;?\s*$/m,
  },
  {
    id: "cjs_require_statement",
    re: /^\s*(?:const|let|var)\s+[A-Za-z_${},\s]+\s*=\s*require\(\s*["'][^"'\n]+["']\s*\)\s*;?\s*$/m,
  },
  {
    id: "function_declaration",
    re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)\n]*\)\s*\{/m,
  },
  {
    id: "class_declaration",
    re: /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+[A-Za-z_$][\w$]*(?:\s+extends\s+[A-Za-z_$][\w$.]*)?\s*\{/m,
  },
  {
    id: "arrow_function_assignment",
    re: /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*=>/m,
  },
  {
    id: "python_def_declaration",
    re: /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)\n]*\)\s*(?:->\s*[^:\n]+)?:\s*$/m,
  },
  {
    id: "csharp_or_java_method",
    re: /^\s*(?:public|private|protected|internal)\s+(?:static\s+)?(?:async\s+)?[A-Za-z0-9_<>\[\]]+\s+[A-Za-z_]\w*\s*\([^)\n]*\)\s*\{/m,
  },
];

const CODE_STATEMENT_LINE_RE =
  /^\s*(?:(?:const|let|var|return|throw|await)\s+[^;\n]+;\s*|(?:if|for|while|switch|catch)\s*\([^)\n]+\)\s*\{\s*|\}\s*(?:else(?:\s+if\s*\([^)\n]+\))?\s*\{|catch\s*\([^)\n]*\)\s*\{|finally\s*\{)?\s*|[A-Za-z_$][\w$.]*\s*=\s*[^=\n]+;\s*)$/;

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function clipSpineSummary(text) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_SPINE_SUMMARY_CHARS) return clean;
  return `${clean.slice(0, MAX_SPINE_SUMMARY_CHARS - 3)}...`;
}

function parseDispatchJson(dispatchRes) {
  if (dispatchRes?.parsedOutput && typeof dispatchRes.parsedOutput === "object") {
    return dispatchRes.parsedOutput;
  }
  const text = typeof dispatchRes?.outputText === "string" ? dispatchRes.outputText : "";
  if (!text) return {};
  return extractAnswerJsonObject(text) || extractJsonFromText(text) || {};
}

function scanStringForCodeViolations(str, pathLabel, violations) {
  if (typeof str !== "string" || str.length === 0) return;

  // 防退化因果说明: 主理人始终处于“代码之上”的抽象管控层，裁决卡与批判报告中严禁泄漏代码块、原始堆栈、Unified Diff 或多行源码片段（ZERO_CODE_CONTRACT_VIOLATION / ARCHITECTURE.md §2.5）。
  for (const rule of CODE_FENCE_PATTERNS) {
    if (rule.re.test(str)) {
      violations.push(`${pathLabel}: forbidden code fence (${rule.id})`);
    }
  }
  for (const rule of STACK_TRACE_PATTERNS) {
    if (rule.re.test(str)) {
      violations.push(`${pathLabel}: forbidden raw stack trace (${rule.id})`);
    }
  }
  for (const rule of UNIFIED_DIFF_PATTERNS) {
    if (rule.re.test(str)) {
      violations.push(`${pathLabel}: forbidden unified raw diff (${rule.id})`);
    }
  }
  for (const rule of SOURCE_CODE_DECLARATION_PATTERNS) {
    if (rule.re.test(str)) {
      violations.push(`${pathLabel}: forbidden raw source code snippet (${rule.id})`);
    }
  }

  const lines = str.split(/\r?\n/);
  if (lines.length >= 2) {
    let codeLineCount = 0;
    let hasBraceOrSemicolon = false;
    for (const line of lines) {
      if (CODE_STATEMENT_LINE_RE.test(line)) {
        codeLineCount += 1;
        if (/[{};]/.test(line)) hasBraceOrSemicolon = true;
      }
    }
    if (codeLineCount >= 2 && hasBraceOrSemicolon) {
      violations.push(`${pathLabel}: forbidden multi-line raw source code block (${codeLineCount} code lines)`);
    }
  }
}

/**
 * Recursively inspects Master-facing strings/objects and rejects Markdown code
 * fences, raw stack traces, unified diffs, and raw source code snippets.
 */
export function validateZeroCodePayload(payloadOrText) {
  const violations = [];
  const seen = new WeakSet();

  const walk = (node, currentPath) => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      scanStringForCodeViolations(node, currentPath, violations);
      return;
    }
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], `${currentPath}[${i}]`);
      }
      return;
    }

    for (const [k, v] of Object.entries(node)) {
      walk(v, currentPath ? `${currentPath}.${k}` : k);
    }
  };

  walk(payloadOrText, "payload");
  return {
    valid: violations.length === 0,
    violations,
  };
}

function assertZeroCodeOrThrow(payload, contextLabel) {
  const check = validateZeroCodePayload(payload);
  if (!check.valid) {
    // 防退化因果说明: 在持久化或返回《主理人例外裁决卡》与《终态批判报告》前做硬门禁校验，命中任何代码或堆栈立即抛出 ZERO_CODE_CONTRACT_VIOLATION，绝不将底层代码噪点推给主理人。
    throw createCodedError(
      "ZERO_CODE_CONTRACT_VIOLATION",
      `${contextLabel} violated the Master zero-code abstraction boundary: ${check.violations.join("; ")}`,
      { violations: check.violations }
    );
  }
}

function normalizeRulingOptions(rawOptions, fallbackClaimType) {
  const cleaned = [];
  if (Array.isArray(rawOptions)) {
    for (let i = 0; i < rawOptions.length && cleaned.length < 3; i++) {
      const item = rawOptions[i];
      if (!item || typeof item !== "object") continue;
      const optionId = String(item.optionId || item.id || `opt_${i + 1}`).trim();
      const label = String(item.label || item.title || `Option ${i + 1}`).trim();
      const tradeoff = String(item.tradeoff || item.cost || "Requires explicit scope or constraint adjustment.").trim();
      const impact = String(item.impact || item.effect || "Resumes autonomous execution from the frozen anchor.").trim();
      if (optionId && label) {
        cleaned.push({ optionId, label, tradeoff, impact });
      }
    }
  }

  if (cleaned.length >= 2) {
    return cleaned.slice(0, 3);
  }

  const defaults = [
    {
      optionId: "opt_waive_conflict_constraint",
      label:
        fallbackClaimType === "irreversible_tradeoff"
          ? "Approve primary business direction and continue"
          : "Waive the conflicting constraint incrementally and resume",
      tradeoff: "Relaxes the explicitly flagged constraint while keeping all other sealed locks active.",
      impact: "Hot-injects an incremental amendment and resumes immediately from the frozen anchor without rerunning unlocked locks.",
    },
    {
      optionId: "opt_adjust_scope_and_keep_lock",
      label: "Preserve original constraint and adjust task scope",
      tradeoff: "Narrows or re-routes the deliverable to honor the original constraint strictly.",
      impact: "Injects updated scope guidance into the sealed contract and resumes from the frozen anchor.",
    },
    {
      optionId: "opt_terminate_run",
      label: "Terminate run and seal attribution report",
      tradeoff: "Ends autonomous progress before delivery.",
      impact: "Transitions to halted state and preserves the full causal ledger for review.",
    },
  ];

  for (const def of defaults) {
    if (cleaned.length >= 2) break;
    if (!cleaned.some((o) => o.optionId === def.optionId)) {
      cleaned.push(def);
    }
  }
  return cleaned.slice(0, 3);
}

/**
 * Governance hub orchestrating the 3-Stage Anti-Disturbance Funnel,
 * Zero-Compute Indefinite Ruling Suspension / Hot-Injection Resume,
 * Fail-Closed No-Clean-Verifier Escalation, and Two-Phase Spine-First Neutral Critic.
 */
export class RulingCriticHub {
  constructor({
    runPaths,
    dispatchAdapter,
    worktreeManager = null,
    causalLedger = null,
    nowFn = Date.now,
    falseConflictPenaltyDelta = DEFAULT_FALSE_CONFLICT_ENTROPY_DELTA,
    maxCriticDrawers = DEFAULT_MAX_DRAWERS_PER_OPEN,
    maxSpineProjectionChars = DEFAULT_MAX_SPINE_PROJECTION_CHARS,
  } = {}) {
    this.runPaths = runPaths || null;
    this.dispatchAdapter = dispatchAdapter || null;
    this.worktreeManager = worktreeManager || null;
    this.causalLedger = causalLedger || (this.runPaths ? new CausalLedgerService({ runPaths: this.runPaths, nowFn }) : null);
    this.nowFn = typeof nowFn === "function" ? nowFn : Date.now;
    this.falseConflictPenaltyDelta = Math.max(
      1,
      Math.floor(Number(falseConflictPenaltyDelta) || DEFAULT_FALSE_CONFLICT_ENTROPY_DELTA)
    );
    this.maxCriticDrawers = Math.max(
      1,
      Math.floor(Number(maxCriticDrawers) || DEFAULT_MAX_DRAWERS_PER_OPEN)
    );
    this.maxSpineProjectionChars = Math.max(
      512,
      Math.floor(Number(maxSpineProjectionChars) || DEFAULT_MAX_SPINE_PROJECTION_CHARS)
    );
  }

  _nowIso() {
    return new Date(this.nowFn()).toISOString();
  }

  _makeId(prefix) {
    return `${prefix}_${Math.max(0, Number(this.nowFn())).toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  }

  _assertReady(methodName, { requireDispatch = false } = {}) {
    if (!this.runPaths || !this.runPaths.runDir) {
      throw createCodedError(
        "MISSING_RUN_PATHS",
        `RulingCriticHub.${methodName}() requires a valid resolved runPaths object.`
      );
    }
    if (!this.causalLedger) {
      this.causalLedger = new CausalLedgerService({ runPaths: this.runPaths, nowFn: this.nowFn });
    }
    if (requireDispatch && (!this.dispatchAdapter || typeof this.dispatchAdapter.dispatchIsolatedAgent !== "function")) {
      throw createCodedError(
        "MISSING_DISPATCH_ADAPTER",
        `RulingCriticHub.${methodName}() requires a valid dispatchAdapter with dispatchIsolatedAgent().`
      );
    }
  }

  _restoreOrchestratingSubPhase() {
    mutateRunState(this.runPaths, (s) => {
      if (
        s.status === FLOW_STATES.AUTONOMOUS &&
        s.subPhase === FLOW_SUBPHASES.REFUTATION_PROBING
      ) {
        s.subPhase = FLOW_SUBPHASES.ORCHESTRATING;
        s.updatedAt = this._nowIso();
      }
      return s;
    });
  }

  async _freezeAnchorSnapshot(label) {
    let freezeRes = null;
    if (this.worktreeManager && typeof this.worktreeManager.freezeRulingAnchor === "function") {
      freezeRes = await this.worktreeManager.freezeRulingAnchor({ label });
    }
    const currentState = loadRunState(this.runPaths);
    const frozenAnchorId =
      freezeRes?.anchor?.anchorId ||
      freezeRes?.anchorId ||
      currentState?.worktreeAnchors?.latestCleanroomAnchorId ||
      null;
    const frozenWorkspaceHash =
      freezeRes?.anchor?.workspaceHash ||
      freezeRes?.workspaceHash ||
      computeSafeWorkspaceHash(this.runPaths.workspaceDir).hash;

    return { frozenAnchorId, frozenWorkspaceHash, freezeRes };
  }

  /**
   * 3-Stage Anti-Disturbance Funnel (ARCHITECTURE.md §2.5 & §3.2 Link 4 / Redline #7):
   *   Stage 1: Reject routine tool/compile/test/config/subpath failures internally (ZERO probe, ZERO Master interruption).
   *   Stage 2: Dispatch strictly clean read-only heterogeneous Refutation Probe; if refuted, penalize entropy & stay autonomous.
   *   Stage 3: If confirmed, freeze anchor, have clean heterogeneous Critic emit zero-code MasterRulingCard, and enter indefinite zero-compute `awaiting_ruling`.
   */
  async evaluateEscalationRequest({
    claimType = "",
    proposition = "",
    userConstraintRef = null,
    claimedDeadlock = "",
    evidenceSummary = "",
    hostVendor = null,
  } = {}) {
    this._assertReady("evaluateEscalationRequest");
    const state = loadRunState(this.runPaths);

    const rawClaimType = String(claimType || "").trim();
    const canonicalClaimType = CANONICAL_ESCALATION_CLAIM_TYPES[rawClaimType.toLowerCase()] || null;
    const cleanProposition = String(proposition || "").trim();
    const cleanConstraintRef = userConstraintRef ? String(userConstraintRef).trim() : null;
    const cleanDeadlock = String(claimedDeadlock || "").trim();
    const cleanEvidenceSummary = String(evidenceSummary || "").trim();

    // =========================================================================
    // STAGE 1: Routine Failure Internal Absorption (Zero Probe, Zero Interruption)
    // =========================================================================
    // 防退化因果说明: 普通工具报错、编译/单测/配置失败或局部动态路径受阻必须在法则膜第一层漏斗当场拦截回内部自愈，绝不派发反证探针或打扰主理人（Redline #7 / ARCHITECTURE.md §2.5）。
    if (!canonicalClaimType || !cleanProposition) {
      const reason = !canonicalClaimType
        ? `Claim type '${rawClaimType || "unspecified"}' is a routine internal failure; only explicit 'constraint_conflict' or 'irreversible_tradeoff' claims may enter Stage 2 refutation probing.`
        : "Escalation request is missing an explicit constraint conflict or irreversible business tradeoff proposition; resolve internally.";
      return {
        ok: true,
        escalated: false,
        stage: 1,
        code: "ROUTINE_FAILURE_STAY_INTERNAL",
        status: state.status,
        reason,
        claimType: rawClaimType,
        probeDispatched: false,
      };
    }

    this._assertReady("evaluateEscalationRequest", { requireDispatch: true });

    const effectivePollutedVendors = [
      ...new Set(
        [...(state.writePollutedVendors || []), ...(hostVendor ? [hostVendor] : [])]
          .map(normalizeVendor)
          .filter(Boolean)
      ),
    ];

    // =========================================================================
    // STAGE 2: Heterogeneous Read-Only Refutation Probe
    // =========================================================================
    transitionRunState(this.runPaths, "start_refutation_probe", {
      reason: `Stage 2 heterogeneous read-only refutation probe for ${canonicalClaimType}`,
      nowIso: this._nowIso(),
    });

    const spineProjection = this.causalLedger.buildSpineProjection({ maxChars: 6000 });
    const wsSnapshot = computeSafeWorkspaceHash(this.runPaths.workspaceDir);

    const probeSystemPrompt = [
      "You are an independent, read-only heterogeneous Refutation Probe inside the Agent Flow v2 control plane.",
      "Your sole job is to REFUTE the executing agent's deadlock or conflict escalation claim if ANY lawful solution exists that honors ALL sealed user constraints.",
      "Do NOT modify any files. Inspect objective contract rules and workspace facts critically.",
      "Return ONLY a JSON object with keys: verdict ('REFUTED' or 'CONFIRMED'), refuted (boolean), reasoning (string), breakthroughClue (string|null), confirmedConflictRootCause (string|null).",
    ].join(" ");

    const probePrompt = JSON.stringify(
      {
        task: "refutation_probe",
        claimType: canonicalClaimType,
        proposition: cleanProposition,
        userConstraintRef: cleanConstraintRef,
        claimedDeadlock: cleanDeadlock,
        evidenceSummary: cleanEvidenceSummary,
        sealedContract: {
          intentSummary: state.anchorContract?.intentSummary || "",
          locks: (state.anchorContract?.locks || []).map((l) => ({
            lockId: l.lockId,
            kind: l.kind,
            label: l.label,
            required: l.required,
            waivedByAmendmentId: l.waivedByAmendmentId || null,
          })),
          forbiddenZones: state.anchorContract?.forbiddenZones || [],
          vendorConstraints: state.anchorContract?.vendorConstraints || {},
          exitCriteria: state.anchorContract?.exitCriteria || [],
        },
        workspaceHash: wsSnapshot.hash,
        spineProjection: spineProjection.text,
      },
      null,
      2
    );

    let probeRes;
    try {
      // 防退化因果说明: 反证探针必须强制 requireCleanVendor: true 且 isolationMode: "read-only"，物理回避所有写污染厂商（writePollutedVendors），杜绝执行方自证死锁合法甩锅。
      probeRes = await this.dispatchAdapter.dispatchIsolatedAgent(this.runPaths.workspaceDir, {
        prompt: probePrompt,
        systemPrompt: probeSystemPrompt,
        roleId: "reviewer",
        isolationMode: "read-only",
        requireCleanVendor: true,
        allowSingleVendorCleanroom:
          state.anchorContract?.executionTopology?.independencePolicy ===
          INDEPENDENCE_POLICIES.SINGLE_VENDOR_CLEANROOM_FALLBACK,
        writePollutedVendors: effectivePollutedVendors,
        metadata: {
          phase: "refutation_probe",
          runId: this.runPaths.runId,
          claimType: canonicalClaimType,
        },
      });
    } catch (err) {
      if (err?.code === "NO_CLEAN_HETEROGENEOUS_VENDOR") {
        // 防退化因果说明: 无纯净异构厂商可执行反证探针时严禁静默降级为同宗探针，必须 fail-closed 转入 escalateNoCleanVerifier 由主理人知情裁决。
        return this.escalateNoCleanVerifier({
          reason:
            err.message ||
            "No clean heterogeneous vendor is available to run an independent refutation probe.",
          pollutedVendors: err?.details?.pollutedVendors || effectivePollutedVendors,
        });
      }
      this._restoreOrchestratingSubPhase();
      throw err;
    }

    if (!probeRes?.ok) {
      if (probeRes?.errorCode === "NO_CLEAN_HETEROGENEOUS_VENDOR") {
        return this.escalateNoCleanVerifier({
          reason:
            probeRes.error ||
            "No clean heterogeneous vendor is available to run an independent refutation probe.",
          pollutedVendors: effectivePollutedVendors,
        });
      }
      // Restore orchestrating subPhase so operational probe error never strands state machine in refutation_probing
      this._restoreOrchestratingSubPhase();
      throw createCodedError(
        "REFUTATION_PROBE_FAILED",
        `Heterogeneous refutation probe failed: ${probeRes?.error || "unknown dispatch error"}`
      );
    }

    const probeParsed = parseDispatchJson(probeRes);
    const rawVerdict = String(probeParsed.verdict || "").trim().toUpperCase();
    // 防退化因果说明: 仅当异构只读探针明确返回 CONFIRMED（且非 refuted）时才准许进入第三层惊动主理人；任何含糊结论或 REFUTED 一律按证伪处理弹回内部。
    const isConfirmed =
      (rawVerdict === "CONFIRMED" || probeParsed.confirmed === true) &&
      rawVerdict !== "REFUTED" &&
      probeParsed.refuted !== true;

    const probeVerdict = isConfirmed ? "CONFIRMED" : "REFUTED";
    const breakthroughClue = isConfirmed
      ? null
      : String(
          probeParsed.breakthroughClue ||
            probeParsed.lawfulSolution ||
            probeParsed.clue ||
            probeParsed.reasoning ||
            "Independent probe found a lawful path satisfying all sealed user constraints."
        ).trim();

    const probeNowIso = this._nowIso();
    const probeDrawer = writeEvidenceDrawer(this.runPaths, {
      kind: "refutation_probe",
      source: "ruling_critic_hub",
      summary: `Refutation probe (${probeRes.vendor || "clean"}) verdict: ${probeVerdict}`,
      payload: {
        claimType: canonicalClaimType,
        proposition: cleanProposition,
        userConstraintRef: cleanConstraintRef,
        claimedDeadlock: cleanDeadlock,
        probeVendor: probeRes.vendor || null,
        probeTarget: probeRes.target || null,
        verdict: probeVerdict,
        refuted: !isConfirmed,
        breakthroughClue,
        parsedOutput: probeParsed,
        outputText: probeRes.outputText || "",
      },
      nowIso: probeNowIso,
    });

    appendSpineEvent(this.runPaths, {
      type: SPINE_EVENT_TYPES.REFUTATION_PROBE_RESULT,
      actorRole: "probe",
      actorVendor: probeRes.vendor || null,
      summary: clipSpineSummary(
        `Refutation probe ${probeVerdict} ${canonicalClaimType}: ${
          isConfirmed
            ? probeParsed.confirmedConflictRootCause || cleanProposition
            : breakthroughClue
        }`
      ),
      evidenceRefs: [probeDrawer.evidenceId],
      meta: {
        verdict: probeVerdict,
        refuted: !isConfirmed,
        claimType: canonicalClaimType,
      },
      nowIso: probeNowIso,
    });

    if (!isConfirmed) {
      // Branch 2A: False conflict refuted -> bounce back to autonomous(orchestrating) + penalize entropy budget
      transitionRunState(this.runPaths, "probe_refuted", {
        reason: `False conflict claim refuted by clean read-only probe (${probeRes.vendor || "clean"}).`,
        nowIso: this._nowIso(),
      });

      // 防退化因果说明: 假冲突甩锅被反证探针戳穿时必须实质罚扣进展熵预算（FALSE_CONFLICT_REFUTED），防止执行体无限试探骚扰主理人；预算归零立即硬熔断止损。
      const penaltyRes = deductEntropyBudget(this.runPaths, {
        delta: this.falseConflictPenaltyDelta,
        code: "FALSE_CONFLICT_REFUTED",
        reason: `False conflict claim refuted by heterogeneous probe (${probeRes.vendor || "clean"})`,
        evidenceId: probeDrawer.evidenceId,
        nowIso: this._nowIso(),
      });

      let finalStatus = FLOW_STATES.AUTONOMOUS;
      if (penaltyRes.exhausted) {
        const haltIso = this._nowIso();
        transitionRunState(this.runPaths, "circuit_break", {
          reason: "PROGRESS_ENTROPY_EXHAUSTED",
          nowIso: haltIso,
        });
        appendSpineEvent(this.runPaths, {
          type: SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED,
          actorRole: "membrane",
          summary:
            "Hard circuit breaker tripped: progress entropy exhausted after repeated false conflict escalations.",
          evidenceRefs: [probeDrawer.evidenceId],
          meta: {
            code: "PROGRESS_ENTROPY_EXHAUSTED",
            trigger: "FALSE_CONFLICT_REFUTED",
          },
          nowIso: haltIso,
        });
        finalStatus = FLOW_STATES.HALTED;
      }

      return {
        ok: true,
        escalated: false,
        stage: 2,
        code: "FALSE_CONFLICT_REFUTED",
        status: finalStatus,
        probeVendor: probeRes.vendor || null,
        probeEvidenceId: probeDrawer.evidenceId,
        breakthroughClue,
        entropyBudget: penaltyRes.entropyBudget,
        circuitBreakerTripped: Boolean(penaltyRes.exhausted),
      };
    }

    // =========================================================================
    // STAGE 3: Probe Confirmed True Conflict -> Zero-Code MasterRulingCard
    //          + Indefinite Zero-Compute Silent Freeze
    // =========================================================================
    const { frozenAnchorId, frozenWorkspaceHash } = await this._freezeAnchorSnapshot(
      "ruling_freeze"
    );

    const criticSystemPrompt = [
      "You are an independent, read-only heterogeneous Neutral Critic synthesizing a Master Ruling Card for a human project owner.",
      "CRITICAL ZERO-CODE RULE: The owner works strictly ABOVE code. NEVER include Markdown code fences, stack traces, unified diffs, file line traces, or source code snippets.",
      "Explain the verified conflict root cause purely in business/architecture terms and provide 2 to 3 clear decision options.",
      "Return ONLY JSON: { title: string, conflictRootCause: string, options: [{ optionId: string, label: string, tradeoff: string, impact: string }] }.",
    ].join(" ");

    const criticPrompt = JSON.stringify(
      {
        task: "synthesize_master_ruling_card",
        claimType: canonicalClaimType,
        proposition: cleanProposition,
        userConstraintRef: cleanConstraintRef,
        claimedDeadlock: cleanDeadlock,
        probeConfirmation: {
          probeVendor: probeRes.vendor || null,
          confirmedConflictRootCause:
            probeParsed.confirmedConflictRootCause || probeParsed.reasoning || cleanProposition,
        },
        sealedContract: {
          intentSummary: state.anchorContract?.intentSummary || "",
          locks: (state.anchorContract?.locks || []).map((l) => ({
            lockId: l.lockId,
            kind: l.kind,
            label: l.label,
          })),
          forbiddenZones: state.anchorContract?.forbiddenZones || [],
        },
        frozenAnchorId,
        frozenWorkspaceHash,
      },
      null,
      2
    );

    let criticRes;
    try {
      // 防退化因果说明: 出具《主理人例外裁决卡》的中立批判官同样必须 strictly clean + read-only，严禁写污染厂商自写裁决选项诱导主理人。
      criticRes = await this.dispatchAdapter.dispatchIsolatedAgent(this.runPaths.workspaceDir, {
        prompt: criticPrompt,
        systemPrompt: criticSystemPrompt,
        roleId: "reviewer",
        isolationMode: "read-only",
        requireCleanVendor: true,
        allowSingleVendorCleanroom:
          state.anchorContract?.executionTopology?.independencePolicy ===
          INDEPENDENCE_POLICIES.SINGLE_VENDOR_CLEANROOM_FALLBACK,
        writePollutedVendors: effectivePollutedVendors,
        metadata: {
          phase: "ruling_card_synthesis",
          runId: this.runPaths.runId,
          claimType: canonicalClaimType,
        },
      });
    } catch (err) {
      if (err?.code === "NO_CLEAN_HETEROGENEOUS_VENDOR") {
        return this.escalateNoCleanVerifier({
          reason:
            err.message ||
            "No clean heterogeneous vendor is available to synthesize the Master Ruling Card.",
          pollutedVendors: err?.details?.pollutedVendors || effectivePollutedVendors,
        });
      }
      this._restoreOrchestratingSubPhase();
      throw err;
    }

    if (!criticRes?.ok) {
      if (criticRes?.errorCode === "NO_CLEAN_HETEROGENEOUS_VENDOR") {
        return this.escalateNoCleanVerifier({
          reason:
            criticRes.error ||
            "No clean heterogeneous vendor is available to synthesize the Master Ruling Card.",
          pollutedVendors: effectivePollutedVendors,
        });
      }
      this._restoreOrchestratingSubPhase();
      throw createCodedError(
        "CRITIC_DISPATCH_FAILED",
        `Neutral Critic failed while synthesizing MasterRulingCard: ${criticRes?.error || "unknown error"}`
      );
    }

    const criticParsed = parseDispatchJson(criticRes);
    const rulingNowIso = this._nowIso();
    const rulingId = this._makeId("rul");

    const rulingCard = {
      schemaVersion: "ruling-card/v2",
      rulingId,
      runId: this.runPaths.runId,
      createdAt: rulingNowIso,
      claimType: canonicalClaimType,
      title: String(
        criticParsed.title ||
          (canonicalClaimType === "irreversible_tradeoff"
            ? "Master Ruling Required: Irreversible Business Tradeoff"
            : "Master Ruling Required: Verified User Constraint Conflict")
      ).trim(),
      conflictRootCause: String(
        criticParsed.conflictRootCause ||
          criticParsed.rootCause ||
          probeParsed.confirmedConflictRootCause ||
          cleanProposition
      ).trim(),
      options: normalizeRulingOptions(criticParsed.options, canonicalClaimType),
      // 防退化因果说明: 无限期零算力静默定格铁律（ARCHITECTURE.md §3.2 链路四）——挂起待裁决态强制 timeoutMs: null、backgroundPolling: false、preserveUnlockedTokens: true，绝不启动轮询定时器或擅自超时封账。
      suspensionPolicy: "indefinite_zero_compute_silent_freeze",
      timeoutMs: null,
      backgroundPolling: false,
      preserveUnlockedTokens: true,
      frozenAnchorId,
      frozenWorkspaceHash,
      probeVendor: probeRes.vendor || null,
      criticVendor: criticRes.vendor || null,
    };

    try {
      assertZeroCodeOrThrow(rulingCard, "MasterRulingCard");
      if (criticParsed && typeof criticParsed === "object" && Object.keys(criticParsed).length > 0) {
        assertZeroCodeOrThrow(criticParsed, "MasterRulingCard(rawCriticPayload)");
      } else if (typeof criticRes.outputText === "string" && criticRes.outputText.trim().length > 0) {
        assertZeroCodeOrThrow(criticRes.outputText, "MasterRulingCard(rawCriticText)");
      }
    } catch (err) {
      // 防退化因果说明: 若批判官违规输出代码或堆栈导致 ZERO_CODE_CONTRACT_VIOLATION，必须阻止进入 awaiting_ruling 并将子阶段复位回 orchestrating，允许以合规摘要重试而不卡死状态机。
      this._restoreOrchestratingSubPhase();
      throw err;
    }

    const cardDrawer = writeEvidenceDrawer(this.runPaths, {
      kind: "master_ruling_card",
      source: "ruling_critic_hub",
      summary: rulingCard.title,
      payload: rulingCard,
      nowIso: rulingNowIso,
    });

    appendSpineEvent(this.runPaths, {
      type: SPINE_EVENT_TYPES.RULING_SUSPENDED,
      actorRole: "critic",
      actorVendor: criticRes.vendor || null,
      summary: clipSpineSummary(
        `Suspended in indefinite zero-compute freeze for Master ruling '${rulingId}': ${rulingCard.title}`
      ),
      evidenceRefs: [probeDrawer.evidenceId, cardDrawer.evidenceId],
      meta: {
        rulingId,
        claimType: canonicalClaimType,
        frozenAnchorId,
        zeroComputeMode: true,
        timeoutMs: null,
      },
      nowIso: rulingNowIso,
    });

    suspendForMasterRuling(this.runPaths, {
      rulingId,
      reason:
        canonicalClaimType === "irreversible_tradeoff"
          ? "IRREVERSIBLE_BUSINESS_TRADEOFF"
          : "GENUINE_CONSTRAINT_CONFLICT",
      frozenAnchorId,
      frozenWorkspaceHash,
      probeEvidenceId: probeDrawer.evidenceId,
      rulingCardEvidenceId: cardDrawer.evidenceId,
      rulingCard,
      event: "probe_confirmed",
      nowIso: rulingNowIso,
    });

    return {
      ok: true,
      escalated: true,
      stage: 3,
      status: FLOW_STATES.AWAITING_RULING,
      rulingId,
      probeVendor: probeRes.vendor || null,
      criticVendor: criticRes.vendor || null,
      probeEvidenceId: probeDrawer.evidenceId,
      rulingCardEvidenceId: cardDrawer.evidenceId,
      frozenAnchorId,
      frozenWorkspaceHash,
      rulingCard,
      zeroComputeMode: true,
      timeoutMs: null,
      backgroundPolling: false,
    };
  }

  /**
   * Fail-closed escalation when all configured model vendors are write-polluted
   * (`NO_CLEAN_HETEROGENEOUS_VENDOR`). Never falls back to self-review!
   */
  async escalateNoCleanVerifier({ reason = "", pollutedVendors = [] } = {}) {
    this._assertReady("escalateNoCleanVerifier");
    const state = loadRunState(this.runPaths);
    const mergedPolluted = [
      ...new Set(
        [...(state.writePollutedVendors || []), ...(Array.isArray(pollutedVendors) ? pollutedVendors : [])]
          .map(normalizeVendor)
          .filter(Boolean)
      ),
    ].sort();

    const { frozenAnchorId, frozenWorkspaceHash } = await this._freezeAnchorSnapshot(
      "no_clean_verifier_freeze"
    );

    const nowIso = this._nowIso();
    const rulingId = this._makeId("rul");
    const cleanReason = String(
      reason ||
        "Every configured model vendor has participated in write actions during this run, leaving no clean heterogeneous vendor for impartial verification."
    ).trim();

    // 防退化因果说明: 全员写污染导致无纯净异构考官时，严禁调用已污染厂商起草裁决卡或降级自审；由控制面确定性生成零代码风险说明卡并静默定格等待主理人知情拍板（ARCHITECTURE.md §3.2 链路三 / Redline #4）。
    const rulingCard = {
      schemaVersion: "ruling-card/v2",
      rulingId,
      runId: this.runPaths.runId,
      createdAt: nowIso,
      claimType: "no_clean_verifier",
      title: "Independent Review Blocked: All Configured Vendors Are Write-Polluted",
      conflictRootCause: `${cleanReason} Write-participating vendors in this run: ${mergedPolluted.join(", ") || "none"}. Self-review is strictly forbidden without explicit Master waiver.`,
      options: [
        {
          optionId: "opt_enable_fresh_vendor",
          label: "Enable an additional unpolluted vendor",
          tradeoff: "Requires enabling or authenticating one clean vendor outside the write-participating set before resuming.",
          impact: "Preserves 100% independent cross-vendor blind verification with zero governance downgrade.",
        },
        {
          optionId: "opt_grant_master_waiver",
          label: "Grant explicit one-time Master waiver",
          tradeoff: "Accepts self-check blind-spot risk under an explicit auditable Master override.",
          impact: "Hot-injects an explicit waiver amendment and resumes from the frozen anchor without rerunning unlocked locks.",
        },
        {
          optionId: "opt_terminate_run",
          label: "Terminate and close this run",
          tradeoff: "Halts autonomous execution without final delivery sign-off.",
          impact: "Transitions to halted state and seals the immutable causal ledger.",
        },
      ],
      suspensionPolicy: "indefinite_zero_compute_silent_freeze",
      timeoutMs: null,
      backgroundPolling: false,
      preserveUnlockedTokens: true,
      pollutedVendors: mergedPolluted,
      frozenAnchorId,
      frozenWorkspaceHash,
    };

    assertZeroCodeOrThrow(rulingCard, "NoCleanVerifierMasterRulingCard");

    const cardDrawer = writeEvidenceDrawer(this.runPaths, {
      kind: "no_clean_verifier_ruling_card",
      source: "ruling_critic_hub",
      summary: rulingCard.title,
      payload: rulingCard,
      nowIso,
    });

    appendSpineEvent(this.runPaths, {
      type: SPINE_EVENT_TYPES.RULING_SUSPENDED,
      actorRole: "membrane",
      summary: clipSpineSummary(
        `Fail-closed suspension '${rulingId}': no clean heterogeneous vendor available (polluted: ${mergedPolluted.join(", ") || "none"}).`
      ),
      evidenceRefs: [cardDrawer.evidenceId],
      meta: {
        rulingId,
        code: "NO_CLEAN_HETEROGENEOUS_VENDOR",
        pollutedVendors: mergedPolluted,
        frozenAnchorId,
        zeroComputeMode: true,
        timeoutMs: null,
      },
      nowIso,
    });

    suspendForMasterRuling(this.runPaths, {
      rulingId,
      reason: "NO_CLEAN_HETEROGENEOUS_VENDOR",
      frozenAnchorId,
      frozenWorkspaceHash,
      rulingCardEvidenceId: cardDrawer.evidenceId,
      rulingCard,
      event: "no_clean_verifier",
      nowIso,
    });

    return {
      ok: true,
      escalated: true,
      stage: 3,
      code: "NO_CLEAN_HETEROGENEOUS_VENDOR",
      status: FLOW_STATES.AWAITING_RULING,
      rulingId,
      pollutedVendors: mergedPolluted,
      frozenAnchorId,
      frozenWorkspaceHash,
      rulingCardEvidenceId: cardDrawer.evidenceId,
      rulingCard,
      zeroComputeMode: true,
      timeoutMs: null,
      backgroundPolling: false,
    };
  }

  /**
   * One-sentence Master hot-injection resume or explicit termination from
   * indefinite zero-compute `awaiting_ruling` suspension (Redline #7).
   */
  async applyMasterRuling({
    rulingId,
    action = "amend",
    selectedOptionId = null,
    masterDirective = "",
    waivedLockIds = [],
    addedLocks = [],
    updatedForbiddenZones = null,
    updatedVendorConstraints = null,
    overrideAllowCleanSelfCheck = false,
    generateCriticReportOnTerminate = false,
  } = {}) {
    this._assertReady("applyMasterRuling");
    const state = loadRunState(this.runPaths);

    if (state.status !== FLOW_STATES.AWAITING_RULING || !state.rulingSuspension?.active) {
      throw createCodedError(
        "INVALID_STATE_TRANSITION",
        `Cannot apply Master ruling when run is in state '${state.status}'.`
      );
    }

    const activeRulingId = state.rulingSuspension.rulingId;
    if (!rulingId || String(rulingId).trim() !== activeRulingId) {
      // 防退化因果说明: 必须精确核对挂起现场的 rulingId，禁止陈旧或串台裁决意外解冻当前运行态。
      throw createCodedError(
        "RULING_MISMATCH",
        `Provided rulingId '${String(rulingId ?? "")}' does not match active suspension '${activeRulingId}'.`
      );
    }

    const normalizedAction = String(action || "amend").trim().toLowerCase();
    if (normalizedAction !== "amend" && normalizedAction !== "terminate") {
      throw createCodedError(
        "INVALID_RULING_ACTION",
        `Unsupported Master ruling action '${normalizedAction}'; expected 'amend' or 'terminate'.`
      );
    }

    const frozenAnchorId = state.rulingSuspension.frozenAnchorId || null;
    const frozenWorkspaceHash = state.rulingSuspension.frozenWorkspaceHash || null;
    const preservedUnlockedLockIds = Object.entries(state.tokens || {})
      .filter(([, tok]) => tok && tok.state === TOKEN_STATES.UNLOCKED)
      .map(([lockId]) => lockId);

    const nowIso = this._nowIso();

    if (normalizedAction === "terminate") {
      const reasonText = masterDirective
        ? `Master terminated at ruling '${activeRulingId}': ${String(masterDirective).trim()}`
        : `Master terminated run at ruling '${activeRulingId}'`;

      transitionRunState(this.runPaths, "master_terminate", {
        reason: reasonText,
        nowIso,
      });

      const finalState = mutateRunState(this.runPaths, (s) => {
        s.rulingSuspension.active = false;
        s.rulingSuspension.resolvedAt = nowIso;
        s.rulingSuspension.resolutionAction = "terminate";
        s.rulingSuspension.selectedOptionId = selectedOptionId ? String(selectedOptionId) : null;
        s.updatedAt = nowIso;
        return s;
      });

      const termDrawer = writeEvidenceDrawer(this.runPaths, {
        kind: "master_ruling_termination",
        source: "master",
        summary: reasonText,
        payload: {
          rulingId: activeRulingId,
          action: "terminate",
          selectedOptionId: selectedOptionId ? String(selectedOptionId) : null,
          masterDirective: String(masterDirective || "").trim(),
          frozenAnchorId,
          frozenWorkspaceHash,
          terminatedAt: nowIso,
        },
        nowIso,
      });

      appendSpineEvent(this.runPaths, {
        type: SPINE_EVENT_TYPES.RULING_AMENDED,
        actorRole: "master",
        summary: clipSpineSummary(reasonText),
        evidenceRefs: [termDrawer.evidenceId],
        meta: {
          rulingId: activeRulingId,
          action: "terminate",
          selectedOptionId: selectedOptionId ? String(selectedOptionId) : null,
        },
        nowIso,
      });

      let criticReport = null;
      let criticSkippedReason = null;
      if (generateCriticReportOnTerminate === true && this.dispatchAdapter) {
        try {
          criticReport = await this.generateNeutralCriticReport({
            triggerReason: "master_terminate",
          });
        } catch (err) {
          if (err?.code === "NO_CLEAN_HETEROGENEOUS_VENDOR") {
            criticSkippedReason = err.code;
          } else {
            throw err;
          }
        }
      }

      return {
        ok: true,
        action: "terminate",
        status: FLOW_STATES.HALTED,
        rulingId: activeRulingId,
        frozenAnchorId,
        frozenWorkspaceHash,
        evidenceId: termDrawer.evidenceId,
        criticReport,
        ...(criticSkippedReason ? { criticSkippedReason } : {}),
        state: finalState,
      };
    }

    // Action === "amend": Hot-inject incremental amendment and preserve 100% of already-unlocked tokens
    const amendmentId = this._makeId("amd");
    // 防退化因果说明: 主理人拍板热注入增量条款续跑时，必须 100% 保留挂起前所有已点亮的能力令牌并锚定 frozenAnchorId，严禁清空已解锁状态迫使重跑前功（Redline #7 / ARCHITECTURE.md §3.2 链路四）。
    const { state: resumedState, amendment } = injectMasterRulingAmendment(this.runPaths, {
      amendmentId,
      rulingId: activeRulingId,
      selectedOptionId,
      masterDirective,
      waivedLockIds,
      addedLocks,
      updatedForbiddenZones,
      updatedVendorConstraints,
      overrideAllowCleanSelfCheck,
      nowIso,
    });

    const amendDrawer = writeEvidenceDrawer(this.runPaths, {
      kind: "master_ruling_amendment",
      source: "master",
      summary: `Hot-injected amendment '${amendmentId}' for ruling '${activeRulingId}'`,
      payload: {
        amendment,
        frozenAnchorId,
        frozenWorkspaceHash,
        preservedUnlockedLockIds,
      },
      nowIso,
    });

    appendSpineEvent(this.runPaths, {
      type: SPINE_EVENT_TYPES.RULING_AMENDED,
      actorRole: "master",
      summary: clipSpineSummary(
        `Master hot-injected amendment '${amendmentId}' for '${activeRulingId}' (waived=[${amendment.waivedLockIds.join(",")}], preservedUnlocked=${preservedUnlockedLockIds.length}).`
      ),
      evidenceRefs: [amendDrawer.evidenceId],
      meta: {
        rulingId: activeRulingId,
        amendmentId,
        action: "amend",
        selectedOptionId: amendment.selectedOptionId,
        waivedLockIds: amendment.waivedLockIds,
        addedLockIds: amendment.addedLockIds,
        frozenAnchorId,
        preservedUnlockedCount: preservedUnlockedLockIds.length,
      },
      nowIso,
    });

    return {
      ok: true,
      action: "amend",
      status: resumedState.status,
      subPhase: resumedState.subPhase,
      rulingId: activeRulingId,
      amendmentId,
      amendment,
      frozenAnchorId,
      frozenWorkspaceHash,
      preservedUnlockedLockIds,
      evidenceId: amendDrawer.evidenceId,
      state: resumedState,
    };
  }

  /**
   * Two-Phase Spine-First Neutral Critic Attribution (ARCHITECTURE.md §2.5 & §3.2 Link 5 / Redline #8):
   *   Phase 1 (Spine-Only): Feeds ONLY bounded Layer 1 Spine projection + chronological
   *     divergence candidate index (ZERO raw Layer 2 Drawer contents!) to a strictly clean
   *     read-only heterogeneous Critic to pin the earliest causal divergence and select
   *     bounded `requestedEvidenceIds` (<= maxDrawers).
   *   Phase 2 (Targeted Drawers): Opens ONLY the requested SHA-256 verified Drawers via
   *     `causalLedger.fetchTargetedEvidence`, feeds ONLY those Drawers to the clean Critic,
   *     enforces `validateZeroCodePayload` on the final report, seals it into Layer 2 Drawer
   *     + Layer 1 Spine, and updates `state.criticReport` atomically.
   */
  async generateNeutralCriticReport({
    triggerReason = null,
    maxDrawers = null,
    maxSpineChars = null,
  } = {}) {
    this._assertReady("generateNeutralCriticReport", { requireDispatch: true });
    const state = loadRunState(this.runPaths);
    const effectiveTriggerReason = String(
      triggerReason ||
        state.haltReason ||
        (state.status === FLOW_STATES.DELIVERED ? "post_delivery_audit" : "run_attribution")
    ).trim();

    const drawerCap = Math.max(1, Math.floor(Number(maxDrawers) || this.maxCriticDrawers));
    const spineCharCap = Math.max(
      512,
      Math.floor(Number(maxSpineChars) || this.maxSpineProjectionChars)
    );

    const integrity = this.causalLedger.verifyIntegrity();
    const projection = this.causalLedger.buildSpineProjection({ maxChars: spineCharCap });
    const candidates = this.causalLedger.traceFirstDivergenceCandidates();
    const pollutedVendors = [...(state.writePollutedVendors || [])];

    // =========================================================================
    // PHASE 1: Spine-Only Divergence Pinning (ZERO Raw Drawer Contents!)
    // =========================================================================
    const phase1SystemPrompt = [
      "You are an independent, read-only heterogeneous Neutral Critic (Phase 1: Spine-Only Divergence Pinning).",
      "Inspect the Layer 1 Causal Spine chronologically from the earliest events forward. Resist recency bias: do NOT mistake the final surface crash step for the true root cause.",
      `Select at most ${drawerCap} targeted evidenceIds from Spine evidenceRefs to inspect in Phase 2.`,
      "Return ONLY JSON: { candidateRootCauseStepSeq: number, surfaceSymptomStepSeq: number, initialHypothesis: string, requestedEvidenceIds: string[] }.",
    ].join(" ");

    // 防退化因果说明: 中立批判官第一阶段强制仅喂入有界 Layer 1 因果拐点骨架与候选索引，严禁夹带任何 Layer 2 原始工具输出或报错堆栈，彻底阻断近因淹没（Redline #8 / ARCHITECTURE.md §2.5）。
    const phase1Payload = {
      phase: "phase_1_spine_only",
      triggerReason: effectiveTriggerReason,
      runStatus: state.status,
      haltReason: state.haltReason || null,
      ledgerIntact: Boolean(integrity.ok),
      writePollutedVendors: pollutedVendors,
      maxRequestedDrawers: drawerCap,
      sealedContractSummary: {
        intentSummary: state.anchorContract?.intentSummary || "",
        locks: (state.anchorContract?.locks || []).map((l) => ({
          lockId: l.lockId,
          kind: l.kind,
          label: l.label,
        })),
      },
      spineProjection: projection.text,
      divergenceCandidates: {
        earlyHypotheses: candidates.earlyHypotheses,
        denialsAndRevocations: candidates.denialsAndRevocations,
        verifications: candidates.verifications,
        rebrains: candidates.rebrains,
        terminalEvents: candidates.terminalEvents,
      },
    };

    const allowSingleVendorCleanroom =
      state.anchorContract?.executionTopology?.independencePolicy ===
      INDEPENDENCE_POLICIES.SINGLE_VENDOR_CLEANROOM_FALLBACK;

    const phase1Res = await this.dispatchAdapter.dispatchIsolatedAgent(this.runPaths.workspaceDir, {
      prompt: JSON.stringify(phase1Payload, null, 2),
      systemPrompt: phase1SystemPrompt,
      roleId: "reviewer",
      isolationMode: "read-only",
      requireCleanVendor: true,
      allowSingleVendorCleanroom,
      writePollutedVendors: pollutedVendors,
      metadata: {
        phase: "critic_phase1_spine_only",
        runId: this.runPaths.runId,
        triggerReason: effectiveTriggerReason,
      },
    });

    if (!phase1Res?.ok) {
      throw createCodedError(
        "CRITIC_PHASE1_FAILED",
        `Neutral Critic Phase 1 (Spine-only) failed: ${phase1Res?.error || "unknown dispatch error"}`
      );
    }

    const p1Parsed = parseDispatchJson(phase1Res);
    let requestedIds;
    if (Array.isArray(p1Parsed.requestedEvidenceIds)) {
      requestedIds = [...new Set(p1Parsed.requestedEvidenceIds.map((id) => String(id).trim()).filter(Boolean))];
    } else {
      // Minimal default when Critic omits requestedEvidenceIds: earliest hypothesis drawer + latest terminal drawer
      const fallbackSet = new Set();
      const firstHypRef = candidates.earlyHypotheses.find((c) => c.evidenceRefs.length > 0)?.evidenceRefs[0];
      if (firstHypRef) fallbackSet.add(firstHypRef);
      const lastTermRef = [...candidates.terminalEvents, ...candidates.timeline]
        .reverse()
        .find((c) => c.evidenceRefs.length > 0)?.evidenceRefs[0];
      if (lastTermRef) fallbackSet.add(lastTermRef);
      requestedIds = [...fallbackSet];
    }

    // 防退化因果说明: 仅定向开启批判官在 Phase 1 指定的少量 Layer 2 抽屉（受 maxDrawers 上限与 SHA-256 防篡改双重门控），禁止全量抽屉倾倒。
    const opened =
      requestedIds.length > 0
        ? this.causalLedger.fetchTargetedEvidence(requestedIds, { maxDrawers: drawerCap })
        : { ok: true, count: 0, drawers: {} };

    // =========================================================================
    // PHASE 2: Targeted Drawer Verification & Final Zero-Code Attribution
    // =========================================================================
    const phase2SystemPrompt = [
      "You are an independent, read-only heterogeneous Neutral Critic (Phase 2: Targeted Drawer Verification & Zero-Code Attribution).",
      "Verify your Phase 1 root-cause candidate against the cryptographically verified Layer 2 targeted drawers below.",
      "Reject any uncorroborated verbal excuses from executing agents that contradict or lack objective Drawer evidence.",
      "CRITICAL ZERO-CODE RULE: Emit ZERO Markdown code fences, ZERO stack traces, ZERO unified diffs, and ZERO raw source code snippets.",
      "Return ONLY JSON: { rootCauseStepSeq: number, surfaceSymptomStepSeq: number, divergenceSummary: string, responsibleStage: string, responsibleVendor: string|null, uncorroboratedClaimsRejected: string[], nextRunLockAdjustments: string[] }.",
    ].join(" ");

    const phase2Payload = {
      phase: "phase_2_targeted_drawers",
      triggerReason: effectiveTriggerReason,
      ledgerIntact: Boolean(integrity.ok),
      phase1Assessment: {
        candidateRootCauseStepSeq: p1Parsed.candidateRootCauseStepSeq ?? null,
        surfaceSymptomStepSeq: p1Parsed.surfaceSymptomStepSeq ?? null,
        initialHypothesis: p1Parsed.initialHypothesis || "",
      },
      inspectedEvidenceIds: Object.keys(opened.drawers),
      targetedDrawers: opened.drawers,
    };

    const phase2Res = await this.dispatchAdapter.dispatchIsolatedAgent(this.runPaths.workspaceDir, {
      prompt: JSON.stringify(phase2Payload, null, 2),
      systemPrompt: phase2SystemPrompt,
      roleId: "reviewer",
      isolationMode: "read-only",
      requireCleanVendor: true,
      allowSingleVendorCleanroom,
      writePollutedVendors: pollutedVendors,
      preferredVendors: phase1Res.vendor ? [phase1Res.vendor] : [],
      metadata: {
        phase: "critic_phase2_targeted_drawers",
        runId: this.runPaths.runId,
        triggerReason: effectiveTriggerReason,
        inspectedEvidenceIds: Object.keys(opened.drawers),
      },
    });

    if (!phase2Res?.ok) {
      throw createCodedError(
        "CRITIC_PHASE2_FAILED",
        `Neutral Critic Phase 2 (targeted drawer attribution) failed: ${phase2Res?.error || "unknown dispatch error"}`
      );
    }

    const p2Parsed = parseDispatchJson(phase2Res);
    const nowIso = this._nowIso();
    const reportId = this._makeId("crit");

    const lastTimelineSeq =
      candidates.timeline.length > 0 ? candidates.timeline[candidates.timeline.length - 1].seq : null;

    const toNullableInt = (val) => {
      if (val === null || val === undefined || val === "") return null;
      const n = Number(val);
      return Number.isInteger(n) ? n : null;
    };

    const rootCauseStepSeq =
      toNullableInt(p2Parsed.rootCauseStepSeq) ??
      toNullableInt(p1Parsed.candidateRootCauseStepSeq);
    const surfaceSymptomStepSeq =
      toNullableInt(p2Parsed.surfaceSymptomStepSeq) ??
      toNullableInt(p1Parsed.surfaceSymptomStepSeq) ??
      lastTimelineSeq;

    const rawRespVendor = p2Parsed.responsibleVendor;
    const responsibleVendor =
      rawRespVendor && String(rawRespVendor).trim()
        ? normalizeVendor(String(rawRespVendor)) || String(rawRespVendor).trim()
        : null;

    const report = {
      schemaVersion: "critic-report/v2",
      reportId,
      runId: this.runPaths.runId,
      generatedAt: nowIso,
      triggerReason: effectiveTriggerReason,
      criticVendor: phase2Res.vendor || phase1Res.vendor || null,
      rootCauseStepSeq,
      surfaceSymptomStepSeq,
      divergenceSummary: String(
        p2Parsed.divergenceSummary ||
          p2Parsed.summary ||
          p1Parsed.initialHypothesis ||
          "Earliest causal divergence confirmed via Layer 1 Spine and targeted Layer 2 Drawers."
      ).trim(),
      responsibleStage: String(p2Parsed.responsibleStage || "autonomous").trim(),
      responsibleVendor,
      uncorroboratedClaimsRejected: Array.isArray(p2Parsed.uncorroboratedClaimsRejected)
        ? p2Parsed.uncorroboratedClaimsRejected.map((s) => String(s).trim()).filter(Boolean)
        : [],
      nextRunLockAdjustments: Array.isArray(p2Parsed.nextRunLockAdjustments)
        ? p2Parsed.nextRunLockAdjustments.map((s) => String(s).trim()).filter(Boolean)
        : [],
      inspectedEvidenceIds: Object.keys(opened.drawers),
      ledgerIntact: Boolean(integrity.ok),
    };

    assertZeroCodeOrThrow(report, "NeutralCriticReport");
    if (p2Parsed && typeof p2Parsed === "object" && Object.keys(p2Parsed).length > 0) {
      assertZeroCodeOrThrow(p2Parsed, "NeutralCriticReport(rawCriticPayload)");
    } else if (typeof phase2Res.outputText === "string" && phase2Res.outputText.trim().length > 0) {
      assertZeroCodeOrThrow(phase2Res.outputText, "NeutralCriticReport(rawCriticText)");
    }

    const reportDrawer = writeEvidenceDrawer(this.runPaths, {
      kind: "neutral_critic_report",
      source: "ruling_critic_hub",
      summary: `Neutral Critic attribution: rootCauseStepSeq=${String(rootCauseStepSeq)}`,
      payload: report,
      nowIso,
    });

    appendSpineEvent(this.runPaths, {
      type: SPINE_EVENT_TYPES.CRITIC_ATTRIBUTION,
      actorRole: "critic",
      actorVendor: report.criticVendor,
      stepRef: rootCauseStepSeq !== null ? `step-${rootCauseStepSeq}` : null,
      summary: clipSpineSummary(
        `Neutral Critic pinned root cause at seq #${String(rootCauseStepSeq)} (surface symptom #${String(surfaceSymptomStepSeq)}): ${report.divergenceSummary}`
      ),
      evidenceRefs: [reportDrawer.evidenceId, ...report.inspectedEvidenceIds],
      meta: {
        reportId,
        rootCauseStepSeq,
        surfaceSymptomStepSeq,
        responsibleStage: report.responsibleStage,
        responsibleVendor: report.responsibleVendor,
        ledgerIntact: report.ledgerIntact,
      },
      nowIso,
    });

    mutateRunState(this.runPaths, (s) => {
      s.criticReport = {
        evidenceId: reportDrawer.evidenceId,
        reportId,
        generatedAt: nowIso,
        criticVendor: report.criticVendor,
        rootCauseStepSeq: report.rootCauseStepSeq,
        surfaceSymptomStepSeq: report.surfaceSymptomStepSeq,
        summary: report.divergenceSummary,
        inspectedEvidenceIds: [...report.inspectedEvidenceIds],
        ledgerIntact: report.ledgerIntact,
      };
      s.updatedAt = nowIso;
      return s;
    });

    return {
      ok: true,
      ...report,
      evidenceId: reportDrawer.evidenceId,
      report,
    };
  }
}
