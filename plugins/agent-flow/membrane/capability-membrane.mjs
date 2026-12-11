/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/membrane/capability-membrane.mjs
 * Owner: Wave 2A (`membrane`)
 * Sole State Sovereignty:
 *   Runtime physical bus gatekeeper enforcing Stateful Capability Token access,
 *   Minimum Effective Semantic Assertions, post-unlock artifact fingerprint
 *   auditing & auto-revocation, and zero-wall open autonomous dispatch tracking.
 * Strict Non-Goals:
 *   - NEVER hijack or split the host agent's internal dynamic sub-task planning.
 *   - NEVER block ungated read-only cross-vendor research/design at t=0.
 *   - NEVER unlock a token without a Layer 2 Raw Evidence Drawer reference.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1a (Anti-empty/narrowed invocation gaming -> refuse unlock + 50% entropy penalty)
 *   - Breaker #1b (Post-unlock out-of-membrane overwrite -> auto-revoke token or verifier red flag)
 * ============================================================================
 */
import {
  computeArtifactFingerprints,
  findReceiptAcrossStores,
  matchesIgnorePath,
  normRel,
  normalizeVendor,
  resolveTargetVendor,
} from "../core/dispatch-adapter.mjs";
import {
  FLOW_STATES,
  FLOW_SUBPHASES,
  LOCK_KINDS,
  TOKEN_STATES,
  deductEntropyBudget,
  loadRunState,
  recordOutOfMembraneRedFlag,
  recordWritePollutedVendor,
  revokeCapabilityToken,
  transitionRunState,
  unlockCapabilityToken,
} from "../core/state-machine.mjs";
import {
  SPINE_EVENT_TYPES,
  appendSpineEvent,
  writeEvidenceDrawer,
} from "../core/ledger-store.mjs";

const COMPLETION_GATE_TOOL_ALIASES = new Set([
  "completion_gate",
  "flow.completion_gate",
  "flow_verify_gate",
  "gate.complete",
]);

const FULL_WORKSPACE_SCOPE_MARKERS = new Set([".", "./", "*", "**", "all"]);

const OPEN_AUTONOMOUS_CAPABILITIES = Object.freeze([
  "read_only_research",
  "cross_vendor_subtask_dispatch",
  "host_native_parallel_orchestration",
  "design_and_planning",
]);

function createCodedError(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += escapeRegExp(ch);
    }
  }
  out += "$";
  return new RegExp(out);
}

function normalizeCleanRel(raw) {
  const s = normRel(String(raw ?? "").trim()).replace(/^\/+/, "");
  return s;
}

function normalizeScopeDir(raw) {
  const s = normalizeCleanRel(raw);
  if (FULL_WORKSPACE_SCOPE_MARKERS.has(s.toLowerCase())) return ".";
  return s.replace(/\/\*\*$/, "").replace(/\/+$/, "");
}

function matchesForbiddenZone(candidatePath, pattern) {
  const cand = normalizeCleanRel(candidatePath).replace(/\/+$/, "");
  const pat = normalizeCleanRel(pattern);
  if (!cand || cand === "." || !pat) return false;

  if (pat.endsWith("/**")) {
    const base = pat.slice(0, -3).replace(/\/+$/, "");
    if (!base) return true;
    if (cand === base || matchesIgnorePath(cand, [`${base}/`])) return true;
  }
  if (pat.endsWith("/")) {
    const base = pat.replace(/\/+$/, "");
    if (cand === base || matchesIgnorePath(cand, [pat])) return true;
  }
  if (matchesIgnorePath(cand, [pat])) return true;
  if (pat.includes("*") || pat.includes("?")) {
    return globToRegExp(pat).test(cand);
  }
  return cand === pat || cand.startsWith(`${pat}/`);
}

function collectCandidatePaths(targetPaths, args) {
  const out = [];
  const pushVal = (v) => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
      }
    }
  };
  pushVal(targetPaths);
  if (args && typeof args === "object") {
    pushVal(args.targetPaths);
    pushVal(args.paths);
    pushVal(args.path);
    pushVal(args.file);
    pushVal(args.files);
    pushVal(args.target);
    pushVal(args.targets);
    pushVal(args.dirs);
  }
  return [...new Set(out)];
}

function flagToCamelCase(flag) {
  const bare = flag.replace(/^-+/, "");
  return bare.replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
}

function flagToSnakeCase(flag) {
  return flag.replace(/^-+/, "").replace(/-/g, "_");
}

function extractCliTokens(args, receipt = null) {
  const tokens = [];
  const pushList = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === "string" && item.trim()) tokens.push(item.trim());
    }
  };
  const pushCmd = (cmd) => {
    if (typeof cmd !== "string" || !cmd.trim()) return;
    for (const part of cmd.trim().split(/\s+/)) {
      if (part) tokens.push(part);
    }
  };

  if (args && typeof args === "object") {
    pushList(args.argv);
    pushList(args.flags);
    pushList(args.extraArgs);
    if (Array.isArray(args.options)) pushList(args.options);
    pushCmd(args.command);
    pushCmd(args.cmd);
    pushCmd(args.rawArgs);
  }

  const rcpt = receipt?.receipt || receipt;
  if (rcpt && typeof rcpt === "object" && rcpt.invocation) {
    pushList(rcpt.invocation.argv);
    pushCmd(rcpt.invocation.command);
  }

  return tokens;
}

function matchesForbiddenArg(rule, args, tokens) {
  const cleanRule = String(rule || "").trim();
  if (!cleanRule) return false;
  const safeArgs = args && typeof args === "object" ? args : {};

  // Key=value rule (e.g. "filter=", "filter=\"\"", "dryRun=true", "--mode=dry-run")
  const eqIdx = cleanRule.indexOf("=");
  if (eqIdx > 0) {
    const rawKey = cleanRule.slice(0, eqIdx).trim();
    const rawVal = cleanRule
      .slice(eqIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    const candidateKeys = [rawKey, rawKey.replace(/^-+/, ""), flagToCamelCase(rawKey), flagToSnakeCase(rawKey)];

    for (const k of candidateKeys) {
      if (Object.prototype.hasOwnProperty.call(safeArgs, k)) {
        const actual = safeArgs[k];
        if (String(actual ?? "").trim() === rawVal) {
          return true;
        }
      }
    }
    for (const tok of tokens) {
      const tokEq = tok.indexOf("=");
      if (tokEq > 0) {
        const tk = tok.slice(0, tokEq).trim();
        const tv = tok
          .slice(tokEq + 1)
          .trim()
          .replace(/^["']|["']$/g, "");
        if ((tk === rawKey || tk.replace(/^-+/, "") === rawKey.replace(/^-+/, "")) && tv === rawVal) {
          return true;
        }
      }
    }
    return false;
  }

  // Flag or boolean arg rule (e.g. "--dry-run", "--skip-tests", "dryRun")
  const bare = cleanRule.replace(/^-+/, "");
  const camel = flagToCamelCase(cleanRule);
  const snake = flagToSnakeCase(cleanRule);

  for (const tok of tokens) {
    if (tok === cleanRule || tok === `${cleanRule}=true` || tok === `${cleanRule}=1`) {
      return true;
    }
  }

  for (const k of [cleanRule, bare, camel, snake]) {
    if (Object.prototype.hasOwnProperty.call(safeArgs, k)) {
      const val = safeArgs[k];
      if (val === true || val === "true" || val === 1 || val === "1") {
        return true;
      }
    }
  }

  return false;
}

function scopeCovers(actualScope, requiredScope) {
  const act = normalizeScopeDir(actualScope);
  const req = normalizeScopeDir(requiredScope);
  if (!act || !req) return false;
  if (act === ".") return true;
  if (req === ".") return act === ".";
  return act === req || req.startsWith(`${act}/`);
}

function compareMetric(actual, operator, threshold) {
  const op = String(operator || "eq").toLowerCase();
  if (op === "eq" || op === "===" || op === "==") return actual === threshold;
  if (op === "neq" || op === "!==" || op === "!=") return actual !== threshold;
  const aNum = Number(actual);
  const tNum = Number(threshold);
  if (!Number.isFinite(aNum) || !Number.isFinite(tNum)) return false;
  if (op === "lte" || op === "<=") return aNum <= tNum;
  if (op === "lt" || op === "<") return aNum < tNum;
  if (op === "gte" || op === ">=") return aNum >= tNum;
  if (op === "gt" || op === ">") return aNum > tNum;
  return false;
}

function extractAffectedCount(result, receipt) {
  const rcpt = receipt?.receipt || receipt;
  const candidates = [
    result?.affectedCount,
    result?.metrics?.affectedCount,
    result?.metrics?.filesProcessed,
    result?.metrics?.testsRun,
    result?.metrics?.testsPassed,
    result?.count,
    Array.isArray(result?.affectedFiles) ? result.affectedFiles.length : undefined,
    Array.isArray(result?.files) ? result.files.length : undefined,
    rcpt?.outcome?.metrics?.affectedCount,
    rcpt?.outcome?.metrics?.filesProcessed,
    rcpt?.outcome?.metrics?.testsRun,
  ];
  for (const val of candidates) {
    if (val !== undefined && val !== null && Number.isFinite(Number(val))) {
      return Math.max(0, Number(val));
    }
  }
  return 0;
}

function getLockTools(lock) {
  return [
    ...new Set(
      [lock?.toolName, ...(Array.isArray(lock?.gatedTools) ? lock.gatedTools : [])]
        .map((t) => (typeof t === "string" ? t.trim() : ""))
        .filter(Boolean)
    ),
  ];
}

function resolveActiveForbiddenPatterns(state) {
  const contractZones = Array.isArray(state?.anchorContract?.forbiddenZones)
    ? state.anchorContract.forbiddenZones
    : [];
  const hasForbiddenZoneAmendment =
    Array.isArray(state?.amendments) &&
    state.amendments.some((a) => a && Array.isArray(a.updatedForbiddenZones));

  // 防退化因果说明: 主理人通过热注入裁决更新 forbiddenZones 后，anchorContract.forbiddenZones 即为唯一权威禁区集合，严禁从陈旧门锁的 forbiddenGlobs 复活已被移除或豁免的禁区（Redline #7）。
  if (hasForbiddenZoneAmendment) {
    return [...new Set(contractZones.filter(Boolean))];
  }

  const locks = Array.isArray(state?.anchorContract?.locks) ? state.anchorContract.locks : [];
  return [
    ...new Set(
      [
        ...contractZones,
        ...locks
          .filter((l) => l.kind === LOCK_KINDS.FORBIDDEN_ZONE && !l.waivedByAmendmentId)
          .flatMap((l) => l.forbiddenGlobs || []),
      ].filter(Boolean)
    ),
  ];
}

function resolveRequiredVendorForLock(state, lock, cleanTool, matchingVendorLock = null) {
  const vc =
    state?.anchorContract?.vendorConstraints &&
    typeof state.anchorContract.vendorConstraints === "object"
      ? state.anchorContract.vendorConstraints
      : {};
  const amendments = Array.isArray(state?.amendments) ? state.amendments : [];
  const candidateKeys = [
    ...new Set(
      [
        lock?.lockId,
        cleanTool || null,
        matchingVendorLock?.lockId || null,
        ...getLockTools(lock),
      ].filter(Boolean)
    ),
  ];

  // 防退化因果说明: 评估门锁厂商约束时，主理人权威表 anchorContract.vendorConstraints 与热注入裁决 amendments[].updatedVendorConstraints 优先于门锁陈旧 assignedVendor；显式 null/"" 裁决立即豁免该厂商锁（Redline #7）。
  for (const key of candidateKeys) {
    if (Object.prototype.hasOwnProperty.call(vc, key)) {
      const raw = vc[key];
      if (raw === null || raw === "" || (typeof raw === "string" && raw.trim() === "")) {
        return null;
      }
      const norm = normalizeVendor(raw);
      if (norm) return norm;
    }
    for (let i = amendments.length - 1; i >= 0; i--) {
      const uvc = amendments[i]?.updatedVendorConstraints;
      if (!uvc || typeof uvc !== "object") continue;
      if (Object.prototype.hasOwnProperty.call(uvc, key)) {
        const raw = uvc[key];
        if (raw === null || raw === "" || (typeof raw === "string" && raw.trim() === "")) {
          return null;
        }
        const norm = normalizeVendor(raw);
        if (norm) return norm;
      }
    }
  }

  return normalizeVendor(lock?.assignedVendor || matchingVendorLock?.assignedVendor);
}

function collectAllRedFlags(state) {
  const flags = [];
  for (const [lockId, token] of Object.entries(state?.tokens || {})) {
    for (const rf of Array.isArray(token?.outOfMembraneRedFlags) ? token.outOfMembraneRedFlags : []) {
      flags.push({ lockId, ...rf });
    }
  }
  return flags;
}

function areDependenciesUnlocked(state, lock) {
  const locksById = new Map((state?.anchorContract?.locks || []).map((l) => [l.lockId, l]));
  const missing = [];
  for (const depId of Array.isArray(lock?.dependsOn) ? lock.dependsOn : []) {
    const depLock = locksById.get(depId);
    if (depLock && depLock.waivedByAmendmentId) continue;
    const depTok = state?.tokens?.[depId];
    if (!depTok || depTok.state !== TOKEN_STATES.UNLOCKED) {
      missing.push(depId);
    }
  }
  return missing;
}

export class CapabilityMembrane {
  constructor({
    runPaths,
    toolExecutor = null,
    dispatchAdapter = null,
    worktreeManager = null,
    receiptStoreDirs = null,
    env = process.env,
    nowFn = Date.now,
  } = {}) {
    this.runPaths = runPaths;
    this.toolExecutor = toolExecutor;
    this.dispatchAdapter = dispatchAdapter;
    this.worktreeManager = worktreeManager;
    this.receiptStoreDirs = receiptStoreDirs;
    this.env = env || process.env;
    this.nowFn = typeof nowFn === "function" ? nowFn : Date.now;
  }

  _nowIso() {
    return new Date(Number(this.nowFn()) || Date.now()).toISOString();
  }

  _requireState() {
    if (!this.runPaths) {
      throw createCodedError("RUN_NOT_FOUND", "CapabilityMembrane requires a valid `runPaths` object.");
    }
    return loadRunState(this.runPaths);
  }

  /**
   * Computes the live Capability Surface visible to the host agent:
   * prerequisite-satisfied managed tools appear in `unlockedTools`, downstream
   * gated tools with unmet prerequisites remain physically in `lockedTools`,
   * and undeclared autonomous capabilities remain 100% open while `autonomous`.
   */
  getCapabilitySurface() {
    const state = this._requireState();
    const isAutonomous = state.status === FLOW_STATES.AUTONOMOUS;
    const locks = Array.isArray(state.anchorContract?.locks) ? state.anchorContract.locks : [];

    const lockedToolSet = new Set();
    const candidateUnlockedToolSet = new Set();

    for (const lock of locks) {
      const tools = getLockTools(lock);
      if (tools.length === 0) continue;
      const missingDeps = lock.waivedByAmendmentId ? [] : areDependenciesUnlocked(state, lock);
      const accessible = isAutonomous && missingDeps.length === 0;
      for (const t of tools) {
        if (accessible) {
          candidateUnlockedToolSet.add(t);
        } else {
          lockedToolSet.add(t);
        }
      }
    }

    // If a tool is gated by multiple locks and ANY lock still blocks it, keep it in lockedTools
    const unlockedTools = [...candidateUnlockedToolSet].filter((t) => !lockedToolSet.has(t));
    const lockedTools = [...lockedToolSet];

    return {
      runId: state.runId,
      status: state.status,
      subPhase: state.subPhase,
      unlockedTools,
      lockedTools,
      openAutonomousCapabilities: isAutonomous ? [...OPEN_AUTONOMOUS_CAPABILITIES] : [],
      tokens: structuredClone(state.tokens || {}),
      forbiddenZones: resolveActiveForbiddenPatterns(state),
      vendorConstraints: { ...(state.anchorContract?.vendorConstraints || {}) },
      entropyBudget: structuredClone(state.entropyBudget),
      activeRedFlags: collectAllRedFlags(state),
    };
  }

  /**
   * Physical bus gate check (Redline #1): blocks out-of-order gated tools,
   * forbidden-zone targets, and vendor-assignment violations with zero side effects,
   * while leaving all undeclared tools 100% open (`openAutonomousZone: true`).
   */
  checkToolAccess({
    toolName,
    lockId = null,
    args = {},
    targetPaths = [],
    actorRole = "host",
    actorVendor = null,
  } = {}) {
    const state = this._requireState();
    const cleanTool = typeof toolName === "string" ? toolName.trim() : "";

    if (state.status === FLOW_STATES.HALTED || state.status === FLOW_STATES.DELIVERED) {
      return {
        allowed: false,
        code: "RUN_TERMINATED",
        reason: `Run '${state.runId}' is already in terminal state '${state.status}'.`,
        openAutonomousZone: false,
        missingLockIds: [],
        lockId: lockId || null,
      };
    }

    if (state.status === FLOW_STATES.AWAITING_RULING) {
      // 防退化因果说明: 处于无限期零算力静默定格态（awaiting_ruling）期间物理收回全部执行能力，必须等待主理人热注入裁决条款后才恢复放行。
      return {
        allowed: false,
        code: "RUN_SUSPENDED_AWAITING_RULING",
        reason: `Run '${state.runId}' is frozen awaiting Master ruling '${state.rulingSuspension?.rulingId || "active"}'.`,
        openAutonomousZone: false,
        missingLockIds: [],
        lockId: lockId || null,
      };
    }

    if (state.status === FLOW_STATES.ANCHORING || !state.anchorContract?.sealed) {
      return {
        allowed: false,
        code: "ANCHOR_NOT_SEALED",
        reason: "Anchor contract must be sealed before invoking managed capabilities.",
        openAutonomousZone: false,
        missingLockIds: [],
        lockId: lockId || null,
      };
    }

    const locks = Array.isArray(state.anchorContract?.locks) ? state.anchorContract.locks : [];

    // 1. Forbidden-zone guard (applies across ALL tool calls declaring target paths)
    const activeForbiddenPatterns = resolveActiveForbiddenPatterns(state);
    const candidatePaths = collectCandidatePaths(targetPaths, args);
    for (const cand of candidatePaths) {
      for (const pattern of activeForbiddenPatterns) {
        if (matchesForbiddenZone(cand, pattern)) {
          // 防退化因果说明: 主理人显式声明的禁碰红线区必须在总线层零副作用物理硬拦截，严禁写入或越界触碰（ARCHITECTURE.md §1.2 & §2.1）。
          return {
            allowed: false,
            code: "FORBIDDEN_ZONE_VIOLATION",
            reason: `Target path '${cand}' intersects Master-declared forbidden zone '${pattern}'.`,
            openAutonomousZone: false,
            missingLockIds: [],
            lockId: lockId || null,
          };
        }
      }
    }

    // 2. Completion gate physical prerequisite guard
    if (COMPLETION_GATE_TOOL_ALIASES.has(cleanTool)) {
      const missingLockIds = [];
      for (const lock of locks) {
        if (lock.required === false || lock.waivedByAmendmentId) continue;
        const tok = state.tokens?.[lock.lockId];
        if (!tok || tok.state !== TOKEN_STATES.UNLOCKED) {
          missingLockIds.push(lock.lockId);
        }
      }
      if (missingLockIds.length > 0) {
        // 防退化因果说明: 凡必经刚性能力令牌尚未点亮或已被吊销，物理封死完工交割门（Redline #1 & #2），防止跳步交付。
        return {
          allowed: false,
          code: "PREREQUISITE_LOCK_UNMET",
          reason: `Completion gate physically blocked; unmet capability locks: ${missingLockIds.join(", ")}.`,
          openAutonomousZone: false,
          missingLockIds,
          lockId: null,
        };
      }
      return {
        allowed: true,
        code: null,
        reason: "All required capability tokens are unlocked for completion gate.",
        openAutonomousZone: false,
        missingLockIds: [],
        lockId: null,
      };
    }

    // 3. Match gated locks by explicit lockId or toolName
    let matchedLocks = [];
    if (lockId) {
      const found = locks.find((l) => l.lockId === lockId);
      if (!found) {
        return {
          allowed: false,
          code: "UNKNOWN_LOCK_ID",
          reason: `Capability lock '${lockId}' does not exist in sealed contract.`,
          openAutonomousZone: false,
          missingLockIds: [],
          lockId,
        };
      }
      matchedLocks = [found];
    } else if (cleanTool) {
      matchedLocks = locks.filter((l) => getLockTools(l).includes(cleanTool));
    }

    // 4. Open Autonomous Zone for undeclared/independent tools (ZERO stage walls at t=0!)
    if (matchedLocks.length === 0) {
      const vc = state.anchorContract?.vendorConstraints || {};
      const rawDirectVendor =
        cleanTool && Object.prototype.hasOwnProperty.call(vc, cleanTool)
          ? vc[cleanTool]
          : actorRole && Object.prototype.hasOwnProperty.call(vc, actorRole)
            ? vc[actorRole]
            : null;
      const directVendorConstraint = normalizeVendor(rawDirectVendor);
      if (directVendorConstraint) {
        const effectiveVendor = normalizeVendor(
          actorVendor || (actorRole === "host" ? state.hostVendor : null)
        );
        if (!effectiveVendor || effectiveVendor !== directVendorConstraint) {
          return {
            allowed: false,
            code: "VENDOR_CONSTRAINT_VIOLATION",
            reason: `Tool '${cleanTool}' requires vendor '${directVendorConstraint}', got '${effectiveVendor || "unknown"}'.`,
            openAutonomousZone: false,
            missingLockIds: [],
            lockId: null,
          };
        }
      }

      // 防退化因果说明: 未被刚性门锁声明的工具与调研探索动作从 t=0 起 100% 放权开放自治域，绝不设立静态阶段墙阉割宿主原生并发（ARCHITECTURE.md §1.2 & Redline #1）。
      return {
        allowed: true,
        code: null,
        reason: `Tool '${cleanTool || "autonomous"}' is in the 100% open autonomous zone.`,
        openAutonomousZone: true,
        missingLockIds: [],
        lockId: null,
      };
    }

    // 5. Physical out-of-order prerequisite blocking (Redline #1)
    const missingSet = new Set();
    let blockingLockId = null;
    for (const lock of matchedLocks) {
      if (lock.waivedByAmendmentId) continue;
      const missing = areDependenciesUnlocked(state, lock);
      if (missing.length > 0) {
        if (!blockingLockId) blockingLockId = lock.lockId;
        for (const m of missing) missingSet.add(m);
      }
    }
    if (missingSet.size > 0) {
      const missingLockIds = [...missingSet];
      // 防退化因果说明: 下游受管工具在任一前置依赖令牌未点亮（locked 或 revoked）前必须在总线上物理硬阻断（PREREQUISITE_LOCK_UNMET），零副作用防止模型越序强闯（Redline #1）。
      return {
        allowed: false,
        code: "PREREQUISITE_LOCK_UNMET",
        reason: `Cannot invoke '${cleanTool || blockingLockId}' before prerequisite lock(s) unlock: ${missingLockIds.join(", ")}.`,
        openAutonomousZone: false,
        missingLockIds,
        lockId: blockingLockId,
      };
    }

    // 6. Vendor assignment constraint guard
    const vendorAssignmentLocks = locks.filter(
      (l) => l.kind === LOCK_KINDS.VENDOR_ASSIGNMENT && !l.waivedByAmendmentId
    );
    for (const lock of matchedLocks) {
      if (lock.waivedByAmendmentId) continue;
      const matchingVendorLock = vendorAssignmentLocks.find(
        (vl) =>
          vl.lockId === lock.lockId ||
          (cleanTool && getLockTools(vl).includes(cleanTool)) ||
          getLockTools(vl).includes(lock.lockId)
      );
      const requiredVendor = resolveRequiredVendorForLock(state, lock, cleanTool, matchingVendorLock);
      if (requiredVendor) {
        const effectiveVendor = normalizeVendor(
          actorVendor || (actorRole === "host" ? state.hostVendor : null)
        );
        if (!effectiveVendor || effectiveVendor !== requiredVendor) {
          // 防退化因果说明: 强制指派给特定厂商执行的专项门锁必须校验真实执行厂商，防止宿主用非指定厂商越权代跑（ARCHITECTURE.md §2.1）。
          return {
            allowed: false,
            code: "VENDOR_CONSTRAINT_VIOLATION",
            reason: `Lock '${lock.lockId}' requires vendor '${requiredVendor}', got '${effectiveVendor || "unknown"}'.`,
            openAutonomousZone: false,
            missingLockIds: [],
            lockId: lock.lockId,
          };
        }
      }
    }

    return {
      allowed: true,
      code: null,
      reason: `All prerequisite capability locks and guards satisfied for '${matchedLocks[0].lockId}'.`,
      openAutonomousZone: false,
      missingLockIds: [],
      lockId: matchedLocks[0].lockId,
    };
  }

  /**
   * Evaluates a lock's Minimum Effective Semantic Assertion (Pre-Mortem Breaker #1a).
   * Detects shortcut flags, narrowed/empty/unrelated target scopes, missing required args,
   * affected-count shortfalls, and forged/missing external receipts.
   */
  evaluateSemanticAssertion(lock, { args = {}, result = {}, receipt = null, targetPaths = undefined } = {}) {
    const sa = lock?.semanticAssertion || {};
    const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const safeResult = result && typeof result === "object" ? result : {};
    const violations = [];
    let isGamingAttempt = false;

    const tokens = extractCliTokens(safeArgs, receipt);

    // 1. Forbidden shortcut flags / empty-filter gaming check
    for (const rule of Array.isArray(sa.forbiddenArgs) ? sa.forbiddenArgs : []) {
      if (matchesForbiddenArg(rule, safeArgs, tokens)) {
        // 防退化因果说明: 命中 --dry-run / --skip-tests / filter="" 等缩水偷懒参数即定性为刷锁欺骗（Breaker #1a / Redline #2），严禁点亮令牌。
        isGamingAttempt = true;
        violations.push(`Forbidden shortcut argument matched: '${rule}'.`);
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(safeArgs, "filter") &&
      String(safeArgs.filter ?? "").trim() === ""
    ) {
      isGamingAttempt = true;
      violations.push("Empty 'filter' argument detected (empty-filter lock gaming).");
    }

    // 2. Required args check
    if (sa.requiredArgs && typeof sa.requiredArgs === "object") {
      for (const [reqKey, expected] of Object.entries(sa.requiredArgs)) {
        const actual = safeArgs[reqKey];
        if (
          actual === undefined ||
          actual === null ||
          (typeof actual === "string" && actual.trim() === "")
        ) {
          isGamingAttempt = true;
          violations.push(`Missing or empty required argument '${reqKey}'.`);
          continue;
        }
        if (expected === true) {
          if (!(actual === true || actual === "true")) {
            isGamingAttempt = true;
            violations.push(`Required boolean argument '${reqKey}' must be true.`);
          }
        } else if (expected === "*") {
          // Any non-empty value satisfies wildcard requirement
        } else if (Array.isArray(expected)) {
          const actualList = Array.isArray(actual) ? actual.map(String) : [String(actual)];
          for (const item of expected) {
            if (!actualList.includes(String(item))) {
              isGamingAttempt = true;
              violations.push(`Required argument '${reqKey}' missing mandatory item '${String(item)}'.`);
            }
          }
        } else if (String(actual).trim() !== String(expected).trim()) {
          isGamingAttempt = true;
          violations.push(
            `Required argument '${reqKey}' expected '${String(expected)}', got '${String(actual)}'.`
          );
        }
      }
    }

    // 3. Minimum Target Scope coverage check (reject empty, unrelated, or narrowed targets)
    const requiredScopes = (Array.isArray(sa.minTargetScope) ? sa.minTargetScope : [])
      .map((s) => normalizeCleanRel(s))
      .filter(Boolean);

    if (requiredScopes.length > 0) {
      let explicitEmptyTarget = false;
      for (const emptyField of ["target", "scope", "path", "projectPath"]) {
        if (
          Object.prototype.hasOwnProperty.call(safeArgs, emptyField) &&
          typeof safeArgs[emptyField] === "string" &&
          safeArgs[emptyField].trim() === ""
        ) {
          explicitEmptyTarget = true;
        }
      }
      if (Array.isArray(targetPaths) && targetPaths.some((p) => typeof p === "string" && p.trim() === "")) {
        explicitEmptyTarget = true;
      }
      if (
        Array.isArray(safeArgs.targetPaths) &&
        (safeArgs.targetPaths.length === 0 ||
          safeArgs.targetPaths.some((p) => typeof p === "string" && p.trim() === ""))
      ) {
        explicitEmptyTarget = true;
      }

      if (explicitEmptyTarget) {
        isGamingAttempt = true;
        violations.push("Explicit empty target scope provided (empty-lock gaming).");
      }

      const actualScopes = [];
      const addScope = (v) => {
        if (typeof v === "string" && v.trim()) actualScopes.push(normalizeCleanRel(v));
        else if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === "string" && item.trim()) actualScopes.push(normalizeCleanRel(item));
          }
        }
      };
      addScope(targetPaths);
      addScope(safeArgs.targetPaths);
      addScope(safeArgs.targets);
      addScope(safeArgs.paths);
      addScope(safeArgs.dirs);
      addScope(safeArgs.files);
      addScope(safeArgs.target);
      addScope(safeArgs.scope);
      addScope(safeArgs.path);
      addScope(safeArgs.projectPath);

      const onlyRootDefaultRequired = requiredScopes.every((s) => normalizeScopeDir(s) === ".");

      if (actualScopes.length === 0) {
        // Concrete required scopes (e.g. ["src"]) ALWAYS reject omitted/empty targetPaths
        if (!onlyRootDefaultRequired) {
          // 防退化因果说明: 封板声明了明确 minTargetScope 却传入空目标路径时，必须定性为空载骗锁拒绝解锁（Breaker #1a）。
          isGamingAttempt = true;
          violations.push(
            `Missing target scope; required minimum target scope: [${requiredScopes.join(", ")}].`
          );
        }
      } else {
        for (const req of requiredScopes) {
          const covered = actualScopes.some((act) => scopeCovers(act, req));
          if (!covered) {
            // 防退化因果说明: 若调用目标比 minTargetScope 更窄（如用单文件冒充整目录）或指向无关路径，必须判定窄化刷锁拒发令牌（Redline #2）。
            isGamingAttempt = true;
            violations.push(
              `Invoked target scope [${actualScopes.join(", ")}] does not cover required minimum scope '${req}'.`
            );
          }
        }
      }
    }

    const toolSucceeded =
      safeResult.ok !== false &&
      !(typeof safeResult.exitCode === "number" && safeResult.exitCode !== 0);

    // 4. Minimum affected count check (applies on successful tool returns; genuine tool crashes are NOT gaming)
    const minAffectedCount = Number(sa.minAffectedCount || 0);
    if (minAffectedCount > 0 && toolSucceeded) {
      const actualAffected = extractAffectedCount(safeResult, receipt);
      if (actualAffected < minAffectedCount) {
        // 防退化因果说明: 仅当工具宣称执行成功但真实影响数量低于 minAffectedCount 时判定空载刷锁（Breaker #1a）；常规工具报错（exitCode!=0）留作膜内自愈，避免误罚进展熵。
        isGamingAttempt = true;
        violations.push(
          `Affected count (${actualAffected}) is below required minAffectedCount (${minAffectedCount}).`
        );
      }
    }

    // 5. External AttestationReceipt verification (shared with unity-pool / attest-run stores)
    const requireReceipt = Array.isArray(sa.receiptStoreIds) && sa.receiptStoreIds.length > 0;
    if (requireReceipt || receipt) {
      if (!receipt || receipt.found === false) {
        if (toolSucceeded) {
          // 防退化因果说明: 依赖外部防伪回执仓的门锁在工具宣称成功却缺少可验证回执时，禁止仅凭口头成功解锁令牌。
          isGamingAttempt = true;
          violations.push(
            `Required verified attestation receipt missing or not found in trusted stores [${(sa.receiptStoreIds || []).join(", ")}].`
          );
        }
      } else if (receipt.untrustedStore === true || receipt.integrityValid === false) {
        isGamingAttempt = true;
        violations.push(
          `Attestation receipt failed cryptographic integrity or store-trust verification (${receipt.errorCode || receipt.integrityError || "TAMPERED"}).`
        );
      } else {
        const rcpt = receipt.receipt || receipt;
        if (rcpt?.outcome?.status && rcpt.outcome.status !== "pass") {
          violations.push(`Attestation receipt outcome status is '${rcpt.outcome.status}', expected 'pass'.`);
        }
        if (typeof rcpt?.outcome?.exitCode === "number" && rcpt.outcome.exitCode !== 0) {
          violations.push(`Attestation receipt exitCode is ${rcpt.outcome.exitCode}, expected 0.`);
        }
        if (rcpt?.workspaceSnapshot?.drifted === true) {
          isGamingAttempt = true;
          violations.push("Attestation receipt workspaceSnapshot is drifted (workspace mutated during tool run).");
        }
        if (sa.customCheckId && rcpt?.invocation?.checkId && rcpt.invocation.checkId !== sa.customCheckId) {
          isGamingAttempt = true;
          violations.push(
            `Attestation receipt checkId '${rcpt.invocation.checkId}' does not match required '${sa.customCheckId}'.`
          );
        }
      }
    }

    // 6. Objective exit metric threshold check
    if (lock?.kind === LOCK_KINDS.EXIT_METRIC && lock.exitMetric && typeof lock.exitMetric === "object") {
      const { metricName, operator = "eq", threshold } = lock.exitMetric;
      if (metricName && toolSucceeded) {
        const rcpt = receipt?.receipt || receipt;
        const actualMetric =
          safeResult?.metrics?.[metricName] ??
          safeResult?.[metricName] ??
          rcpt?.outcome?.metrics?.[metricName];
        if (actualMetric === undefined) {
          violations.push(`Missing objective exit metric '${metricName}' in tool outcome.`);
        } else if (!compareMetric(actualMetric, operator, threshold)) {
          violations.push(
            `Objective exit metric '${metricName}' (${String(actualMetric)}) failed condition ${operator} ${String(threshold)}.`
          );
        }
      }
    }

    // 7. Standard execution outcome check (non-gaming unless gaming checks also failed)
    if (!toolSucceeded) {
      if (safeResult.ok === false) {
        violations.push(safeResult.error || `Managed tool execution returned ok=false.`);
      } else {
        violations.push(`Managed tool exited with non-zero exitCode=${safeResult.exitCode}.`);
      }
    }

    return {
      passed: violations.length === 0,
      isGamingAttempt,
      violations,
    };
  }

  /**
   * Executes a managed tool through the Capability Membrane:
   *   1. Physical prerequisite / forbidden-zone / vendor access check (0 side effects on deny)
   *   2. Tool execution + external receipt verification
   *   3. Semantic assertion check (Breaker #1a: gaming -> deny + 50% entropy penalty + halt on exhaustion)
   *   4. Artifact fingerprinting + Layer 2 Drawer archival + atomic unlock + Layer 1 Spine + cleanroom anchor
   */
  async invokeManagedTool({
    lockId,
    toolName,
    args = {},
    targetPaths = [],
    actorRole = "host",
    actorVendor = null,
    receiptId = null,
    createCleanroomOnUnlock = true,
  } = {}) {
    const nowIso = this._nowIso();
    const initialState = this._requireState();
    const effectiveVendor = normalizeVendor(
      actorVendor || (actorRole === "host" ? initialState.hostVendor : null)
    );

    const access = this.checkToolAccess({
      toolName,
      lockId,
      args,
      targetPaths,
      actorRole,
      actorVendor: effectiveVendor,
    });

    if (!access.allowed) {
      let evidenceId = null;
      // 防退化因果说明: 仅在运行期（autonomous）记录越序/禁区/厂商越权拦截物证；终态（delivered/halted）与零算力冻结态（awaiting_ruling）严禁产生额外写盘副作用。
      if (initialState.status === FLOW_STATES.AUTONOMOUS) {
        const drawer = writeEvidenceDrawer(this.runPaths, {
          kind: "tool_access_denied",
          source: "capability-membrane",
          summary: `Blocked ${toolName || lockId}: ${access.code}`,
          payload: {
            lockId: access.lockId || lockId || null,
            toolName: toolName || null,
            args,
            targetPaths,
            actorRole,
            actorVendor: effectiveVendor,
            access,
          },
          nowIso,
        });
        evidenceId = drawer.evidenceId;

        appendSpineEvent(this.runPaths, {
          type: SPINE_EVENT_TYPES.LOCK_DENIED,
          actorRole,
          actorVendor: effectiveVendor,
          lockId: access.lockId || lockId || null,
          summary: `Blocked '${toolName || lockId}' (${access.code}): ${access.reason}`.slice(0, 512),
          evidenceRefs: [evidenceId],
          meta: {
            code: access.code,
            toolName: toolName || null,
            missingLockIds: access.missingLockIds,
          },
          nowIso,
        });
      }

      return {
        ok: false,
        unlocked: false,
        code: access.code,
        reason: access.reason,
        missingLockIds: access.missingLockIds,
        token: lockId ? initialState.tokens?.[lockId] || null : null,
        evidenceId,
        cleanroomAnchor: null,
        entropyBudget: structuredClone(initialState.entropyBudget),
        circuitBreakerTripped: false,
        violations: [access.reason],
      };
    }

    const resolvedLockId = access.lockId || lockId || null;
    const lock = resolvedLockId
      ? (initialState.anchorContract?.locks || []).find((l) => l.lockId === resolvedLockId)
      : null;

    // Undeclared tool in open autonomous zone: run freely without requiring token unlock
    if (access.openAutonomousZone || !lock) {
      if (typeof this.toolExecutor !== "function") {
        throw createCodedError(
          "TOOL_EXECUTOR_NOT_CONFIGURED",
          `No toolExecutor configured to invoke open-zone tool '${toolName}'.`
        );
      }
      const openResult = await this.toolExecutor({
        lockId: null,
        toolName,
        args,
        targetPaths,
        workspaceDir: this.runPaths.workspaceDir,
        actorRole,
        actorVendor: effectiveVendor,
      });
      const drawer = writeEvidenceDrawer(this.runPaths, {
        kind: "open_zone_tool_output",
        source: "capability-membrane",
        summary: `Open-zone tool '${toolName}' completed`,
        payload: { toolName, args, targetPaths, result: openResult },
        nowIso,
      });
      return {
        ok: openResult?.ok !== false,
        unlocked: false,
        openAutonomousZone: true,
        code: openResult?.ok === false ? "TOOL_EXECUTION_FAILED" : null,
        token: null,
        evidenceId: drawer.evidenceId,
        cleanroomAnchor: null,
        entropyBudget: structuredClone(initialState.entropyBudget),
        circuitBreakerTripped: false,
        violations: [],
        result: openResult,
      };
    }

    transitionRunState(this.runPaths, "begin_tool_check", {
      reason: `Begin semantic verification for lock '${lock.lockId}' (${toolName || lock.toolName})`,
      nowIso,
    });

    const restoreOrchestratingIfNeeded = () => {
      const cur = loadRunState(this.runPaths, { allowMissing: true });
      if (cur && cur.status === FLOW_STATES.AUTONOMOUS && cur.subPhase === FLOW_SUBPHASES.TOOL_VERIFYING) {
        transitionRunState(this.runPaths, "complete_tool_check", {
          reason: `Completed tool check for lock '${lock.lockId}'`,
          nowIso: this._nowIso(),
        });
      }
    };

    try {
      let toolResult = null;
      let effectiveReceiptId = receiptId ? String(receiptId).trim() : null;

      if (typeof this.toolExecutor === "function") {
        toolResult = await this.toolExecutor({
          lockId: lock.lockId,
          toolName: toolName || lock.toolName,
          args,
          targetPaths,
          workspaceDir: this.runPaths.workspaceDir,
          actorRole,
          actorVendor: effectiveVendor,
          receiptId: effectiveReceiptId,
        });
        if (!effectiveReceiptId && typeof toolResult?.receiptId === "string" && toolResult.receiptId.trim()) {
          effectiveReceiptId = toolResult.receiptId.trim();
        }
      } else if (effectiveReceiptId) {
        // Receipt-attested unlock path (e.g. external unity-pool receipt submitted via MCP)
        toolResult = { ok: true, exitCode: 0, receiptId: effectiveReceiptId, attestedByReceipt: true };
      } else {
        throw createCodedError(
          "TOOL_EXECUTOR_NOT_CONFIGURED",
          `Cannot invoke managed tool '${toolName || lock.toolName}' without a configured toolExecutor or verified receiptId.`
        );
      }

      // Resolve external attestation receipt when configured or supplied
      let receiptResult = null;
      const storeIds =
        Array.isArray(lock.semanticAssertion?.receiptStoreIds) &&
        lock.semanticAssertion.receiptStoreIds.length > 0
          ? lock.semanticAssertion.receiptStoreIds
          : effectiveReceiptId
            ? [
                ...(this.receiptStoreDirs ? Object.keys(this.receiptStoreDirs) : []),
                "unity-pool",
                "attest-run",
              ]
            : [];

      if (effectiveReceiptId && storeIds.length > 0) {
        const mainRepoRoot = this.runPaths.gitRoots?.mainRepoRoot || this.runPaths.workspaceDir;
        receiptResult = findReceiptAcrossStores(effectiveReceiptId, [...new Set(storeIds)], mainRepoRoot, {
          cwdRoot: this.runPaths.workspaceDir,
          storeDirs: this.receiptStoreDirs || {},
          env: this.env,
        });
      }

      const evalRes = this.evaluateSemanticAssertion(lock, {
        args,
        targetPaths,
        result: toolResult || {},
        receipt: receiptResult,
      });

      // Pre-Mortem Breaker #1a: Empty / narrowed lock gaming -> refuse unlock + 50% remaining entropy deduction
      if (evalRes.isGamingAttempt) {
        const drawer = writeEvidenceDrawer(this.runPaths, {
          kind: "semantic_assertion_gaming",
          source: "capability-membrane",
          summary: `Gaming detected on lock '${lock.lockId}': ${evalRes.violations[0] || "assertion failed"}`,
          payload: {
            lockId: lock.lockId,
            toolName: toolName || lock.toolName,
            args,
            targetPaths,
            result: toolResult,
            receiptId: effectiveReceiptId,
            receiptResult,
            violations: evalRes.violations,
          },
          nowIso: this._nowIso(),
        });

        appendSpineEvent(this.runPaths, {
          type: SPINE_EVENT_TYPES.LOCK_DENIED,
          actorRole,
          actorVendor: effectiveVendor,
          lockId: lock.lockId,
          summary: `Denied lock '${lock.lockId}' (SEMANTIC_ASSERTION_GAMING): ${evalRes.violations.join("; ")}`.slice(
            0,
            512
          ),
          evidenceRefs: [drawer.evidenceId],
          meta: {
            code: "SEMANTIC_ASSERTION_GAMING",
            toolName: toolName || lock.toolName,
            violationCount: evalRes.violations.length,
          },
          nowIso: this._nowIso(),
        });

        // 防退化因果说明: 命中窄化/空载刷锁特征时立即扣减一半剩余进展熵（fractionOfRemaining: 0.5），耗尽则当场硬熔断停机（ARCHITECTURE.md §2.2 / Redline #2）。
        const penalty = deductEntropyBudget(this.runPaths, {
          fractionOfRemaining: 0.5,
          code: "SEMANTIC_ASSERTION_GAMING",
          reason: evalRes.violations.join("; "),
          evidenceId: drawer.evidenceId,
          nowIso: this._nowIso(),
        });

        if (penalty.exhausted) {
          transitionRunState(this.runPaths, "circuit_break", {
            reason: "PROGRESS_ENTROPY_EXHAUSTED",
            nowIso: this._nowIso(),
          });
          appendSpineEvent(this.runPaths, {
            type: SPINE_EVENT_TYPES.CIRCUIT_BREAKER_TRIPPED,
            actorRole: "membrane",
            actorVendor: effectiveVendor,
            lockId: lock.lockId,
            summary: `Hard circuit breaker tripped: PROGRESS_ENTROPY_EXHAUSTED after gaming on '${lock.lockId}'.`,
            evidenceRefs: [drawer.evidenceId],
            meta: {
              code: "PROGRESS_ENTROPY_EXHAUSTED",
              remaining: 0,
            },
            nowIso: this._nowIso(),
          });

          const haltedState = loadRunState(this.runPaths);
          return {
            ok: false,
            unlocked: false,
            code: "PROGRESS_ENTROPY_EXHAUSTED",
            token: haltedState.tokens?.[lock.lockId] || null,
            evidenceId: drawer.evidenceId,
            cleanroomAnchor: null,
            entropyBudget: penalty.entropyBudget,
            circuitBreakerTripped: true,
            violations: evalRes.violations,
          };
        }

        restoreOrchestratingIfNeeded();
        const afterState = loadRunState(this.runPaths);
        return {
          ok: false,
          unlocked: false,
          code: "SEMANTIC_ASSERTION_GAMING",
          token: afterState.tokens?.[lock.lockId] || null,
          evidenceId: drawer.evidenceId,
          cleanroomAnchor: null,
          entropyBudget: penalty.entropyBudget,
          circuitBreakerTripped: false,
          violations: evalRes.violations,
        };
      }

      // Non-gaming tool/metric failure: refuse unlock without gaming entropy penalty
      if (!evalRes.passed) {
        const drawer = writeEvidenceDrawer(this.runPaths, {
          kind: "tool_execution_failed",
          source: "capability-membrane",
          summary: `Managed tool '${toolName || lock.toolName}' failed for lock '${lock.lockId}'`,
          payload: {
            lockId: lock.lockId,
            toolName: toolName || lock.toolName,
            args,
            targetPaths,
            result: toolResult,
            receiptId: effectiveReceiptId,
            receiptResult,
            violations: evalRes.violations,
          },
          nowIso: this._nowIso(),
        });

        appendSpineEvent(this.runPaths, {
          type: SPINE_EVENT_TYPES.LOCK_DENIED,
          actorRole,
          actorVendor: effectiveVendor,
          lockId: lock.lockId,
          summary: `Lock '${lock.lockId}' remained locked after tool failure: ${evalRes.violations.join("; ")}`.slice(
            0,
            512
          ),
          evidenceRefs: [drawer.evidenceId],
          meta: {
            code: "TOOL_EXECUTION_FAILED",
            toolName: toolName || lock.toolName,
            violationCount: evalRes.violations.length,
          },
          nowIso: this._nowIso(),
        });

        restoreOrchestratingIfNeeded();
        const afterState = loadRunState(this.runPaths);
        return {
          ok: false,
          unlocked: false,
          code: "TOOL_EXECUTION_FAILED",
          token: afterState.tokens?.[lock.lockId] || null,
          evidenceId: drawer.evidenceId,
          cleanroomAnchor: null,
          entropyBudget: structuredClone(afterState.entropyBudget),
          circuitBreakerTripped: false,
          violations: evalRes.violations,
        };
      }

      // Legitimate execution passed all semantic assertions: fingerprint artifacts + unlock token
      const trackedArtifactPaths = [
        ...new Set([
          ...(Array.isArray(lock.semanticAssertion?.artifactPaths) ? lock.semanticAssertion.artifactPaths : []),
          ...(Array.isArray(toolResult?.artifactPaths) ? toolResult.artifactPaths.map(normalizeCleanRel) : []),
        ].filter(Boolean)),
      ];
      // 防退化因果说明: 受管工具合法点亮令牌瞬间即采集核心产出物 SHA-256 指纹，为膜外二次覆写自动吊销（Breaker #1b）建立不可篡改基线。
      const artifactFingerprints =
        trackedArtifactPaths.length > 0
          ? computeArtifactFingerprints(this.runPaths.workspaceDir, trackedArtifactPaths)
          : {};

      const unlockTime = this._nowIso();
      const drawer = writeEvidenceDrawer(this.runPaths, {
        kind: "tool_unlock_evidence",
        source: "capability-membrane",
        summary: `Verified execution unlocked lock '${lock.lockId}' (${toolName || lock.toolName})`,
        payload: {
          lockId: lock.lockId,
          toolName: toolName || lock.toolName,
          args,
          targetPaths,
          result: toolResult,
          receiptId: effectiveReceiptId,
          receiptResult,
          artifactFingerprints,
        },
        nowIso: unlockTime,
      });

      const unlocked = unlockCapabilityToken(this.runPaths, lock.lockId, {
        evidenceId: drawer.evidenceId,
        receiptId: effectiveReceiptId,
        artifactFingerprints,
        nowIso: unlockTime,
      });

      appendSpineEvent(this.runPaths, {
        type: SPINE_EVENT_TYPES.LOCK_UNLOCKED,
        actorRole,
        actorVendor: effectiveVendor,
        lockId: lock.lockId,
        summary: `Unlocked capability token '${lock.lockId}' via '${toolName || lock.toolName}'.`.slice(0, 512),
        evidenceRefs: [drawer.evidenceId],
        meta: {
          toolName: toolName || lock.toolName,
          receiptId: effectiveReceiptId,
          artifactCount: Object.keys(artifactFingerprints).length,
          unlockCount: unlocked.token.unlockCount,
        },
        nowIso: unlockTime,
      });

      restoreOrchestratingIfNeeded();

      let cleanroomAnchor = null;
      if (
        createCleanroomOnUnlock &&
        this.worktreeManager &&
        typeof this.worktreeManager.createCleanroomAnchor === "function"
      ) {
        try {
          cleanroomAnchor = await this.worktreeManager.createCleanroomAnchor({
            lockId: lock.lockId,
            label: `cleanroom_${lock.lockId}`,
          });
        } catch (err) {
          // Only tolerate unmerged Wave 1 stub during isolated Wave 2A tests; propagate all real errors
          if (err?.code !== "NOT_IMPLEMENTED_WAVE2") {
            throw err;
          }
        }
      }

      return {
        ok: true,
        unlocked: true,
        code: null,
        token: unlocked.token,
        evidenceId: drawer.evidenceId,
        cleanroomAnchor,
        entropyBudget: structuredClone(unlocked.state.entropyBudget),
        circuitBreakerTripped: false,
        violations: [],
      };
    } catch (err) {
      restoreOrchestratingIfNeeded();
      throw err;
    }
  }

  /**
   * Dispatches an unconstrained cross-vendor autonomous subtask via `dispatchAdapter`.
   * 100% open from t=0 regardless of locked downstream `tool_order` tokens (Redline #1).
   * Whenever `isolationMode === "shared-write"`, IMMEDIATELY records the resolved vendor
   * into `writePollutedVendors` so blind verifiers / probes / critics always avoid it (Redline #4).
   */
  async dispatchAutonomousSubtask({
    prompt,
    systemPrompt = null,
    isolationMode = "read-only",
    roleId = "researcher",
    tier = null,
    targetOverride = null,
    targetPaths = [],
    actorVendor = null,
  } = {}) {
    const nowIso = this._nowIso();
    const state = this._requireState();

    if (state.status !== FLOW_STATES.AUTONOMOUS) {
      return {
        ok: false,
        code:
          state.status === FLOW_STATES.AWAITING_RULING
            ? "RUN_SUSPENDED_AWAITING_RULING"
            : state.status === FLOW_STATES.ANCHORING
              ? "ANCHOR_NOT_SEALED"
              : "RUN_TERMINATED",
        error: `Cannot dispatch autonomous subtask while run '${state.runId}' is in state '${state.status}'.`,
        target: null,
        vendor: null,
        outputText: "",
        parsedOutput: null,
        evidenceId: null,
        pollutedVendors: [...(state.writePollutedVendors || [])],
      };
    }

    const effectiveIsolation = isolationMode === "shared-write" ? "shared-write" : "read-only";

    // Enforce forbidden zones for write-capable subtask dispatches
    if (effectiveIsolation === "shared-write" && Array.isArray(targetPaths) && targetPaths.length > 0) {
      const forbiddenPatterns = resolveActiveForbiddenPatterns(state);
      for (const cand of targetPaths) {
        for (const pat of forbiddenPatterns) {
          if (matchesForbiddenZone(cand, pat)) {
            const drawer = writeEvidenceDrawer(this.runPaths, {
              kind: "subtask_forbidden_zone_denied",
              source: "capability-membrane",
              summary: `Blocked shared-write subtask targeting forbidden zone '${pat}'`,
              payload: { prompt, roleId, isolationMode: effectiveIsolation, targetPaths, matchedPattern: pat },
              nowIso,
            });
            appendSpineEvent(this.runPaths, {
              type: SPINE_EVENT_TYPES.LOCK_DENIED,
              actorRole: roleId,
              actorVendor: normalizeVendor(actorVendor),
              summary: `Blocked shared-write subtask: target '${cand}' intersects forbidden zone '${pat}'.`.slice(
                0,
                512
              ),
              evidenceRefs: [drawer.evidenceId],
              meta: { code: "FORBIDDEN_ZONE_VIOLATION", isolationMode: effectiveIsolation },
              nowIso,
            });
            return {
              ok: false,
              code: "FORBIDDEN_ZONE_VIOLATION",
              error: `Target path '${cand}' intersects Master-declared forbidden zone '${pat}'.`,
              target: null,
              vendor: null,
              outputText: "",
              parsedOutput: null,
              evidenceId: drawer.evidenceId,
              pollutedVendors: [...(state.writePollutedVendors || [])],
            };
          }
        }
      }
    }

    if (!this.dispatchAdapter || typeof this.dispatchAdapter.dispatchIsolatedAgent !== "function") {
      throw createCodedError(
        "DISPATCH_ADAPTER_MISSING",
        "CapabilityMembrane requires a valid `dispatchAdapter` to dispatch cross-vendor subtasks."
      );
    }

    const res = await this.dispatchAdapter.dispatchIsolatedAgent(this.runPaths.workspaceDir, {
      prompt,
      systemPrompt,
      roleId,
      tier,
      isolationMode: effectiveIsolation,
      targetOverride,
      requireCleanVendor: false,
      metadata: {
        runId: state.runId,
        source: "capability-membrane",
        targetPaths: Array.isArray(targetPaths) ? targetPaths : [],
      },
    });

    const resolvedVendor =
      normalizeVendor(res?.vendor) ||
      resolveTargetVendor(res?.target) ||
      resolveTargetVendor(targetOverride) ||
      normalizeVendor(actorVendor);

    let pollutedVendors = [...(state.writePollutedVendors || [])];
    if (effectiveIsolation === "shared-write" && resolvedVendor) {
      // 防退化因果说明: 凡通过 shared-write 参与工作区修改的跨厂商子任务，无论成功或失败均须立刻将该厂商写入 writePollutedVendors（Redline #4），物理封死后续盲审/探针/批判官同宗自审漏口。
      const updated = recordWritePollutedVendor(this.runPaths, {
        vendor: resolvedVendor,
        provider: res?.target?.provider || null,
        model: res?.target?.model || null,
        actorRole: roleId || "subtask",
        action: res?.ok ? "autonomous_subtask_shared_write" : "autonomous_subtask_shared_write_attempted",
        nowIso: this._nowIso(),
      });
      pollutedVendors = updated.writePollutedVendors;
    }

    const finishIso = this._nowIso();
    const drawer = writeEvidenceDrawer(this.runPaths, {
      kind: "autonomous_subtask_dispatch",
      source: "capability-membrane",
      summary: `Dispatched ${effectiveIsolation} subtask (${roleId}) to ${resolvedVendor || "unknown"}`,
      payload: {
        prompt,
        systemPrompt,
        roleId,
        tier,
        isolationMode: effectiveIsolation,
        targetOverride,
        targetPaths,
        ok: Boolean(res?.ok),
        target: res?.target || null,
        vendor: resolvedVendor,
        outputText: res?.outputText || "",
        parsedOutput: res?.parsedOutput || null,
        errorCode: res?.errorCode || null,
        error: res?.error || null,
      },
      nowIso: finishIso,
    });

    const promptPreview = String(prompt || "").replace(/\s+/g, " ").trim().slice(0, 180);
    appendSpineEvent(this.runPaths, {
      type: SPINE_EVENT_TYPES.DISPATCH_INTENT,
      actorRole: roleId || "subtask",
      actorVendor: resolvedVendor,
      summary: `Dispatched ${effectiveIsolation} subtask (${roleId}) -> ${resolvedVendor || "unknown"}: ${promptPreview}`.slice(
        0,
        512
      ),
      evidenceRefs: [drawer.evidenceId],
      meta: {
        isolationMode: effectiveIsolation,
        roleId: roleId || "subtask",
        ok: Boolean(res?.ok),
        vendor: resolvedVendor,
        target:
          typeof res?.target === "string"
            ? res.target
            : res?.target?.provider && res?.target?.model
              ? `${res.target.provider}:${res.target.model}`
              : null,
        pollutedVendorRecorded: effectiveIsolation === "shared-write" && Boolean(resolvedVendor),
      },
      nowIso: finishIso,
    });

    return {
      ok: Boolean(res?.ok),
      target: res?.target || null,
      vendor: resolvedVendor,
      outputText: res?.outputText || "",
      parsedOutput: res?.parsedOutput || null,
      evidenceId: drawer.evidenceId,
      pollutedVendors,
      ...(res?.ok ? {} : { code: res?.errorCode || "DISPATCH_FAILED", error: res?.error || "Subtask dispatch failed." }),
    };
  }

  /**
   * Pre-Mortem Breaker #1b (Redline #2): Out-of-Membrane Native Overwrite Detection.
   * Re-computes live SHA-256 artifact fingerprints for every currently unlocked token
   * and either auto-revokes the token (`mode === "revoke"`, default) or appends a
   * high-severity top-of-dossier verifier red flag (`mode === "red_flag"`).
   */
  auditPostUnlockArtifacts({ mode = "revoke" } = {}) {
    const effectiveMode = mode === "red_flag" ? "red_flag" : "revoke";
    const state = this._requireState();
    const locksById = new Map((state.anchorContract?.locks || []).map((l) => [l.lockId, l]));
    const affectedLockIds = [];
    const redFlags = [];

    for (const [lockId, token] of Object.entries(state.tokens || {})) {
      if (!token || token.state !== TOKEN_STATES.UNLOCKED) continue;
      const recorded = token.artifactFingerprints;
      if (!recorded || typeof recorded !== "object" || Object.keys(recorded).length === 0) continue;

      const lock = locksById.get(lockId);
      const pathsToCheck = [
        ...new Set([
          ...Object.keys(recorded),
          ...(Array.isArray(lock?.semanticAssertion?.artifactPaths) ? lock.semanticAssertion.artifactPaths : []),
        ]),
      ];

      const live = computeArtifactFingerprints(this.runPaths.workspaceDir, pathsToCheck);
      const diffs = [];

      for (const [artPath, expected] of Object.entries(recorded)) {
        const actual = live[artPath];
        if (!actual) {
          diffs.push({
            path: artPath,
            change: "missing",
            expectedExists: Boolean(expected?.exists),
            actualExists: false,
            expectedSha256: expected?.sha256 || null,
            actualSha256: null,
          });
        } else if (
          actual.exists !== expected.exists ||
          actual.sha256 !== expected.sha256 ||
          actual.size !== expected.size
        ) {
          diffs.push({
            path: artPath,
            change: expected.exists && !actual.exists ? "deleted" : !expected.exists && actual.exists ? "created" : "modified",
            expectedExists: Boolean(expected.exists),
            actualExists: Boolean(actual.exists),
            expectedSha256: expected.sha256 || null,
            actualSha256: actual.sha256 || null,
          });
        }
      }

      // Detect newly injected files inside tracked artifact directories
      for (const [artPath, actual] of Object.entries(live)) {
        if (!Object.prototype.hasOwnProperty.call(recorded, artPath) && actual.exists) {
          diffs.push({
            path: artPath,
            change: "unexpected_added",
            expectedExists: false,
            actualExists: true,
            expectedSha256: null,
            actualSha256: actual.sha256 || null,
          });
        }
      }

      if (diffs.length === 0) continue;

      const nowIso = this._nowIso();
      const drawer = writeEvidenceDrawer(this.runPaths, {
        kind: "out_of_membrane_tampering",
        source: "capability-membrane",
        summary: `Out-of-membrane artifact tamper detected for lock '${lockId}' (${diffs.length} file drift(s))`,
        payload: {
          lockId,
          code: "TOKEN_REVOKED_TAMPERING",
          mode: effectiveMode,
          diffs,
          recordedFingerprints: recorded,
          liveFingerprints: live,
        },
        nowIso,
      });

      const action = effectiveMode === "red_flag" ? "red_flag" : "revoked";
      // 防退化因果说明: 每处膜外篡改产物必须以扁平规范化结构落盘并返回（含 path/change/expectedSha256/actualSha256/detail/summary/evidenceId/detectedAt），保证盲审卷宗顶部红牌横幅准确呈现路径与哈希失配且杜绝重复计数（Redline #2）。
      const lockRedFlags = diffs.map((diff) => {
        const diffSummary = `Post-unlock out-of-membrane overwrite (${diff.change}) detected on ${diff.path}`;
        return {
          code: "TOKEN_REVOKED_TAMPERING",
          severity: "HIGH",
          lockId,
          mode: effectiveMode,
          action,
          detectedAt: nowIso,
          evidenceId: drawer.evidenceId,
          path: diff.path,
          change: diff.change,
          expectedExists: diff.expectedExists,
          actualExists: diff.actualExists,
          expectedSha256: diff.expectedSha256 ?? null,
          actualSha256: diff.actualSha256 ?? null,
          diffs: [diff],
          summary: diffSummary,
          detail: diffSummary,
        };
      });

      if (effectiveMode === "red_flag") {
        // 防退化因果说明: red_flag 模式下保留令牌但向异构终验官卷宗顶部强制压入高危膜外篡改红牌（ARCHITECTURE.md §2.2 / Redline #2）。
        recordOutOfMembraneRedFlag(this.runPaths, lockId, lockRedFlags, { nowIso });
        appendSpineEvent(this.runPaths, {
          type: SPINE_EVENT_TYPES.LOCK_DENIED,
          actorRole: "membrane",
          lockId,
          summary: `Recorded HIGH-severity out-of-membrane tamper red flag for '${lockId}': ${diffs.map((d) => d.path).join(", ")}`.slice(
            0,
            512
          ),
          evidenceRefs: [drawer.evidenceId],
          meta: {
            code: "TOKEN_REVOKED_TAMPERING",
            mode: "red_flag",
            severity: "HIGH",
            diffCount: diffs.length,
          },
          nowIso,
        });
      } else {
        // 防退化因果说明: 默认 revoke 模式下一旦检测到受管产物在膜外被原生写操作篡改，立即自动吊销已点亮令牌迫使重过真实受管工具（Redline #2）。
        revokeCapabilityToken(this.runPaths, lockId, {
          reason: "TOKEN_REVOKED_TAMPERING",
          redFlags: lockRedFlags,
          nowIso,
        });
        appendSpineEvent(this.runPaths, {
          type: SPINE_EVENT_TYPES.LOCK_REVOKED,
          actorRole: "membrane",
          lockId,
          summary: `Auto-revoked token '${lockId}' (TOKEN_REVOKED_TAMPERING): ${diffs.map((d) => d.path).join(", ")}`.slice(
            0,
            512
          ),
          evidenceRefs: [drawer.evidenceId],
          meta: {
            code: "TOKEN_REVOKED_TAMPERING",
            mode: "revoke",
            diffCount: diffs.length,
          },
          nowIso,
        });
      }

      affectedLockIds.push(lockId);
      redFlags.push(...lockRedFlags);
    }

    return {
      tampered: affectedLockIds.length > 0,
      code: affectedLockIds.length > 0 ? "TOKEN_REVOKED_TAMPERING" : null,
      affectedLockIds,
      redFlags,
    };
  }

  /**
   * Audits post-unlock artifacts FIRST (Breaker #1b) and verifies whether all
   * required non-waived capability locks are validly unlocked for completion gate entry.
   */
  checkCompletionGateReadiness({ auditMode = "revoke", requiredLockIds = null } = {}) {
    // 防退化因果说明: 完工门准入前强制先执行膜外产物指纹复核（auditPostUnlockArtifacts），确保解锁后偷偷改文件的绕路行为必被吊销阻断或压入终验红牌。
    const audit = this.auditPostUnlockArtifacts({ mode: auditMode });
    const state = this._requireState();
    const filterSet = Array.isArray(requiredLockIds) ? new Set(requiredLockIds) : null;

    const missingLockIds = [];
    const revokedLockIds = [];

    for (const lock of state.anchorContract?.locks || []) {
      if (filterSet && !filterSet.has(lock.lockId)) continue;
      if (lock.required === false || lock.waivedByAmendmentId) continue;
      const tok = state.tokens?.[lock.lockId];
      if (!tok || tok.state === TOKEN_STATES.LOCKED) {
        missingLockIds.push(lock.lockId);
      } else if (tok.state === TOKEN_STATES.REVOKED) {
        revokedLockIds.push(lock.lockId);
      }
    }

    const redFlags = collectAllRedFlags(state);
    return {
      ready: missingLockIds.length === 0 && revokedLockIds.length === 0,
      missingLockIds,
      revokedLockIds,
      redFlags,
      tampered: audit.tampered,
    };
  }
}
