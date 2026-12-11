/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/core/dispatch-adapter.mjs
 * Sole State Sovereignty:
 *   Single unidirectional coupling boundary to `plugins/agent-dispatch/` (and
 *   external `unity-pool` AttestationReceipt stores via `receipt-store.mjs`),
 *   plus deterministic polluted-vendor exclusion and artifact fingerprinting.
 * Strict Non-Goals:
 *   - NEVER mutate human-edited `models.json` (cooldowns belong solely to
 *     `runtime-quota.json` inside `agent-dispatch`).
 *   - NEVER silently downgrade blind verification, refutation probe, or critic
 *     routing to a write-polluted or unknown vendor.
 *   - NEVER bypass `allowTestDrivers: false` in production dispatch calls.
 * Linked Pre-Mortem Breakers:
 *   - Breaker #1 (Post-unlock artifact fingerprinting via ws-hash normalization)
 *   - Breaker #2 (Full-chain write-polluted vendor exclusion & clean fallback loop)
 *   - Breaker #3 (Clean heterogeneous routing for Refutation Probe & Neutral Critic)
 * ============================================================================
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  recordProviderCooldown,
  resolveModelRouting,
  resolveUserConfigDir,
} from "../../agent-dispatch/core/model-router.mjs";
import {
  HASH_SPEC_VERSION,
  canonicalJson,
  canonicalizeHashPolicy,
  codepointCmp,
  computeRepoKey,
  computeWorkspaceHash,
  execGitSync,
  formatGitExecError,
  listChangedFiles,
  matchesIgnorePath,
  normKey,
  normRel,
  normSlash,
  normalizeBytesForHash,
  resolveGitRoots,
  sha256Digest,
  sha256Hex,
} from "../../agent-dispatch/core/workspace-hash.mjs";
import {
  cleanupOrphanTempFiles,
  isPidAlive,
  readJsonSafe,
  sleepMs,
  withStateLock,
  writeJsonAtomic,
} from "../../agent-dispatch/core/fs-lock.mjs";
import {
  appendAttestationReceipt,
  assertStoreOutsideRepo,
  findReceiptAcrossStores,
  isPathInsideRoot,
  listVerifiedReceiptsAcrossStores,
  loadVerifiedStoreReceipts,
  resolveStoreBaseDir,
  resolveStoreRepoDir,
} from "../../agent-dispatch/core/receipt-store.mjs";
import {
  computeWorkspaceDiffSnapshot,
  detectBlockingIssuesFromOutput,
  findValidCrossReviewReceipt,
  recordCrossReviewReceipt,
} from "../../agent-dispatch/dispatcher/guard-receipts.mjs";
import {
  COOLDOWN_TTL_MS,
  DISPATCH_EXIT_CODES,
  ERROR_CLASSES,
  FALLBACK_ERROR_CLASSES,
  buildDirectSpawnSpec,
  classifyErrorText,
  extractAnswerJsonObject,
  extractJsonFromText,
  findExecutableOnPath,
  resolveDispatchStoreDir,
  terminateProcessTree,
} from "../../agent-dispatch/dispatcher/driver-interface.mjs";
import {
  inferHostVendor,
  inferModelVendor,
  selectCrossVendorRecommendation,
} from "../../agent-dispatch/dispatcher/drivers/vendor-map.mjs";
import {
  cancelStandaloneJob,
  getDispatchCapabilities,
  getStandaloneJobStatus,
  runStandaloneAsk,
  submitStandaloneAsk,
} from "../../agent-dispatch/dispatcher/dispatcher.mjs";
import { validateAgainstSchema } from "../../agent-dispatch/schemas/schema-validator.mjs";

export {
  // Model router
  recordProviderCooldown,
  resolveModelRouting,
  resolveUserConfigDir,
  // Workspace hash & canonicalization
  HASH_SPEC_VERSION,
  canonicalJson,
  canonicalizeHashPolicy,
  codepointCmp,
  computeRepoKey,
  computeWorkspaceHash,
  execGitSync,
  formatGitExecError,
  listChangedFiles,
  matchesIgnorePath,
  normKey,
  normRel,
  normSlash,
  normalizeBytesForHash,
  resolveGitRoots,
  sha256Digest,
  sha256Hex,
  // Atomic FS lock & JSON persistence
  cleanupOrphanTempFiles,
  isPidAlive,
  readJsonSafe,
  sleepMs,
  withStateLock,
  writeJsonAtomic,
  // External AttestationReceipt stores (shared with unity-pool / attest-run)
  appendAttestationReceipt,
  assertStoreOutsideRepo,
  findReceiptAcrossStores,
  isPathInsideRoot,
  listVerifiedReceiptsAcrossStores,
  loadVerifiedStoreReceipts,
  resolveStoreBaseDir,
  resolveStoreRepoDir,
  // Guard diff snapshots & cross-review receipts
  computeWorkspaceDiffSnapshot,
  detectBlockingIssuesFromOutput,
  findValidCrossReviewReceipt,
  recordCrossReviewReceipt,
  // Driver interface & process controls
  COOLDOWN_TTL_MS,
  DISPATCH_EXIT_CODES,
  ERROR_CLASSES,
  FALLBACK_ERROR_CLASSES,
  buildDirectSpawnSpec,
  classifyErrorText,
  extractAnswerJsonObject,
  extractJsonFromText,
  findExecutableOnPath,
  resolveDispatchStoreDir,
  terminateProcessTree,
  // Vendor inference
  inferHostVendor,
  inferModelVendor,
  selectCrossVendorRecommendation,
  // Standalone cross-vendor dispatcher
  cancelStandaloneJob,
  getDispatchCapabilities,
  getStandaloneJobStatus,
  runStandaloneAsk,
  submitStandaloneAsk,
  // Schema validator
  validateAgainstSchema,
};

const DEFAULT_NON_GIT_SKIP_DIRS = new Set([".git", "node_modules"]);

const VENDOR_ALIASES = Object.freeze({
  openai: "openai",
  codex: "openai",
  "codex-cli": "openai",
  gpt: "openai",
  anthropic: "anthropic",
  claude: "anthropic",
  "claude-code": "anthropic",
  google: "google",
  gemini: "google",
  "gemini-cli": "google",
  antigravity: "google",
  agy: "google",
});

/**
 * Universally detects the active host agent vendor across Claude Code, Codex CLI,
 * Antigravity, Gemini CLI, and generic MCP hosts without hardcoding any single IDE.
 * Precedence: explicitHostVendor > MCP initialize clientInfo.name > environment inference.
 */
export function detectActiveHostVendor({
  explicitHostVendor = null,
  mcpClientName = null,
  env = process.env,
} = {}) {
  const fromExplicit = normalizeVendor(explicitHostVendor);
  if (fromExplicit) return fromExplicit;

  if (typeof mcpClientName === "string" && mcpClientName.trim()) {
    const clean = mcpClientName.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VENDOR_ALIASES, clean)) {
      return VENDOR_ALIASES[clean];
    }
    if (/\bclaude\b|anthropic/.test(clean)) return "anthropic";
    if (/\bcodex\b|openai/.test(clean)) return "openai";
    if (/\bantigravity\b|\bagy\b|\bgemini\b/.test(clean)) return "google";
  }

  try {
    const inferred = inferHostVendor({ env });
    return normalizeVendor(inferred?.vendor || inferred);
  } catch {
    return null;
  }
}

function walkNonGitFiles(rootDir, currentDir, ignorePaths, out) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isDirectory() && DEFAULT_NON_GIT_SKIP_DIRS.has(ent.name)) continue;
    const abs = path.join(currentDir, ent.name);
    const rel = normRel(path.relative(rootDir, abs));
    if (!rel) continue;
    if (matchesIgnorePath(rel, ignorePaths)) continue;
    if (ent.isDirectory()) {
      if (matchesIgnorePath(`${rel}/`, ignorePaths)) continue;
      walkNonGitFiles(rootDir, abs, ignorePaths, out);
    } else if (ent.isFile()) {
      out.push({ rel, abs });
    }
  }
}

/**
 * Computes a deterministic workspace hash for both Git repos (via ws-hash/v1)
 * and non-Git directories (deterministic codepoint-sorted walk).
 */
export function computeSafeWorkspaceHash(workspaceDir, policy = {}) {
  const absDir = path.resolve(String(workspaceDir || process.cwd()));
  const roots = resolveGitRoots(absDir);

  if (roots.isGitRepo && roots.cwdRoot) {
    try {
      const res = computeWorkspaceHash(roots.cwdRoot, policy);
      return {
        hash: res.hash,
        hashSpecVersion: res.hashSpecVersion,
        hashPolicyDigest: res.hashPolicyDigest,
        isGitRepo: true,
        headCommit: res.headCommit,
        entryCount: res.entryCount,
      };
    } catch {
      // Fall through to deterministic non-Git walk if Git HEAD is unborn or unreadable
    }
  }

  const { canonical, digest: hashPolicyDigest } = canonicalizeHashPolicy(policy);
  const files = [];
  if (fs.existsSync(absDir)) {
    walkNonGitFiles(absDir, absDir, canonical.ignorePaths, files);
  }
  files.sort((a, b) => codepointCmp(a.rel, b.rel));

  const h = crypto.createHash("sha256");
  h.update("HEAD:NON_GIT\n");
  for (const item of files) {
    const buf = fs.readFileSync(item.abs);
    const fh = sha256Hex(normalizeBytesForHash(buf));
    h.update(`F:${item.rel}:${fh}\n`);
  }

  return {
    hash: `sha256:${h.digest("hex")}`,
    hashSpecVersion: HASH_SPEC_VERSION,
    hashPolicyDigest,
    isGitRepo: false,
    headCommit: null,
    entryCount: files.length,
  };
}

/**
 * Captures deterministic SHA-256 fingerprints for post-unlock artifact tracking (Breaker #1).
 * Supports both file paths and trailing-slash directory prefixes inside `workspaceDir`.
 */
export function computeArtifactFingerprints(workspaceDir, artifactPaths = []) {
  const absWs = path.resolve(String(workspaceDir || process.cwd()));
  const list = Array.isArray(artifactPaths) ? artifactPaths : [];
  const fingerprints = {};

  for (const rawRel of list) {
    if (typeof rawRel !== "string" || !rawRel.trim()) continue;
    const cleaned = normRel(rawRel.trim());
    if (!cleaned || cleaned === "." || cleaned.startsWith("../") || path.isAbsolute(rawRel)) {
      // 防退化因果说明: 拒绝越界绝对路径或 `..` 遍历，防止将仓库外无关文件伪造为受管产物指纹，规避膜外覆写吊销检测。
      const err = new Error(
        `[INVALID_ARTIFACT_PATH] Artifact path '${rawRel}' must stay inside workspaceDir.`
      );
      err.code = "INVALID_ARTIFACT_PATH";
      throw err;
    }

    const absTarget = path.resolve(absWs, cleaned);
    if (!isPathInsideRoot(absTarget, absWs)) {
      const err = new Error(
        `[INVALID_ARTIFACT_PATH] Resolved artifact path '${normSlash(absTarget)}' escapes workspaceDir.`
      );
      err.code = "INVALID_ARTIFACT_PATH";
      throw err;
    }

    let stat = null;
    try {
      stat = fs.statSync(absTarget);
    } catch {
      stat = null;
    }

    if (stat && stat.isDirectory()) {
      const files = [];
      walkNonGitFiles(absWs, absTarget, [], files);
      files.sort((a, b) => codepointCmp(a.rel, b.rel));
      if (files.length === 0) {
        fingerprints[cleaned.endsWith("/") ? cleaned : `${cleaned}/`] = {
          exists: true,
          isDirectory: true,
          sha256: sha256Digest(Buffer.from("EMPTY_DIR\n", "utf8")),
          size: 0,
        };
      } else {
        for (const f of files) {
          const buf = fs.readFileSync(f.abs);
          fingerprints[f.rel] = {
            exists: true,
            isDirectory: false,
            sha256: sha256Digest(normalizeBytesForHash(buf)),
            size: buf.length,
          };
        }
      }
      continue;
    }

    if (stat && stat.isFile()) {
      const buf = fs.readFileSync(absTarget);
      fingerprints[cleaned] = {
        exists: true,
        isDirectory: false,
        sha256: sha256Digest(normalizeBytesForHash(buf)),
        size: buf.length,
      };
    } else {
      fingerprints[cleaned] = {
        exists: false,
        isDirectory: false,
        sha256: null,
        size: 0,
      };
    }
  }

  return fingerprints;
}

/**
 * Normalizes a vendor or provider alias to a canonical lowercase vendor ID.
 * Returns `null` when empty or `"unknown"`.
 */
export function normalizeVendor(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "unknown") return null;
  if (Object.prototype.hasOwnProperty.call(VENDOR_ALIASES, cleaned)) {
    return VENDOR_ALIASES[cleaned];
  }
  return cleaned;
}

function parseTargetInput(targetLike) {
  if (!targetLike) return null;
  if (typeof targetLike === "string") {
    const idx = targetLike.indexOf(":");
    if (idx <= 0 || idx === targetLike.length - 1) return null;
    return {
      provider: targetLike.slice(0, idx).trim(),
      model: targetLike.slice(idx + 1).trim(),
      vendor: null,
    };
  }
  if (typeof targetLike === "object") {
    return {
      provider: targetLike.provider ? String(targetLike.provider).trim() : null,
      model: targetLike.model ? String(targetLike.model).trim() : null,
      vendor: targetLike.vendor ? String(targetLike.vendor).trim() : null,
    };
  }
  return null;
}

/**
 * Resolves the canonical model vendor for a target string (`provider:model`) or object.
 */
export function resolveTargetVendor(targetLike) {
  const parsed = parseTargetInput(targetLike);
  if (!parsed) return null;
  const inferred = inferModelVendor({
    provider: parsed.provider,
    model: parsed.model,
    vendor: parsed.vendor,
  });
  return normalizeVendor(inferred);
}

function isTargetInCooldown(cand, activeCooldowns = {}, runtimeQuota = null, nowMs = Date.now()) {
  const fullKey = `${cand.provider}:${cand.model}`;
  if (activeCooldowns && (activeCooldowns[fullKey] || activeCooldowns[cand.provider])) {
    return true;
  }
  const cdMap = runtimeQuota?.cooldowns || {};
  const cd = cdMap[fullKey] || cdMap[cand.provider];
  if (cd && Number(cd.untilMs || 0) > nowMs) {
    return true;
  }
  return false;
}

/**
 * Collects all available, non-cooled-down candidate targets from capabilities + 3-tier routing.
 */
export function collectAvailableCandidates({
  workspaceDir = process.cwd(),
  roleId = "reviewer",
  tier = null,
  capabilities = null,
  homeDir = os.homedir(),
  env = process.env,
  nowMs = Date.now(),
} = {}) {
  const caps =
    capabilities ||
    getDispatchCapabilities(workspaceDir, {
      homeDir,
      env,
      nowMs,
    });

  const userCfgDir = resolveUserConfigDir({ homeDir, env });
  const userModels = readJsonSafe(path.join(userCfgDir, "models.json"), null);
  const runtimeQuota = readJsonSafe(path.join(userCfgDir, "runtime-quota.json"), null);

  const hasDriverTable = Array.isArray(caps?.drivers);
  const availableDrivers = new Set(
    (caps?.drivers || [])
      .filter((d) => d && d.available)
      .map((d) => d.driverId || d.id)
      .filter(Boolean)
  );
  const providerDriverMap = new Map();
  for (const d of caps?.drivers || []) {
    if (!d || !d.available) continue;
    const drvId = d.driverId || d.id || null;
    for (const p of d.supportsProviders || []) {
      if (!providerDriverMap.has(p)) providerDriverMap.set(p, drvId);
    }
  }

  const raw = [];
  const pushEntry = (entry, source) => {
    if (!entry || typeof entry !== "object" || !entry.provider || !entry.model) return;
    const provider = String(entry.provider).trim();
    const model = String(entry.model).trim();
    if (!provider || !model) return;

    // Respect userModels provider disablement when capabilities were resolved from local config
    if (!capabilities && userModels?.providers?.[provider]?.enabled === false) return;

    // Require an available driver whenever driver inventory is present
    if (hasDriverTable && !providerDriverMap.has(provider) && !availableDrivers.has(entry.driver)) {
      return;
    }

    const cand = {
      provider,
      model,
      target: `${provider}:${model}`,
      vendor: resolveTargetVendor({ provider, model, vendor: entry.vendor }),
      options: entry.options && typeof entry.options === "object" ? { ...entry.options } : {},
      driver: entry.driver || providerDriverMap.get(provider) || null,
      source,
    };

    // 防退化因果说明: 跳过 runtime-quota.json 或 capabilities 中处于冷却期的目标，防止死磕配额耗尽模型引发空转。
    if (isTargetInCooldown(cand, caps?.activeCooldowns, capabilities ? null : runtimeQuota, nowMs)) {
      return;
    }
    raw.push(cand);
  };

  // 1. Optional direct candidate list (used by deterministic callers & tests)
  if (Array.isArray(caps?.candidates)) {
    for (const c of caps.candidates) {
      pushEntry(c, c?.source || "capabilities.candidates");
    }
  }

  // 2. Requested role first, then all other configured roles
  if (Array.isArray(caps?.roles)) {
    const primaryRoles = caps.roles.filter((r) => r && r.id === roleId);
    const otherRoles = caps.roles.filter((r) => r && r.id !== roleId);
    for (const r of [...primaryRoles, ...otherRoles]) {
      const rid = r.id || "role";
      if (r.resolved?.target) pushEntry(r.resolved.target, `role:${rid}.primary`);
      for (const fb of r.resolved?.fallbackTargets || []) {
        pushEntry(fb, `role:${rid}.fallback`);
      }
      for (const [pname, prof] of Object.entries(r.profiles || {})) {
        if (prof?.target) pushEntry(prof.target, `role:${rid}.profile:${pname}`);
      }
    }
  }

  // 3. Tier defaults (requested tier first)
  const tierDefaults = caps?.tierDefaults || {};
  if (tier && tierDefaults[tier]) {
    pushEntry(tierDefaults[tier], `tier:${tier}`);
  }
  for (const [tierKey, entry] of Object.entries(tierDefaults)) {
    if (tierKey === tier) continue;
    pushEntry(entry, `tier:${tierKey}`);
  }

  // 4. Fallback to 3-tier model-router resolution when no custom capabilities object was injected
  if (!capabilities) {
    try {
      const routed = resolveModelRouting({
        roleId,
        roleSpec: tier ? { modelPreferences: { tierHint: tier } } : null,
        homeDir,
        env,
        nowMs,
      });
      if (routed?.target) pushEntry(routed.target, "model-router.primary");
      for (const fb of routed?.fallbackTargets || []) {
        pushEntry(fb, "model-router.fallback");
      }
    } catch {
      // Unresolved role in model-router is handled downstream by clean candidate check
    }
  }

  // Deduplicate by target preserving priority order
  const seen = new Set();
  const deduped = [];
  for (const cand of raw) {
    if (seen.has(cand.target)) continue;
    seen.add(cand.target);
    deduped.push(cand);
  }
  return deduped;
}

/**
 * Filters available candidates against the full-chain `writePollutedVendors` set.
 * NEVER lets an unknown-vendor or write-polluted candidate enter `cleanCandidates`.
 */
export function resolveCleanVendorCandidates({
  workspaceDir = process.cwd(),
  roleId = "reviewer",
  tier = null,
  writePollutedVendors = [],
  excludedVendors = [],
  preferredVendors = [],
  requireDistinctVendors = false,
  capabilities = null,
  homeDir = os.homedir(),
  env = process.env,
  nowMs = Date.now(),
} = {}) {
  const pollutedSet = new Set();
  for (const v of [...(Array.isArray(writePollutedVendors) ? writePollutedVendors : []), ...(Array.isArray(excludedVendors) ? excludedVendors : [])]) {
    const norm = normalizeVendor(v);
    if (norm) pollutedSet.add(norm);
  }

  const allCandidates = collectAvailableCandidates({
    workspaceDir,
    roleId,
    tier,
    capabilities,
    homeDir,
    env,
    nowMs,
  });

  const clean = [];
  const rejected = [];

  for (const cand of allCandidates) {
    // 防退化因果说明: 未知厂商（vendor === null）一律按“可能与写参与方同源”保守拒收；若放宽将打开同宗自审漏口（Redline #4）。
    if (!cand.vendor) {
      rejected.push({
        target: cand.target,
        provider: cand.provider,
        model: cand.model,
        vendor: null,
        reason: "unknown_vendor",
      });
      continue;
    }
    // 防退化因果说明: 凡出现在本轮写污染厂商集（writePollutedVendors）中的模型厂商必须 100% 剔除，物理杜绝自我裁判与同宗盲区。
    if (pollutedSet.has(cand.vendor)) {
      rejected.push({
        target: cand.target,
        provider: cand.provider,
        model: cand.model,
        vendor: cand.vendor,
        reason: "write_polluted_vendor",
      });
      continue;
    }
    clean.push(cand);
  }

  const prefList = (Array.isArray(preferredVendors) ? preferredVendors : [])
    .map(normalizeVendor)
    .filter(Boolean);
  if (prefList.length > 0) {
    const prefRank = (v) => {
      const idx = prefList.indexOf(v);
      return idx >= 0 ? idx : prefList.length + 100;
    };
    clean.sort((a, b) => prefRank(a.vendor) - prefRank(b.vendor));
  }

  let finalClean = clean;
  if (requireDistinctVendors) {
    const seenVendors = new Set();
    finalClean = [];
    for (const cand of clean) {
      if (seenVendors.has(cand.vendor)) continue;
      seenVendors.add(cand.vendor);
      finalClean.push(cand);
    }
  }

  return {
    ok: finalClean.length > 0,
    cleanCandidates: finalClean,
    rejectedCandidates: rejected,
    pollutedVendors: [...pollutedSet].sort(codepointCmp),
  };
}

/**
 * Selects a strictly clean heterogeneous target outside `writePollutedVendors`.
 * FAIL-CLOSED: throws `NO_CLEAN_HETEROGENEOUS_VENDOR` if zero clean targets remain.
 */
export function selectCleanHeterogeneousTarget(opts = {}) {
  const res = resolveCleanVendorCandidates(opts);
  if (!res.ok || res.cleanCandidates.length === 0) {
    // 防退化因果说明: 当所有已订阅厂商均已被写污染时，严禁静默降级为同宗自审；必须 fail-closed 抛出 NO_CLEAN_HETEROGENEOUS_VENDOR，交由控制面转入 awaiting_ruling 由主理人知情拍板（ARCHITECTURE.md §3.2 链路三）。
    const err = new Error(
      `[NO_CLEAN_HETEROGENEOUS_VENDOR] No clean heterogeneous vendor available for role '${opts.roleId || "reviewer"}'. Write-polluted/excluded vendors: [${res.pollutedVendors.join(", ")}].`
    );
    err.code = "NO_CLEAN_HETEROGENEOUS_VENDOR";
    err.details = {
      roleId: opts.roleId || "reviewer",
      pollutedVendors: res.pollutedVendors,
      rejectedCandidates: res.rejectedCandidates,
    };
    throw err;
  }
  const [target, ...fallbackTargets] = res.cleanCandidates;
  return {
    target,
    fallbackTargets,
    vendor: target.vendor,
    pollutedVendors: res.pollutedVendors,
    rejectedCandidates: res.rejectedCandidates,
  };
}

/**
 * Selects two distinct heterogeneous vendor candidates for deep-water parallel racing
 * (ARCHITECTURE.md §2.4 & §4.3 Redline #6), optionally reserving a 3rd clean vendor for blind verification.
 */
export function selectDistinctHeterogeneousPair({
  workspaceDir = process.cwd(),
  roleId = "implementer",
  tier = null,
  excludeVendors = [],
  writePollutedVendors = [],
  preferredVendors = [],
  reserveCleanCount = 1,
  strictReserveClean = false,
  capabilities = null,
  homeDir = os.homedir(),
  env = process.env,
  nowMs = Date.now(),
} = {}) {
  const res = resolveCleanVendorCandidates({
    workspaceDir,
    roleId,
    tier,
    writePollutedVendors,
    excludedVendors: excludeVendors,
    preferredVendors,
    requireDistinctVendors: true,
    capabilities,
    homeDir,
    env,
    nowMs,
  });

  const distinct = res.cleanCandidates;
  const minNeeded = strictReserveClean ? 2 + Math.max(0, Number(reserveCleanCount) || 0) : 2;

  if (distinct.length < minNeeded) {
    // 防退化因果说明: 平行赛马必须由两家真正异构的不同厂商承担；不足 2 家（或严格预留纯净第三考官不足）时拒绝降级为同厂商双跑。
    const err = new Error(
      `[INSUFFICIENT_HETEROGENEOUS_VENDORS] Parallel race requires at least ${minNeeded} distinct vendor(s), found ${distinct.length} (${distinct.map((c) => c.vendor).join(", ") || "none"}).`
    );
    err.code = "INSUFFICIENT_HETEROGENEOUS_VENDORS";
    err.details = {
      required: minNeeded,
      found: distinct.length,
      availableVendors: distinct.map((c) => c.vendor),
      excludedVendors: res.pollutedVendors,
    };
    throw err;
  }

  const pair = [distinct[0], distinct[1]];
  const reservedCleanVendors = distinct.slice(2).map((c) => c.vendor);

  return {
    pair,
    reservedCleanVendors,
    allDistinctCandidates: distinct,
  };
}

/**
 * Counts all distinct known model vendors currently available on this host machine
 * (ignoring write-pollution state) so adaptive independence policies can distinguish
 * true 1-vendor solo-subscription machines from multi-vendor setups where all vendors were polluted.
 */
export function countDistinctAvailableVendors({
  workspaceDir = process.cwd(),
  capabilities = null,
  homeDir = os.homedir(),
  env = process.env,
  nowMs = Date.now(),
} = {}) {
  const all = collectAvailableCandidates({
    workspaceDir,
    roleId: "reviewer",
    capabilities,
    homeDir,
    env,
    nowMs,
  });
  const vendors = [...new Set(all.map((c) => c.vendor).filter(Boolean))].sort(codepointCmp);
  return {
    count: vendors.length,
    vendors,
  };
}

/**
 * Creates a clean dispatch adapter instance with optional dependency injection for
 * deterministic tests while keeping production invocations fail-closed (`allowTestDrivers: false`).
 */
export function createDispatchAdapter({
  runStandaloneAskImpl = null,
  getDispatchCapabilitiesImpl = null,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const getCapsImpl =
    typeof getDispatchCapabilitiesImpl === "function"
      ? getDispatchCapabilitiesImpl
      : (workspaceDir, opts = {}) =>
          getDispatchCapabilities(workspaceDir, {
            allowTestDrivers: false,
            homeDir,
            env,
            ...opts,
          });

  const askImpl =
    typeof runStandaloneAskImpl === "function"
      ? runStandaloneAskImpl
      : (workspaceDir, opts = {}) =>
          runStandaloneAsk(workspaceDir, {
            ...opts,
            // 防退化因果说明: 生产通道永久锁死 allowTestDrivers: false，严禁测试驱动伪造跨厂商验收与反证探针回执。
            allowTestDrivers: false,
            homeDir: opts.homeDir || homeDir,
            env: opts.env || env,
          });

  return {
    isInjected: typeof runStandaloneAskImpl === "function",

    getCapabilities(workspaceDir, opts = {}) {
      return getCapsImpl(workspaceDir, { homeDir, env, ...opts });
    },

    resolveCleanVendorCandidates(opts = {}) {
      const capabilities =
        opts.capabilities ||
        getCapsImpl(opts.workspaceDir || process.cwd(), {
          homeDir: opts.homeDir || homeDir,
          env: opts.env || env,
          nowMs: opts.nowMs,
        });
      return resolveCleanVendorCandidates({
        homeDir,
        env,
        ...opts,
        capabilities,
      });
    },

    selectCleanHeterogeneousTarget(opts = {}) {
      const capabilities =
        opts.capabilities ||
        getCapsImpl(opts.workspaceDir || process.cwd(), {
          homeDir: opts.homeDir || homeDir,
          env: opts.env || env,
          nowMs: opts.nowMs,
        });
      return selectCleanHeterogeneousTarget({
        homeDir,
        env,
        ...opts,
        capabilities,
      });
    },

    selectDistinctHeterogeneousPair(opts = {}) {
      const capabilities =
        opts.capabilities ||
        getCapsImpl(opts.workspaceDir || process.cwd(), {
          homeDir: opts.homeDir || homeDir,
          env: opts.env || env,
          nowMs: opts.nowMs,
        });
      return selectDistinctHeterogeneousPair({
        homeDir,
        env,
        ...opts,
        capabilities,
      });
    },

    countDistinctAvailableVendors(opts = {}) {
      const capabilities =
        opts.capabilities ||
        getCapsImpl(opts.workspaceDir || process.cwd(), {
          homeDir: opts.homeDir || homeDir,
          env: opts.env || env,
          nowMs: opts.nowMs,
        });
      return countDistinctAvailableVendors({
        homeDir,
        env,
        ...opts,
        capabilities,
      });
    },

    async dispatchIsolatedAgent(
      workspaceDir,
      {
        prompt,
        systemPrompt = null,
        roleId = "reviewer",
        tier = null,
        isolationMode = "read-only",
        targetOverride = null,
        writePollutedVendors = [],
        excludedVendors = [],
        requireCleanVendor = false,
        allowSingleVendorCleanroom = false,
        preferredVendors = [],
        fallback = "auto",
        reviewReceipt = false,
        extraDirs = [],
        abortSignal = null,
        metadata = {},
        capabilities = null,
      } = {}
    ) {
      const effectiveIsolation = isolationMode === "shared-write" ? "shared-write" : "read-only";
      let independenceMode = requireCleanVendor ? "strict_heterogeneous" : "open_dispatch";
      const pollutedSet = new Set(
        [
          ...(Array.isArray(writePollutedVendors) ? writePollutedVendors : []),
          ...(Array.isArray(excludedVendors) ? excludedVendors : []),
        ]
          .map(normalizeVendor)
          .filter(Boolean)
      );

      let candidateQueue = [];

      if (targetOverride) {
        const parsed = parseTargetInput(targetOverride);
        const resolvedVendor = resolveTargetVendor(targetOverride);
        if (requireCleanVendor) {
          // 防退化因果说明: 即使调用方显式指定 targetOverride，只要处于需纯净厂商角色（盲审/探针/批判），命中写污染厂商或未知厂商必须硬拦截，禁止绕过回避铁律。
          if (!resolvedVendor || pollutedSet.has(resolvedVendor)) {
            const err = new Error(
              `[POLLUTED_VENDOR_DISPATCH_FORBIDDEN] Explicit target '${typeof targetOverride === "string" ? targetOverride : `${parsed?.provider}:${parsed?.model}`}' resolves to polluted/unknown vendor '${resolvedVendor || "unknown"}'.`
            );
            err.code = "POLLUTED_VENDOR_DISPATCH_FORBIDDEN";
            err.details = {
              roleId,
              targetOverride,
              resolvedVendor,
              pollutedVendors: [...pollutedSet].sort(codepointCmp),
            };
            throw err;
          }
        }
        const targetStr =
          typeof targetOverride === "string"
            ? targetOverride
            : `${parsed.provider}:${parsed.model}`;
        candidateQueue = [
          {
            provider: parsed?.provider || "custom",
            model: parsed?.model || targetStr,
            target: targetStr,
            vendor: resolvedVendor,
            options: typeof targetOverride === "object" && targetOverride?.options ? targetOverride.options : {},
          },
        ];
      } else if (requireCleanVendor) {
        try {
          const selected = this.selectCleanHeterogeneousTarget({
            workspaceDir,
            roleId,
            tier,
            writePollutedVendors,
            excludedVendors,
            preferredVendors,
            capabilities,
          });
          candidateQueue =
            fallback === "none" ? [selected.target] : [selected.target, ...selected.fallbackTargets];
        } catch (err) {
          if (err?.code === "NO_CLEAN_HETEROGENEOUS_VENDOR" && allowSingleVendorCleanroom === true) {
            const caps =
              capabilities ||
              getCapsImpl(workspaceDir, {
                homeDir,
                env,
              });
            const avail = countDistinctAvailableVendors({
              workspaceDir,
              capabilities: caps,
              homeDir,
              env,
            });
            // 防退化因果说明: 仅当宿主机器全局可用异构厂商总数 <= 1（单订阅开发者环境）且契约显式授权 single_vendor_cleanroom_fallback 时才允许零上下文只读净室核验；多厂商环境全部写污染时严禁绕过 NO_CLEAN_HETEROGENEOUS_VENDOR（Redline #4）。
            if (avail.count <= 1) {
              const soloCandidates = collectAvailableCandidates({
                workspaceDir,
                roleId,
                tier,
                capabilities: caps,
                homeDir,
                env,
              }).filter((c) => Boolean(c.vendor));
              if (soloCandidates.length > 0) {
                candidateQueue = fallback === "none" ? [soloCandidates[0]] : soloCandidates;
                independenceMode = "single_vendor_isolated_cleanroom";
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      } else {
        const caps =
          capabilities ||
          getCapsImpl(workspaceDir, {
            homeDir,
            env,
          });
        const all = collectAvailableCandidates({
          workspaceDir,
          roleId,
          tier,
          capabilities: caps,
          homeDir,
          env,
        });
        candidateQueue = all.length > 0 ? (fallback === "none" ? [all[0]] : all) : [null];
      }

      const attempts = [];
      for (const cand of candidateQueue) {
        const effectiveTargetOverride = cand ? cand.target : null;
        // 防退化因果说明: 当 requireCleanVendor=true 时必须向底层传递 fallback:"none"，由本适配器仅在预过滤的纯净异构候选队列内推进，防止底层 dispatcher 的默认回退链意外落回写污染厂商。
        const effectiveFallback = requireCleanVendor ? "none" : fallback;
        const raw = await askImpl(workspaceDir, {
          prompt,
          systemPrompt,
          roleId,
          tier,
          isolationMode: effectiveIsolation,
          targetOverride: effectiveTargetOverride,
          fallback: effectiveFallback,
          reviewReceipt,
          extraDirs,
          abortSignal,
          metadata,
          homeDir,
          env,
        });

        const resolvedTarget = raw?.target || cand || null;
        const resolvedVendor =
          normalizeVendor(raw?.vendor) ||
          resolveTargetVendor(resolvedTarget) ||
          cand?.vendor ||
          null;

        if (raw && raw.ok === true) {
          const outputText = typeof raw.outputText === "string" ? raw.outputText : "";
          const parsedOutput =
            raw.parsedOutput && typeof raw.parsedOutput === "object"
              ? raw.parsedOutput
              : extractAnswerJsonObject(outputText) || extractJsonFromText(outputText);
          return {
            ok: true,
            target: resolvedTarget,
            vendor: resolvedVendor,
            driver: raw.driver || cand?.driver || null,
            independenceMode,
            outputText,
            parsedOutput: parsedOutput || null,
            durationMs: Number(raw.durationMs) || 0,
            errorCode: null,
            error: null,
            attempts: [...attempts, { target: resolvedTarget?.target || effectiveTargetOverride, ok: true }],
            raw,
          };
        }

        attempts.push({
          target: resolvedTarget?.target || effectiveTargetOverride,
          vendor: resolvedVendor,
          ok: false,
          errorCode: raw?.errorCode || "DISPATCH_FAILED",
          error: raw?.error || "Isolated agent dispatch failed",
        });

        if (effectiveIsolation === "shared-write") {
          // 防退化因果说明: shared-write 执行失败后工作区可能留有半成品改动，严禁静默切换另一厂商继续叠加写入，直接终止并上报。
          return {
            ok: false,
            target: resolvedTarget,
            vendor: resolvedVendor,
            driver: raw?.driver || cand?.driver || null,
            outputText: raw?.outputText || "",
            parsedOutput: raw?.parsedOutput || null,
            durationMs: Number(raw?.durationMs) || 0,
            errorCode: raw?.errorCode || "ATTEMPT_FAILED",
            error: raw?.error || "Shared-write dispatch failed",
            attempts,
            raw,
          };
        }

        if (fallback === "none") break;
      }

      const last = attempts[attempts.length - 1] || {};
      return {
        ok: false,
        target: null,
        vendor: last.vendor || null,
        driver: null,
        outputText: "",
        parsedOutput: null,
        durationMs: 0,
        errorCode: last.errorCode || "ALL_TARGETS_EXHAUSTED",
        error: last.error || "All clean candidate targets failed.",
        attempts,
        raw: null,
      };
    },
  };
}
