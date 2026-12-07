/**
 * Built-in module action: mod.anonymize
 *
 * Blind-anonymizes multi-model proposals stored on the blackboard (or passed directly)
 * into neutral labels ("Proposal A", "Proposal B", "Proposal C", ...) while preserving
 * a separate provenance mapping so downstream synthesis remains blind to model identity.
 */

const IDENTITY_FIELDS = new Set([
  "model",
  "provider",
  "vendor",
  "author",
  "harness",
  "target",
  "roleId",
]);

function codepointCmp(a, b) {
  const sa = String(a);
  const sb = String(b);
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

function makeLabel(prefix, index) {
  if (index >= 0 && index < 26) {
    return `${prefix} ${String.fromCharCode(65 + index)}`;
  }
  return `${prefix} ${index + 1}`;
}

function stripIdentity(value, preserveFields = false) {
  if (preserveFields || value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (IDENTITY_FIELDS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

export default async function anonymizeProposals(input = {}, ctx = {}) {
  const labelPrefix = typeof input.labelPrefix === "string" && input.labelPrefix.trim()
    ? input.labelPrefix.trim()
    : "Proposal";
  const preserveFields = input.preserveFields === true;
  const blackboard = ctx?.blackboard || null;

  const records = [];

  if (Array.isArray(input.items)) {
    for (let i = 0; i < input.items.length; i++) {
      const entry = input.items[i];
      records.push({
        key: `item_${i}`,
        ref: null,
        raw: entry,
      });
    }
  } else if (blackboard) {
    const allKeys = Object.keys(blackboard.entries || {});
    let selectedKeys;
    if (Array.isArray(input.keys) && input.keys.length > 0) {
      selectedKeys = input.keys.filter((k) => Boolean(blackboard.getRef(k)));
    } else {
      const prefix = typeof input.prefix === "string" && input.prefix.length > 0
        ? input.prefix
        : "diverge_";
      selectedKeys = allKeys.filter((k) => k.startsWith(prefix)).sort(codepointCmp);
    }

    for (const key of selectedKeys) {
      const ref = blackboard.getRef(key);
      const raw = blackboard.readContent(key);
      records.push({ key, ref, raw });
    }
  }

  const anonymized = [];
  const mapping = {};

  for (let i = 0; i < records.length; i++) {
    const { key, ref, raw } = records[i];
    const label = makeLabel(labelPrefix, i);
    const content = stripIdentity(raw, preserveFields);

    anonymized.push({
      label,
      ref: ref?.uri || null,
      sha256: ref?.sha256 || null,
      content,
    });

    mapping[label] = {
      key,
      ref: ref?.uri || null,
      sha256: ref?.sha256 || null,
      producer: ref?.producer || null,
      model: raw && typeof raw === "object" && !Array.isArray(raw) ? (raw.model ?? null) : null,
      provider: raw && typeof raw === "object" && !Array.isArray(raw) ? (raw.provider ?? null) : null,
    };
  }

  if (blackboard && typeof blackboard.put === "function") {
    const mappingKey =
      typeof input.mappingKey === "string" && input.mappingKey.trim()
        ? input.mappingKey.trim()
        : `${ctx?.stepId || "anonymize"}_mapping`;
    const mappingRef = blackboard.put(mappingKey, mapping, {
      producer: ctx?.stepId || "mod.anonymize",
      summary: `Blinded provenance mapping (${anonymized.length} proposals)`,
    });
    return {
      count: anonymized.length,
      labels: anonymized.map((a) => a.label),
      anonymized,
      mappingKey,
      mappingRef,
    };
  }

  return {
    count: anonymized.length,
    labels: anonymized.map((a) => a.label),
    anonymized,
    mapping,
  };
}
