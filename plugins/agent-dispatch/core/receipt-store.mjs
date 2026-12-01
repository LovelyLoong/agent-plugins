/**
 * Universal Tamper-Evident External Attestation Receipt Store.
 *
 * Security invariants:
 *   - Rejects any receipt store located inside the repository working tree (UNTRUSTED_RECEIPT).
 *   - Uses SHA-256 hash-chain (integrity.recordSha256 + integrity.prevRecordSha256) under withStateLock.
 *   - Reverse-scans the ENTIRE receipts.jsonl file (NO slice(-300/-500) truncation cliff).
 *   - Validates written receipts against tools/agent-wf/schemas/attestation-receipt.schema.json.
 *   - Zero domain-specific tool names hardcoded; maps storeId generically via env or PascalCase folder.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateByName } from "../schemas/schema-validator.mjs";
import { withStateLock } from "./fs-lock.mjs";
import { canonicalJson, computeRepoKey, normKey, normSlash, sha256Digest } from "./workspace-hash.mjs";

function storeIdToEnvPrefix(storeId) {
  return String(storeId).toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

function storeIdToDirName(storeId) {
  return String(storeId)
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

export function isPathInsideRoot(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  const candKey = normKey(candidatePath);
  const rootKey = normKey(rootPath);
  return candKey === rootKey || candKey.startsWith(`${rootKey}/`);
}

export function resolveStoreBaseDir(storeId, { storeDirs = {}, env = process.env } = {}) {
  if (storeDirs && storeDirs[storeId]) {
    return path.resolve(storeDirs[storeId]);
  }
  if (env.AGENT_WF_STORE_DIRS) {
    try {
      const parsed = JSON.parse(env.AGENT_WF_STORE_DIRS);
      if (parsed && parsed[storeId]) return path.resolve(parsed[storeId]);
    } catch {}
  }
  const envPrefix = storeIdToEnvPrefix(storeId);
  if (env[`${envPrefix}_RECEIPT_DIR`]) {
    return path.resolve(env[`${envPrefix}_RECEIPT_DIR`]);
  }
  if (env[`${envPrefix}_STATE_DIR`]) {
    return path.resolve(env[`${envPrefix}_STATE_DIR`]);
  }
  if (storeId === "attest-run" && env.AGENT_WF_RECEIPT_DIR) {
    return path.resolve(env.AGENT_WF_RECEIPT_DIR);
  }
  const baseRoot =
    env.LOCALAPPDATA ||
    (process.platform === "win32"
      ? path.join(os.homedir(), "AppData", "Local")
      : path.join(os.homedir(), ".local", "share"));
  return path.join(baseRoot, storeIdToDirName(storeId));
}

export function resolveStoreRepoDir(storeId, mainRepoRoot, opts = {}) {
  const baseDir = resolveStoreBaseDir(storeId, opts);
  const repoKey = computeRepoKey(mainRepoRoot);
  return path.join(baseDir, repoKey);
}

export function assertStoreOutsideRepo(storeDir, mainRepoRoot, cwdRoot = null) {
  if (isPathInsideRoot(storeDir, mainRepoRoot) || (cwdRoot && isPathInsideRoot(storeDir, cwdRoot))) {
    const err = new Error(
      `[UNTRUSTED_RECEIPT] Receipt store '${normSlash(storeDir)}' must live outside repository tree '${normSlash(mainRepoRoot)}'.`
    );
    err.code = "UNTRUSTED_RECEIPT";
    throw err;
  }
}

export function computeRecordSha256(receipt) {
  const copy = { ...receipt };
  delete copy.integrity;
  return sha256Digest(Buffer.from(canonicalJson(copy), "utf8"));
}

function readAllLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
}

export function appendAttestationReceipt({
  storeId,
  mainRepoRoot,
  cwdRoot = null,
  storeDirs = {},
  env = process.env,
  receiptWithoutIntegrity,
}) {
  const repoDir = resolveStoreRepoDir(storeId, mainRepoRoot, { storeDirs, env });
  assertStoreOutsideRepo(repoDir, mainRepoRoot, cwdRoot);
  fs.mkdirSync(repoDir, { recursive: true });

  return withStateLock(repoDir, () => {
    const journalPath = path.join(repoDir, "receipts.jsonl");
    const existingLines = readAllLines(journalPath);
    let prevRecordSha256 = null;
    for (let i = existingLines.length - 1; i >= 0; i--) {
      try {
        const last = JSON.parse(existingLines[i]);
        if (last?.integrity?.recordSha256) {
          prevRecordSha256 = last.integrity.recordSha256;
          break;
        }
      } catch {}
    }

    const recordSha256 = computeRecordSha256(receiptWithoutIntegrity);
    const fullReceipt = {
      ...receiptWithoutIntegrity,
      integrity: {
        storeId,
        recordSha256,
        prevRecordSha256,
      },
    };

    const validation = validateByName("attestation-receipt", fullReceipt);
    if (!validation.valid) {
      const err = new Error(
        `[SCHEMA_VALIDATION_FAILED] AttestationReceipt failed schema validation: ${JSON.stringify(validation.errors)}`
      );
      err.code = "SCHEMA_VALIDATION_FAILED";
      err.details = { errors: validation.errors };
      throw err;
    }

    fs.appendFileSync(journalPath, `${JSON.stringify(fullReceipt)}\n`, "utf8");
    return {
      receipt: fullReceipt,
      journalPath: normSlash(journalPath),
      repoDir: normSlash(repoDir),
    };
  });
}

export function loadVerifiedStoreReceipts(storeId, mainRepoRoot, { cwdRoot = null, storeDirs = {}, env = process.env } = {}) {
  const repoDir = resolveStoreRepoDir(storeId, mainRepoRoot, { storeDirs, env });
  if (isPathInsideRoot(repoDir, mainRepoRoot) || (cwdRoot && isPathInsideRoot(repoDir, cwdRoot))) {
    return {
      storeId,
      repoDir: normSlash(repoDir),
      trusted: false,
      errorCode: "UNTRUSTED_RECEIPT",
      recordsById: new Map(),
    };
  }

  const journalPath = path.join(repoDir, "receipts.jsonl");
  const lines = readAllLines(journalPath);
  const parsed = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      parsed.push({ lineNo: i + 1, record: JSON.parse(lines[i]), parseError: null });
    } catch (err) {
      parsed.push({ lineNo: i + 1, record: null, parseError: err.message });
    }
  }

  // Forward chain verification across full journal (zero truncation cliff), then index latest-first
  const recordsById = new Map();
  let expectedPrev = null;
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item.record) {
      expectedPrev = null;
      continue;
    }
    const rec = item.record;
    const integrity = rec.integrity;
    let integrityValid = false;
    let integrityError = null;

    if (!integrity || typeof integrity.recordSha256 !== "string") {
      integrityError = "Missing integrity.recordSha256";
    } else {
      const recomputed = computeRecordSha256(rec);
      if (recomputed !== integrity.recordSha256) {
        integrityError = `recordSha256 mismatch (expected ${recomputed}, got ${integrity.recordSha256})`;
      } else if (integrity.prevRecordSha256 !== expectedPrev) {
        integrityError = `prevRecordSha256 chain broken at line ${item.lineNo} (expected ${expectedPrev}, got ${integrity.prevRecordSha256})`;
      } else {
        integrityValid = true;
      }
      expectedPrev = integrity.recordSha256;
    }

    if (rec.receiptId) {
      recordsById.set(rec.receiptId, {
        storeId,
        journalPath: normSlash(journalPath),
        receipt: rec,
        integrityValid,
        integrityError,
      });
    }
  }

  return {
    storeId,
    repoDir: normSlash(repoDir),
    trusted: true,
    errorCode: null,
    recordsById,
  };
}

export function findReceiptAcrossStores(receiptId, trustedStoreIds, mainRepoRoot, opts = {}) {
  const checkedStores = [];
  for (const storeId of trustedStoreIds) {
    const store = loadVerifiedStoreReceipts(storeId, mainRepoRoot, opts);
    checkedStores.push(storeId);
    if (!store.trusted) {
      return {
        found: false,
        untrustedStore: true,
        storeId,
        checkedStores,
        errorCode: "UNTRUSTED_RECEIPT",
      };
    }
    const hit = store.recordsById.get(receiptId);
    if (hit) {
      return {
        found: true,
        untrustedStore: false,
        checkedStores,
        ...hit,
      };
    }
  }
  return {
    found: false,
    untrustedStore: false,
    checkedStores,
    errorCode: "RECEIPT_NOT_FOUND",
  };
}

export function listVerifiedReceiptsAcrossStores(trustedStoreIds, mainRepoRoot, opts = {}) {
  const checkedStores = [];
  const entries = [];
  for (const storeId of trustedStoreIds) {
    const store = loadVerifiedStoreReceipts(storeId, mainRepoRoot, opts);
    checkedStores.push(storeId);
    if (!store.trusted) {
      return {
        ok: false,
        untrustedStore: true,
        storeId,
        checkedStores,
        errorCode: "UNTRUSTED_RECEIPT",
        entries: [],
      };
    }
    for (const entry of store.recordsById.values()) {
      entries.push(entry);
    }
  }
  // Prefer newest receipts first
  entries.reverse();
  return {
    ok: true,
    untrustedStore: false,
    checkedStores,
    errorCode: null,
    entries,
  };
}
