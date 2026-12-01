/**
 * Harness-Agnostic 3-Tier Global Model Router (CONTRACTS.md Section 4).
 *
 * Resolution precedence:
 *   1. Tier 1 (per-run): CLI --target <provider:model> / --effort <level> or
 *                        env AGENT_WF_MODEL_<ROLE_UPPER> / AGENT_WF_EFFORT_<ROLE_UPPER>
 *   2. Tier 2 (user-home): ~/.config/agent-wf/models.json (or $AGENT_WF_HOME/models.json,
 *                          $XDG_CONFIG_HOME/agent-wf/models.json, fallback ~/.agent-wf/models.json)
 *                          lookup: projectOverrides[repoSlug][roleId] -> roles[roleId] -> tierDefaults[tierHint]
 *                          skips disabled providers & active cooldowns in separate runtime-quota.json
 *   3. Tier 3 (project-default / role-hint): .agent-wf/routing.json (roles[roleId] -> tierDefaults[tierHint])
 *                                            -> roleSpec.modelPreferences.fallbackHints[]
 *
 * Strict invariants:
 *   - ZERO hardcoded model or provider names in Core.
 *   - Neutral 'provider' field everywhere (host adapters translate as needed).
 *   - Human-edited models.json is NEVER written by runtime; cooldowns write ONLY to runtime-quota.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonSafe, withStateLock, writeJsonAtomic } from "./fs-lock.mjs";
import { normSlash } from "./workspace-hash.mjs";

export function resolveUserConfigDir({ homeDir = os.homedir(), env = process.env } = {}) {
  if (env.AGENT_WF_HOME && String(env.AGENT_WF_HOME).trim().length > 0) {
    return path.resolve(env.AGENT_WF_HOME);
  }
  if (env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim().length > 0) {
    return path.join(path.resolve(env.XDG_CONFIG_HOME), "agent-wf");
  }
  const primary = path.join(homeDir, ".config", "agent-wf");
  const primaryModels = path.join(primary, "models.json");
  const legacy = path.join(homeDir, ".agent-wf");
  const legacyModels = path.join(legacy, "models.json");
  if (!fs.existsSync(primaryModels) && fs.existsSync(legacyModels)) {
    return legacy;
  }
  return primary;
}

export function recordProviderCooldown({
  provider,
  model = null,
  ttlMs = 300000,
  reason = "quota_exhausted",
  homeDir = os.homedir(),
  env = process.env,
  nowMs = Date.now(),
}) {
  const cfgDir = resolveUserConfigDir({ homeDir, env });
  const quotaPath = path.join(cfgDir, "runtime-quota.json");
  const key = model ? `${provider}:${model}` : String(provider);

  return withStateLock(cfgDir, () => {
    const existing = readJsonSafe(quotaPath, { schemaVersion: "1.0.0", cooldowns: {} }) || {
      schemaVersion: "1.0.0",
      cooldowns: {},
    };
    if (!existing.cooldowns || typeof existing.cooldowns !== "object") {
      existing.cooldowns = {};
    }
    existing.cooldowns[key] = {
      untilMs: nowMs + Math.max(1000, Number(ttlMs) || 300000),
      reason: String(reason || "quota_exhausted"),
      updatedAt: new Date(nowMs).toISOString(),
    };
    writeJsonAtomic(quotaPath, existing);
    return { quotaPath: normSlash(quotaPath), key, entry: existing.cooldowns[key] };
  });
}

function parseTargetString(raw) {
  if (!raw || typeof raw !== "string") return null;
  const idx = raw.indexOf(":");
  if (idx <= 0 || idx === raw.length - 1) return null;
  return {
    provider: raw.slice(0, idx).trim(),
    model: raw.slice(idx + 1).trim(),
  };
}

function makeCandidate(entry, resolvedFrom, fallbackReason = null, effortOverride = null, optionOverlay = null) {
  if (!entry || typeof entry !== "object") return null;
  if (!entry.provider || !entry.model) return null;
  const options = {
    ...(entry.options && typeof entry.options === "object" ? entry.options : {}),
    ...(optionOverlay && typeof optionOverlay === "object" ? optionOverlay : {}),
  };
  if (effortOverride) {
    options.reasoningEffort = effortOverride;
  }
  const cand = {
    provider: String(entry.provider),
    model: String(entry.model),
    options,
    resolvedFrom,
  };
  const reason = fallbackReason || entry.fallbackReason;
  if (reason) cand.fallbackReason = String(reason);
  return cand;
}

function collectRoleBlock(block, resolvedFrom, effortOverride, routingProfile = null) {
  if (!block || typeof block !== "object") {
    return { candidates: [], matchedProfile: false, availableProfiles: [] };
  }
  const profilesObj = block.profiles && typeof block.profiles === "object" ? block.profiles : null;
  const availableProfiles = profilesObj ? Object.keys(profilesObj) : [];
  const profileEntry =
    routingProfile && profilesObj && Object.prototype.hasOwnProperty.call(profilesObj, routingProfile)
      ? profilesObj[routingProfile]
      : null;
  const matchedProfile = Boolean(profileEntry && typeof profileEntry === "object");
  const optionOverlay =
    matchedProfile && profileEntry.options && typeof profileEntry.options === "object"
      ? profileEntry.options
      : null;

  const out = [];
  if (matchedProfile && profileEntry.primary) {
    const p = makeCandidate(profileEntry.primary, resolvedFrom, null, effortOverride, optionOverlay);
    if (p) out.push(p);
  } else if (matchedProfile && profileEntry.provider && profileEntry.model) {
    const p = makeCandidate(profileEntry, resolvedFrom, null, effortOverride, optionOverlay);
    if (p) out.push(p);
  } else if (block.primary) {
    const p = makeCandidate(block.primary, resolvedFrom, null, effortOverride, optionOverlay);
    if (p) out.push(p);
  } else if (block.provider && block.model) {
    const p = makeCandidate(block, resolvedFrom, null, effortOverride, optionOverlay);
    if (p) out.push(p);
  }

  const fbList =
    matchedProfile && Array.isArray(profileEntry.fallbacks)
      ? profileEntry.fallbacks
      : Array.isArray(block.fallbacks)
      ? block.fallbacks
      : [];
  for (const fb of fbList) {
    const c = makeCandidate(
      fb,
      "fallback",
      fb.fallbackReason || `Fallback from ${resolvedFrom}`,
      effortOverride,
      optionOverlay
    );
    if (c) out.push(c);
  }
  return { candidates: out, matchedProfile, availableProfiles };
}

function checkCandidateAvailability(cand, { userModels, runtimeQuota, unavailableSet, nowMs }) {
  const fullKey = `${cand.provider}:${cand.model}`;
  if (unavailableSet.has(fullKey) || unavailableSet.has(cand.provider)) {
    return { available: false, reason: "runtime_unavailable" };
  }
  const provCfg = userModels?.providers?.[cand.provider];
  if (provCfg && provCfg.enabled === false) {
    return { available: false, reason: "provider_disabled_in_user_config" };
  }
  const cooldowns = runtimeQuota?.cooldowns || {};
  const cd = cooldowns[fullKey] || cooldowns[cand.provider];
  if (cd && Number(cd.untilMs || 0) > nowMs) {
    return { available: false, reason: cd.reason || "cooldown_active" };
  }
  return { available: true, reason: null };
}

export function resolveModelRouting({
  roleId,
  roleSpec = null,
  repoSlug = null,
  projectRouting = null,
  projectRoutingPath = null,
  perRunTarget = null,
  perRunEffort = null,
  routingProfile = null,
  unavailableTargets = [],
  homeDir = os.homedir(),
  env = process.env,
  nowMs = Date.now(),
}) {
  if (!roleId || typeof roleId !== "string") {
    const err = new Error("[MODEL_ROUTE_UNRESOLVED] roleId must be a non-empty string.");
    err.code = "MODEL_ROUTE_UNRESOLVED";
    throw err;
  }

  const roleUpper = roleId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const envTargetKey = `AGENT_WF_MODEL_${roleUpper}`;
  const envEffortKey = `AGENT_WF_EFFORT_${roleUpper}`;
  const envProfileKey = `AGENT_WF_PROFILE_${roleUpper}`;
  const effectiveEffort = perRunEffort || env[envEffortKey] || null;
  const rawProfile = routingProfile || env[envProfileKey] || null;
  const effectiveProfile = rawProfile && String(rawProfile).trim().length > 0 ? String(rawProfile).trim() : null;
  const tierHint = roleSpec?.modelPreferences?.tierHint || null;
  const defaultRoleEffort = roleSpec?.modelPreferences?.defaultEffort || null;
  let matchedProfileAnywhere = false;
  const availableProfilesSet = new Set();

  const userConfigDir = resolveUserConfigDir({ homeDir, env });
  const userModelsPath = path.join(userConfigDir, "models.json");
  const runtimeQuotaPath = path.join(userConfigDir, "runtime-quota.json");
  const userModels = readJsonSafe(userModelsPath, null);
  const runtimeQuota = readJsonSafe(runtimeQuotaPath, null);
  const loadedProjectRouting = projectRouting ?? readJsonSafe(projectRoutingPath, null);

  const resolutionTrace = [];
  const rawCandidates = [];

  // Tier 1: per-run override (CLI flag or env var)
  const rawPerRun = perRunTarget || env[envTargetKey] || null;
  if (rawPerRun) {
    const parsed = typeof rawPerRun === "string" ? parseTargetString(rawPerRun) : rawPerRun;
    if (parsed && parsed.provider && parsed.model) {
      const c = makeCandidate(
        { ...parsed, options: parsed.options || (defaultRoleEffort ? { reasoningEffort: defaultRoleEffort } : {}) },
        "per-run",
        null,
        effectiveEffort
      );
      if (c) rawCandidates.push(c);
      resolutionTrace.push({
        tier: "per-run",
        source: perRunTarget ? "cli:--target" : `env:${envTargetKey}`,
        matched: Boolean(c),
        note: c ? `Resolved ${c.provider}:${c.model}` : "Invalid target syntax",
      });
    } else {
      resolutionTrace.push({
        tier: "per-run",
        source: perRunTarget ? "cli:--target" : `env:${envTargetKey}`,
        matched: false,
        note: "Malformed per-run target; expected <provider>:<model>",
      });
    }
  } else {
    resolutionTrace.push({
      tier: "per-run",
      source: `cli:--target|env:${envTargetKey}`,
      matched: false,
    });
  }

  // Tier 2: user-home (~/.config/agent-wf/models.json)
  if (userModels) {
    let matchedAny = false;
    const notes = [];
    if (repoSlug && userModels.projectOverrides?.[repoSlug]?.[roleId]) {
      const res = collectRoleBlock(
        userModels.projectOverrides[repoSlug][roleId],
        "user-home",
        effectiveEffort,
        effectiveProfile
      );
      for (const p of res.availableProfiles) availableProfilesSet.add(p);
      if (res.matchedProfile) matchedProfileAnywhere = true;
      rawCandidates.push(...res.candidates);
      if (res.candidates.length > 0) {
        matchedAny = true;
        notes.push(
          `projectOverrides.${repoSlug}.${roleId}${res.matchedProfile ? `[profile=${effectiveProfile}]` : ""}`
        );
      }
    }
    if (userModels.roles?.[roleId]) {
      const res = collectRoleBlock(userModels.roles[roleId], "user-home", effectiveEffort, effectiveProfile);
      for (const p of res.availableProfiles) availableProfilesSet.add(p);
      if (res.matchedProfile) matchedProfileAnywhere = true;
      rawCandidates.push(...res.candidates);
      if (res.candidates.length > 0) {
        matchedAny = true;
        notes.push(`roles.${roleId}${res.matchedProfile ? `[profile=${effectiveProfile}]` : ""}`);
      }
    }
    if (tierHint && userModels.tierDefaults?.[tierHint]) {
      const c = makeCandidate(userModels.tierDefaults[tierHint], "user-home", null, effectiveEffort);
      if (c) {
        rawCandidates.push(c);
        matchedAny = true;
        notes.push(`tierDefaults.${tierHint}`);
      }
    }
    resolutionTrace.push({
      tier: "user-home",
      source: normSlash(userModelsPath),
      matched: matchedAny,
      ...(notes.length > 0 ? { note: `Matched ${notes.join(", ")}` } : { note: "No matching role/tier entry" }),
    });
  } else {
    resolutionTrace.push({
      tier: "user-home",
      source: normSlash(userModelsPath),
      matched: false,
      note: "User models.json not present",
    });
  }

  // Tier 3a: project-default (.agent-wf/routing.json)
  const projSource = projectRoutingPath ? normSlash(projectRoutingPath) : ".agent-wf/routing.json";
  if (loadedProjectRouting) {
    let matchedProj = false;
    const notes = [];
    if (loadedProjectRouting.roles?.[roleId]) {
      const res = collectRoleBlock(
        loadedProjectRouting.roles[roleId],
        "project-default",
        effectiveEffort,
        effectiveProfile
      );
      for (const p of res.availableProfiles) availableProfilesSet.add(p);
      if (res.matchedProfile) matchedProfileAnywhere = true;
      rawCandidates.push(...res.candidates);
      if (res.candidates.length > 0) {
        matchedProj = true;
        notes.push(`roles.${roleId}${res.matchedProfile ? `[profile=${effectiveProfile}]` : ""}`);
      }
    }
    if (tierHint && loadedProjectRouting.tierDefaults?.[tierHint]) {
      const c = makeCandidate(loadedProjectRouting.tierDefaults[tierHint], "project-default", null, effectiveEffort);
      if (c) {
        rawCandidates.push(c);
        matchedProj = true;
        notes.push(`tierDefaults.${tierHint}`);
      }
    }
    resolutionTrace.push({
      tier: "project-default",
      source: projSource,
      matched: matchedProj,
      ...(notes.length > 0 ? { note: `Matched ${notes.join(", ")}` } : {}),
    });
  } else {
    resolutionTrace.push({
      tier: "project-default",
      source: projSource,
      matched: false,
      note: "Project routing config not present",
    });
  }

  // Fail closed if caller explicitly requested a named routingProfile that no config tier defines
  if (effectiveProfile && !matchedProfileAnywhere) {
    const avail = [...availableProfilesSet].sort();
    const err = new Error(
      `[MODEL_ROUTE_UNRESOLVED] Unknown routing profile '${effectiveProfile}' for role '${roleId}'.` +
        (avail.length > 0 ? ` Available profiles: ${avail.join(", ")}.` : " No named profiles are configured for this role.")
    );
    err.code = "MODEL_ROUTE_UNRESOLVED";
    err.details = { roleId, requestedProfile: effectiveProfile, availableProfiles: avail, resolutionTrace };
    throw err;
  }

  // Tier 3b: role-hint (roleSpec.modelPreferences.fallbackHints[])
  const roleHints = Array.isArray(roleSpec?.modelPreferences?.fallbackHints)
    ? roleSpec.modelPreferences.fallbackHints
    : [];
  if (roleHints.length > 0) {
    for (const h of roleHints) {
      const c = makeCandidate(h, "role-hint", "Role spec fallbackHint", effectiveEffort);
      if (c) rawCandidates.push(c);
    }
    resolutionTrace.push({
      tier: "role-hint",
      source: `role:${roleId}`,
      matched: true,
      note: `Loaded ${roleHints.length} fallbackHint(s)`,
    });
  }

  // Deduplicate ordered chain while preserving precedence
  const deduped = [];
  const seen = new Set();
  for (const c of rawCandidates) {
    const sig = `${c.provider}|${c.model}|${JSON.stringify(c.options || {})}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    deduped.push(c);
  }

  const unavailableSet = new Set(unavailableTargets);
  const available = [];
  const skipped = [];

  for (const cand of deduped) {
    const chk = checkCandidateAvailability(cand, { userModels, runtimeQuota, unavailableSet, nowMs });
    if (!chk.available) {
      skipped.push({
        provider: cand.provider,
        model: cand.model,
        resolvedFrom: cand.resolvedFrom,
        reason: chk.reason,
      });
      continue;
    }
    available.push(cand);
  }

  if (available.length === 0) {
    const err = new Error(
      `[MODEL_ROUTE_UNRESOLVED] No available model target for role '${roleId}' (evaluated ${deduped.length} candidate(s), skipped ${skipped.length}).`
    );
    err.code = "MODEL_ROUTE_UNRESOLVED";
    err.details = { roleId, skipped, resolutionTrace };
    throw err;
  }

  const [primary, ...rest] = available;
  const target = {
    provider: primary.provider,
    model: primary.model,
    options: primary.options || {},
    resolvedFrom: skipped.length > 0 && primary.resolvedFrom !== "per-run" ? "fallback" : primary.resolvedFrom,
    ...(skipped.length > 0
      ? { fallbackReason: `Skipped ${skipped.map((s) => `${s.provider}:${s.model}(${s.reason})`).join(", ")}` }
      : primary.fallbackReason
      ? { fallbackReason: primary.fallbackReason }
      : {}),
  };

  const fallbackTargets = rest.map((fb) => ({
    provider: fb.provider,
    model: fb.model,
    options: fb.options || {},
    resolvedFrom: fb.resolvedFrom === "per-run" ? "fallback" : fb.resolvedFrom,
    ...(fb.fallbackReason ? { fallbackReason: fb.fallbackReason } : {}),
  }));

  return {
    target,
    fallbackTargets,
    resolutionTrace,
    skippedCandidates: skipped,
  };
}
