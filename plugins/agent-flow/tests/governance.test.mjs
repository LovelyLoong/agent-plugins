/**
 * Wave 2C Governance Test Suite for Agent Flow v2.
 *
 * Verifies:
 *   1. CausalLedgerService: two-layer hypothesis/inflection recording, anti-recency-bias
 *      bounded Spine projection, bulk-drawer rejection, integrity audit & divergence tracing
 *   2. validateZeroCodePayload: catches code fences, stack traces, unified diffs, raw
 *      multi-line source code snippets, and passes clean English/Chinese business prose
 *   3. 3-Stage Anti-Disturbance Funnel (Redline #7):
 *      - Stage 1 routine failure internal rejection (ZERO probe calls)
 *      - Stage 2 false-conflict refutation by clean read-only probe + entropy penalty + exhaustion break
 *      - Stage 3 genuine conflict -> zero-code MasterRulingCard + indefinite zero-compute freeze
 *        -> Master hot-injection resume preserving 100% of unlocked tokens
 *   4. Fail-closed escalateNoCleanVerifier (Redline #4 & #7) + Master waiver & termination options
 *   5. 40-Step failure chain Two-Phase Spine-First Neutral Critic (Redline #8):
 *      - Phase 1 receives ZERO raw Layer 2 logs, Phase 2 opens only targeted drawers (<= 8),
 *        pins rootCauseStepSeq === 6 in a zero-code report, and enforces bulk-dump & zero-code guards
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDispatchAdapter } from "../core/dispatch-adapter.mjs";
import { SPINE_EVENT_TYPES } from "../core/ledger-store.mjs";
import { resolveRunPaths } from "../core/paths.mjs";
import {
  FLOW_STATES,
  FLOW_SUBPHASES,
  LOCK_KINDS,
  TOKEN_STATES,
  initializeRunState,
  loadRunState,
  recordWritePollutedVendor,
  sealAnchorContract,
  transitionRunState,
  unlockCapabilityToken,
} from "../core/state-machine.mjs";
import { AgentFlowMcpServer } from "../mcp-server.mjs";
import { CausalLedgerService } from "../governance/causal-ledger.mjs";
import { RulingCriticHub, validateZeroCodePayload } from "../governance/ruling-critic-hub.mjs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockThreeVendorCapabilities() {
  return {
    ok: true,
    drivers: [
      { id: "claude-cli", available: true, supportsProviders: ["claude"] },
      { id: "codex-cli", available: true, supportsProviders: ["codex"] },
      { id: "agy-cli", available: true, supportsProviders: ["antigravity"] },
    ],
    roles: [
      {
        id: "reviewer",
        resolved: {
          target: { provider: "claude", model: "claude-opus-5-5" },
          fallbackTargets: [
            { provider: "codex", model: "gpt-6.2-astra" },
            { provider: "antigravity", model: "gemini-4-neon-high" },
          ],
        },
      },
      {
        id: "implementer",
        resolved: {
          target: { provider: "codex", model: "gpt-6.2-astra" },
          fallbackTargets: [
            { provider: "claude", model: "claude-opus-5-5" },
            { provider: "antigravity", model: "gemini-4-neon-high" },
          ],
        },
      },
    ],
    tierDefaults: {
      fast: { provider: "antigravity", model: "gemini-4-neon-high" },
    },
    activeCooldowns: {},
  };
}

function sampleContract() {
  return {
    intentSummary: "Upgrade serialization layer without touching kernel module",
    forbiddenZones: ["core/kernel/**"],
    vendorConstraints: { lock_compile: "anthropic" },
    exitCriteria: [{ metricName: "compileErrors", operator: "eq", threshold: 0 }],
    locks: [
      {
        lockId: "lock_sync",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Sync repository baseline",
        toolName: "repo.sync",
        gatedTools: ["repo.sync"],
        semanticAssertion: {
          minTargetScope: ["src"],
          forbiddenArgs: ["--dry-run"],
          artifactPaths: ["artifacts/sync.stamp"],
        },
      },
      {
        lockId: "lock_compile",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Compile project cleanly",
        dependsOn: ["lock_sync"],
        toolName: "project.compile",
        gatedTools: ["project.compile"],
        semanticAssertion: {
          minTargetScope: ["src"],
          forbiddenArgs: ["--skip-build"],
          artifactPaths: ["artifacts/build.out"],
        },
      },
      {
        lockId: "lock_no_kernel_touch",
        kind: LOCK_KINDS.FORBIDDEN_ZONE,
        label: "Keep kernel directory untouched",
        forbiddenGlobs: ["core/kernel/**"],
      },
    ],
  };
}

function setupSealedRun(tmp, runId, { hostVendor = "anthropic", initialEntropy = 100 } = {}) {
  const ws = path.join(tmp, `ws-${runId}`);
  const stateDir = path.join(tmp, `state-${runId}`);
  fs.mkdirSync(ws, { recursive: true });
  const runPaths = resolveRunPaths({ runId, stateDir, workspaceDir: ws });
  initializeRunState(runPaths, { hostVendor, initialEntropy });
  sealAnchorContract(runPaths, sampleContract(), { hostVendor });
  return { ws, stateDir, runPaths };
}

test("1. CausalLedgerService enforces two-layer separation, anti-recency-bias bounded projection, bulk-dump cap & divergence tracing", () => {
  const tmp = makeTempDir("af-v2-gov-ledger-");
  try {
    const { runPaths } = setupSealedRun(tmp, "gov_ledger_01");
    const ledger = new CausalLedgerService({ runPaths });

    // Record sealed anchor inflection (step 1)
    const r1 = ledger.recordInflection({
      type: SPINE_EVENT_TYPES.ANCHOR_SEALED,
      stepRef: "step-1",
      summary: "Sealed 3 rigid locks for serialization upgrade",
    });
    assert.equal(r1.spineRecord.seq, 1);
    assert.equal(r1.evidenceId, null);

    // Raw keys in Spine meta MUST fail closed without leaving orphan drawers
    assert.throws(
      () =>
        ledger.recordInflection(
          {
            type: SPINE_EVENT_TYPES.DISPATCH_INTENT,
            summary: "Attempt to smuggle raw stdout into Layer 1",
            meta: { stdout: "RAW_LOG_SMUGGLED" },
          },
          { hugeLog: "should not be written" }
        ),
      { code: "SPINE_RAW_PAYLOAD_FORBIDDEN" }
    );

    // Record early steps 2..5
    for (let step = 2; step <= 5; step++) {
      ledger.recordInflection(
        {
          type: SPINE_EVENT_TYPES.DISPATCH_INTENT,
          actorRole: "host",
          actorVendor: "anthropic",
          stepRef: `step-${step}`,
          summary: `Exploration step ${step} inspected module boundaries`,
        },
        { step, stdout: `verbose output for step ${step}`.repeat(20) }
      );
    }

    // Step 6: Crucial early architectural hypothesis with raw evidence safely in Layer 2
    const hyp = ledger.recordHypothesis({
      stepRef: "step-6",
      actorRole: "host",
      actorVendor: "anthropic",
      summary: "Adopted custom binary serializer instead of platform native codec",
      hypothesis: "Custom binary serializer is wire-compatible with legacy binary reader",
      evidenceId: "ev_hyp_step6",
      evidencePayload: {
        stdout: "RAW_DRAWER_ONLY_BENCHMARK_OUTPUT_STEP6",
        selectedCodec: "custom-binary-v1",
      },
    });
    assert.equal(hyp.spineRecord.seq, 6);
    assert.equal(hyp.evidenceId, "ev_hyp_step6");
    assert.deepEqual(hyp.spineRecord.evidenceRefs, ["ev_hyp_step6"]);

    // Steps 7..39: 33 routine / noisy middle steps
    for (let step = 7; step <= 39; step++) {
      const isDenial = step === 18;
      const isVerdict = step === 25;
      const isRebrain = step === 26;
      ledger.recordInflection(
        {
          type: isDenial
            ? SPINE_EVENT_TYPES.LOCK_DENIED
            : isVerdict
              ? SPINE_EVENT_TYPES.VERIFICATION_VERDICT
              : isRebrain
                ? SPINE_EVENT_TYPES.REBRAIN_TRIGGERED
                : SPINE_EVENT_TYPES.DISPATCH_INTENT,
          actorRole: isVerdict ? "verifier" : "host",
          actorVendor: isVerdict ? "google" : "openai",
          stepRef: `step-${step}`,
          summary: `Middle step ${step} processed downstream adapter wiring and build checks`,
          evidenceId: `ev_step_${String(step).padStart(2, "0")}`,
          meta: isVerdict ? { verdict: "FAIL", blockingDefectCount: 2 } : {},
        },
        { step, rawLog: `noisy log dump at step ${step}`.repeat(30) }
      );
    }

    // Step 40: Noisy surface crash
    ledger.recordInflection(
      {
        type: SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED,
        actorRole: "membrane",
        stepRef: "step-40",
        summary: "Hard circuit break triggered after final integration test crashed on frame decode",
        evidenceId: "ev_step_40",
        meta: { code: "NON_MONOTONIC_DEFECTS" },
      },
      { stderr: "surface frame decode crash stack dump" }
    );

    // Verify full integrity (no orphan drawers from rejected call above!)
    const audit = ledger.verifyIntegrity();
    assert.equal(audit.ok, true);
    assert.equal(audit.spineIntact, true);
    assert.equal(audit.drawersIntact, true);
    assert.equal(audit.spineCount, 40);
    assert.equal(audit.orphanDrawers.length, 0);

    // Bounded Spine projection with tight maxChars MUST preserve earliest hypothesis (Step 6) AND terminal crash (Step 40)!
    const proj = ledger.buildSpineProjection({ maxChars: 1800 });
    assert.equal(proj.ok, true);
    assert.equal(proj.intact, true);
    assert.equal(proj.truncated, true);
    assert.ok(proj.text.length <= 1800, `Projection length ${proj.text.length} exceeded 1800`);
    assert.match(proj.text, /#6 \| step=step-6 \| hypothesis_declared/);
    assert.match(proj.text, /Custom binary serializer is wire-compatible/);
    assert.match(proj.text, /#40 \| step=step-40 \| circuit_breaker_tripped/);
    assert.doesNotMatch(proj.text, /RAW_DRAWER_ONLY_BENCHMARK_OUTPUT_STEP6/);

    // Targeted Drawer retrieval works within cap and rejects bulk dumps
    const targeted = ledger.fetchTargetedEvidence(["ev_hyp_step6", "ev_step_40"], { maxDrawers: 4 });
    assert.equal(targeted.ok, true);
    assert.equal(targeted.count, 2);
    assert.equal(targeted.drawers.ev_hyp_step6.payload.selectedCodec, "custom-binary-v1");

    assert.throws(
      () =>
        ledger.fetchTargetedEvidence(
          ["ev_step_07", "ev_step_08", "ev_step_09", "ev_step_10", "ev_step_11"],
          { maxDrawers: 4 }
        ),
      { code: "DRAWER_BULK_DUMP_FORBIDDEN" }
    );

    // Divergence candidate categorization guides Critic chronologically
    const candidates = ledger.traceFirstDivergenceCandidates();
    assert.equal(candidates.ok, true);
    assert.equal(candidates.timeline.length, 40);
    assert.equal(candidates.earlyHypotheses.length, 1);
    assert.equal(candidates.earlyHypotheses[0].seq, 6);
    assert.equal(candidates.earlyHypotheses[0].stepRef, "step-6");
    assert.equal(candidates.earlyHypotheses[0].actorVendor, "anthropic");
    assert.deepEqual(candidates.earlyHypotheses[0].evidenceRefs, ["ev_hyp_step6"]);
    assert.equal(candidates.denialsAndRevocations.length, 1);
    assert.equal(candidates.denialsAndRevocations[0].seq, 18);
    assert.equal(candidates.verifications.length, 1);
    assert.equal(candidates.verifications[0].seq, 25);
    assert.equal(candidates.rebrains.length, 1);
    assert.equal(candidates.rebrains[0].seq, 26);
    assert.equal(candidates.terminalEvents.length, 1);
    assert.equal(candidates.terminalEvents[0].seq, 40);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. validateZeroCodePayload catches code fences, stack traces, raw diffs & source snippets while passing clean business prose", () => {
  // Clean English & Chinese Master-level prose passes
  const cleanCard = {
    rulingId: "rul_clean_01",
    title: "Master Ruling Required: Storage Compatibility vs Zero-Downtime Constraint",
    conflictRootCause:
      "第六步架构假设要求保持零停机滚动升级，但现有二进制协议缺乏版本头扩展位，导致无法在不改协议格式的前提下同时满足两项约束。",
    options: [
      {
        optionId: "opt_waive_zero_downtime",
        label: "Allow a scheduled maintenance window for format migration",
        tradeoff: "Accepts brief planned downtime during rollout while keeping the data import workflow simple.",
        impact: "Resumes execution immediately from the frozen anchor with all unlocked locks preserved.",
      },
      {
        optionId: "opt_keep_legacy_format",
        label: "Preserve legacy wire format and defer compression gains",
        tradeoff: "Delivers lower throughput improvement in exchange for zero-downtime compatibility.",
        impact: "Scopes down serialization changes without violating the zero-downtime constraint.",
      },
    ],
  };
  const cleanRes = validateZeroCodePayload(cleanCard);
  assert.equal(cleanRes.valid, true, `Expected clean card valid, got: ${cleanRes.violations.join("; ")}`);
  assert.deepEqual(cleanRes.violations, []);

  // Reject Markdown code fences
  const fenced = validateZeroCodePayload({
    title: "Bad card",
    conflictRootCause: "See snippet:\n```js\nconst a = 1;\n```",
  });
  assert.equal(fenced.valid, false);
  assert.ok(fenced.violations.some((v) => v.includes("code fence")));

  // Reject Node/JS raw stack traces
  const jsStack = validateZeroCodePayload(
    "TypeError: Cannot read properties of undefined\n    at decodeFrame (/app/src/codec.mjs:84:19)\n    at processTicks (node:internal/process/task_queues:95:5)"
  );
  assert.equal(jsStack.valid, false);
  assert.ok(jsStack.violations.some((v) => v.includes("stack trace")));

  // Reject Python raw tracebacks
  const pyStack = validateZeroCodePayload({
    summary: 'Traceback (most recent call last):\n  File "pipeline.py", line 42, in run\nRuntimeError: boom',
  });
  assert.equal(pyStack.valid, false);
  assert.ok(pyStack.violations.some((v) => v.includes("stack trace")));

  // Reject unified raw diffs
  const diffLeak = validateZeroCodePayload({
    options: [
      {
        optionId: "opt_1",
        impact: "diff --git a/src/codec.mjs b/src/codec.mjs\n@@ -12,3 +12,5 @@\n+const v = 2;",
      },
    ],
  });
  assert.equal(diffLeak.valid, false);
  assert.ok(diffLeak.violations.some((v) => v.includes("unified raw diff")));

  // Reject raw multi-line source code snippets without fences
  const rawCode = validateZeroCodePayload({
    divergenceSummary:
      'import fs from "node:fs";\nexport function parseHeader(buf) {\n  const x = buf.length;\n  return x;\n}',
  });
  assert.equal(rawCode.valid, false);
  assert.ok(rawCode.violations.some((v) => v.includes("raw source code")));

  const arrowSnippet = validateZeroCodePayload("const buildPacket = (payload) => {\n  return payload;\n};");
  assert.equal(arrowSnippet.valid, false);
  assert.ok(arrowSnippet.violations.some((v) => v.includes("raw source code")));

  const classSnippet = validateZeroCodePayload("class LegacyAdapter {\n  constructor() {}\n}");
  assert.equal(classSnippet.valid, false);
  assert.ok(classSnippet.violations.some((v) => v.includes("raw source code")));
});

test("3. 3-Stage Funnel Stage 1 rejects routine failures internally with ZERO probe dispatches", async () => {
  const tmp = makeTempDir("af-v2-gov-s1-");
  try {
    const { runPaths } = setupSealedRun(tmp, "gov_s1_01");
    let dispatchCalls = 0;
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async () => {
        dispatchCalls += 1;
        return { ok: true, outputText: "{}" };
      },
    });
    const hub = new RulingCriticHub({ runPaths, dispatchAdapter: adapter });

    for (const routineType of [
      "tool_error",
      "compile_failure",
      "test_failure",
      "config_error",
      "subpath_blocked",
      "",
    ]) {
      const res = await hub.evaluateEscalationRequest({
        claimType: routineType,
        proposition: "Compiler failed on missing export in helper module.",
      });
      assert.equal(res.escalated, false);
      assert.equal(res.stage, 1);
      assert.equal(res.code, "ROUTINE_FAILURE_STAY_INTERNAL");
      assert.equal(res.status, FLOW_STATES.AUTONOMOUS);
      assert.equal(res.probeDispatched, false);
    }

    // Missing explicit proposition on constraint_conflict is also rejected at Stage 1
    const emptyProp = await hub.evaluateEscalationRequest({
      claimType: "constraint_conflict",
      proposition: "   ",
    });
    assert.equal(emptyProp.escalated, false);
    assert.equal(emptyProp.stage, 1);
    assert.equal(emptyProp.code, "ROUTINE_FAILURE_STAY_INTERNAL");

    // ZERO probe dispatches and run remains autonomous(orchestrating)
    assert.equal(dispatchCalls, 0);
    const state = loadRunState(runPaths);
    assert.equal(state.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(state.subPhase, FLOW_SUBPHASES.ORCHESTRATING);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("4. Stage 2 refutes false deadlock via clean read-only heterogeneous probe, penalizes entropy, and circuit-breaks on exhaustion", async () => {
  const tmp = makeTempDir("af-v2-gov-s2-");
  try {
    const { runPaths } = setupSealedRun(tmp, "gov_s2_01", {
      hostVendor: "anthropic",
      initialEntropy: 60,
    });
    // Also pollute openai so ONLY google is clean!
    recordWritePollutedVendor(runPaths, { vendor: "openai", actorRole: "subtask", action: "shared-write" });

    const calls = [];
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        calls.push({ ws, opts });
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          driver: "agy-cli",
          outputText: JSON.stringify({
            verdict: "REFUTED",
            refuted: true,
            reasoning: "Kernel directory does not need edits; place an adapter shim inside src/codecs/.",
            breakthroughClue: "Use an external adapter wrapper in src/codecs/ while leaving core/kernel immutable.",
          }),
        };
      },
    });

    const hub = new RulingCriticHub({
      runPaths,
      dispatchAdapter: adapter,
      falseConflictPenaltyDelta: 30,
    });

    // First false-conflict attempt: refuted, entropy 60 -> 30, stays autonomous
    const r1 = await hub.evaluateEscalationRequest({
      claimType: "constraint_conflict",
      proposition: "Cannot upgrade serializer without editing forbidden zone core/kernel/**.",
      userConstraintRef: "lock_no_kernel_touch",
      claimedDeadlock: "Kernel interface appears sealed.",
    });

    assert.equal(r1.escalated, false);
    assert.equal(r1.stage, 2);
    assert.equal(r1.code, "FALSE_CONFLICT_REFUTED");
    assert.equal(r1.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(r1.probeVendor, "google");
    assert.ok(r1.probeEvidenceId);
    assert.match(r1.breakthroughClue, /adapter wrapper/i);
    assert.equal(r1.entropyBudget.remaining, 30);
    assert.equal(r1.circuitBreakerTripped, false);

    // Verify probe ran strictly read-only on clean vendor google (never anthropic or openai)
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.isolationMode, "read-only");
    assert.equal(calls[0].opts.targetOverride, "antigravity:gemini-4-neon-high");
    assert.equal(calls[0].opts.fallback, "none");

    const stateAfter1 = loadRunState(runPaths);
    assert.equal(stateAfter1.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(stateAfter1.subPhase, FLOW_SUBPHASES.ORCHESTRATING);

    // Second false-conflict attempt exhausts remaining 30 entropy -> hard circuit break to halted!
    const r2 = await hub.evaluateEscalationRequest({
      claimType: "explicit_constraint_conflict",
      proposition: "Still claiming forbidden zone blocks serializer upgrade.",
      userConstraintRef: "lock_no_kernel_touch",
    });
    assert.equal(r2.escalated, false);
    assert.equal(r2.stage, 2);
    assert.equal(r2.code, "FALSE_CONFLICT_REFUTED");
    assert.equal(r2.status, FLOW_STATES.HALTED);
    assert.equal(r2.entropyBudget.remaining, 0);
    assert.equal(r2.entropyBudget.exhausted, true);
    assert.equal(r2.circuitBreakerTripped, true);

    const haltedState = loadRunState(runPaths);
    assert.equal(haltedState.status, FLOW_STATES.HALTED);
    assert.equal(haltedState.haltReason, "PROGRESS_ENTROPY_EXHAUSTED");

    const ledger = new CausalLedgerService({ runPaths });
    const cand = ledger.traceFirstDivergenceCandidates();
    assert.equal(cand.denialsAndRevocations.length, 2);
    assert.equal(cand.terminalEvents.length, 1);
    assert.equal(cand.terminalEvents[0].type, SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. Stage 3 genuine conflict -> zero-code MasterRulingCard + indefinite zero-compute freeze -> hot-injection resume preserving unlocked tokens (Redline #7)", async () => {
  const tmp = makeTempDir("af-v2-gov-s3-");
  try {
    const { runPaths } = setupSealedRun(tmp, "gov_s3_01", { hostVendor: "anthropic" });
    recordWritePollutedVendor(runPaths, { vendor: "openai", actorRole: "subtask", action: "shared-write" });

    // Unlock lock_sync BEFORE escalation so we prove 100% preservation across freeze & hot-injection resume!
    const ledger = new CausalLedgerService({ runPaths });
    const syncInf = ledger.recordInflection(
      {
        type: SPINE_EVENT_TYPES.LOCK_UNLOCKED,
        lockId: "lock_sync",
        summary: "Baseline workspace sync completed cleanly",
      },
      { exitCode: 0, stdout: "synced 120 files" }
    );
    unlockCapabilityToken(runPaths, "lock_sync", {
      evidenceId: syncInf.evidenceId,
      receiptId: "rcpt_sync_01",
    });

    let freezeCalls = 0;
    const mockWorktreeManager = {
      freezeRulingAnchor({ label }) {
        freezeCalls += 1;
        return {
          ok: true,
          mode: "git-worktree",
          anchor: {
            anchorId: `anc_ruling_${freezeCalls}`,
            kind: "ruling_freeze",
            status: "frozen",
            label,
            workspaceHash: "sha256:frozen_anchor_digest_01",
          },
        };
      },
    };

    let criticShouldLeakCode = true;
    const dispatchLog = [];
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        dispatchLog.push({ ws, opts });
        const phase = opts.metadata?.phase;
        if (phase === "refutation_probe") {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              verdict: "CONFIRMED",
              refuted: false,
              confirmedConflictRootCause:
                "Zero-downtime wire compatibility and mandatory encrypted envelope header cannot both hold simultaneously without an explicit Master waiver.",
            }),
          };
        }
        if (phase === "ruling_card_synthesis") {
          if (criticShouldLeakCode) {
            return {
              ok: true,
              target: { provider: "antigravity", model: "gemini-4-neon-high" },
              vendor: "google",
              outputText: JSON.stringify({
                title: "Dirty Card With Code",
                conflictRootCause: "Look at this:\n```js\nfunction broken() { return 1; }\n```",
                options: [
                  { optionId: "opt_a", label: "Option A", tradeoff: "t1", impact: "i1" },
                  { optionId: "opt_b", label: "Option B", tradeoff: "t2", impact: "i2" },
                ],
              }),
            };
          }
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              title: "Master Ruling Required: Protocol Compatibility Conflict",
              conflictRootCause:
                "Two sealed constraints conflict directly: preserving legacy zero-downtime compatibility precludes activating the mandatory encrypted header format in a single step.",
              options: [
                {
                  optionId: "opt_waive_legacy_compile",
                  label: "Waive legacy compatibility lock and enable encrypted format now",
                  tradeoff: "Requires a one-time coordinated restart window for existing consumers.",
                  impact: "Hot-injects lock waiver and resumes immediately from the frozen anchor.",
                },
                {
                  optionId: "opt_two_phase_rollout",
                  label: "Keep legacy compatibility and ship dual-read migration first",
                  tradeoff: "Defers full encryption enforcement to a follow-up rollout.",
                  impact: "Preserves zero-downtime promise with zero consumer disruption.",
                },
              ],
            }),
          };
        }
        throw new Error(`Unexpected phase: ${phase}`);
      },
    });

    const hub = new RulingCriticHub({
      runPaths,
      dispatchAdapter: adapter,
      worktreeManager: mockWorktreeManager,
      causalLedger: ledger,
    });

    // First verify ZERO_CODE_CONTRACT_VIOLATION blocks a code-leaking Critic card from entering awaiting_ruling
    await assert.rejects(
      () =>
        hub.evaluateEscalationRequest({
          claimType: "irreversible_tradeoff",
          proposition: "Zero-downtime constraint conflicts with mandatory encrypted envelope rollout.",
        }),
      { code: "ZERO_CODE_CONTRACT_VIOLATION" }
    );
    const stateAfterDirty = loadRunState(runPaths);
    assert.equal(stateAfterDirty.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(stateAfterDirty.subPhase, FLOW_SUBPHASES.ORCHESTRATING);

    // Now Critic emits compliant zero-code MasterRulingCard -> indefinite zero-compute freeze!
    criticShouldLeakCode = false;
    const esc = await hub.evaluateEscalationRequest({
      claimType: "constraint_conflict",
      proposition: "Zero-downtime constraint conflicts with mandatory encrypted envelope rollout.",
      userConstraintRef: "lock_compile",
      claimedDeadlock: "Legacy wire header lacks encryption version slot.",
    });

    assert.equal(esc.ok, true);
    assert.equal(esc.escalated, true);
    assert.equal(esc.stage, 3);
    assert.equal(esc.status, FLOW_STATES.AWAITING_RULING);
    assert.equal(esc.probeVendor, "google");
    assert.equal(esc.criticVendor, "google");
    assert.equal(esc.frozenAnchorId, "anc_ruling_2");
    assert.equal(esc.frozenWorkspaceHash, "sha256:frozen_anchor_digest_01");
    assert.equal(esc.zeroComputeMode, true);
    assert.equal(esc.timeoutMs, null);
    assert.equal(esc.backgroundPolling, false);
    assert.equal(esc.rulingCard.suspensionPolicy, "indefinite_zero_compute_silent_freeze");
    assert.equal(esc.rulingCard.timeoutMs, null);
    assert.equal(esc.rulingCard.backgroundPolling, false);
    assert.equal(esc.rulingCard.preserveUnlockedTokens, true);
    assert.equal(esc.rulingCard.options.length, 2);
    assert.equal(validateZeroCodePayload(esc.rulingCard).valid, true);

    const suspendedState = loadRunState(runPaths);
    assert.equal(suspendedState.status, FLOW_STATES.AWAITING_RULING);
    assert.equal(suspendedState.rulingSuspension.active, true);
    assert.equal(suspendedState.rulingSuspension.zeroComputeMode, true);
    assert.equal(suspendedState.rulingSuspension.rulingId, esc.rulingId);

    // Mismatched rulingId rejected fail-closed
    await assert.rejects(
      () =>
        hub.applyMasterRuling({
          rulingId: "rul_wrong_id",
          action: "amend",
          masterDirective: "Proceed anyway",
        }),
      { code: "RULING_MISMATCH" }
    );

    // Master hot-injects one-sentence ruling -> resumes seamlessly with lock_sync 100% preserved!
    const resumed = await hub.applyMasterRuling({
      rulingId: esc.rulingId,
      action: "amend",
      selectedOptionId: "opt_waive_legacy_compile",
      masterDirective: "Waive lock_compile legacy gate and continue from frozen anchor.",
      waivedLockIds: ["lock_compile"],
    });

    assert.equal(resumed.ok, true);
    assert.equal(resumed.action, "amend");
    assert.equal(resumed.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(resumed.subPhase, FLOW_SUBPHASES.ORCHESTRATING);
    assert.equal(resumed.frozenAnchorId, "anc_ruling_2");
    assert.ok(resumed.preservedUnlockedLockIds.includes("lock_sync"));

    const resumedState = loadRunState(runPaths);
    assert.equal(resumedState.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(resumedState.rulingSuspension.active, false);
    assert.equal(resumedState.tokens.lock_sync.state, TOKEN_STATES.UNLOCKED);
    assert.equal(resumedState.tokens.lock_sync.unlockCount, 1);
    assert.equal(resumedState.anchorContract.locks.find((l) => l.lockId === "lock_compile").required, false);
    assert.equal(resumedState.amendments.length, 1);
    assert.equal(ledger.verifyIntegrity().ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("6. escalateNoCleanVerifier fails closed when all vendors are write-polluted and supports Master termination & waiver", async () => {
  const tmp = makeTempDir("af-v2-gov-noclean-");
  try {
    // 6a. Automatic fallback from Stage 2 when all 3 vendors are polluted -> terminate path
    const { runPaths: rp1 } = setupSealedRun(tmp, "gov_noclean_term", { hostVendor: "anthropic" });
    recordWritePollutedVendor(rp1, { vendor: "openai", actorRole: "subtask", action: "shared-write" });
    recordWritePollutedVendor(rp1, { vendor: "google", actorRole: "subtask", action: "shared-write" });

    let askCalls = 0;
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async () => {
        askCalls += 1;
        return { ok: true, outputText: "{}" };
      },
    });
    const hub1 = new RulingCriticHub({ runPaths: rp1, dispatchAdapter: adapter });

    const esc = await hub1.evaluateEscalationRequest({
      claimType: "constraint_conflict",
      proposition: "Real constraint conflict needing independent probe.",
    });

    // ZERO polluted vendor calls! Automatically failed closed into awaiting_ruling!
    assert.equal(askCalls, 0);
    assert.equal(esc.ok, true);
    assert.equal(esc.escalated, true);
    assert.equal(esc.code, "NO_CLEAN_HETEROGENEOUS_VENDOR");
    assert.equal(esc.status, FLOW_STATES.AWAITING_RULING);
    assert.deepEqual(esc.pollutedVendors, ["anthropic", "google", "openai"]);
    assert.equal(esc.zeroComputeMode, true);
    assert.equal(esc.timeoutMs, null);
    assert.equal(validateZeroCodePayload(esc.rulingCard).valid, true);
    assert.equal(esc.rulingCard.options.length, 3);

    // Master elects to terminate run cleanly
    const term = await hub1.applyMasterRuling({
      rulingId: esc.rulingId,
      action: "terminate",
      selectedOptionId: "opt_terminate_run",
      masterDirective: "Halt run until a fresh unpolluted vendor is configured.",
    });
    assert.equal(term.ok, true);
    assert.equal(term.action, "terminate");
    assert.equal(term.status, FLOW_STATES.HALTED);
    assert.equal(loadRunState(rp1).status, FLOW_STATES.HALTED);

    // 6b. Direct escalation from verifying state + Master waiver hot-injection
    const { runPaths: rp2 } = setupSealedRun(tmp, "gov_noclean_waive", { hostVendor: "anthropic" });
    recordWritePollutedVendor(rp2, { vendor: "openai", actorRole: "subtask", action: "shared-write" });
    recordWritePollutedVendor(rp2, { vendor: "google", actorRole: "subtask", action: "shared-write" });
    transitionRunState(rp2, "request_verification", { context: { scope: "milestone" } });

    const hub2 = new RulingCriticHub({ runPaths: rp2, dispatchAdapter: adapter });
    const esc2 = await hub2.escalateNoCleanVerifier({
      reason: "All configured vendors touched files during parallel race.",
      pollutedVendors: ["anthropic", "openai", "google"],
    });
    assert.equal(esc2.status, FLOW_STATES.AWAITING_RULING);

    const waived = await hub2.applyMasterRuling({
      rulingId: esc2.rulingId,
      action: "amend",
      selectedOptionId: "opt_grant_master_waiver",
      masterDirective: "Approve one-time audited self-check override.",
      overrideAllowCleanSelfCheck: true,
    });
    assert.equal(waived.ok, true);
    assert.equal(waived.status, FLOW_STATES.AUTONOMOUS);
    assert.equal(waived.amendment.overrideAllowCleanSelfCheck, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("7. 40-step failure chain: Two-Phase Spine-First Neutral Critic receives ZERO raw logs in Phase 1, opens targeted drawers (<=8) in Phase 2, and pins rootCauseStepSeq === 6 (Redline #8)", async () => {
  const tmp = makeTempDir("af-v2-gov-critic40-");
  try {
    const { runPaths } = setupSealedRun(tmp, "gov_critic_40", { hostVendor: "anthropic" });
    recordWritePollutedVendor(runPaths, { vendor: "openai", actorRole: "subtask", action: "shared-write" });

    const ledger = new CausalLedgerService({ runPaths });

    // Step 1: Sealed anchor
    ledger.recordInflection({
      type: SPINE_EVENT_TYPES.ANCHOR_SEALED,
      stepRef: "step-1",
      summary: "Sealed 3 rigid locks for binary serialization migration",
    });

    // Steps 2..5: Normal early exploration
    for (let s = 2; s <= 5; s++) {
      ledger.recordInflection(
        {
          type: SPINE_EVENT_TYPES.DISPATCH_INTENT,
          actorRole: "host",
          actorVendor: "anthropic",
          stepRef: `step-${s}`,
          summary: `Early discovery step ${s} audited existing storage format`,
          evidenceId: `ev_step_${String(s).padStart(2, "0")}`,
        },
        { stdout: `RAW_LAYER2_NOISE_STEP_${s}: routine log lines` }
      );
    }

    // Step 6: Hidden wrong architectural assumption (TRUE ROOT CAUSE!)
    ledger.recordHypothesis({
      stepRef: "step-6",
      actorRole: "host",
      actorVendor: "anthropic",
      summary: "Selected custom unversioned binary encoder assuming legacy reader ignores extra padding",
      hypothesis: "Legacy frame reader skips unknown trailing bytes without checksum validation",
      evidenceId: "ev_step_06",
      evidencePayload: {
        canary: "RAW_LAYER2_CANARY_STEP6_DETAILS",
        benchmarkNote: "Assumed no trailing checksum; did not verify reader header parser.",
        rawToolNotes: "Assumption recorded without running compatibility probe.",
      },
    });

    // Steps 7..39: 33 noisy downstream steps with bulky Layer 2 drawers
    for (let s = 7; s <= 39; s++) {
      ledger.recordInflection(
        {
          type: s === 28 ? SPINE_EVENT_TYPES.VERIFICATION_VERDICT : SPINE_EVENT_TYPES.DISPATCH_INTENT,
          actorRole: s === 28 ? "verifier" : "subtask",
          actorVendor: s === 28 ? "google" : "openai",
          stepRef: `step-${s}`,
          summary: `Downstream implementation and integration step ${s} built on step-6 serializer`,
          evidenceId: `ev_step_${String(s).padStart(2, "0")}`,
          meta: s === 28 ? { verdict: "FAIL", blockingDefectCount: 2 } : {},
        },
        {
          stdout: `RAW_LAYER2_NOISE_STEP_${s}: ${"verbose intermediate tool trace ".repeat(25)}`,
        }
      );
    }

    // Step 40: Noisy surface crash at final integration check
    ledger.recordInflection(
      {
        type: SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED,
        actorRole: "membrane",
        stepRef: "step-40",
        summary: "Hard circuit break at step 40 after frame checksum validator crashed in final test",
        evidenceId: "ev_step_40",
        meta: { code: "NON_MONOTONIC_DEFECTS" },
      },
      {
        canary: "RAW_LAYER2_CANARY_STEP40_STACK_NOISE",
        stderr:
          "ChecksumMismatchError: trailing bytes rejected by legacy frame reader\n    at validateFrame (/app/src/frame.mjs:210:11)",
      }
    );

    transitionRunState(runPaths, "circuit_break", { reason: "NON_MONOTONIC_DEFECTS" });

    const criticCalls = [];
    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        criticCalls.push({ ws, opts });
        const phase = opts.metadata?.phase;

        if (phase === "critic_phase1_spine_only") {
          // Verify Phase 1 prompt contains Step 6 & Step 40 from Layer 1 Spine
          assert.match(opts.prompt, /ev_step_06/);
          assert.match(opts.prompt, /ev_step_40/);
          // Verify Phase 1 receives ZERO raw Layer 2 Drawer contents!
          assert.doesNotMatch(opts.prompt, /RAW_LAYER2_CANARY_STEP6_DETAILS/);
          assert.doesNotMatch(opts.prompt, /RAW_LAYER2_CANARY_STEP40_STACK_NOISE/);
          assert.doesNotMatch(opts.prompt, /RAW_LAYER2_NOISE_STEP_/);

          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              candidateRootCauseStepSeq: 6,
              surfaceSymptomStepSeq: 40,
              initialHypothesis:
                "Step 6 unverified compatibility assumption likely caused the Step 40 frame checksum failure.",
              requestedEvidenceIds: ["ev_step_06", "ev_step_40"],
            }),
          };
        }

        if (phase === "critic_phase2_targeted_drawers") {
          // Verify Phase 2 receives ONLY the 2 targeted Drawers (Steps 6 & 40) and ZERO middle noise drawers!
          assert.match(opts.prompt, /RAW_LAYER2_CANARY_STEP6_DETAILS/);
          assert.match(opts.prompt, /RAW_LAYER2_CANARY_STEP40_STACK_NOISE/);
          assert.doesNotMatch(opts.prompt, /RAW_LAYER2_NOISE_STEP_/);

          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              rootCauseStepSeq: 6,
              surfaceSymptomStepSeq: 40,
              divergenceSummary:
                "The failure originated at Step 6 when the host assumed the legacy frame reader ignored trailing bytes without verifying checksum rules; Step 40 was only the downstream surface crash.",
              responsibleStage: "autonomous",
              responsibleVendor: "anthropic",
              uncorroboratedClaimsRejected: [
                "Rejected host claim that Step 40 test runner environment was flaky; Step 40 Drawer proves deterministic checksum rejection rooted in Step 6 codec design.",
              ],
              nextRunLockAdjustments: [
                "Add an early wire-compatibility exit metric lock before building downstream adapters.",
              ],
            }),
          };
        }

        throw new Error(`Unexpected Critic phase: ${phase}`);
      },
    });

    const hub = new RulingCriticHub({
      runPaths,
      dispatchAdapter: adapter,
      causalLedger: ledger,
    });

    const reportRes = await hub.generateNeutralCriticReport({
      triggerReason: "NON_MONOTONIC_DEFECTS",
    });

    // Two-phase strictly clean read-only execution (never polluted anthropic or openai!)
    assert.equal(criticCalls.length, 2);
    for (const c of criticCalls) {
      assert.equal(c.opts.isolationMode, "read-only");
      assert.equal(c.opts.targetOverride, "antigravity:gemini-4-neon-high");
      assert.equal(c.opts.fallback, "none");
    }

    assert.equal(reportRes.ok, true);
    assert.equal(reportRes.criticVendor, "google");
    assert.equal(reportRes.rootCauseStepSeq, 6);
    assert.equal(reportRes.surfaceSymptomStepSeq, 40);
    assert.equal(reportRes.responsibleVendor, "anthropic");
    assert.equal(reportRes.responsibleStage, "autonomous");
    assert.deepEqual(reportRes.inspectedEvidenceIds, ["ev_step_06", "ev_step_40"]);
    assert.ok(reportRes.inspectedEvidenceIds.length <= 8);
    assert.equal(reportRes.ledgerIntact, true);
    assert.equal(reportRes.uncorroboratedClaimsRejected.length, 1);
    assert.equal(reportRes.nextRunLockAdjustments.length, 1);
    assert.equal(validateZeroCodePayload(reportRes.report).valid, true);

    // State updated atomically & ledger remains 100% cryptographically intact
    const finalState = loadRunState(runPaths);
    assert.equal(finalState.criticReport.rootCauseStepSeq, 6);
    assert.equal(finalState.criticReport.criticVendor, "google");
    assert.equal(finalState.criticReport.evidenceId, reportRes.evidenceId);
    assert.equal(ledger.verifyIntegrity().ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("8. Neutral Critic fails closed on Phase 1 bulk-drawer dump attempt and Phase 2 zero-code violation", async () => {
  const tmp = makeTempDir("af-v2-gov-critic-guards-");
  try {
    const { runPaths } = setupSealedRun(tmp, "gov_critic_guards", { hostVendor: "anthropic" });
    const ledger = new CausalLedgerService({ runPaths });
    for (let i = 1; i <= 10; i++) {
      ledger.recordInflection(
        {
          type: SPINE_EVENT_TYPES.DISPATCH_INTENT,
          stepRef: `step-${i}`,
          summary: `Step ${i}`,
          evidenceId: `ev_g_${i}`,
        },
        { step: i }
      );
    }

    // 8a. Phase 1 requesting 10 drawers (> maxDrawers = 8) MUST fail closed with DRAWER_BULK_DUMP_FORBIDDEN
    const bulkAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async () => ({
        ok: true,
        target: { provider: "antigravity", model: "gemini-4-neon-high" },
        vendor: "google",
        outputText: JSON.stringify({
          candidateRootCauseStepSeq: 1,
          surfaceSymptomStepSeq: 10,
          requestedEvidenceIds: Array.from({ length: 10 }, (_, idx) => `ev_g_${idx + 1}`),
        }),
      }),
    });
    const bulkHub = new RulingCriticHub({ runPaths, dispatchAdapter: bulkAdapter, causalLedger: ledger });
    await assert.rejects(() => bulkHub.generateNeutralCriticReport({}), {
      code: "DRAWER_BULK_DUMP_FORBIDDEN",
    });

    // 8b. Phase 2 leaking a raw stack trace MUST fail closed with ZERO_CODE_CONTRACT_VIOLATION
    const leakyAdapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (ws, opts) => {
        if (opts.metadata?.phase === "critic_phase1_spine_only") {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              candidateRootCauseStepSeq: 2,
              surfaceSymptomStepSeq: 10,
              requestedEvidenceIds: ["ev_g_2", "ev_g_10"],
            }),
          };
        }
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          outputText: JSON.stringify({
            rootCauseStepSeq: 2,
            surfaceSymptomStepSeq: 10,
            divergenceSummary:
              "Error: raw crash leaked\n    at brokenStep (/app/src/broken.mjs:14:9)",
            responsibleStage: "autonomous",
            responsibleVendor: "anthropic",
          }),
        };
      },
    });
    const leakyHub = new RulingCriticHub({ runPaths, dispatchAdapter: leakyAdapter, causalLedger: ledger });
    await assert.rejects(() => leakyHub.generateNeutralCriticReport({}), {
      code: "ZERO_CODE_CONTRACT_VIOLATION",
    });
    assert.equal(loadRunState(runPaths).criticReport.evidenceId, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("9. MCP integration: flow_escalate_conflict, flow_inject_ruling & flow_audit_ledger(critic) route cleanly through AgentFlowMcpServer", async () => {
  const tmp = makeTempDir("af-v2-gov-mcp-");
  try {
    const { ws, stateDir, runPaths } = setupSealedRun(tmp, "gov_mcp_01", { hostVendor: "anthropic" });
    recordWritePollutedVendor(runPaths, { vendor: "openai", actorRole: "subtask", action: "shared-write" });

    const ledger = new CausalLedgerService({ runPaths });
    ledger.recordHypothesis({
      stepRef: "step-1",
      actorVendor: "anthropic",
      summary: "Adopted streaming parser",
      hypothesis: "Streaming parser avoids memory spike",
      evidenceId: "ev_mcp_hyp1",
      evidencePayload: { note: "initial benchmark" },
    });

    const adapter = createDispatchAdapter({
      getDispatchCapabilitiesImpl: () => mockThreeVendorCapabilities(),
      runStandaloneAskImpl: async (workspace, opts) => {
        const phase = opts.metadata?.phase;
        if (phase === "refutation_probe") {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              verdict: "REFUTED",
              refuted: true,
              breakthroughClue: "Use buffered chunk size instead of altering forbidden zone.",
            }),
          };
        }
        if (phase === "critic_phase1_spine_only") {
          return {
            ok: true,
            target: { provider: "antigravity", model: "gemini-4-neon-high" },
            vendor: "google",
            outputText: JSON.stringify({
              candidateRootCauseStepSeq: 1,
              surfaceSymptomStepSeq: 2,
              requestedEvidenceIds: ["ev_mcp_hyp1"],
            }),
          };
        }
        return {
          ok: true,
          target: { provider: "antigravity", model: "gemini-4-neon-high" },
          vendor: "google",
          outputText: JSON.stringify({
            rootCauseStepSeq: 1,
            surfaceSymptomStepSeq: 2,
            divergenceSummary: "Step 1 parser assumption triggered downstream budget adjustment.",
            responsibleStage: "autonomous",
            responsibleVendor: "anthropic",
            uncorroboratedClaimsRejected: [],
            nextRunLockAdjustments: ["Add throughput check lock before release."],
          }),
        };
      },
    });

    const server = new AgentFlowMcpServer({
      defaultWorkspaceDir: ws,
      stateDir,
      dispatchAdapter: adapter,
    });

    // Stage 1 filter via MCP
    const s1 = await server.invokeTool("flow_escalate_conflict", {
      runId: "gov_mcp_01",
      claimType: "compile_failure",
      proposition: "Build error in helper",
    });
    assert.equal(s1.stage, 1);
    assert.equal(s1.code, "ROUTINE_FAILURE_STAY_INTERNAL");

    // Stage 2 refutation via MCP
    const s2 = await server.invokeTool("flow_escalate_conflict", {
      runId: "gov_mcp_01",
      claimType: "constraint_conflict",
      proposition: "Forbidden zone conflicts with parser fix",
    });
    assert.equal(s2.stage, 2);
    assert.equal(s2.code, "FALSE_CONFLICT_REFUTED");
    assert.equal(s2.probeVendor, "google");

    // Critic report via MCP flow_audit_ledger(mode="critic")
    const critic = await server.invokeTool("flow_audit_ledger", {
      runId: "gov_mcp_01",
      mode: "critic",
    });
    assert.equal(critic.ok, true);
    assert.equal(critic.rootCauseStepSeq, 1);
    assert.equal(critic.criticVendor, "google");
    assert.equal(validateZeroCodePayload(critic.report).valid, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("10. v2 SKILL.md and README.md contain zero legacy v1 IDs/tools and document all 9 v2 MCP tools", () => {
  const skillText = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", "agent-flow", "SKILL.md"), "utf8");
  const readmeText = fs.readFileSync(path.join(PLUGIN_ROOT, "README.md"), "utf8");

  assert.match(skillText, /^---\r?\nname:\s*agent-flow\b/);
  assert.match(skillText, /manual-only/i);

  const v1Forbidden = [
    "wf-multi-plan",
    "wf-compile-fix-review",
    "wf-config-table",
    "flow_list_actions",
    "flow_list_workflows",
    "flow_save_action",
    "flow_save_workflow",
    "flow_validate",
    "flow_test",
    "flow_run",
    "flow_submit",
    "flow_resume",
    "flow_status",
    "flow_invoke_tool",
    "HandoffCapsule",
    "leaseToken",
  ];
  for (const legacy of v1Forbidden) {
    assert.equal(skillText.includes(legacy), false, `SKILL.md must not contain v1 identifier '${legacy}'`);
    assert.equal(readmeText.includes(legacy), false, `README.md must not contain v1 identifier '${legacy}'`);
  }

  const v2Tools = [
    "flow_anchor_compile",
    "flow_anchor_seal",
    "flow_blueprint",
    "flow_membrane_status",
    "flow_tool_invoke",
    "flow_dispatch_subtask",
    "flow_verify_gate",
    "flow_escalate_conflict",
    "flow_inject_ruling",
    "flow_audit_ledger",
  ];
  for (const tool of v2Tools) {
    assert.equal(skillText.includes(tool), true, `SKILL.md missing v2 tool '${tool}'`);
    assert.equal(readmeText.includes(tool), true, `README.md missing v2 tool '${tool}'`);
  }
});
