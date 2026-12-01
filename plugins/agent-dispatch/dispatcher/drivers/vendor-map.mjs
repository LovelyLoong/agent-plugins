/**
 * Vendor Resolution & Cross-Vendor Recommendation Utilities (provider-aware driver layer).
 *
 * Distinguishes model VENDORS (`openai` / `anthropic` / `google`) rather than CLI names,
 * so multi-vendor wrapper CLIs (such as `agy` serving both Claude and Gemini models) accurately
 * participate in cross-vendor blind review.
 */

const MODEL_VENDOR_PATTERNS = [
  { vendor: "anthropic", re: /(?:^|[-_/:])claude(?:[-_.\d]|$)|sonnet|opus|haiku/i },
  { vendor: "google", re: /(?:^|[-_/:])gemini(?:[-_.\d]|$)|gemma/i },
  { vendor: "openai", re: /(?:^|[-_/:])(?:gpt|codex|o1|o3|o4)(?:[-_.\d]|$)/i },
];

const PROVIDER_VENDOR_MAP = Object.freeze({
  anthropic: "anthropic",
  claude: "anthropic",
  openai: "openai",
  codex: "openai",
  gpt: "openai",
  google: "google",
  gemini: "google",
});

export function inferModelVendor({ provider = null, model = null, vendor = null } = {}) {
  if (typeof vendor === "string" && vendor.trim().length > 0) {
    return vendor.trim().toLowerCase();
  }
  const m = typeof model === "string" ? model.trim() : "";
  if (m) {
    for (const rule of MODEL_VENDOR_PATTERNS) {
      if (rule.re.test(m)) return rule.vendor;
    }
  }
  const p = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  if (p && Object.prototype.hasOwnProperty.call(PROVIDER_VENDOR_MAP, p)) {
    return PROVIDER_VENDOR_MAP[p];
  }
  if (p) return p;
  return "unknown";
}

export function inferHostVendor({
  host = null,
  hostVendor = null,
  model = null,
  provider = null,
  env = process.env,
} = {}) {
  if (typeof hostVendor === "string" && hostVendor.trim().length > 0) {
    return hostVendor.trim().toLowerCase();
  }
  if (model || provider) {
    const inferred = inferModelVendor({ provider, model });
    if (inferred !== "unknown") return inferred;
  }
  const h = typeof host === "string" ? host.trim().toLowerCase() : "";
  if (h === "claude" || h === "claude-code") return "anthropic";
  if (h === "codex" || h === "codex-cli") return "openai";
  if (h === "antigravity" || h === "agy" || h === "gemini" || h === "gemini-cli") return "google";

  if (env && typeof env === "object") {
    const keys = Object.keys(env);
    const hasKey = (re) => keys.some((k) => re.test(k) && String(env[k] ?? "").trim().length > 0);
    if (hasKey(/^(?:CLAUDECODE|CLAUDE_CODE_ENTRYPOINT)$/i)) return "anthropic";
    if (hasKey(/^(?:CODEX_CI|CODEX_THREAD_ID|CODEX_SANDBOX|OPENAI_CODEX_.*)$/i)) return "openai";
    if (hasKey(/^(?:ANTIGRAVITY_.*|GEMINI_CLI_.*)$/i)) return "google";
  }
  return "unknown";
}

function collectConfiguredTargets(capabilities) {
  const availableDrivers = new Set(
    (capabilities?.drivers || []).filter((d) => d.available).map((d) => d.id)
  );
  const providerDriverMap = new Map();
  for (const d of capabilities?.drivers || []) {
    if (!d.available) continue;
    for (const p of d.supportsProviders || []) {
      if (!providerDriverMap.has(p)) providerDriverMap.set(p, d.id);
    }
  }

  const rawTargets = [];
  const pushTarget = (entry, source) => {
    if (!entry || typeof entry !== "object" || !entry.provider || !entry.model) return;
    const provider = String(entry.provider);
    const model = String(entry.model);
    if (!providerDriverMap.has(provider) && !availableDrivers.has(entry.driver)) return;
    rawTargets.push({
      provider,
      model,
      target: `${provider}:${model}`,
      vendor: inferModelVendor({ provider, model, vendor: entry.vendor }),
      source,
    });
  };

  if (Array.isArray(capabilities?.roles)) {
    for (const r of capabilities.roles) {
      if (!r || typeof r !== "object") continue;
      const roleId = r.id || "role";
      if (r.resolved?.target) pushTarget(r.resolved.target, `role:${roleId}.primary`);
      for (const fb of r.resolved?.fallbackTargets || []) pushTarget(fb, `role:${roleId}.fallback`);
      for (const [profName, prof] of Object.entries(r.profiles || {})) {
        if (prof?.target) pushTarget(prof.target, `role:${roleId}.profile:${profName}`);
      }
    }
  }
  for (const [roleId, r] of Object.entries(capabilities?.recommendations?.roles || {})) {
    pushTarget(r.primary, `role:${roleId}.primary`);
    for (const fb of r.fallbacks || []) pushTarget(fb, `role:${roleId}.fallback`);
    for (const [profName, prof] of Object.entries(r.profiles || {})) {
      pushTarget(prof?.primary || prof, `role:${roleId}.profile:${profName}`);
      for (const fb of prof?.fallbacks || []) pushTarget(fb, `role:${roleId}.profile:${profName}.fallback`);
    }
  }
  const tierMap = capabilities?.tierDefaults || capabilities?.recommendations?.tierDefaults || {};
  for (const [tier, entry] of Object.entries(tierMap)) {
    pushTarget(entry, `tier:${tier}`);
  }

  // Deduplicate by target string preserving priority order
  const seen = new Set();
  const deduped = [];
  for (const t of rawTargets) {
    if (seen.has(t.target)) continue;
    seen.add(t.target);
    deduped.push(t);
  }
  return deduped;
}

export function selectCrossVendorRecommendation({ hostVendor = "unknown", capabilities = null, policy = null } = {}) {
  const configured = collectConfiguredTargets(capabilities);
  const rawPrefs = policy?.vendor?.preferredReviewersByHostVendor?.[hostVendor];
  const prefs = Array.isArray(rawPrefs) ? rawPrefs : [];
  const cross = configured.filter((t) => t.vendor !== "unknown" && t.vendor !== hostVendor);
  const same = configured.filter((t) => t.vendor === hostVendor || t.vendor === "unknown");

  const scoreByPref = (t) => {
    const idx = prefs.indexOf(t.vendor);
    return idx >= 0 ? idx : prefs.length + 10;
  };
  cross.sort((a, b) => scoreByPref(a) - scoreByPref(b));

  const recommended = cross[0] || same[0] || null;
  return {
    hostVendor,
    hasCrossVendor: cross.length > 0,
    hasAnyAvailable: configured.length > 0,
    crossVendorTargets: cross,
    sameVendorTargets: same,
    recommendedTarget: recommended ? recommended.target : null,
    recommendedVendor: recommended ? recommended.vendor : null,
  };
}
