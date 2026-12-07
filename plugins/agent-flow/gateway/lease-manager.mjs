/**
 * Scoped Capability Gateway — Step-Scoped LeaseManager.
 *
 * Security invariants:
 * - Tokens have format `fls.<runId>.<24hex>` generated via `crypto.randomBytes(12)`.
 * - Plaintext tokens are NEVER persisted to disk; only `tokenHash = sha256Hex(token)`
 *   is written under `<runsDir>/<runId>/leases.json` using `withStateLock` + `writeJsonAtomic`.
 * - Verification uses `crypto.timingSafeEqual` on 32-byte SHA-256 digests and enforces
 *   `runId` path safety (`assertSafeId` + `isPathInsideRoot`), revocation, TTL expiry,
 *   action allowlist, and atomic call budget consumption.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  canonicalJson,
  isPathInsideRoot,
  readJsonSafe,
  sha256Digest,
  sha256Hex,
  withStateLock,
  writeJsonAtomic,
} from "../core/dispatch-bridge.mjs";
import { assertSafeId } from "../core/registry.mjs";

const TOKEN_RE = /^fls\.(.+)\.([0-9a-f]{24})$/;
const DEFAULT_MAX_CALLS = 16;
const DEFAULT_TTL_MS = 300_000;

function tryCanonicalPath(p) {
  if (typeof p !== "string" || !p.trim()) return null;
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function tryFileDigest(filePath) {
  if (!filePath) return null;
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return `sha256:${sha256Hex(fs.readFileSync(filePath))}`;
    }
  } catch {}
  return null;
}

const SCRIPT_EXT_RE = /\.(?:mjs|cjs|js|ts|py|cmd|bat|ps1|sh|rb|pl|exe)$/i;
const INLINE_CODE_FLAG_RE = /^(?:-e|--eval|-p|--print|-c)$/;

function resolveScriptLikePath(raw, baseDirs = [], { isCommand = false } = {}) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (path.isAbsolute(s)) {
    if (!isCommand && !SCRIPT_EXT_RE.test(s)) return null;
    const canon = tryCanonicalPath(s);
    return { resolved: canon, digest: tryFileDigest(canon) };
  }
  const looksLikeScriptPath = isCommand
    ? s.startsWith("./") ||
      s.startsWith("../") ||
      s.startsWith(".\\") ||
      s.startsWith("..\\") ||
      s.includes("/") ||
      s.includes("\\") ||
      SCRIPT_EXT_RE.test(s)
    : SCRIPT_EXT_RE.test(s);
  if (!looksLikeScriptPath) return null;
  for (const base of baseDirs.filter(Boolean)) {
    const candidate = path.resolve(base, s);
    if (fs.existsSync(candidate)) {
      const canon = tryCanonicalPath(candidate);
      return { resolved: canon, digest: tryFileDigest(canon) };
    }
  }
  const firstBase = baseDirs.find(Boolean);
  if (firstBase) {
    const canon = tryCanonicalPath(path.resolve(firstBase, s));
    return { resolved: canon, digest: tryFileDigest(canon) };
  }
  return null;
}

function hashScriptArgs(args, baseDirs) {
  let seenInlineCode = false;
  return args.map((arg) => {
    const s = String(arg ?? "");
    if (seenInlineCode) return s;
    if (INLINE_CODE_FLAG_RE.test(s.trim())) {
      seenInlineCode = true;
      return s;
    }
    const info = resolveScriptLikePath(s, baseDirs, { isCommand: false });
    if (info) return { arg: s, ...info };
    return s;
  });
}

export function computeActionDigest(action, serverConfig = null, { workspaceDir = null } = {}) {
  if (!action || typeof action !== "object") return null;
  const actionSource = tryCanonicalPath(action._source);
  const actionBaseDir = actionSource ? path.dirname(actionSource) : null;
  const absWs = workspaceDir ? tryCanonicalPath(workspaceDir) : null;
  const cleanAction = { ...action };
  delete cleanAction._source;
  delete cleanAction._scope;

  let resolvedModuleEntry = null;
  let moduleEntryDigest = null;
  if (action.transport === "module" && typeof action.entry === "string" && action.entry.trim()) {
    const absEntry = path.isAbsolute(action.entry)
      ? action.entry
      : actionBaseDir
        ? path.resolve(actionBaseDir, action.entry)
        : absWs
          ? path.resolve(absWs, action.entry)
          : path.resolve(action.entry);
    resolvedModuleEntry = tryCanonicalPath(absEntry);
    moduleEntryDigest = tryFileDigest(resolvedModuleEntry);
  }

  const resolveCwdBase = (rawCwd) => {
    if (typeof rawCwd !== "string" || !rawCwd.trim()) return null;
    const trimmed = rawCwd.trim();
    if (path.isAbsolute(trimmed)) return tryCanonicalPath(trimmed);
    const anchor = absWs || actionBaseDir;
    return anchor ? tryCanonicalPath(path.resolve(anchor, trimmed)) : tryCanonicalPath(trimmed);
  };
  const actionCwd = resolveCwdBase(action.cwd);

  let resolvedCliCommand = null;
  let resolvedCliArgs = null;
  if (action.transport === "cli") {
    const cliBaseDirs = [actionCwd, actionBaseDir, absWs];
    const cliCmdRaw =
      typeof action.command === "string" && action.command.trim()
        ? action.command
        : typeof action.bin === "string" && action.bin.trim()
          ? action.bin
          : null;
    if (cliCmdRaw) {
      const cmdInfo = resolveScriptLikePath(cliCmdRaw, cliBaseDirs, { isCommand: true });
      if (cmdInfo) resolvedCliCommand = cmdInfo;
    }
    if (Array.isArray(action.args)) {
      resolvedCliArgs = hashScriptArgs(action.args, cliBaseDirs);
    }
  }

  const effectiveServer =
    serverConfig && typeof serverConfig === "object"
      ? serverConfig
      : action.server && typeof action.server === "object"
        ? action.server
        : null;

  let cleanServer = null;
  let serverSource = null;
  let resolvedServerCommand = null;
  let resolvedServerArgs = null;
  if (effectiveServer) {
    serverSource = tryCanonicalPath(effectiveServer._source);
    const srvBaseDir = serverSource ? path.dirname(serverSource) : actionBaseDir;
    const srvCwd = resolveCwdBase(effectiveServer.cwd);
    const baseDirs = [srvCwd, srvBaseDir, actionCwd, absWs];
    cleanServer = { ...effectiveServer };
    delete cleanServer._source;
    delete cleanServer._scope;
    if (typeof effectiveServer.command === "string" && effectiveServer.command.trim()) {
      const cmdInfo = resolveScriptLikePath(effectiveServer.command, baseDirs, { isCommand: true });
      if (cmdInfo) resolvedServerCommand = cmdInfo;
    }
    if (Array.isArray(effectiveServer.args)) {
      resolvedServerArgs = hashScriptArgs(effectiveServer.args, baseDirs);
    }
  }

  return sha256Digest(
    canonicalJson({
      action: cleanAction,
      actionSource,
      resolvedModuleEntry,
      moduleEntryDigest,
      resolvedCliCommand,
      resolvedCliArgs,
      serverConfig: cleanServer,
      serverSource,
      resolvedServerCommand,
      resolvedServerArgs,
    })
  );
}

export function parseLeaseToken(token) {
  if (typeof token !== "string") return null;
  const m = TOKEN_RE.exec(token.trim());
  if (!m) return null;
  const runId = m[1];
  const nonce = m[2];
  try {
    assertSafeId(runId, "runId");
  } catch {
    return null;
  }
  return { runId, nonce, token: token.trim() };
}

function constantTimeHashMatch(storedHex, candidateBuf) {
  if (typeof storedHex !== "string" || storedHex.length !== 64) return false;
  let storedBuf;
  try {
    storedBuf = Buffer.from(storedHex, "hex");
  } catch {
    return false;
  }
  if (storedBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(storedBuf, candidateBuf);
}

function sanitizeRecordForReturn(rec) {
  return {
    leaseId: rec.leaseId,
    runId: rec.runId,
    stepId: rec.stepId,
    allowedActions: Array.isArray(rec.allowedActions) ? [...rec.allowedActions] : [],
    policies: Array.isArray(rec.policies) ? [...rec.policies] : [],
    actionDigests:
      rec.actionDigests && typeof rec.actionDigests === "object" ? { ...rec.actionDigests } : {},
    maxCalls: rec.maxCalls,
    callsUsed: rec.callsUsed,
    workspaceDir: rec.workspaceDir ?? null,
    metadata: rec.metadata && typeof rec.metadata === "object" ? { ...rec.metadata } : {},
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    revoked: Boolean(rec.revoked),
    revokedAt: rec.revokedAt ?? null,
    lastUsedAt: rec.lastUsedAt ?? null,
  };
}

export class LeaseManager {
  constructor({ runsDir, defaultWorkspaceDir = null } = {}) {
    if (!runsDir || typeof runsDir !== "string") {
      throw new Error("LeaseManager requires a non-empty 'runsDir'.");
    }
    this.runsDir = path.resolve(runsDir);
    this.defaultWorkspaceDir = defaultWorkspaceDir ? path.resolve(defaultWorkspaceDir) : null;
  }

  _resolveRunPaths(runId) {
    assertSafeId(runId, "runId");
    const runDir = path.resolve(path.join(this.runsDir, runId));
    if (!isPathInsideRoot(runDir, this.runsDir)) {
      const err = new Error(`[UNTRUSTED_STATE_DIR] Run directory escapes runsDir for runId '${runId}'.`);
      err.code = "UNTRUSTED_STATE_DIR";
      throw err;
    }
    return {
      runDir,
      leasesPath: path.join(runDir, "leases.json"),
      lockPath: path.join(runDir, "leases.lk"),
    };
  }

  _readStore(leasesPath) {
    const raw = readJsonSafe(leasesPath, null);
    if (raw && typeof raw === "object" && Array.isArray(raw.leases)) {
      return raw;
    }
    return { schema: "flow-leases/v1", leases: [] };
  }

  mintLease({
    runId,
    stepId = "step",
    allowedActions = [],
    policies = [],
    actionDigests = {},
    maxCalls = DEFAULT_MAX_CALLS,
    ttlMs = DEFAULT_TTL_MS,
    workspaceDir = null,
    metadata = {},
  } = {}) {
    const { runDir, leasesPath, lockPath } = this._resolveRunPaths(runId);
    fs.mkdirSync(runDir, { recursive: true });

    const effectiveMaxCalls =
      Number.isFinite(Number(maxCalls)) && Number(maxCalls) > 0
        ? Math.floor(Number(maxCalls))
        : DEFAULT_MAX_CALLS;
    const effectiveTtlMs =
      Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
        ? Math.floor(Number(ttlMs))
        : DEFAULT_TTL_MS;

    const normalizedAllowed = [
      ...new Set(
        (Array.isArray(allowedActions) ? allowedActions : [])
          .map((a) => String(a || "").trim())
          .filter(Boolean)
      ),
    ];

    const nonce = crypto.randomBytes(12).toString("hex");
    const token = `fls.${runId}.${nonce}`;
    const tokenHash = sha256Hex(token);
    const leaseId = `ls_${crypto.randomBytes(6).toString("hex")}`;
    const nowMs = Date.now();
    const expiresAtMs = nowMs + effectiveTtlMs;
    const resolvedWorkspace = workspaceDir
      ? path.resolve(workspaceDir)
      : this.defaultWorkspaceDir;

    const normalizedPolicies = [
      ...new Set(
        (Array.isArray(policies) ? policies : [])
          .filter((p) => typeof p === "string" && p.trim().length > 0)
          .map((p) => p.trim())
      ),
    ];
    const normalizedDigests =
      actionDigests && typeof actionDigests === "object" && !Array.isArray(actionDigests)
        ? { ...actionDigests }
        : {};

    const record = {
      leaseId,
      runId,
      stepId: String(stepId || "step"),
      tokenHash,
      allowedActions: normalizedAllowed,
      policies: normalizedPolicies,
      actionDigests: normalizedDigests,
      maxCalls: effectiveMaxCalls,
      callsUsed: 0,
      workspaceDir: resolvedWorkspace,
      metadata: metadata && typeof metadata === "object" ? { ...metadata } : {},
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      revoked: false,
      revokedAt: null,
      lastUsedAt: null,
    };

    withStateLock(lockPath, () => {
      const store = this._readStore(leasesPath);
      store.leases.push(record);
      writeJsonAtomic(leasesPath, store);
    });

    return {
      leaseId,
      id: leaseId,
      token,
      runId,
      stepId: record.stepId,
      allowedActions: [...record.allowedActions],
      policies: [...record.policies],
      actionDigests: { ...record.actionDigests },
      maxCalls: record.maxCalls,
      expiresAt: record.expiresAt,
      workspaceDir: record.workspaceDir,
    };
  }

  verifyAndConsumeLease(token, actionId, { nowMs = Date.now() } = {}) {
    const parsed = parseLeaseToken(token);
    if (!parsed) {
      return {
        ok: false,
        code: "LEASE_INVALID",
        error: "Malformed or invalid lease token.",
      };
    }

    let paths;
    try {
      paths = this._resolveRunPaths(parsed.runId);
    } catch (err) {
      return {
        ok: false,
        code: "LEASE_INVALID",
        error: err?.message || "Invalid runId in lease token.",
      };
    }

    if (!fs.existsSync(paths.leasesPath)) {
      return {
        ok: false,
        code: "LEASE_INVALID",
        error: "Lease token not recognized.",
      };
    }

    const candidateHashBuf = Buffer.from(sha256Hex(parsed.token), "hex");

    return withStateLock(paths.lockPath, () => {
      const store = this._readStore(paths.leasesPath);
      let matched = null;
      for (const rec of store.leases) {
        if (constantTimeHashMatch(rec?.tokenHash, candidateHashBuf)) {
          matched = rec;
        }
      }

      if (!matched) {
        return {
          ok: false,
          code: "LEASE_INVALID",
          error: "Lease token not recognized.",
        };
      }

      if (matched.revoked === true) {
        return {
          ok: false,
          code: "LEASE_REVOKED",
          error: `Lease '${matched.leaseId}' has been revoked.`,
          leaseId: matched.leaseId,
        };
      }

      const expMs =
        typeof matched.expiresAtMs === "number"
          ? matched.expiresAtMs
          : Date.parse(matched.expiresAt);
      if (!Number.isFinite(expMs) || nowMs >= expMs) {
        return {
          ok: false,
          code: "LEASE_EXPIRED",
          error: `Lease '${matched.leaseId}' expired at ${matched.expiresAt}.`,
          leaseId: matched.leaseId,
        };
      }

      const reqAction = typeof actionId === "string" ? actionId.trim() : "";
      if (!reqAction || !Array.isArray(matched.allowedActions) || !matched.allowedActions.includes(reqAction)) {
        return {
          ok: false,
          code: "LEASE_ACTION_DENIED",
          error: `Action '${reqAction}' is not in lease allowlist [${(matched.allowedActions || []).join(", ")}].`,
          leaseId: matched.leaseId,
          allowedActions: [...(matched.allowedActions || [])],
        };
      }

      if (matched.callsUsed >= matched.maxCalls) {
        return {
          ok: false,
          code: "LEASE_BUDGET_EXCEEDED",
          error: `Lease '${matched.leaseId}' exceeded call budget (${matched.maxCalls}).`,
          leaseId: matched.leaseId,
          callsUsed: matched.callsUsed,
          maxCalls: matched.maxCalls,
        };
      }

      matched.callsUsed += 1;
      matched.lastUsedAt = new Date(nowMs).toISOString();
      writeJsonAtomic(paths.leasesPath, store);

      return {
        ok: true,
        lease: sanitizeRecordForReturn(matched),
        callsRemaining: Math.max(0, matched.maxCalls - matched.callsUsed),
      };
    });
  }

  /**
   * Revokes a lease. Supports BOTH:
   *  - `revokeLease(runId, leaseId)`
   *  - `revokeLease(token)` (single-arg convenience used by FlowEngine `finally` cleanup)
   */
  revokeLease(runIdOrToken, leaseId = null) {
    let runId = null;
    let targetLeaseId = leaseId;
    let tokenHashBuf = null;

    if (leaseId === null || leaseId === undefined) {
      const parsed = parseLeaseToken(runIdOrToken);
      if (!parsed) {
        return { ok: false, revoked: false, code: "LEASE_INVALID", error: "Invalid lease token." };
      }
      runId = parsed.runId;
      tokenHashBuf = Buffer.from(sha256Hex(parsed.token), "hex");
    } else {
      runId = runIdOrToken;
      if (typeof leaseId === "string" && leaseId.startsWith("fls.")) {
        const parsed = parseLeaseToken(leaseId);
        if (parsed) {
          tokenHashBuf = Buffer.from(sha256Hex(parsed.token), "hex");
          targetLeaseId = null;
        }
      }
    }

    const paths = this._resolveRunPaths(runId);
    if (!fs.existsSync(paths.leasesPath)) {
      return { ok: true, revoked: false, runId, leaseId: targetLeaseId ?? null };
    }

    return withStateLock(paths.lockPath, () => {
      const store = this._readStore(paths.leasesPath);
      let revoked = false;
      let resolvedLeaseId = targetLeaseId ?? null;

      for (const rec of store.leases) {
        const hit = tokenHashBuf
          ? constantTimeHashMatch(rec?.tokenHash, tokenHashBuf)
          : rec?.leaseId === targetLeaseId;
        if (hit) {
          resolvedLeaseId = rec.leaseId;
          if (!rec.revoked) {
            rec.revoked = true;
            rec.revokedAt = new Date().toISOString();
            revoked = true;
          }
        }
      }

      if (revoked) {
        writeJsonAtomic(paths.leasesPath, store);
      }

      return { ok: true, revoked, runId, leaseId: resolvedLeaseId };
    });
  }

  revokeStepLeases(runId, stepId) {
    const paths = this._resolveRunPaths(runId);
    if (!fs.existsSync(paths.leasesPath)) {
      return { ok: true, runId, stepId, revokedCount: 0 };
    }

    return withStateLock(paths.lockPath, () => {
      const store = this._readStore(paths.leasesPath);
      let revokedCount = 0;
      const nowIso = new Date().toISOString();
      for (const rec of store.leases) {
        if (rec?.stepId === stepId && !rec.revoked) {
          rec.revoked = true;
          rec.revokedAt = nowIso;
          revokedCount += 1;
        }
      }
      if (revokedCount > 0) {
        writeJsonAtomic(paths.leasesPath, store);
      }
      return { ok: true, runId, stepId, revokedCount };
    });
  }

  listLeases(runId) {
    const paths = this._resolveRunPaths(runId);
    if (!fs.existsSync(paths.leasesPath)) return [];
    const store = this._readStore(paths.leasesPath);
    return store.leases.map(sanitizeRecordForReturn);
  }
}
