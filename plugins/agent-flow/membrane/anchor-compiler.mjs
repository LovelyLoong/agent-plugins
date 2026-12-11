/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/membrane/anchor-compiler.mjs
 * Owner: Wave 2A (`membrane`)
 * Sole State Sovereignty:
 *   Pre-flight compilation of natural-language Master intent & hard constraints
 *   into a minimal 2–5 lock Rigid Anchor Draft, Master revision handling,
 *   minimum effective semantic assertion synthesis, and sealing into `state.json`.
 * Strict Non-Goals:
 *   - NEVER force the Master to author multi-step flowchart DAGs.
 *   - NEVER require upfront microscopic file-edit allowlists (only Master
 *     explicit forbidden zones).
 *   - NEVER allow executing agents to weaken sealed semantic assertions.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1 (Auto-generated Minimum Effective Semantic Assertions on every lock)
 * ============================================================================
 */
import crypto from "node:crypto";
import path from "node:path";
import {
  codepointCmp,
  normRel,
  normSlash,
  normalizeVendor,
} from "../core/dispatch-adapter.mjs";
import { assertSafeId } from "../core/paths.mjs";
import {
  LOCK_KINDS,
  MAX_RIGID_LOCKS,
  MIN_RIGID_LOCKS,
  initializeRunState,
  loadRunState,
  sealAnchorContract,
} from "../core/state-machine.mjs";
import {
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";

const VALID_LOCK_KINDS = new Set(Object.values(LOCK_KINDS));

/**
 * Baseline anti-shortcut flags auto-injected into every unlock-required lock so
 * executing models cannot bypass real tool checks with empty/dry-run invocations.
 */
const BASELINE_FORBIDDEN_SHORTCUT_ARGS = Object.freeze([
  "--dry-run",
  "--skip-tests",
  "--skip-build",
  "--no-verify",
  "--noop",
  "filter=",
]);

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function slugifyId(raw, fallback = "lock") {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function dedupeStrings(arr) {
  return [...new Set((Array.isArray(arr) ? arr : []).map((v) => String(v ?? "").trim()).filter(Boolean))];
}

function normalizeRelList(arr) {
  return [
    ...new Set(
      (Array.isArray(arr) ? arr : [])
        .map((v) => normRel(String(v ?? "").trim()))
        .filter(Boolean)
    ),
  ];
}

function hasConcreteSemanticAssertion(sa) {
  if (!sa || typeof sa !== "object" || Array.isArray(sa)) return false;
  if (Array.isArray(sa.minTargetScope) && sa.minTargetScope.some((s) => String(s || "").trim())) {
    return true;
  }
  if (Array.isArray(sa.forbiddenArgs) && sa.forbiddenArgs.some((a) => String(a || "").trim())) {
    return true;
  }
  if (sa.requiredArgs && typeof sa.requiredArgs === "object" && Object.keys(sa.requiredArgs).length > 0) {
    return true;
  }
  if (Number.isFinite(Number(sa.minAffectedCount)) && Number(sa.minAffectedCount) > 0) {
    return true;
  }
  if (Array.isArray(sa.artifactPaths) && sa.artifactPaths.some((p) => String(p || "").trim())) {
    return true;
  }
  if (Array.isArray(sa.receiptStoreIds) && sa.receiptStoreIds.some((id) => String(id || "").trim())) {
    return true;
  }
  if (typeof sa.customCheckId === "string" && sa.customCheckId.trim().length > 0) {
    return true;
  }
  return false;
}

/**
 * Synthesizes a non-weakening Minimum Effective Semantic Assertion baseline for a lock.
 * Existing stronger Master-declared assertion rules are preserved and merged rather than replaced.
 */
export function compileMinimumSemanticAssertion(lock) {
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) {
    throw createCodedError("INVALID_ANCHOR_CONTRACT", "Lock must be a non-null object.");
  }

  const kind = String(lock.kind || LOCK_KINDS.TOOL_ORDER);
  const requiresUnlock =
    typeof lock.requiresUnlock === "boolean"
      ? lock.requiresUnlock
      : kind === LOCK_KINDS.TOOL_ORDER || kind === LOCK_KINDS.EXIT_METRIC;

  const existing =
    lock.semanticAssertion && typeof lock.semanticAssertion === "object" && !Array.isArray(lock.semanticAssertion)
      ? lock.semanticAssertion
      : {};

  const existingScopes = normalizeRelList(existing.minTargetScope);
  const hintScopes = normalizeRelList(lock.targetScope);
  const existingForbidden = dedupeStrings(existing.forbiddenArgs);
  const requiredArgs = {};
  if (existing.requiredArgs && typeof existing.requiredArgs === "object" && !Array.isArray(existing.requiredArgs)) {
    for (const [k, v] of Object.entries(existing.requiredArgs)) {
      if (v !== undefined) requiredArgs[k] = v;
    }
  }
  const minAffectedCount = Number.isFinite(Number(existing.minAffectedCount))
    ? Math.max(0, Math.floor(Number(existing.minAffectedCount)))
    : 0;
  const artifactPaths = normalizeRelList(existing.artifactPaths);
  const receiptStoreIds = dedupeStrings(existing.receiptStoreIds);
  const customCheckId =
    typeof existing.customCheckId === "string" && existing.customCheckId.trim()
      ? existing.customCheckId.trim()
      : null;

  if (!requiresUnlock) {
    return {
      minTargetScope: existingScopes,
      requiredArgs,
      forbiddenArgs: existingForbidden,
      minAffectedCount,
      artifactPaths,
      receiptStoreIds,
      customCheckId,
    };
  }

  // 防退化因果说明: 每把必经工具锁与终态准出指标锁封板时必须自动挂载非空 minTargetScope 与防偷懒 forbiddenArgs 基线，禁止被弱化为空断言，否则将重演 Breaker #1a（空载参数/dry-run 骗锁）崩溃链。
  const minTargetScope =
    existingScopes.length > 0
      ? existingScopes
      : hintScopes.length > 0
        ? hintScopes
        : ["."];

  const extraToolShortcuts = [];
  const toolText = `${lock.toolName || ""} ${(lock.gatedTools || []).join(" ")} ${lock.label || ""}`.toLowerCase();
  if (/compile|build|unity/.test(toolText)) {
    extraToolShortcuts.push("--skip-compile");
  }
  if (/sync|pull|fetch/.test(toolText)) {
    extraToolShortcuts.push("--skip-sync");
  }
  if (/test|verify|check/.test(toolText)) {
    extraToolShortcuts.push("--skip-verify");
  }

  const forbiddenArgs = dedupeStrings([
    ...BASELINE_FORBIDDEN_SHORTCUT_ARGS,
    ...extraToolShortcuts,
    ...existingForbidden,
  ]);

  return {
    minTargetScope,
    requiredArgs,
    forbiddenArgs,
    minAffectedCount,
    artifactPaths,
    receiptStoreIds,
    customCheckId,
  };
}

function normalizeDraftLock(rawLock) {
  if (!rawLock || typeof rawLock !== "object" || Array.isArray(rawLock)) {
    throw createCodedError("INVALID_ANCHOR_CONTRACT", "Each lock specification must be a non-null object.");
  }
  const kind = String(rawLock.kind || LOCK_KINDS.TOOL_ORDER);
  const lockId = assertSafeId(rawLock.lockId || `lock_${slugifyId(rawLock.toolName || rawLock.label || kind)}`, "lockId");
  const requiresUnlock =
    typeof rawLock.requiresUnlock === "boolean"
      ? rawLock.requiresUnlock
      : kind === LOCK_KINDS.TOOL_ORDER || kind === LOCK_KINDS.EXIT_METRIC;

  const toolName = rawLock.toolName ? String(rawLock.toolName).trim() : null;
  const gatedTools = dedupeStrings([
    ...(Array.isArray(rawLock.gatedTools) ? rawLock.gatedTools : []),
    ...(toolName ? [toolName] : []),
  ]);

  const base = {
    lockId,
    kind,
    label: String(rawLock.label || lockId).trim(),
    required: rawLock.required !== false,
    requiresUnlock,
    dependsOn: dedupeStrings(rawLock.dependsOn),
    gatedTools,
    toolName: toolName || gatedTools[0] || null,
    forbiddenGlobs: normalizeRelList(rawLock.forbiddenGlobs),
    assignedVendor: rawLock.assignedVendor ? normalizeVendor(rawLock.assignedVendor) : null,
    exitMetric:
      rawLock.exitMetric && typeof rawLock.exitMetric === "object" && !Array.isArray(rawLock.exitMetric)
        ? { ...rawLock.exitMetric }
        : null,
    semanticAssertion: rawLock.semanticAssertion,
    waivedByAmendmentId: rawLock.waivedByAmendmentId || null,
  };

  base.semanticAssertion = compileMinimumSemanticAssertion(base);
  return base;
}

function extractForbiddenPathsFromText(text) {
  const results = [];
  if (!text) return results;
  const isForbiddenContext =
    /\b(forbid|forbidden|never\s+(?:touch|edit|modify|change)|do\s+not\s+(?:touch|edit|modify|change)|immutable|read[\s-]?only)\b|禁碰|严禁改动|禁止修改|不得修改|不可修改/i.test(
      text
    );
  if (!isForbiddenContext) return results;

  const pathRe = /(?:^|[\s"'`(（\[【：:])([a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._*-]+)+\/?(?:\*\*)?)/g;
  let m;
  while ((m = pathRe.exec(text)) !== null) {
    const cleaned = normRel(m[1]);
    if (cleaned && !cleaned.startsWith("http:") && !cleaned.startsWith("https:")) {
      results.push(cleaned);
    }
  }
  return results;
}

function extractVendorAssignmentsFromText(text) {
  const found = [];
  if (!text) return found;
  const isAssignContext =
    /\b(assign|must\s+use|force|only\s+vendor|vendor|exclusively\s+by)\b|指派|强制使用|指定厂商|限定厂商/i.test(
      text
    );
  if (!isAssignContext) return found;

  const vendorMatch = text.match(/\b(anthropic|claude|openai|codex|google|gemini|antigravity)\b/i);
  if (!vendorMatch) return found;
  const vendor = normalizeVendor(vendorMatch[1]);
  if (!vendor) return found;

  let targetKey = "specialized_step";
  if (/compile|build|unity|编译|构建/i.test(text)) targetKey = "lock_build_compile";
  else if (/test|verify|测试|核验/i.test(text)) targetKey = "lock_run_tests";
  else if (/sync|pull|同步|拉取/i.test(text)) targetKey = "lock_sync_baseline";
  else if (/refresh|asset|刷新|资产/i.test(text)) targetKey = "lock_asset_refresh";

  found.push({ targetKey, vendor, label: text.trim() });
  return found;
}

function normalizeExitCriterion(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return {
      metricName: String(raw.metricName || raw.name || "exitCriteriaPassed").trim(),
      operator: String(raw.operator || "eq").trim(),
      threshold: raw.threshold !== undefined ? raw.threshold : 0,
      ...(raw.description ? { description: String(raw.description).trim() } : {}),
    };
  }
  const text = String(raw || "").trim();
  if (!text) return null;
  if (/0\s*(?:compile\s*)?errors?|zero\s*(?:compile\s*)?errors?|零报错|0\s*报错/i.test(text)) {
    return { metricName: "compileErrors", operator: "eq", threshold: 0, description: text };
  }
  if (/all\s+tests?\s+pass|tests?\s+pass|测试通过|全绿/i.test(text)) {
    return { metricName: "testsFailed", operator: "eq", threshold: 0, description: text };
  }
  return { metricName: "exitCriteriaPassed", operator: "eq", threshold: true, description: text };
}

function pruneLocksToCeiling(locks, maxCount) {
  if (locks.length <= maxCount) return locks;

  // Preserve high-leverage structural guards first, then earliest tool-order anchors
  const priorityScore = (lock) => {
    if (lock.kind === LOCK_KINDS.FORBIDDEN_ZONE) return 1;
    if (lock.kind === LOCK_KINDS.VENDOR_ASSIGNMENT) return 2;
    if (lock.kind === LOCK_KINDS.EXIT_METRIC) return 3;
    return 4;
  };

  const indexed = locks.map((lock, idx) => ({ lock, idx, score: priorityScore(lock) }));
  indexed.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.idx - b.idx));

  const keptSet = new Set(indexed.slice(0, maxCount).map((item) => item.lock.lockId));
  const kept = locks.filter((lock) => keptSet.has(lock.lockId));

  // Re-wire dependsOn through pruned intermediate locks to preserve valid DAG ordering
  const origById = new Map(locks.map((l) => [l.lockId, l]));
  const resolveKeptAncestors = (depId, visited = new Set()) => {
    if (visited.has(depId)) return [];
    visited.add(depId);
    if (keptSet.has(depId)) return [depId];
    const orig = origById.get(depId);
    if (!orig || !Array.isArray(orig.dependsOn)) return [];
    const out = [];
    for (const parent of orig.dependsOn) {
      out.push(...resolveKeptAncestors(parent, visited));
    }
    return out;
  };

  for (const lock of kept) {
    const resolvedDeps = [];
    for (const dep of lock.dependsOn) {
      resolvedDeps.push(...resolveKeptAncestors(dep));
    }
    lock.dependsOn = dedupeStrings(resolvedDeps).filter((d) => d !== lock.lockId);
  }

  return kept;
}

/**
 * Compiles natural-language Master intent and hard constraints into a minimal
 * 2–5 rigid lock draft while keeping all undeclared space 100% open autonomous zone.
 */
export function compileAnchorDraft({
  intent,
  constraints = [],
  forbiddenZones = [],
  vendorConstraints = {},
  exitCriteria = [],
  workspaceDir = null,
} = {}) {
  const cleanIntent = typeof intent === "string" ? intent.trim() : "";
  if (!cleanIntent) {
    throw createCodedError(
      "INVALID_ANCHOR_CONTRACT",
      "compileAnchorDraft requires a non-empty natural-language `intent`."
    );
  }

  const rawConstraints = Array.isArray(constraints) ? constraints : [];
  const textConstraints = [];
  const explicitLockSpecs = [];
  for (const item of rawConstraints) {
    if (typeof item === "string" && item.trim()) {
      textConstraints.push(item.trim());
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      explicitLockSpecs.push(item);
    }
  }

  const combinedText = [cleanIntent, ...textConstraints].join("\n");

  // 1. Collect forbidden zones (explicit + extracted from constraints text)
  const extractedForbidden = [
    ...extractForbiddenPathsFromText(cleanIntent),
    ...textConstraints.flatMap((c) => extractForbiddenPathsFromText(c)),
  ];
  const mergedForbiddenZones = normalizeRelList([
    ...(Array.isArray(forbiddenZones) ? forbiddenZones : []),
    ...extractedForbidden,
  ]).sort(codepointCmp);

  // 2. Collect vendor constraints (explicit + extracted from constraints text)
  const mergedVendorConstraints = {};
  if (vendorConstraints && typeof vendorConstraints === "object" && !Array.isArray(vendorConstraints)) {
    for (const [key, rawVendor] of Object.entries(vendorConstraints)) {
      const norm = normalizeVendor(rawVendor);
      if (norm) mergedVendorConstraints[String(key).trim()] = norm;
    }
  }
  for (const item of [
    ...extractVendorAssignmentsFromText(cleanIntent),
    ...textConstraints.flatMap((c) => extractVendorAssignmentsFromText(c)),
  ]) {
    if (!mergedVendorConstraints[item.targetKey]) {
      mergedVendorConstraints[item.targetKey] = item.vendor;
    }
  }

  // 3. Collect normalized exit criteria
  const mergedExitCriteria = (Array.isArray(exitCriteria) ? exitCriteria : [])
    .map(normalizeExitCriterion)
    .filter(Boolean);
  if (
    mergedExitCriteria.length === 0 &&
    /\b(0\s*errors?|zero\s*errors?|all\s+tests?\s+pass|exit\s+metric|exit\s+criteria)\b|零报错|准出指标|全部测试通过/i.test(
      combinedText
    )
  ) {
    const inferred = normalizeExitCriterion(combinedText);
    if (inferred) mergedExitCriteria.push(inferred);
  }

  // 4. Build candidate rigid locks (high-leverage anchors ONLY; zero upfront edit-file allowlists!)
  const locks = [];
  const seenIds = new Set();
  const pushLock = (rawLock) => {
    const normalized = normalizeDraftLock(rawLock);
    if (seenIds.has(normalized.lockId)) return;
    seenIds.add(normalized.lockId);
    locks.push(normalized);
  };

  for (const spec of explicitLockSpecs) {
    pushLock(spec);
  }

  // Detect ordered tool milestones from intent + constraints
  const discoveredTools = [];
  if (/\b(sync|pull|fetch|baseline|git\s+pull|repo\.sync)\b|同步|拉取|基线/i.test(combinedText)) {
    discoveredTools.push({
      lockId: "lock_sync_baseline",
      kind: LOCK_KINDS.TOOL_ORDER,
      label: "Sync workspace repository baseline before downstream actions",
      toolName: "repo.sync",
      gatedTools: ["repo.sync"],
    });
  }
  if (/\b(refresh|reimport|asset|codegen|generate)\b|刷新|资产|导表/i.test(combinedText)) {
    discoveredTools.push({
      lockId: "lock_asset_refresh",
      kind: LOCK_KINDS.TOOL_ORDER,
      label: "Refresh generated assets or editor database",
      toolName: "editor.refresh",
      gatedTools: ["editor.refresh"],
    });
  }
  if (/\b(compile|build|unity|typecheck|tsc)\b|编译|构建/i.test(combinedText)) {
    discoveredTools.push({
      lockId: "lock_build_compile",
      kind: LOCK_KINDS.TOOL_ORDER,
      label: "Run real project compile / build verification",
      toolName: "project.compile",
      gatedTools: ["project.compile"],
    });
  }
  if (/\b(test|tests|unit\s+test|e2e|lint|vitest|pytest)\b|测试|单测/i.test(combinedText)) {
    discoveredTools.push({
      lockId: "lock_run_tests",
      kind: LOCK_KINDS.TOOL_ORDER,
      label: "Run real automated test suite",
      toolName: "project.test",
      gatedTools: ["project.test"],
    });
  }

  let prevToolLockId = locks.filter((l) => l.kind === LOCK_KINDS.TOOL_ORDER).at(-1)?.lockId || null;
  for (const item of discoveredTools) {
    if (seenIds.has(item.lockId)) {
      prevToolLockId = item.lockId;
      continue;
    }
    const deps = prevToolLockId ? [prevToolLockId] : [];
    const assignedVendor = mergedVendorConstraints[item.lockId] || mergedVendorConstraints[item.toolName] || null;
    pushLock({
      ...item,
      dependsOn: deps,
      ...(assignedVendor ? { assignedVendor } : {}),
    });
    prevToolLockId = item.lockId;
  }

  // Add consolidated forbidden-zone lock if forbidden zones were declared
  if (mergedForbiddenZones.length > 0 && !locks.some((l) => l.kind === LOCK_KINDS.FORBIDDEN_ZONE)) {
    pushLock({
      lockId: "lock_forbidden_zones",
      kind: LOCK_KINDS.FORBIDDEN_ZONE,
      label: `Protect forbidden zones (${mergedForbiddenZones.join(", ")})`,
      requiresUnlock: false,
      forbiddenGlobs: mergedForbiddenZones,
    });
  }

  // Attach vendor constraints to existing locks or emit dedicated vendor_assignment lock(s)
  for (const [key, vendor] of Object.entries(mergedVendorConstraints)) {
    const existingLock = locks.find((l) => l.lockId === key || l.toolName === key || l.gatedTools.includes(key));
    if (existingLock) {
      existingLock.assignedVendor = vendor;
      continue;
    }
    const vLockId = key.startsWith("lock_") ? assertSafeId(key, "lockId") : `lock_vendor_${slugifyId(key, "role")}`;
    if (!seenIds.has(vLockId)) {
      pushLock({
        lockId: vLockId,
        kind: LOCK_KINDS.VENDOR_ASSIGNMENT,
        label: `Assign vendor '${vendor}' for '${key}'`,
        requiresUnlock: false,
        assignedVendor: vendor,
        gatedTools: key.includes(".") ? [key] : [],
      });
    }
  }

  // Add exit metric lock if exit criteria were declared
  if (mergedExitCriteria.length > 0 && !locks.some((l) => l.kind === LOCK_KINDS.EXIT_METRIC)) {
    const lastOrderLock = locks.filter((l) => l.kind === LOCK_KINDS.TOOL_ORDER).at(-1);
    pushLock({
      lockId: "lock_exit_metric",
      kind: LOCK_KINDS.EXIT_METRIC,
      label: `Objective exit metric (${mergedExitCriteria[0].metricName} ${mergedExitCriteria[0].operator} ${String(mergedExitCriteria[0].threshold)})`,
      requiresUnlock: true,
      toolName: "gate.exit_metric",
      gatedTools: ["gate.exit_metric"],
      dependsOn: lastOrderLock ? [lastOrderLock.lockId] : [],
      exitMetric: mergedExitCriteria[0],
    });
  }

  // 防退化因果说明: 刚性门锁数严控在 2..5 把黄金区间（ARCHITECTURE.md §2.1），超过 5 把自动裁剪防退化为静态流程墙，不足 2 把补齐基线与准出锚点防裸奔。
  let boundedLocks = pruneLocksToCeiling(locks, MAX_RIGID_LOCKS);

  if (boundedLocks.length === 0) {
    boundedLocks.push(
      normalizeDraftLock({
        lockId: "lock_preflight_baseline",
        kind: LOCK_KINDS.TOOL_ORDER,
        label: "Verify workspace baseline before critical execution",
        toolName: "workspace.baseline",
        gatedTools: ["workspace.baseline"],
      }),
      normalizeDraftLock({
        lockId: "lock_exit_verification",
        kind: LOCK_KINDS.EXIT_METRIC,
        label: "Verify objective exit criteria before completion gate",
        toolName: "project.verify",
        gatedTools: ["project.verify"],
        dependsOn: ["lock_preflight_baseline"],
        exitMetric: { metricName: "verificationPassed", operator: "eq", threshold: true },
      })
    );
  } else if (boundedLocks.length < MIN_RIGID_LOCKS) {
    const existing = boundedLocks[0];
    if (existing.kind === LOCK_KINDS.TOOL_ORDER) {
      boundedLocks.push(
        normalizeDraftLock({
          lockId: "lock_exit_verification",
          kind: LOCK_KINDS.EXIT_METRIC,
          label: "Verify objective exit criteria before completion gate",
          toolName: "project.verify",
          gatedTools: ["project.verify"],
          dependsOn: [existing.lockId],
          exitMetric: mergedExitCriteria[0] || {
            metricName: "verificationPassed",
            operator: "eq",
            threshold: true,
          },
        })
      );
    } else {
      boundedLocks.unshift(
        normalizeDraftLock({
          lockId: "lock_preflight_baseline",
          kind: LOCK_KINDS.TOOL_ORDER,
          label: "Verify workspace baseline before critical execution",
          toolName: "workspace.baseline",
          gatedTools: ["workspace.baseline"],
        })
      );
    }
  }

  // Re-collect effective forbiddenZones & vendorConstraints from final locks
  const finalForbiddenZones = normalizeRelList([
    ...mergedForbiddenZones,
    ...boundedLocks.flatMap((l) => l.forbiddenGlobs || []),
  ]).sort(codepointCmp);

  const finalVendorConstraints = { ...mergedVendorConstraints };
  for (const lock of boundedLocks) {
    if (lock.assignedVendor) {
      finalVendorConstraints[lock.lockId] = lock.assignedVendor;
    }
  }

  const nowIso = new Date().toISOString();
  const draft = {
    schemaVersion: "2.0.0",
    draftId: `draft_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    status: "draft",
    intentSummary: cleanIntent,
    workspaceDir: workspaceDir ? normSlash(workspaceDir) : null,
    locks: boundedLocks,
    forbiddenZones: finalForbiddenZones,
    vendorConstraints: finalVendorConstraints,
    exitCriteria: mergedExitCriteria,
    // 防退化因果说明: 绝不生成事前微观修改文件白名单（ARCHITECTURE.md §1.2 四不管第 3 条），所有未声明区域保持 100% 开放自治。
    openAutonomousZone: {
      enabled: true,
      upfrontEditAllowlist: false,
      description:
        "All undeclared research, design, implementation, and cross-vendor parallel dispatch remain 100% open to the host scheduler from t=0.",
    },
    createdAt: nowIso,
  };

  draft.validation = validateAnchorContract(draft);
  return draft;
}

/**
 * Applies Master pre-flight additions, removals, or edits to an AnchorDraft without
 * mutating the input object and while preserving non-weakening semantic assertions.
 */
export function reviseAnchorDraft(
  draft,
  {
    addLocks = [],
    removeLockIds = [],
    updateLocks = {},
    addForbiddenZones = [],
    removeForbiddenZones = [],
    updateVendorConstraints = null,
    updateExitCriteria = null,
  } = {}
) {
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
    throw createCodedError("INVALID_ANCHOR_CONTRACT", "Draft to revise must be a non-null object.");
  }

  const revised = structuredClone(draft);
  let locks = Array.isArray(revised.locks) ? revised.locks : [];

  // 1. Remove requested lockIds & prune dangling dependsOn references
  const removeSet = new Set(dedupeStrings(removeLockIds));
  if (removeSet.size > 0) {
    locks = locks.filter((l) => !removeSet.has(l.lockId));
    for (const lock of locks) {
      if (Array.isArray(lock.dependsOn)) {
        lock.dependsOn = lock.dependsOn.filter((d) => !removeSet.has(d));
      }
    }
  }

  // 2. Apply lock updates (supports map { [lockId]: patch } or array [{ lockId, ...patch }])
  const patchEntries = Array.isArray(updateLocks)
    ? updateLocks
        .filter((p) => p && typeof p === "object" && p.lockId)
        .map((p) => [p.lockId, p])
    : updateLocks && typeof updateLocks === "object"
      ? Object.entries(updateLocks)
      : [];

  for (const [targetLockId, patch] of patchEntries) {
    if (!patch || typeof patch !== "object") continue;
    const idx = locks.findIndex((l) => l.lockId === targetLockId);
    if (idx < 0) continue;
    const prev = locks[idx];
    const mergedAssertion =
      patch.semanticAssertion && typeof patch.semanticAssertion === "object"
        ? { ...(prev.semanticAssertion || {}), ...patch.semanticAssertion }
        : prev.semanticAssertion;
    locks[idx] = normalizeDraftLock({
      ...prev,
      ...patch,
      lockId: prev.lockId,
      semanticAssertion: mergedAssertion,
    });
  }

  // 3. Append newly added locks
  for (const rawAdd of Array.isArray(addLocks) ? addLocks : []) {
    locks.push(normalizeDraftLock(rawAdd));
  }

  // 4. Update forbidden zones
  const removeZonesSet = new Set(normalizeRelList(removeForbiddenZones));
  const nextForbiddenZones = normalizeRelList([
    ...(Array.isArray(revised.forbiddenZones) ? revised.forbiddenZones : []),
    ...normalizeRelList(addForbiddenZones),
  ])
    .filter((z) => !removeZonesSet.has(z))
    .sort(codepointCmp);

  for (const lock of locks) {
    if (lock.kind === LOCK_KINDS.FORBIDDEN_ZONE) {
      lock.forbiddenGlobs = normalizeRelList([
        ...(lock.forbiddenGlobs || []),
        ...normalizeRelList(addForbiddenZones),
      ])
        .filter((z) => !removeZonesSet.has(z))
        .sort(codepointCmp);
    }
  }

  // 5. Update vendor constraints
  const nextVendorConstraints = {
    ...(revised.vendorConstraints && typeof revised.vendorConstraints === "object"
      ? revised.vendorConstraints
      : {}),
  };
  for (const rem of removeSet) {
    delete nextVendorConstraints[rem];
  }
  if (updateVendorConstraints && typeof updateVendorConstraints === "object" && !Array.isArray(updateVendorConstraints)) {
    for (const [k, v] of Object.entries(updateVendorConstraints)) {
      if (v === null || v === "") {
        delete nextVendorConstraints[k];
      } else {
        const norm = normalizeVendor(v);
        if (norm) nextVendorConstraints[k] = norm;
      }
    }
  }
  for (const lock of locks) {
    if (Object.prototype.hasOwnProperty.call(nextVendorConstraints, lock.lockId)) {
      lock.assignedVendor = nextVendorConstraints[lock.lockId];
    } else if (lock.kind === LOCK_KINDS.VENDOR_ASSIGNMENT && lock.assignedVendor) {
      nextVendorConstraints[lock.lockId] = lock.assignedVendor;
    }
  }

  // 6. Update exit criteria
  const nextExitCriteria = Array.isArray(updateExitCriteria)
    ? updateExitCriteria.map(normalizeExitCriterion).filter(Boolean)
    : Array.isArray(revised.exitCriteria)
      ? revised.exitCriteria
      : [];

  // 7. Ensure every lock keeps non-weakening semanticAssertion baseline
  revised.locks = locks.map((l) => ({
    ...l,
    semanticAssertion: compileMinimumSemanticAssertion(l),
  }));
  revised.forbiddenZones = nextForbiddenZones;
  revised.vendorConstraints = nextVendorConstraints;
  revised.exitCriteria = nextExitCriteria;
  revised.revisedAt = new Date().toISOString();
  revised.validation = validateAnchorContract(revised);
  return revised;
}

/**
 * Validates an Anchor Contract before sealing:
 *   - 2..5 rigid locks
 *   - unique safe lockIds & valid lock kinds
 *   - acyclic DAG with no missing dependencies
 *   - non-empty semantic assertions on every `requiresUnlock` lock
 *   - safe relative artifactPaths
 */
export function validateAnchorContract(contract) {
  const errors = [];
  const warnings = [];

  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    return {
      valid: false,
      errors: ["Anchor contract must be a non-null object."],
      warnings,
    };
  }

  if (contract.allowedEditPaths || contract.editAllowlist) {
    // 防退化因果说明: 禁止事前文件白名单（ARCHITECTURE.md §1.2 四不管第 3 条），避免立项第零秒锁死探索空间。
    warnings.push(
      "Upfront microscopic edit-file allowlists are ignored under v2 control-plane rules; declare explicit forbiddenZones instead."
    );
  }

  const locks = Array.isArray(contract.locks) ? contract.locks : null;
  if (!locks) {
    return {
      valid: false,
      errors: ["Anchor contract must provide a `locks` array."],
      warnings,
    };
  }

  // 防退化因果说明: 门锁数硬限定在 2..5 把之间（MIN_RIGID_LOCKS..MAX_RIGID_LOCKS），防退化为零规则裸奔或静态微操流程墙。
  if (locks.length < MIN_RIGID_LOCKS || locks.length > MAX_RIGID_LOCKS) {
    errors.push(
      `Anchor contract must declare between ${MIN_RIGID_LOCKS} and ${MAX_RIGID_LOCKS} rigid locks (got ${locks.length}).`
    );
  }

  const lockMap = new Map();
  for (let i = 0; i < locks.length; i++) {
    const lock = locks[i];
    if (!lock || typeof lock !== "object" || Array.isArray(lock)) {
      errors.push(`Lock at index ${i} must be a non-null object.`);
      continue;
    }

    let safeId = null;
    try {
      safeId = assertSafeId(lock.lockId, "lockId");
    } catch (err) {
      errors.push(err.message);
      continue;
    }

    if (lockMap.has(safeId)) {
      errors.push(`Duplicate lockId '${safeId}'.`);
      continue;
    }
    lockMap.set(safeId, lock);

    const kind = String(lock.kind || "");
    if (!VALID_LOCK_KINDS.has(kind)) {
      errors.push(`Lock '${safeId}' has unsupported kind '${kind}'.`);
    }

    const requiresUnlock =
      typeof lock.requiresUnlock === "boolean"
        ? lock.requiresUnlock
        : kind === LOCK_KINDS.TOOL_ORDER || kind === LOCK_KINDS.EXIT_METRIC;

    if (kind === LOCK_KINDS.TOOL_ORDER) {
      const hasTools =
        (typeof lock.toolName === "string" && lock.toolName.trim().length > 0) ||
        (Array.isArray(lock.gatedTools) && lock.gatedTools.some((t) => String(t || "").trim().length > 0));
      if (!hasTools) {
        errors.push(`Tool-order lock '${safeId}' must declare toolName or gatedTools.`);
      }
    }

    if (kind === LOCK_KINDS.FORBIDDEN_ZONE) {
      const hasGlobs =
        (Array.isArray(lock.forbiddenGlobs) && lock.forbiddenGlobs.some((g) => String(g || "").trim().length > 0)) ||
        (Array.isArray(contract.forbiddenZones) && contract.forbiddenZones.length > 0);
      if (!hasGlobs) {
        errors.push(`Forbidden-zone lock '${safeId}' must declare at least one forbidden glob.`);
      }
    }

    if (kind === LOCK_KINDS.VENDOR_ASSIGNMENT) {
      const vendor = normalizeVendor(lock.assignedVendor || contract.vendorConstraints?.[safeId]);
      if (!vendor) {
        errors.push(`Vendor-assignment lock '${safeId}' must specify a valid known assignedVendor.`);
      }
    }

    if (requiresUnlock) {
      // 防退化因果说明: 凡需解锁的能力令牌锁必须携带有效 semanticAssertion，禁止空断言封板留出空载刷锁漏洞（Breaker #1a）。
      if (!hasConcreteSemanticAssertion(lock.semanticAssertion)) {
        errors.push(
          `Unlock-required lock '${safeId}' (${kind}) is missing a non-empty semanticAssertion baseline.`
        );
      } else {
        const sa = lock.semanticAssertion;
        if (!Array.isArray(sa.forbiddenArgs) || sa.forbiddenArgs.length === 0) {
          warnings.push(`Lock '${safeId}' has no forbiddenArgs shortcut guard configured.`);
        }
        if (Array.isArray(sa.artifactPaths)) {
          for (const rawArt of sa.artifactPaths) {
            const rel = normRel(String(rawArt || "").trim());
            if (!rel || rel === "." || rel.startsWith("../") || rel.includes("/../") || path.isAbsolute(String(rawArt || ""))) {
              errors.push(`Lock '${safeId}' has invalid artifactPath '${String(rawArt)}' (must stay relative inside workspace).`);
            }
          }
        }
      }
    }
  }

  // Validate dependency references exist and DAG is acyclic
  for (const [id, lock] of lockMap.entries()) {
    const deps = Array.isArray(lock.dependsOn) ? lock.dependsOn : [];
    for (const dep of deps) {
      if (dep === id) {
        errors.push(`Lock '${id}' cannot depend on itself.`);
      } else if (!lockMap.has(dep)) {
        errors.push(`Lock '${id}' depends on missing lock '${dep}'.`);
      }
    }
  }

  const visiting = new Set();
  const visited = new Set();
  const detectCycle = (id, stack = []) => {
    if (visiting.has(id)) {
      const cycleStart = stack.indexOf(id);
      const pathStr = [...stack.slice(cycleStart >= 0 ? cycleStart : 0), id].join(" -> ");
      errors.push(`Cyclic lock dependency detected: ${pathStr}.`);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    stack.push(id);
    const lock = lockMap.get(id);
    for (const dep of Array.isArray(lock?.dependsOn) ? lock.dependsOn : []) {
      if (lockMap.has(dep)) detectCycle(dep, stack);
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of lockMap.keys()) {
    detectCycle(id, []);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Validates and seals an Anchor Contract into external `state.json`, archives the full
 * sealed contract into Layer 2 Drawer, and appends `anchor_sealed` on Layer 1 Spine.
 */
export function sealAnchorContractToRun(
  runPaths,
  contract,
  { hostVendor = null, externalWriteVendors = [], nowIso = new Date().toISOString() } = {}
) {
  const validation = validateAnchorContract(contract);
  if (!validation.valid) {
    const lockCount = Array.isArray(contract?.locks) ? contract.locks.length : 0;
    const isCountError =
      Array.isArray(contract?.locks) &&
      (lockCount < MIN_RIGID_LOCKS || lockCount > MAX_RIGID_LOCKS);
    const code = isCountError ? "INVALID_ANCHOR_LOCK_COUNT" : "INVALID_ANCHOR_CONTRACT";
    // 防退化因果说明: 契约封板前必须通过完整 DAG、数量与语义断言核验；fail-closed 拒绝不合格契约流入运行期法则膜。
    throw createCodedError(code, validation.errors.join(" | "), {
      errors: validation.errors,
      warnings: validation.warnings,
    });
  }

  const existing = loadRunState(runPaths, { allowMissing: true });
  if (!existing) {
    initializeRunState(runPaths, {
      hostVendor,
      intentSummary: contract.intentSummary || "",
      nowIso,
    });
  }

  const state = sealAnchorContract(runPaths, contract, {
    hostVendor,
    externalWriteVendors,
    nowIso,
  });

  const drawer = writeEvidenceDrawer(runPaths, {
    kind: "anchor_contract",
    source: "anchor-compiler",
    summary: `Sealed rigid anchor contract with ${state.anchorContract.locks.length} lock(s)`,
    payload: {
      contract: state.anchorContract,
      hostVendor: state.hostVendor,
      writePollutedVendors: state.writePollutedVendors,
      warnings: validation.warnings,
    },
    nowIso,
  });

  const lockIds = state.anchorContract.locks.map((l) => l.lockId);
  const bpRef = state.anchorContract.blueprintRef || null;
  const spineRecord = appendSpineEvent(runPaths, {
    type: SPINE_EVENT_TYPES.ANCHOR_SEALED,
    actorRole: "anchor-compiler",
    actorVendor: state.hostVendor,
    summary: `${bpRef ? `[Blueprint #${bpRef.blueprintNo || "?"} ${bpRef.blueprintId}] ` : ""}Sealed ${lockIds.length} rigid capability lock(s): ${lockIds.join(", ")}`.slice(
      0,
      512
    ),
    evidenceRefs: [drawer.evidenceId],
    meta: {
      lockCount: lockIds.length,
      lockIds,
      contractSha256: state.anchorContract.contractSha256,
      forbiddenZoneCount: state.anchorContract.forbiddenZones.length,
      vendorConstraintCount: Object.keys(state.anchorContract.vendorConstraints || {}).length,
      ...(bpRef ? { blueprintId: bpRef.blueprintId, blueprintNo: bpRef.blueprintNo, blueprintRevision: bpRef.revision } : {}),
    },
    nowIso,
  });

  return {
    ok: true,
    state,
    spineRecord,
    contractEvidenceId: drawer.evidenceId,
  };
}
