/**
 * Standalone Parallel Unity Workspace & Lease PoolBroker.
 *
 * Guarantees:
 *  - Zero coupling to any workflow engine or project framework
 *  - Strict `global (_mq) -> repo` lock order (deadlock-free)
 *  - Machine-wide cross-repo quota tracking BOTH `leased` AND `warm-idle` Unity processes + cross-repo warm eviction
 *  - Fail-closed `driver.discoverProcesses()` (propagates `PROCESS_SCAN_UNAVAILABLE`)
 *  - `taintedSlots` quarantine enforced on both `auto` and explicit slots + inspectable/clearable via `doctor`
 *  - Detached background worker (`job-worker.mjs`) for true non-blocking `submit` & real process kill on `cancel`
 *  - Multi-repo owned-lease tracking so MCP EOF cleans up leases across every repository touched by the session
 *  - Universal `AttestationReceipt v1.0.0` emission with `hashPolicyDigest`, flat `metrics`/`semantic`, & full reverse-scan lookup
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { asyncSleep, isPidAlive, withStateLock, withStateLockAsync, writeJsonAtomic } from "./fs-lock.mjs";
import { killProcessTree, normKey, normSlash, readProjectUnityVersion, resolveGitRoots } from "./process-scan.mjs";
import {
  appendAttestationReceipt,
  findReceiptById,
  getTrustedReceiptDir,
  listRecentReceipts,
} from "./receipt-store.mjs";
import {
  cleanSideEffects,
  deriveDefaultHashPolicy,
  getMachineQuotaDir,
  getRepoDataDir,
  getStateBaseDir,
  inspectSlotBorrowSafety,
  listKnownWorktrees,
  loadGlobalConfig,
  loadRepoConfig,
  loadRepoState,
  resolveUnityProjectSubdir,
  saveRepoState,
  withUnityProject,
} from "./slots.mjs";
import { ensurePoolWorktreeInitialized, resetBorrowedSlot, syncWorkingTreeToSlot } from "./sync.mjs";
import {
  adoptOrphanManagedProcessesInMemory,
  loadGlobalActive,
  reconcileGlobalActiveInMemory,
  reconcileRepoStateInMemory,
  saveGlobalActive,
  stopReservedSlotOutsideLock,
  withGlobalAndRepoLockAsync,
} from "./reaper.mjs";
import { assertValidDriver, normalizeStep } from "../drivers/driver-interface.mjs";
import { computeWorkspaceHash } from "./workspace-hash.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JOB_WORKER_PATH = path.join(__dirname, "job-worker.mjs");

export const BROKER_CODES = Object.freeze({
  LEASE_REQUIRED: "LEASE_REQUIRED",
  LEASE_BUSY: "LEASE_BUSY",
  LEASE_LOST: "LEASE_LOST",
  QUEUE_TIMEOUT: "QUEUE_TIMEOUT",
  POLICY_BLOCKED: "POLICY_BLOCKED",
  DIRTY_SLOT_PROTECTED: "DIRTY_SLOT_PROTECTED",
  SLOT_QUARANTINED: "SLOT_QUARANTINED",
  PROCESS_SCAN_UNAVAILABLE: "PROCESS_SCAN_UNAVAILABLE",
  DRIVER_UNAVAILABLE: "DRIVER_UNAVAILABLE",
  DRIVER_NOT_READY: "DRIVER_NOT_READY",
  JOB_NOT_FOUND: "JOB_NOT_FOUND",
  RECEIPT_NOT_FOUND: "RECEIPT_NOT_FOUND",
});

export function makeBrokerError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.details = details;
  return err;
}

export class PoolBroker {
  constructor({
    driver,
    stateBaseDir = null,
    receiptBaseDir = null,
    sessionId = null,
    repoConfigOverrides = {},
    globalConfigOverrides = {},
    driverInitOpts = {},
  }) {
    this.driver = assertValidDriver(driver);
    this.stateBaseDir = stateBaseDir || null;
    this.receiptBaseDir = receiptBaseDir || null;
    this.sessionId =
      sessionId ||
      process.env.UNITY_POOL_SESSION_ID ||
      `pool-sess-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    this.repoConfigOverrides = repoConfigOverrides;
    this.globalConfigOverrides = globalConfigOverrides;
    this.driverInitOpts = driverInitOpts;
    this.ownedLeases = new Map(); // leaseId -> { repo, slotId }
    this.ownedJobs = new Map(); // jobId -> { repo, jobId, workerPid, sessionId }
    this._gitRootCache = new Map(); // normKey(absDir) -> { roots, cachedAtMs }
  }

  createContext(repoOverride = null) {
    const absDir = path.resolve(repoOverride || process.cwd());
    const cacheKey = normKey(absDir);
    let roots = null;
    const cached = this._gitRootCache.get(cacheKey);
    if (
      cached &&
      Date.now() - cached.cachedAtMs < 30000 &&
      fs.existsSync(cached.roots.cwdRoot) &&
      cached.roots.mainRepoRoot &&
      fs.existsSync(path.join(cached.roots.mainRepoRoot, ".git"))
    ) {
      roots = cached.roots;
    } else {
      roots = resolveGitRoots(absDir);
      if (roots.isGitRepo && roots.mainRepoRoot) {
        this._gitRootCache.set(cacheKey, { roots, cachedAtMs: Date.now() });
      }
    }
    if (!roots.isGitRepo || !roots.mainRepoRoot) {
      throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, `Not inside a Git repository: ${repoOverride || process.cwd()}`);
    }
    const quotaDir = getMachineQuotaDir(this.stateBaseDir);
    const dataDir = getRepoDataDir(roots.mainRepoRoot, this.stateBaseDir);
    const receiptDir = getTrustedReceiptDir(roots.mainRepoRoot, this.receiptBaseDir || this.stateBaseDir);
    const globalCfg = loadGlobalConfig(quotaDir, this.globalConfigOverrides);
    const repoCfg = loadRepoConfig(dataDir, roots.mainRepoRoot, this.repoConfigOverrides);
    let project;
    try {
      project = resolveUnityProjectSubdir({
        mainRepoRoot: roots.mainRepoRoot,
        cwdRoot: roots.cwdRoot,
        hintDir: repoOverride ? absDir : null,
        configured: typeof repoCfg.projectSubdir === "string" ? repoCfg.projectSubdir : null,
      });
    } catch (err) {
      throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, err.message, err.details || {});
    }
    repoCfg.projectSubdir = project.subdir;
    const mainProjectPath = normSlash(project.subdir ? path.join(roots.mainRepoRoot, project.subdir) : roots.mainRepoRoot);
    if (!repoCfg.unityVersion) repoCfg.unityVersion = readProjectUnityVersion(mainProjectPath);
    return {
      ...roots,
      // The directory the caller passed (a Unity project subfolder or a linked worktree). Anything
      // that re-enters the broker later (background job worker, lease rollback, shutdown cleanup)
      // must pass this back: the bare main repo root is ambiguous when it holds several projects.
      repoHint: normSlash(absDir),
      quotaDir,
      dataDir,
      receiptDir,
      globalCfg,
      cfg: repoCfg,
      projectSubdir: project.subdir,
      projectSource: project.source,
      mainProjectPath,
      sessionId: this.sessionId,
    };
  }

  _resolveHashPolicy(ctx, opts = {}) {
    const hasCallerPolicy = opts.hashIgnorePaths !== undefined || opts.crlfTolerantPaths !== undefined;
    return deriveDefaultHashPolicy(
      ctx.cfg,
      hasCallerPolicy
        ? {
            ignorePaths: Array.isArray(opts.hashIgnorePaths) ? opts.hashIgnorePaths : [],
            crlfTolerantPaths: Array.isArray(opts.crlfTolerantPaths) ? opts.crlfTolerantPaths : [],
          }
        : null
    );
  }

  async _reapAndCleanIdle(ctx) {
    // Fail-closed: if discoverProcesses() throws PROCESS_SCAN_UNAVAILABLE, propagate immediately!
    const runningProcs = await this.driver.discoverProcesses();
    const stateBaseDir = getStateBaseDir(this.stateBaseDir);
    const knownSlots = listKnownWorktrees(ctx.mainRepoRoot, ctx.cfg);
    const toStop = await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
      const ga = loadGlobalActive(ctx.quotaDir);
      const rs = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      const aRes = adoptOrphanManagedProcessesInMemory(ga, rs, runningProcs, {
        stateBaseDir,
        knownSlots,
        repoRoot: ctx.mainRepoRoot,
        repoDataDir: ctx.dataDir,
        driverId: this.driver.id,
      });
      const gRes = reconcileGlobalActiveInMemory(ga, runningProcs, ctx.cfg.idleKeepaliveSeconds);
      const rRes = reconcileRepoStateInMemory(rs, ctx.cfg, runningProcs);

      const reserved = [];
      for (const item of gRes.expiredWarmIdle) {
        if (ga.slots[item.slotKey]?.state === "warm-idle") {
          ga.slots[item.slotKey].state = "stopping";
          ga.slots[item.slotKey].stopperPid = process.pid;
          reserved.push(item);
          gRes.mutated = true;
        }
      }
      if (aRes.mutatedGlobal || gRes.mutated) saveGlobalActive(ctx.quotaDir, ga);
      if (aRes.mutatedRepo || rRes.mutated) saveRepoState(ctx.dataDir, rs);
      return reserved;
    });

    if (toStop.length > 0) {
      for (const target of toStop) {
        await stopReservedSlotOutsideLock(this.driver, ctx.quotaDir, target);
      }
      return this.driver.discoverProcesses();
    }
    return runningProcs;
  }

  _pickCandidateSlot({ requestedSlot, mode, willSync, ctx, repoState, runningProcs }) {
    const slots = listKnownWorktrees(ctx.mainRepoRoot, ctx.cfg);
    const mainSlot = slots.get("main");
    const inMainCwd = normKey(ctx.cwdRoot) === normKey(ctx.mainRepoRoot);

    const existing = Object.entries(repoState.leases).find(
      ([, l]) =>
        l.sessionId === ctx.sessionId &&
        !l.releasing &&
        (!l.holderPid || l.holderPid === process.pid || !isPidAlive(l.holderPid))
    );
    if (existing && (requestedSlot === "auto" || existing[1].slotId === requestedSlot)) {
      const [existingKey, existingLease] = existing;
      if (repoState.taintedSlots && repoState.taintedSlots[existingKey]) {
        throw makeBrokerError(
          BROKER_CODES.SLOT_QUARANTINED,
          `Existing leased slot '${existingLease.slotId}' is quarantined (${repoState.taintedSlots[existingKey].reason}). Inspect and clear via unity_pool_doctor.`,
          { slotId: existingLease.slotId, leaseId: existingLease.leaseId, taint: repoState.taintedSlots[existingKey] }
        );
      }
      return {
        slot: {
          ...withUnityProject(
            { slotId: existingLease.slotId, kind: existingLease.slotKind, path: existingLease.slotPath, exists: true },
            ctx.projectSubdir
          ),
          key: existingKey,
        },
        reuseLease: true,
      };
    }

    if (requestedSlot && requestedSlot !== "auto" && requestedSlot !== "wt") {
      const explicitSlot = slots.has(requestedSlot)
        ? slots.get(requestedSlot)
        : (() => {
            const customPath = normSlash(requestedSlot);
            const customKey = normKey(customPath);
            const isMainAlias = customKey === normKey(mainSlot.path) || customKey === mainSlot.key;
            if (isMainAlias) return mainSlot;
            return withUnityProject(
              {
                slotId: `ext:${path.basename(customPath)}`,
                kind: "external-wt",
                path: customPath,
                exists: fs.existsSync(customPath),
              },
              ctx.projectSubdir
            );
          })();

      // ALWAYS enforce taintedSlots quarantine even on explicit slot requests!
      if (repoState.taintedSlots && repoState.taintedSlots[explicitSlot.key]) {
        throw makeBrokerError(
          BROKER_CODES.SLOT_QUARANTINED,
          `Slot '${explicitSlot.slotId}' is quarantined (${repoState.taintedSlots[explicitSlot.key].reason}). Inspect and clear via unity_pool_doctor.`,
          { slotId: explicitSlot.slotId, taint: repoState.taintedSlots[explicitSlot.key] }
        );
      }

      if (willSync && explicitSlot.kind !== "main" && normKey(explicitSlot.path) !== normKey(ctx.cwdRoot)) {
        const safety = inspectSlotBorrowSafety(explicitSlot, repoState, runningProcs, ctx.cfg);
        if (!safety.safe) {
          throw makeBrokerError(
            safety.tainted ? BROKER_CODES.SLOT_QUARANTINED : BROKER_CODES.DIRTY_SLOT_PROTECTED,
            `Explicitly requested slot '${explicitSlot.slotId}' (${explicitSlot.path}) cannot be synced safely: ${safety.reason}`,
            { slotId: explicitSlot.slotId, reason: safety.reason }
          );
        }
      }
      return { slot: explicitSlot, reuseLease: false };
    }

    if (requestedSlot === "auto" && !inMainCwd) {
      const found = [...slots.values()].find((s) => normKey(s.path) === normKey(ctx.cwdRoot));
      const target =
        found ||
        withUnityProject(
          { slotId: `ext:${path.basename(ctx.cwdRoot)}`, kind: "external-wt", path: ctx.cwdRoot, exists: true },
          ctx.projectSubdir
        );
      if (repoState.taintedSlots && repoState.taintedSlots[target.key]) {
        throw makeBrokerError(
          BROKER_CODES.SLOT_QUARANTINED,
          `Current worktree slot '${target.slotId}' is quarantined (${repoState.taintedSlots[target.key].reason}). Run unity_pool_doctor.`
        );
      }
      return { slot: target, reuseLease: false };
    }

    if (requestedSlot === "auto" && mode === "gui") {
      const mainProc = runningProcs.find((p) => p.projectKey === mainSlot.key && p.mode === "gui");
      const mainLeased = repoState.leases[mainSlot.key];
      if (
        mainProc &&
        ctx.cfg.mainPolicy !== "deny-agents" &&
        (!repoState.taintedSlots || !repoState.taintedSlots[mainSlot.key]) &&
        (!mainLeased || (mainLeased.sessionId === ctx.sessionId && !mainLeased.releasing))
      ) {
        return { slot: mainSlot, reuseLease: false };
      }
    }

    const poolWts = [...slots.values()].filter((s) => s.kind === "pool-wt");
    const safePoolWts = [];
    const unsafeReasons = [];
    let allTainted = poolWts.length > 0;
    for (const wt of poolWts) {
      if (repoState.taintedSlots && repoState.taintedSlots[wt.key]) {
        unsafeReasons.push(`${wt.slotId}: quarantined (${repoState.taintedSlots[wt.key].reason})`);
        continue;
      }
      allTainted = false;
      if (!willSync || repoState.leases[wt.key]) {
        safePoolWts.push(wt);
        continue;
      }
      const safety = inspectSlotBorrowSafety(wt, repoState, runningProcs, ctx.cfg);
      if (safety.safe) safePoolWts.push(wt);
      else unsafeReasons.push(`${wt.slotId}: ${safety.reason}`);
    }

    if (safePoolWts.length === 0) {
      throw makeBrokerError(
        allTainted ? BROKER_CODES.SLOT_QUARANTINED : BROKER_CODES.DIRTY_SLOT_PROTECTED,
        `No clean pool worktrees available (all ${poolWts.length} skipped: ${unsafeReasons.join("; ")}).`,
        { unsafeReasons }
      );
    }

    const freeWts = safePoolWts.filter((s) => !repoState.leases[s.key]);
    if (freeWts.length > 0) {
      freeWts.sort((a, b) => {
        const aWarm = runningProcs.some((p) => p.projectKey === a.key) ? 1 : 0;
        const bWarm = runningProcs.some((p) => p.projectKey === b.key) ? 1 : 0;
        if (aWarm !== bWarm) return bWarm - aWarm;
        if (Boolean(a.exists) !== Boolean(b.exists)) return a.exists ? -1 : 1;
        return a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0;
      });
      return { slot: freeWts[0], reuseLease: false };
    }
    return { slot: safePoolWts[0], reuseLease: false };
  }

  async status({ repo = null } = {}) {
    const ctx = this.createContext(repo);
    const runningProcs = await this._reapAndCleanIdle(ctx);
    const driverProbe = await this.driver.probe(null, null);
    const capabilities = this.driver.capabilities(ctx.mainRepoRoot);

    return withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
      const ga = loadGlobalActive(ctx.quotaDir);
      const repoState = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      const slots = [...listKnownWorktrees(ctx.mainRepoRoot, ctx.cfg).values()].map((s) => {
        const proc = runningProcs.find((p) => p.projectKey === s.key) || null;
        const managed = repoState.managedUnity[s.key] || null;
        const lease = repoState.leases[s.key] || null;
        const taint = repoState.taintedSlots?.[s.key] || null;
        const lockfile = fs.existsSync(path.join(s.projectPath, "Temp", "UnityLockfile"));
        const borrowSafety = s.kind === "pool-wt" ? inspectSlotBorrowSafety(s, repoState, runningProcs, ctx.cfg) : null;
        return {
          slotId: s.slotId,
          kind: s.kind,
          path: s.path,
          projectPath: s.projectPath,
          exists: s.exists ?? true,
          unityRunning: Boolean(proc),
          unityPid: proc?.pid ?? null,
          unityMode: proc ? `${managed && !proc.external ? "managed" : "external"}-${proc.mode}` : null,
          endpoint: proc?.endpoint ?? null,
          ready: Boolean(proc?.ready),
          orphanLockfile: lockfile && !proc,
          quarantined: Boolean(taint),
          taintReason: taint?.reason || null,
          borrowSafe: borrowSafety ? borrowSafety.safe : null,
          borrowNote: borrowSafety ? borrowSafety.reason : null,
          lease: lease
            ? {
                leaseId: lease.leaseId,
                sessionId: lease.sessionId,
                releasing: Boolean(lease.releasing),
                label: lease.label,
                syncedFrom: lease.syncedFrom,
                ttlRemainingSec: Math.max(0, Math.round((lease.expiresAtMs - Date.now()) / 1000)),
              }
            : null,
        };
      });
      return {
        ok: true,
        sessionId: ctx.sessionId,
        driver: { id: this.driver.id, displayName: this.driver.displayName, probe: driverProbe, capabilities },
        dataDir: ctx.dataDir,
        receiptDir: ctx.receiptDir,
        globalConfig: ctx.globalCfg,
        globalActiveSlots: ga.slots,
        config: ctx.cfg,
        activeUnityCount: runningProcs.length,
        queue: repoState.queue,
        slots,
      };
    });
  }

  async acquire(opts = {}) {
    const ctx = this.createContext(opts.repo);
    const requestedSlot = String(opts.slot || "auto");
    const mode = String(opts.mode || "headless").toLowerCase();
    const waitSec = Number(opts.waitSec ?? ctx.cfg.queueTimeoutSeconds ?? 600);
    const label = String(opts.label || "");
    const holderPid = opts.holderPid ?? process.pid;
    const signal = opts.signal || null;
    const hashPolicy = this._resolveHashPolicy(ctx, opts);
    const inMainCwd = normKey(ctx.cwdRoot) === normKey(ctx.mainRepoRoot);
    const willSyncIfPoolWt = !opts.noSync && (Boolean(opts.syncFrom) || inMainCwd);

    const queueId = `q_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const deadline = Date.now() + Math.max(0, waitSec) * 1000;
    let chosenLease = null;

    try {
      while (true) {
        if (signal?.aborted) {
          throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, "Acquire cancelled by signal.");
        }
        const runningProcs = await this._reapAndCleanIdle(ctx);
        let evictCandidate = null;

        // STRICT LOCK ORDER: global (_mq) -> repo
        const attempt = await withGlobalAndRepoLockAsync(
          ctx.quotaDir,
          ctx.dataDir,
          () => {
            const ga = loadGlobalActive(ctx.quotaDir);
            const repoState = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
            adoptOrphanManagedProcessesInMemory(ga, repoState, runningProcs, {
              stateBaseDir: getStateBaseDir(this.stateBaseDir),
              knownSlots: listKnownWorktrees(ctx.mainRepoRoot, ctx.cfg),
              repoRoot: ctx.mainRepoRoot,
              repoDataDir: ctx.dataDir,
              driverId: this.driver.id,
            });
            reconcileGlobalActiveInMemory(ga, runningProcs, ctx.cfg.idleKeepaliveSeconds);
            reconcileRepoStateInMemory(repoState, ctx.cfg, runningProcs);

            if (!repoState.queue.some((q) => q.queueId === queueId)) {
              repoState.queue.push({
                queueId,
                sessionId: ctx.sessionId,
                waiterPid: process.pid,
                requestedSlot,
                mode,
                label,
                enqueuedAtMs: Date.now(),
              });
            }

            const isHeadOfQueue =
              repoState.queue[0]?.queueId === queueId ||
              Object.values(repoState.leases).some((l) => l.sessionId === ctx.sessionId && !l.releasing);

            const picked = this._pickCandidateSlot({
              requestedSlot,
              mode,
              willSync: willSyncIfPoolWt,
              ctx,
              repoState,
              runningProcs,
            });
            const slot = picked.slot;

            if (slot.kind === "main" && ctx.cfg.mainPolicy === "deny-agents") {
              repoState.queue = repoState.queue.filter((q) => q.queueId !== queueId);
              saveRepoState(ctx.dataDir, repoState);
              throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, "mainPolicy='deny-agents' forbids agent access to main slot.");
            }

            if (slot.kind === "main" && ctx.cfg.mainPolicy === "attach-only") {
              const mainProc = runningProcs.find((p) => p.projectKey === slot.key);
              if (!mainProc) {
                repoState.queue = repoState.queue.filter((q) => q.queueId !== queueId);
                saveRepoState(ctx.dataDir, repoState);
                throw makeBrokerError(
                  BROKER_CODES.POLICY_BLOCKED,
                  `Main slot has no running Unity Editor and mainPolicy='attach-only' forbids cold launch. Use slot='wt' or slot='auto' with mode='headless'.`,
                  { slotId: slot.slotId, mainPolicy: ctx.cfg.mainPolicy }
                );
              }
            }

            const currLease = repoState.leases[slot.key];
            const currOwnedByOtherProcess =
              currLease &&
              currLease.sessionId === ctx.sessionId &&
              currLease.holderPid &&
              currLease.holderPid !== process.pid &&
              isPidAlive(currLease.holderPid);
            const globalEntry = ga.slots[slot.key];
            const slotBeingStopped = globalEntry?.state === "stopping";
            const slotFreeOrMine =
              !slotBeingStopped &&
              (!currLease || (currLease.sessionId === ctx.sessionId && !currLease.releasing && !currOwnedByOtherProcess));

            // Count ALL other active Unity instances machine-wide: global leased + global warm-idle + external OS procs
            const otherActiveKeys = new Set();
            for (const [k, info] of Object.entries(ga.slots)) {
              if (k !== slot.key && (info.state === "leased" || info.state === "warm-idle" || info.state === "stopping")) {
                otherActiveKeys.add(k);
              }
            }
            for (const p of runningProcs) {
              if (p.projectKey !== slot.key) otherActiveKeys.add(p.projectKey);
            }
            for (const k of Object.keys(repoState.leases)) {
              if (k !== slot.key) otherActiveKeys.add(k);
            }

            const maxConc = ctx.globalCfg.maxConcurrentUnity;
            if (slotFreeOrMine && isHeadOfQueue && otherActiveKeys.size >= maxConc) {
              const warmCandidates = Object.entries(ga.slots)
                .filter(([k, info]) => k !== slot.key && info.state === "warm-idle")
                .sort((a, b) => (a[1].idleSinceMs || 0) - (b[1].idleSinceMs || 0));
              if (warmCandidates.length > 0) {
                const [evKey, evInfo] = warmCandidates[0];
                ga.slots[evKey].state = "stopping";
                ga.slots[evKey].stopperPid = process.pid;
                evictCandidate = { slotKey: evKey, ...evInfo };
                saveGlobalActive(ctx.quotaDir, ga);
              }
            }

            if (slotFreeOrMine && isHeadOfQueue && otherActiveKeys.size < maxConc) {
              const now = Date.now();
              const ttlMs = Math.max(30, Number(ctx.cfg.leaseTtlSeconds || 360)) * 1000;
              repoState.queue = repoState.queue.filter((q) => q.queueId !== queueId);
              const prev = repoState.leases[slot.key];
              const defaultSyncFrom = opts.noSync
                ? null
                : opts.syncFrom
                  ? normSlash(opts.syncFrom)
                  : slot.kind === "pool-wt" && inMainCwd
                    ? ctx.mainRepoRoot
                    : null;

              const lease = {
                leaseId: prev?.leaseId || `lease_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
                sessionId: ctx.sessionId,
                slotId: slot.slotId,
                slotKind: slot.kind,
                slotPath: slot.path,
                projectPath: slot.projectPath,
                mode,
                label: label || prev?.label || "",
                holderPid,
                executingOp: prev?.executingOp ?? null,
                releasing: false,
                releaseToken: null,
                releaseHolderPid: null,
                syncedFrom: prev?.syncedFrom ?? defaultSyncFrom,
                didSync: Boolean(prev?.didSync),
                initializingWorktree: Boolean(prev?.initializingWorktree || (slot.kind === "pool-wt" && !slot.exists)),
                hashPolicy,
                sourceCodeHash: prev?.sourceCodeHash || null,
                hashPolicyDigest: prev?.hashPolicyDigest || null,
                unityPid: prev?.unityPid ?? null,
                endpoint: prev?.endpoint ?? null,
                persistent: prev?.persistent,
                external: Boolean(prev?.external),
                driverId: this.driver.id,
                acquiredAtMs: prev?.acquiredAtMs || now,
                heartbeatAtMs: now,
                expiresAtMs: now + ttlMs,
              };
              repoState.leases[slot.key] = lease;
              if (repoState.managedUnity[slot.key]) repoState.managedUnity[slot.key].idleSinceMs = null;

              ga.slots[slot.key] = {
                repoRoot: ctx.mainRepoRoot,
                repoDataDir: ctx.dataDir,
                slotId: slot.slotId,
                slotPath: slot.path,
                projectPath: slot.projectPath,
                driverId: this.driver.id,
                state: "leased",
                sessionId: ctx.sessionId,
                holderPid,
                unityPid: ga.slots[slot.key]?.unityPid ?? null,
                endpoint: ga.slots[slot.key]?.endpoint ?? null,
                mode,
                idleSinceMs: null,
                expiresAtMs: now + ttlMs,
                updatedAtMs: now,
              };

              saveGlobalActive(ctx.quotaDir, ga);
              saveRepoState(ctx.dataDir, repoState);
              return { acquired: true, slot, lease, reused: Boolean(prev) };
            }

            saveRepoState(ctx.dataDir, repoState);
            return {
              acquired: false,
              qPos: repoState.queue.findIndex((q) => q.queueId === queueId) + 1,
              activeHolders: Object.values(ga.slots).map((s) => `${s.slotId}(${s.state})`),
            };
          },
          30000,
          signal
        );

        if (attempt.acquired) {
          chosenLease = attempt;
          break;
        }
        if (evictCandidate) {
          const evRes = await stopReservedSlotOutsideLock(this.driver, ctx.quotaDir, evictCandidate);
          if (!evRes?.stopped) await asyncSleep(250, signal);
          continue;
        }
        if (Date.now() >= deadline) {
          throw makeBrokerError(
            BROKER_CODES.QUEUE_TIMEOUT,
            `Timed out after ${waitSec}s waiting for Unity slot (queue #${attempt.qPos}, globalActive=[${attempt.activeHolders.join(", ")}], maxConcurrentUnity=${ctx.globalCfg.maxConcurrentUnity}).`,
            { qPos: attempt.qPos, activeHolders: attempt.activeHolders }
          );
        }
        await asyncSleep(100, signal);
      }
    } finally {
      if (!chosenLease) {
        await withStateLockAsync(ctx.dataDir, () => {
          const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
          s.queue = s.queue.filter((q) => q.queueId !== queueId);
          saveRepoState(ctx.dataDir, s);
        });
      }
    }

    const { slot, lease, reused } = chosenLease;
    this.ownedLeases.set(lease.leaseId, { repo: ctx.repoHint, slotId: slot.slotId });

    try {
      if (signal?.aborted) {
        throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, "Acquire cancelled by signal.");
      }
      const procsNow = await this.driver.discoverProcesses();
      let worktreeInit = { created: false, headSha: null };
      if (slot.kind === "pool-wt") {
        worktreeInit = ensurePoolWorktreeInitialized(ctx.mainRepoRoot, slot.path, ctx.cfg, procsNow, {
          projectSubdir: ctx.projectSubdir,
        });
        if (worktreeInit.created || lease.initializingWorktree) {
          lease.initializingWorktree = false;
          await withStateLockAsync(ctx.dataDir, () => {
            const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
            if (s.leases[slot.key]?.leaseId === lease.leaseId) {
              s.leases[slot.key].initializingWorktree = false;
              saveRepoState(ctx.dataDir, s);
            }
          });
        }
      }

      if (signal?.aborted) {
        throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, "Acquire cancelled by signal.");
      }
      let syncInfo = null;
      const shouldSync = lease.syncedFrom && (!reused || opts.forceSync);
      if (shouldSync) {
        const stateSnap = await withStateLockAsync(ctx.dataDir, () => loadRepoState(ctx.dataDir, ctx.mainRepoRoot));
        const isFreshAtSrcHead =
          Boolean(worktreeInit.created && worktreeInit.headSha) &&
          normKey(lease.syncedFrom) === normKey(ctx.mainRepoRoot);
        syncInfo = syncWorkingTreeToSlot(lease.syncedFrom, slot.path, {
          state: stateSnap,
          runningProcs: procsNow,
          cfg: ctx.cfg,
          hashPolicy,
          freshlyCreated: isFreshAtSrcHead,
          freshHeadSha: isFreshAtSrcHead ? worktreeInit.headSha : null,
          slotKey: slot.key,
        });
        if (syncInfo.synced) {
          lease.didSync = true;
          await withStateLockAsync(ctx.dataDir, () => {
            const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
            if (s.leases[slot.key]?.leaseId === lease.leaseId) {
              s.leases[slot.key].didSync = true;
              saveRepoState(ctx.dataDir, s);
            }
          });
        }
      }

      if (signal?.aborted) {
        throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, "Acquire cancelled by signal.");
      }
      const managedPidSnap = await withStateLockAsync(ctx.dataDir, () => {
        const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
        return s.managedUnity[slot.key]?.pid ?? null;
      });
      const stateBaseDir = getStateBaseDir(this.stateBaseDir);
      const snap = syncInfo?.synced
        ? { hash: syncInfo.slotCodeHash, headCommit: syncInfo.headCommit, hashPolicyDigest: syncInfo.hashPolicyDigest }
        : computeWorkspaceHash(slot.path, hashPolicy);
      const handle = await this.driver.open(slot, snap, lease.mode, {
        mainPolicy: ctx.cfg.mainPolicy,
        mainRepoRoot: ctx.mainRepoRoot,
        mainProjectPath: ctx.mainProjectPath,
        unityExe: ctx.cfg.unityExe,
        logsDir: path.join(ctx.dataDir, "logs"),
        stateBaseDir,
        isManagedPid: (pid) => managedPidSnap !== null && managedPidSnap === pid,
        signal,
      });

      // Persist opened PID/persistent/external immediately so any failure in probe()/refresh()
      // cannot lose track of a newly spawned or re-attached managed Unity process.
      lease.unityPid = handle.pid;
      lease.endpoint = handle.endpoint;
      lease.persistent = handle.persistent;
      lease.external = Boolean(handle.external);
      await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
        const ga = loadGlobalActive(ctx.quotaDir);
        const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
        const now = Date.now();
        if (handle.persistent && !handle.external) {
          s.managedUnity[slot.key] = {
            pid: handle.pid,
            slotId: slot.slotId,
            slotPath: slot.path,
            projectPath: slot.projectPath,
            mode: handle.mode,
            endpoint: handle.endpoint,
            driverId: this.driver.id,
            startedAtMs: s.managedUnity[slot.key]?.startedAtMs || now,
            idleSinceMs: null,
          };
        }
        if (s.leases[slot.key]?.leaseId === lease.leaseId) {
          s.leases[slot.key].unityPid = handle.pid;
          s.leases[slot.key].endpoint = handle.endpoint;
          s.leases[slot.key].persistent = handle.persistent;
          s.leases[slot.key].external = Boolean(handle.external);
        }
        if (ga.slots[slot.key]) {
          ga.slots[slot.key].unityPid = handle.pid;
          ga.slots[slot.key].endpoint = handle.endpoint;
          ga.slots[slot.key].persistent = handle.persistent;
          ga.slots[slot.key].external = Boolean(handle.external);
          ga.slots[slot.key].updatedAtMs = now;
        }
        saveGlobalActive(ctx.quotaDir, ga);
        saveRepoState(ctx.dataDir, s);
      });

      const probeRes = await this.driver.probe(slot, { projectKey: slot.key, endpoint: handle.endpoint, ready: true });
      if (!probeRes.ready && handle.persistent) {
        throw makeBrokerError(
          BROKER_CODES.DRIVER_NOT_READY,
          `Driver '${this.driver.id}' is not ready on slot '${slot.slotId}' after open().`
        );
      }

      if (syncInfo?.synced && handle.persistent) {
        await this.driver.run(handle, "refresh", {}, { deadlineMs: 120000, signal });
      }

      await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
        const ga = loadGlobalActive(ctx.quotaDir);
        const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
        const now = Date.now();
        const ttlMs = Math.max(30, Number(ctx.cfg.leaseTtlSeconds || 360)) * 1000;

        if (handle.persistent && !handle.external) {
          s.managedUnity[slot.key] = {
            pid: handle.pid,
            slotId: slot.slotId,
            slotPath: slot.path,
            projectPath: slot.projectPath,
            mode: handle.mode,
            endpoint: handle.endpoint,
            driverId: this.driver.id,
            startedAtMs: now,
            idleSinceMs: null,
          };
        }
        if (s.leases[slot.key]?.leaseId === lease.leaseId) {
          s.leases[slot.key].sourceCodeHash = snap.hash;
          s.leases[slot.key].hashPolicyDigest = snap.hashPolicyDigest;
          s.leases[slot.key].unityPid = handle.pid;
          s.leases[slot.key].endpoint = handle.endpoint;
          s.leases[slot.key].persistent = handle.persistent;
          s.leases[slot.key].external = Boolean(handle.external);
          s.leases[slot.key].heartbeatAtMs = now;
          s.leases[slot.key].expiresAtMs = now + ttlMs;
        }
        if (ga.slots[slot.key]) {
          ga.slots[slot.key].unityPid = handle.pid;
          ga.slots[slot.key].endpoint = handle.endpoint;
          ga.slots[slot.key].persistent = handle.persistent;
          ga.slots[slot.key].external = Boolean(handle.external);
          ga.slots[slot.key].expiresAtMs = now + ttlMs;
          ga.slots[slot.key].updatedAtMs = now;
        }
        saveGlobalActive(ctx.quotaDir, ga);
        saveRepoState(ctx.dataDir, s);
      });

      return {
        ok: true,
        lease: {
          ...lease,
          sourceCodeHash: snap.hash,
          hashPolicyDigest: snap.hashPolicyDigest,
          unityPid: handle.pid,
          endpoint: handle.endpoint,
        },
        syncInfo,
      };
    } catch (err) {
      const isTainted = Boolean(err?.rollbackFailed || err?.taintReason);
      if (isTainted) {
        const taintReason = err.taintReason || `sync_rollback_failed: ${err.rollbackResult?.error || err.message}`;
        this.ownedLeases.delete(lease.leaseId);
        let managedToStop = null;
        await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
          const ga = loadGlobalActive(ctx.quotaDir);
          const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
          s.taintedSlots = s.taintedSlots || {};
          s.taintedSlots[slot.key] = {
            slotId: slot.slotId,
            slotPath: slot.path,
            reason: taintReason,
            taintedAt: new Date().toISOString(),
          };
          const curLease = s.leases[slot.key];
          if (curLease && (curLease.leaseId === lease.leaseId || curLease.sessionId === ctx.sessionId)) {
            delete s.leases[slot.key];
          }
          const managed = s.managedUnity[slot.key] || null;
          if (managed && !lease.external) {
            managedToStop = {
              slotId: slot.slotId,
              slotPath: slot.path,
              projectPath: slot.projectPath,
              pid: lease.unityPid ?? managed.pid ?? null,
              endpoint: lease.endpoint ?? managed.endpoint ?? null,
              mode: lease.mode || managed.mode || "headless",
              persistent: lease.persistent !== false,
            };
            if (ga.slots[slot.key]) {
              ga.slots[slot.key] = {
                ...ga.slots[slot.key],
                state: "stopping",
                stopperPid: process.pid,
                sessionId: null,
                holderPid: null,
                updatedAtMs: Date.now(),
              };
            }
          } else if (ga.slots[slot.key]) {
            delete ga.slots[slot.key];
          }
          saveGlobalActive(ctx.quotaDir, ga);
          saveRepoState(ctx.dataDir, s);
        });
        if (managedToStop) {
          try {
            await this.driver.close(managedToStop, "stop");
          } catch {
          } finally {
            await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
              const ga = loadGlobalActive(ctx.quotaDir);
              const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
              if (ga.slots[slot.key]) delete ga.slots[slot.key];
              if (s.managedUnity[slot.key]) delete s.managedUnity[slot.key];
              saveGlobalActive(ctx.quotaDir, ga);
              saveRepoState(ctx.dataDir, s);
            });
          }
        }
      } else if (!reused) {
        await this.release({
          repo: ctx.repoHint,
          slot: slot.slotId,
          leaseId: lease.leaseId,
          stop: Boolean(signal?.aborted),
          abort: Boolean(signal?.aborted),
        });
      }
      throw err;
    }
  }

  findActiveLease(repoOverride = null, leaseId = null) {
    const ctx = this.createContext(repoOverride);
    const repoState = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
    const found = Object.entries(repoState.leases).find(
      ([, l]) => !l.releasing && l.sessionId === ctx.sessionId && (!leaseId || l.leaseId === leaseId)
    );
    return found ? { slotKey: found[0], lease: found[1] } : null;
  }

  async _touchActiveLease(ctx, leaseId = null, expectedOpId = null) {
    return withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
      const ga = loadGlobalActive(ctx.quotaDir);
      const repoState = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      const found = Object.entries(repoState.leases).find(
        ([, l]) =>
          !l.releasing &&
          l.sessionId === ctx.sessionId &&
          (!leaseId || l.leaseId === leaseId) &&
          (!expectedOpId || l.executingOp?.opId === expectedOpId)
      );
      if (!found) return null;
      const [slotKey, lease] = found;
      const now = Date.now();
      const ttlMs = Math.max(30, Number(ctx.cfg.leaseTtlSeconds || 360)) * 1000;
      lease.heartbeatAtMs = now;
      lease.expiresAtMs = now + ttlMs;
      if (ga.slots[slotKey]) {
        ga.slots[slotKey].expiresAtMs = now + ttlMs;
        ga.slots[slotKey].updatedAtMs = now;
      }
      saveGlobalActive(ctx.quotaDir, ga);
      saveRepoState(ctx.dataDir, repoState);
      return { slotKey, lease };
    });
  }

  async _beginExecOnLease(ctx, leaseId, operation) {
    return withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
      const ga = loadGlobalActive(ctx.quotaDir);
      const repoState = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      const found = Object.entries(repoState.leases).find(
        ([, l]) => !l.releasing && l.sessionId === ctx.sessionId && (!leaseId || l.leaseId === leaseId)
      );
      if (!found) {
        throw makeBrokerError(
          BROKER_CODES.LEASE_REQUIRED,
          `No active UnityPool lease for session '${ctx.sessionId}'. Call unity_pool_acquire or unity_pool_run first.`
        );
      }
      const [slotKey, lease] = found;
      if (repoState.taintedSlots && repoState.taintedSlots[slotKey]) {
        throw makeBrokerError(
          BROKER_CODES.SLOT_QUARANTINED,
          `Lease '${lease.leaseId}' on slot '${lease.slotId}' is quarantined (${repoState.taintedSlots[slotKey].reason}). Inspect and clear via unity_pool_doctor.`,
          { leaseId: lease.leaseId, slotId: lease.slotId, taint: repoState.taintedSlots[slotKey] }
        );
      }
      if (lease.executingOp && (!lease.executingOp.pid || isPidAlive(lease.executingOp.pid))) {
        throw makeBrokerError(
          BROKER_CODES.LEASE_BUSY,
          `Lease '${lease.leaseId}' on slot '${lease.slotId}' is busy executing '${lease.executingOp.operation}' (opId=${lease.executingOp.opId}).`,
          { leaseId: lease.leaseId, slotId: lease.slotId, executingOp: lease.executingOp }
        );
      }
      const now = Date.now();
      const ttlMs = Math.max(30, Number(ctx.cfg.leaseTtlSeconds || 360)) * 1000;
      const opId = `op_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      lease.executingOp = { opId, operation, pid: process.pid, startedAtMs: now };
      lease.heartbeatAtMs = now;
      lease.expiresAtMs = now + ttlMs;
      if (ga.slots[slotKey]) {
        ga.slots[slotKey].expiresAtMs = now + ttlMs;
        ga.slots[slotKey].updatedAtMs = now;
      }
      saveGlobalActive(ctx.quotaDir, ga);
      saveRepoState(ctx.dataDir, repoState);
      return { slotKey, lease: { ...lease }, opId };
    });
  }

  async _endExecOnLease(ctx, slotKey, leaseId, opId) {
    await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
      const repoState = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      const cur = repoState.leases[slotKey];
      if (cur && cur.leaseId === leaseId && cur.executingOp?.opId === opId) {
        cur.executingOp = null;
        saveRepoState(ctx.dataDir, repoState);
      }
    });
  }

  async exec(opts = {}) {
    const ctx = this.createContext(opts.repo);
    const step = normalizeStep(
      opts.step !== undefined
        ? opts.step
        : {
            operation: opts.operation || opts.action,
            params: opts.params,
            args: opts.args,
            checkId: opts.checkId,
            challengeId: opts.challengeId,
            checkDefinitionDigest: opts.checkDefinitionDigest,
            timeoutMs: opts.timeoutMs,
          },
      { defaultTimeoutMs: opts.stepTimeoutMs }
    );

    const { slotKey, lease, opId } = await this._beginExecOnLease(ctx, opts.leaseId || null, step.operation);

    try {
      const handle = {
        slotId: lease.slotId,
        slotPath: lease.slotPath,
        projectPath: lease.projectPath || withUnityProject({ path: lease.slotPath }, ctx.projectSubdir).projectPath,
        pid: lease.unityPid ?? null,
        mode: lease.mode,
        driverId: this.driver.id,
        endpoint: lease.endpoint ?? null,
        persistent: lease.persistent !== false,
        external: Boolean(lease.external),
        meta: {
          mainRepoRoot: ctx.mainRepoRoot,
          mainProjectPath: ctx.mainProjectPath,
          logsDir: path.join(ctx.dataDir, "logs"),
          unityExe: ctx.cfg.unityExe,
        },
      };

      const hashPolicy =
        opts.hashIgnorePaths !== undefined || opts.crlfTolerantPaths !== undefined
          ? this._resolveHashPolicy(ctx, opts)
          : lease.hashPolicy || this._resolveHashPolicy(ctx, {});

      const startedAt = new Date().toISOString();
      const preSnap = computeWorkspaceHash(lease.slotPath, hashPolicy);
      const runParams = {
        ...step.params,
        ...(step.args.length > 0 ? { _rawArgs: step.args } : {}),
        _rawCommand: step.rawCommand,
      };
      const runRes = await this.driver.run(handle, step.operation, runParams, {
        deadlineMs: step.timeoutMs,
        signal: opts.signal || null,
      });
      const postSnap = computeWorkspaceHash(lease.slotPath, hashPolicy);
      const finishedAt = new Date().toISOString();

      const drifted = postSnap.hash !== preSnap.hash;
      const stillOwned = await this._touchActiveLease(ctx, lease.leaseId, opId);
      if (!stillOwned) {
        throw makeBrokerError(
          BROKER_CODES.LEASE_LOST,
          `Lease '${lease.leaseId}' on slot '${lease.slotId}' was lost or revoked during '${step.operation}'; refusing to emit AttestationReceipt.`,
          { leaseId: lease.leaseId, slotId: lease.slotId, operation: step.operation }
        );
      }

      const cleanParams = {};
      for (const [k, v] of Object.entries(step.params || {})) {
        if (!k.startsWith("_")) cleanParams[k] = v;
      }

      let receipt = null;
      if (!opts.silentReceipt) {
        receipt = appendAttestationReceipt(ctx.receiptDir, {
          driverId: this.driver.id,
          sessionId: ctx.sessionId,
          slotId: lease.slotId,
          leaseId: lease.leaseId,
          mode: lease.mode,
          workerPid: opts.workerPid || lease.unityPid || null,
          mainRepoRoot: ctx.mainRepoRoot,
          executedPath: lease.slotPath,
          syncedFrom: lease.syncedFrom || null,
          headCommit: preSnap.headCommit,
          hashPolicyDigest: preSnap.hashPolicyDigest,
          preExecCodeHash: preSnap.hash,
          postExecCodeHash: postSnap.hash,
          drifted,
          startedAt,
          finishedAt,
          slug: opts.slug || null,
          attemptId: opts.attemptId || null,
          actionId: opts.actionId || null,
          challengeId: step.challengeId || opts.challengeId || null,
          checkDefinitionDigest: step.checkDefinitionDigest || opts.checkDefinitionDigest || null,
          jobId: opts.jobId || null,
          checkId: step.checkId || opts.checkId || null,
          operation: step.operation,
          params: cleanParams,
          executable: runRes.executable,
          argv: runRes.argv,
          command: runRes.command,
          exitCode: runRes.exitCode,
          status: runRes.status,
          durationMs: runRes.durationMs,
          rawOutput: `${runRes.stdout || ""}\n${runRes.stderr || ""}`,
          metrics: runRes.metrics || null,
          semantic: runRes.semantic || null,
          artifactRefs: runRes.artifactRefs || null,
          fullLogPath: runRes.fullLogPath || null,
          extensions: runRes.extensions || null,
        });
      }

      // Which paths changed during the step (e.g. files Unity generates or rewrites on first import),
      // so a drift failure is actionable instead of just two different hashes.
      const driftedPaths = drifted
        ? [...new Set([...Object.keys(preSnap.entryDigests || {}), ...Object.keys(postSnap.entryDigests || {})])]
            .filter((rel) => (preSnap.entryDigests || {})[rel] !== (postSnap.entryDigests || {})[rel])
            .sort()
        : [];
      // A step whose own parser says its assertions failed (e.g. zero tests executed) is not a pass,
      // even when the tool exited 0.
      const assertionsFailed = runRes.semantic?.assertionsPassed === false;
      const ok = runRes.exitCode === 0 && runRes.status === "pass" && !drifted && !assertionsFailed;
      return {
        ok,
        exitCode: runRes.exitCode,
        status: (drifted || assertionsFailed) && runRes.status === "pass" ? "fail" : runRes.status,
        operation: step.operation,
        command: runRes.command,
        durationMs: runRes.durationMs,
        slotId: lease.slotId,
        leaseId: lease.leaseId,
        workspaceHash: drifted ? `drifted:${postSnap.hash}` : preSnap.hash,
        hashPolicyDigest: preSnap.hashPolicyDigest,
        drifted,
        ...(drifted ? { driftedPaths } : {}),
        stdout: runRes.stdout,
        stderr: runRes.stderr,
        metrics: runRes.metrics || null,
        semantic: runRes.semantic || null,
        receiptId: receipt?.receiptId || null,
        receipt,
      };
    } finally {
      try {
        await this._endExecOnLease(ctx, slotKey, lease.leaseId, opId);
      } catch {}
    }
  }

  async run(opts = {}) {
    const steps = Array.isArray(opts.steps) ? opts.steps : [];
    if (steps.length === 0) {
      throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, "unity_pool_run requires a non-empty 'steps' array.");
    }

    if (typeof opts.onPhase === "function") opts.onPhase("acquiring");
    const acquired = await this.acquire({
      repo: opts.repo,
      slot: opts.slot || "auto",
      mode: opts.mode || "headless",
      waitSec: opts.waitSec,
      syncFrom: opts.syncFrom,
      noSync: Boolean(opts.noSync),
      forceSync: true,
      label: opts.label || "pool-run",
      holderPid: opts.holderPid ?? process.pid,
      hashIgnorePaths: opts.hashIgnorePaths,
      crlfTolerantPaths: opts.crlfTolerantPaths,
      signal: opts.signal || null,
    });

    const lease = acquired.lease;
    const stepResults = [];
    const receiptIds = [];
    const receipts = [];
    let overallExit = 0;
    let aborted = false;

    try {
      if (!opts.signal?.aborted && typeof opts.onPhase === "function") {
        opts.onPhase("executing", { slotId: lease.slotId, leaseId: lease.leaseId });
      }
      for (const rawStep of steps) {
        if (opts.signal?.aborted) {
          aborted = true;
          overallExit = 130;
          break;
        }
        const r = await this.exec({
          repo: opts.repo,
          step: rawStep,
          stepTimeoutMs: opts.stepTimeoutMs,
          leaseId: lease.leaseId,
          hashIgnorePaths: opts.hashIgnorePaths,
          crlfTolerantPaths: opts.crlfTolerantPaths,
          slug: opts.slug,
          attemptId: opts.attemptId,
          actionId: opts.actionId,
          challengeId: opts.challengeId,
          checkId: opts.checkId,
          jobId: opts.jobId,
          workerPid: opts.workerPid,
          signal: opts.signal || null,
        });
        stepResults.push(r);
        if (r.receiptId) receiptIds.push(r.receiptId);
        if (r.receipt) receipts.push(r.receipt);
        if (r.status === "aborted") {
          aborted = true;
          overallExit = r.exitCode || 130;
          break;
        }
        if (!r.ok) {
          overallExit = r.exitCode || 1;
          if (!opts.keepGoing) break;
        }
      }
    } finally {
      if (typeof opts.onPhase === "function") {
        opts.onPhase("releasing", { slotId: lease.slotId, leaseId: lease.leaseId });
      }
      await this.release({
        repo: opts.repo,
        slot: lease.slotId,
        leaseId: lease.leaseId,
        stop: Boolean(opts.stopAfter || aborted),
        abort: aborted,
      });
    }

    return {
      ok: overallExit === 0 && !aborted,
      aborted,
      exitCode: overallExit,
      driver: this.driver.id,
      slotId: lease.slotId,
      leaseId: lease.leaseId,
      workspaceHash: stepResults.at(-1)?.workspaceHash || lease.sourceCodeHash,
      hashPolicyDigest: stepResults.at(-1)?.hashPolicyDigest || lease.hashPolicyDigest,
      receiptIds,
      receipts,
      steps: stepResults.map((s) => ({
        operation: s.operation,
        command: s.command,
        ok: s.ok,
        status: s.status,
        exitCode: s.exitCode,
        durationMs: s.durationMs,
        receiptId: s.receiptId,
        workspaceHash: s.workspaceHash,
        hashPolicyDigest: s.hashPolicyDigest,
        ...(s.drifted ? { drifted: true, driftedPaths: s.driftedPaths || [] } : {}),
        metrics: s.metrics,
        semantic: s.semantic,
      })),
    };
  }

  async release(opts = {}) {
    const ctx = this.createContext(opts.repo);
    const released = [];
    const details = [];
    const waitExecMs = Math.max(0, Number(opts.waitExecMs ?? 15000));
    const waitDeadline = Date.now() + waitExecMs;

    let targets = [];
    while (true) {
      const claim = await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
        const repoState = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
        const candidates = [];
        for (const [slotKey, lease] of Object.entries(repoState.leases)) {
          if (opts.leaseId && lease.leaseId !== opts.leaseId) continue;
          const matchSlot =
            opts.slot && (lease.slotId === opts.slot || slotKey === normKey(opts.slot) || opts.slot === "all");

          if (!opts.force && matchSlot && lease.sessionId !== ctx.sessionId) {
            throw makeBrokerError(
              BROKER_CODES.POLICY_BLOCKED,
              `Cannot release slot '${lease.slotId}' owned by another session (${lease.sessionId}).`
            );
          }
          const matched = opts.force
            ? Boolean(matchSlot || !opts.slot)
            : lease.sessionId === ctx.sessionId && (!opts.slot || matchSlot);
          if (!matched) continue;

          if (!opts.force && lease.releasing && lease.releaseHolderPid && isPidAlive(lease.releaseHolderPid)) {
            continue;
          }
          if (!opts.force && lease.executingOp && (!lease.executingOp.pid || isPidAlive(lease.executingOp.pid))) {
            return {
              busy: true,
              busyLease: {
                leaseId: lease.leaseId,
                slotId: lease.slotId,
                executingOp: lease.executingOp,
              },
              list: [],
            };
          }
          candidates.push([slotKey, lease]);
        }

        const list = [];
        for (const [slotKey, lease] of candidates) {
          const releaseToken = `rel_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
          lease.releasing = true;
          lease.releaseToken = releaseToken;
          lease.releaseHolderPid = process.pid;
          lease.holderPid = process.pid;
          if (opts.force) lease.executingOp = null;
          lease.expiresAtMs = Date.now() + 120000;
          list.push({ slotKey, releaseToken, lease: { ...lease }, managed: repoState.managedUnity[slotKey] || null });
        }
        if (list.length > 0) saveRepoState(ctx.dataDir, repoState);
        return { busy: false, busyLease: null, list };
      });

      if (!claim.busy) {
        targets = claim.list;
        break;
      }
      if (Date.now() >= waitDeadline) {
        throw makeBrokerError(
          BROKER_CODES.LEASE_BUSY,
          `Cannot release lease '${claim.busyLease.leaseId}' on slot '${claim.busyLease.slotId}' while '${claim.busyLease.executingOp.operation}' is still executing (opId=${claim.busyLease.executingOp.opId}). Wait for completion or pass force=true.`,
          claim.busyLease
        );
      }
      await asyncSleep(40);
    }

    for (const { slotKey, releaseToken, lease, managed } of targets) {
      let driverCloseOk = true;
      let slotResetOk = true;
      let taintReason = null;
      const appendTaint = (msg) => {
        taintReason = taintReason ? `${taintReason}; ${msg}` : msg;
      };

      try {
        const handle = {
          slotId: lease.slotId,
          slotPath: lease.slotPath,
          projectPath: lease.projectPath || withUnityProject({ path: lease.slotPath }, ctx.projectSubdir).projectPath,
          pid: lease.unityPid ?? managed?.pid ?? null,
          mode: lease.mode,
          driverId: this.driver.id,
          endpoint: lease.endpoint ?? managed?.endpoint ?? null,
          persistent: lease.persistent !== false,
        };
        const disposition = opts.abort ? "abort" : opts.stop ? "stop" : "release";
        const closeRes = await this.driver.close(handle, disposition);
        driverCloseOk = Boolean(closeRes?.clean !== false);
        if (!driverCloseOk && disposition === "release") {
          appendTaint(`driver_close_unclean: ${closeRes?.error || "unknown"}`);
        }

        if (lease.didSync) {
          const resetRes = resetBorrowedSlot(lease.slotPath, ctx.mainRepoRoot, ctx.cfg);
          slotResetOk = resetRes.ok;
          if (!resetRes.ok) appendTaint(`slot_reset_failed: ${resetRes.error}`);
        } else if (!lease.syncedFrom) {
          const seRes = cleanSideEffects(lease.slotPath, ctx.cfg);
          if (!seRes.ok) {
            slotResetOk = false;
            appendTaint(`side_effect_cleanup_failed: ${seRes.errors.map((e) => `${e.path}: ${e.error}`).join("; ")}`);
          }
        }
      } finally {
        this.ownedLeases.delete(lease.leaseId);
        // STRICT LOCK ORDER: global -> repo
        await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
          const ga = loadGlobalActive(ctx.quotaDir);
          const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
          const cur = s.leases[slotKey];
          if (cur && cur.leaseId === lease.leaseId && cur.releaseToken === releaseToken) {
            delete s.leases[slotKey];
          }
          if (taintReason) {
            s.taintedSlots = s.taintedSlots || {};
            s.taintedSlots[slotKey] = {
              slotId: lease.slotId,
              slotPath: lease.slotPath,
              reason: taintReason,
              taintedAt: new Date().toISOString(),
            };
          }

          const stopRequested = Boolean(opts.stop || opts.abort);
          const shouldRemoveManaged =
            Boolean(!lease.persistent || lease.external) || (stopRequested && driverCloseOk);
          if (shouldRemoveManaged) {
            if (managed && s.managedUnity[slotKey]?.pid === managed.pid) {
              delete s.managedUnity[slotKey];
            }
            delete ga.slots[slotKey];
          } else {
            const now = Date.now();
            if (s.managedUnity[slotKey]) s.managedUnity[slotKey].idleSinceMs = now;
            if (ga.slots[slotKey]) {
              ga.slots[slotKey].state = "warm-idle";
              ga.slots[slotKey].sessionId = null;
              ga.slots[slotKey].holderPid = null;
              ga.slots[slotKey].idleSinceMs = now;
              ga.slots[slotKey].updatedAtMs = now;
            }
          }

          saveGlobalActive(ctx.quotaDir, ga);
          saveRepoState(ctx.dataDir, s);
        });
      }

      released.push(lease.slotId);
      details.push({ slotId: lease.slotId, driverCloseOk, slotResetOk, tainted: Boolean(taintReason), taintReason });
    }

    return { ok: true, released, details };
  }

  async doctor({ repo = null, fix = true, includeMain = false, clearTainted = false } = {}) {
    const ctx = this.createContext(repo);
    const runningProcs = await this._reapAndCleanIdle(ctx);
    const driverProbe = await this.driver.probe(null, null);
    const slots = [...listKnownWorktrees(ctx.mainRepoRoot, ctx.cfg).values()];
    const actions = [];
    const warnings = [];

    if (process.platform === "win32") {
      try {
        const lp = execFileSync("git", ["--no-optional-locks", "-C", ctx.mainRepoRoot, "config", "--get", "core.longpaths"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        })
          .trim()
          .toLowerCase();
        if (lp !== "true") {
          warnings.push("git config core.longpaths is not 'true' on Windows; deep worktrees may hit MAX_PATH.");
        }
      } catch {
        warnings.push("git config core.longpaths is unset on Windows; recommend 'git config core.longpaths true'.");
      }
    }

    const taintedList = await withStateLockAsync(ctx.dataDir, () => {
      const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      return Object.entries(s.taintedSlots || {}).map(([slotKey, info]) => ({ slotKey, ...info }));
    });

    for (const taint of taintedList) {
      if (clearTainted && fix) {
        const hasProc = runningProcs.some((p) => p.projectKey === taint.slotKey);
        if (hasProc) {
          actions.push({ slot: taint.slotId, issue: "quarantined_slot", fixed: false, note: "Unity process still running on slot" });
          continue;
        }
        const resetRes = fs.existsSync(taint.slotPath) ? resetBorrowedSlot(taint.slotPath, ctx.mainRepoRoot, ctx.cfg) : { ok: true };
        if (resetRes.ok) {
          await withStateLockAsync(ctx.dataDir, () => {
            const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
            if (s.taintedSlots) delete s.taintedSlots[taint.slotKey];
            saveRepoState(ctx.dataDir, s);
          });
          actions.push({ slot: taint.slotId, issue: "quarantined_slot", fixed: true, clearedReason: taint.reason });
        } else {
          actions.push({ slot: taint.slotId, issue: "quarantined_slot", fixed: false, error: resetRes.error });
        }
      } else {
        actions.push({
          slot: taint.slotId,
          issue: "quarantined_slot",
          fixed: false,
          reason: taint.reason,
          note: "Pass clearTainted=true with fix=true to reset and clear quarantine.",
        });
      }
    }

    for (const s of slots) {
      if (!fs.existsSync(s.path)) continue;
      const hasProc = runningProcs.some((p) => p.projectKey === s.key);
      const lockfile = path.join(s.projectPath, "Temp", "UnityLockfile");
      if (!hasProc && fs.existsSync(lockfile)) {
        if (s.kind === "main" && ctx.cfg.mainPolicy === "attach-only" && !includeMain) {
          actions.push({
            slot: s.slotId,
            issue: "orphan_lockfile_on_main",
            fixed: false,
            note: "Pass includeMain=true to remove main orphan lockfile.",
          });
        } else if (fix) {
          fs.rmSync(lockfile, { force: true });
          actions.push({ slot: s.slotId, issue: "orphan_lockfile", fixed: true, path: normSlash(lockfile) });
        } else {
          actions.push({ slot: s.slotId, issue: "orphan_lockfile", fixed: false, path: normSlash(lockfile) });
        }
      }
      if (!hasProc && fix) {
        const seRes = cleanSideEffects(s.path, ctx.cfg);
        if (seRes.cleaned.length > 0 || !seRes.ok) {
          actions.push({
            slot: s.slotId,
            issue: "engine_side_effects",
            fixed: seRes.ok,
            cleaned: seRes.cleaned,
            ...(seRes.errors.length > 0 ? { errors: seRes.errors } : {}),
          });
        }
      }
    }

    return {
      ok: true,
      driver: { id: this.driver.id, probe: driverProbe },
      activeUnityProcesses: runningProcs.length,
      warnings,
      actions,
    };
  }

  async stopManaged({ repo = null, slot = "all" } = {}) {
    const ctx = this.createContext(repo);
    const targets = await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
      const ga = loadGlobalActive(ctx.quotaDir);
      const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      const list = [];
      for (const [k, info] of Object.entries(s.managedUnity)) {
        if (slot === "all" || info.slotId === slot || k === normKey(slot)) {
          ga.slots[k] = {
            ...(ga.slots[k] || {}),
            repoRoot: ctx.mainRepoRoot,
            repoDataDir: ctx.dataDir,
            slotId: info.slotId,
            slotPath: info.slotPath,
            unityPid: info.pid,
            endpoint: info.endpoint,
            mode: info.mode,
            state: "stopping",
            stopperPid: process.pid,
          };
          list.push({ slotKey: k, repoRoot: ctx.mainRepoRoot, repoDataDir: ctx.dataDir, ...info, unityPid: info.pid });
        }
      }
      if (list.length > 0) saveGlobalActive(ctx.quotaDir, ga);
      return list;
    });

    const stopped = [];
    for (const item of targets) {
      await stopReservedSlotOutsideLock(this.driver, ctx.quotaDir, item);
      await withStateLockAsync(ctx.dataDir, () => {
        const s = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
        delete s.leases[item.slotKey];
        saveRepoState(ctx.dataDir, s);
      });
      stopped.push(item.slotId);
    }
    return { ok: true, stopped };
  }

  _jobsDir(ctx) {
    const dir = path.join(ctx.dataDir, "j");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  _jobFile(ctx, jobId) {
    return path.join(this._jobsDir(ctx), `${jobId}.json`);
  }

  async submit(opts = {}) {
    const steps = Array.isArray(opts.steps) ? opts.steps : [];
    if (steps.length === 0) {
      throw makeBrokerError(BROKER_CODES.POLICY_BLOCKED, "unity_pool_submit requires a non-empty 'steps' array.");
    }
    const ctx = this.createContext(opts.repo);
    const jobId = `job_${crypto.randomBytes(4).toString("hex")}`;
    const jobSessionId = `${ctx.sessionId}:${jobId}`;
    const jobsDir = this._jobsDir(ctx);
    const jobFile = path.join(jobsDir, `${jobId}.json`);
    const reqFile = path.join(jobsDir, `${jobId}.req.json`);
    const cancelFile = path.join(jobsDir, `${jobId}.cancel`);
    const submittedAt = new Date().toISOString();

    const initialJob = {
      jobId,
      sessionId: jobSessionId,
      repoRoot: ctx.mainRepoRoot,
      driver: this.driver.id,
      status: "queued",
      phase: "queued",
      workerPid: null,
      submittedAt,
      startedAt: null,
      finishedAt: null,
      cancelled: false,
      result: null,
      error: null,
    };
    withStateLock(jobsDir, () => {
      writeJsonAtomic(jobFile, initialJob);
    });

    const reqPayload = {
      jobId,
      jobFile,
      cancelFile,
      repo: ctx.repoHint,
      stateBaseDir: this.stateBaseDir,
      receiptBaseDir: this.receiptBaseDir,
      driverName: this.driver.id,
      driverInitOpts: this.driverInitOpts,
      repoConfigOverrides: this.repoConfigOverrides,
      globalConfigOverrides: this.globalConfigOverrides,
      sessionId: jobSessionId,
      runOpts: {
        repo: ctx.repoHint,
        slot: opts.slot || "auto",
        mode: opts.mode || "headless",
        steps,
        waitSec: opts.waitSec,
        syncFrom: opts.syncFrom,
        noSync: Boolean(opts.noSync),
        stopAfter: Boolean(opts.stopAfter),
        keepGoing: Boolean(opts.keepGoing),
        label: opts.label || `job-${jobId}`,
        stepTimeoutMs: opts.stepTimeoutMs,
        hashIgnorePaths: opts.hashIgnorePaths,
        crlfTolerantPaths: opts.crlfTolerantPaths,
        slug: opts.slug,
        attemptId: opts.attemptId,
        actionId: opts.actionId,
        challengeId: opts.challengeId,
        checkId: opts.checkId,
        jobId,
      },
    };
    writeJsonAtomic(reqFile, reqPayload);

    // Spawn REAL detached worker subprocess so slow driver/Unity commands NEVER freeze MCP stdio!
    const child = spawn(process.execPath, [JOB_WORKER_PATH, reqFile], {
      cwd: ctx.mainRepoRoot,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env },
    });
    child.unref();

    // Patch ONLY workerPid under lock — NEVER clobber worker-updated status ("running"/"completed")!
    withStateLock(jobsDir, () => {
      let cur = initialJob;
      if (fs.existsSync(jobFile)) {
        try {
          cur = JSON.parse(fs.readFileSync(jobFile, "utf8"));
        } catch {}
      }
      if (!cur.workerPid) {
        cur.workerPid = child.pid;
        writeJsonAtomic(jobFile, cur);
      }
    });

    this.ownedJobs.set(jobId, { repo: ctx.repoHint, jobId, workerPid: child.pid, sessionId: jobSessionId });
    return { ok: true, jobId, workerPid: child.pid, status: "queued", phase: "queued", submittedAt };
  }

  async jobStatus({ repo = null, jobId }) {
    const ctx = this.createContext(repo);
    const jobsDir = this._jobsDir(ctx);
    const f = path.join(jobsDir, `${jobId}.json`);
    if (!fs.existsSync(f)) {
      throw makeBrokerError(BROKER_CODES.JOB_NOT_FOUND, `Job '${jobId}' not found.`);
    }
    const job = withStateLock(jobsDir, () => {
      const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
      if ((parsed.status === "queued" || parsed.status === "running") && parsed.workerPid && !isPidAlive(parsed.workerPid)) {
        parsed.status = parsed.cancelled ? "cancelled" : "failed";
        parsed.phase = parsed.status;
        parsed.error = parsed.error || { code: "WORKER_EXITED", message: `Job worker PID ${parsed.workerPid} exited unexpectedly.` };
        parsed.finishedAt = parsed.finishedAt || new Date().toISOString();
        writeJsonAtomic(f, parsed);
      }
      return parsed;
    });
    if (
      (job.status === "completed" || job.status === "failed" || job.status === "cancelled") &&
      (!job.workerPid || !isPidAlive(job.workerPid))
    ) {
      this.ownedJobs.delete(jobId);
    }
    return { ok: true, ...job, phase: job.phase || job.status };
  }

  async _reapDeadWorkerResources(ctx, { sessionId, workerPid, forceKilled = false }) {
    const victims = await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
      const ga = loadGlobalActive(ctx.quotaDir);
      const rs = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
      const list = [];
      let mutatedGlobal = false;
      let mutatedRepo = false;

      const prevQ = rs.queue.length;
      rs.queue = rs.queue.filter(
        (q) => q.sessionId !== sessionId && !(workerPid && q.waiterPid === workerPid)
      );
      if (rs.queue.length !== prevQ) mutatedRepo = true;

      const keys = new Set([
        ...Object.keys(rs.leases),
        ...Object.keys(ga.slots),
        ...Object.keys(rs.managedUnity),
      ]);

      for (const slotKey of keys) {
        const lease = rs.leases[slotKey];
        const gaSlot = ga.slots[slotKey];
        const managed = rs.managedUnity[slotKey];

        const ownedByJob =
          lease?.sessionId === sessionId ||
          (workerPid && lease?.holderPid === workerPid) ||
          gaSlot?.sessionId === sessionId ||
          (workerPid && gaSlot?.holderPid === workerPid) ||
          (workerPid && managed?.pid === workerPid);

        if (!ownedByJob) continue;

        list.push({
          slotKey,
          slotId: lease?.slotId || gaSlot?.slotId || managed?.slotId || "wt",
          slotPath: lease?.slotPath || gaSlot?.slotPath || managed?.slotPath || null,
          projectPath: lease?.projectPath || gaSlot?.projectPath || managed?.projectPath || null,
          slotKind: lease?.slotKind || (managed ? "pool-wt" : null),
          pid: lease?.unityPid ?? gaSlot?.unityPid ?? managed?.pid ?? null,
          endpoint: lease?.endpoint ?? gaSlot?.endpoint ?? managed?.endpoint ?? null,
          mode: lease?.mode || gaSlot?.mode || managed?.mode || "headless",
          didSync: Boolean(lease?.didSync),
          initializingWorktree: Boolean(lease?.initializingWorktree),
        });

        if (lease) {
          delete rs.leases[slotKey];
          mutatedRepo = true;
        }
        if (gaSlot) {
          ga.slots[slotKey] = { ...gaSlot, state: "stopping", stopperPid: process.pid };
          mutatedGlobal = true;
        }
      }

      if (mutatedGlobal) saveGlobalActive(ctx.quotaDir, ga);
      if (mutatedRepo) saveRepoState(ctx.dataDir, rs);
      return list;
    });

    for (const v of victims) {
      let taintReason = null;
      try {
        if (v.slotPath) {
          await this.driver.close(
            {
              slotId: v.slotId,
              slotPath: v.slotPath,
              projectPath: v.projectPath || v.slotPath,
              pid: v.pid,
              endpoint: v.endpoint,
              mode: v.mode,
            },
            "abort"
          );
          if (v.slotKind === "pool-wt" || v.didSync) {
            const hasGit = fs.existsSync(path.join(v.slotPath, ".git"));
            if ((!hasGit || v.initializingWorktree) && forceKilled && fs.existsSync(v.slotPath)) {
              let rmErr = null;
              for (let attempt = 0; attempt < 5; attempt++) {
                try {
                  fs.rmSync(v.slotPath, { recursive: true, force: true });
                  rmErr = null;
                  break;
                } catch (e) {
                  rmErr = e;
                  if (attempt < 4) await asyncSleep(50);
                }
              }
              if (rmErr && fs.existsSync(v.slotPath)) {
                taintReason = `cancel_half_built_worktree_rm_failed: ${rmErr.message || String(rmErr)}`;
              }
              try {
                execFileSync("git", ["-C", ctx.mainRepoRoot, "worktree", "prune"], {
                  stdio: ["ignore", "pipe", "pipe"],
                });
              } catch {}
            } else if (hasGit) {
              const rb = resetBorrowedSlot(v.slotPath, ctx.mainRepoRoot, ctx.cfg);
              if (!rb.ok) {
                taintReason = `cancel_slot_reset_failed: ${rb.error}`;
              }
            }
          }
        }
      } finally {
        await withGlobalAndRepoLockAsync(ctx.quotaDir, ctx.dataDir, () => {
          const ga = loadGlobalActive(ctx.quotaDir);
          const rs = loadRepoState(ctx.dataDir, ctx.mainRepoRoot);
          if (ga.slots[v.slotKey]?.stopperPid === process.pid || ga.slots[v.slotKey]?.state === "stopping") {
            delete ga.slots[v.slotKey];
          }
          if (rs.managedUnity[v.slotKey] && (!v.pid || rs.managedUnity[v.slotKey].pid === v.pid)) {
            delete rs.managedUnity[v.slotKey];
          }
          if (taintReason) {
            rs.taintedSlots = rs.taintedSlots || {};
            rs.taintedSlots[v.slotKey] = {
              slotId: v.slotId,
              slotPath: v.slotPath,
              reason: taintReason,
              taintedAt: new Date().toISOString(),
            };
          }
          saveGlobalActive(ctx.quotaDir, ga);
          saveRepoState(ctx.dataDir, rs);
        });
      }
    }
  }

  async cancelJob({ repo = null, jobId, graceMs = 1200 }) {
    const ctx = this.createContext(repo);
    const jobsDir = this._jobsDir(ctx);
    const f = path.join(jobsDir, `${jobId}.json`);
    const cancelFile = path.join(jobsDir, `${jobId}.cancel`);
    if (!fs.existsSync(f)) {
      throw makeBrokerError(BROKER_CODES.JOB_NOT_FOUND, `Job '${jobId}' not found.`);
    }

    fs.writeFileSync(cancelFile, JSON.stringify({ cancelledAt: new Date().toISOString(), byPid: process.pid }), "utf8");
    const job = withStateLock(jobsDir, () => JSON.parse(fs.readFileSync(f, "utf8")));
    let terminatedPid = null;
    let forceKilled = false;

    if (job.workerPid && isPidAlive(job.workerPid)) {
      const waitEnd = Date.now() + Math.max(200, Number(graceMs));
      while (Date.now() < waitEnd && isPidAlive(job.workerPid)) {
        await asyncSleep(40);
      }
      if (isPidAlive(job.workerPid)) {
        await killProcessTree(job.workerPid);
        forceKilled = true;
        const killWait = Date.now() + 2500;
        while (Date.now() < killWait && isPidAlive(job.workerPid)) {
          await asyncSleep(40);
        }
      }
      terminatedPid = job.workerPid;
    }

    const latest = withStateLock(jobsDir, () => {
      const cur = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : job;
      if (cur.status !== "completed" && cur.status !== "failed") {
        cur.status = "cancelled";
        cur.phase = "cancelled";
        cur.cancelled = true;
        cur.finishedAt = cur.finishedAt || new Date().toISOString();
        writeJsonAtomic(f, cur);
      }
      return cur;
    });

    const jobSessionId = latest.sessionId || `${ctx.sessionId}:${jobId}`;
    await this._reapDeadWorkerResources(ctx, {
      sessionId: jobSessionId,
      workerPid: latest.workerPid || terminatedPid,
      forceKilled,
    });
    await this._reapAndCleanIdle(ctx);

    const workerAlive = Boolean(latest.workerPid && isPidAlive(latest.workerPid));
    if (!workerAlive) this.ownedJobs.delete(jobId);

    return {
      ok: true,
      jobId,
      status: latest.status,
      phase: latest.phase || latest.status,
      cancelled: true,
      terminatedPid,
      forceKilled,
      workerAlive,
    };
  }

  async getReceipt({ repo = null, receiptId }) {
    const ctx = this.createContext(repo);
    const found = findReceiptById(ctx.receiptDir, receiptId);
    if (!found) {
      throw makeBrokerError(BROKER_CODES.RECEIPT_NOT_FOUND, `Receipt '${receiptId}' not found in external trusted store.`);
    }
    return { ok: true, receipt: found };
  }

  async listReceipts({ repo = null, limit = 20 } = {}) {
    const ctx = this.createContext(repo);
    const receipts = listRecentReceipts(ctx.receiptDir, limit);
    return { ok: true, count: receipts.length, receipts };
  }

  async cleanupAllOwnedLeases({ waitExecMs = 1500 } = {}) {
    const entries = [...this.ownedLeases.entries()];
    for (const [leaseId, meta] of entries) {
      try {
        await this.release({ repo: meta.repo, slot: meta.slotId, leaseId, waitExecMs });
      } catch (err) {
        if (err?.code === BROKER_CODES.LEASE_BUSY) {
          try {
            await this.release({ repo: meta.repo, slot: meta.slotId, leaseId, force: true });
          } catch {}
        }
      }
    }
  }

  async shutdown() {
    const jobs = [...this.ownedJobs.values()];
    for (const meta of jobs) {
      try {
        if (!meta.workerPid || isPidAlive(meta.workerPid)) {
          await this.cancelJob({ repo: meta.repo, jobId: meta.jobId, graceMs: 400 });
        }
      } catch {}
      this.ownedJobs.delete(meta.jobId);
    }
    await this.cleanupAllOwnedLeases({ waitExecMs: 1000 });
  }
}
