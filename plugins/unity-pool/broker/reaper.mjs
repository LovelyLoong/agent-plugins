/**
 * Cross-Repo Machine-Wide Quota Table (_mq/active.json) & Strict `global -> repo` Lock Helpers.
 *
 * CRITICAL INVARIANTS:
 *  - Lock order is ALWAYS `global (_mq) -> repo (<repoDir>)`, NEVER `repo -> global`.
 *  - `_mq/active.json` tracks BOTH `leased` AND `warm-idle` Unity processes across ALL repos
 *    until OS process exit (preventing cross-repo warm-idle quota leaks).
 */
import fs from "node:fs";
import path from "node:path";
import { isPidAlive, withStateLockAsync, writeJsonAtomic } from "./fs-lock.mjs";
import { isPoolManagedCommandLine } from "./process-scan.mjs";
import { loadRepoState, saveRepoState } from "./slots.mjs";

export async function withGlobalAndRepoLockAsync(quotaDir, repoDataDir, fn, timeoutMs = 30000, signal = null) {
  return withStateLockAsync(
    quotaDir,
    () => withStateLockAsync(repoDataDir, fn, timeoutMs, signal),
    timeoutMs,
    signal
  );
}

export function loadGlobalActive(quotaDir) {
  const f = path.join(quotaDir, "active.json");
  if (!fs.existsSync(f)) return { version: 1, slots: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
    return { version: 1, slots: parsed.slots || {} };
  } catch {
    return { version: 1, slots: {} };
  }
}

export function saveGlobalActive(quotaDir, active) {
  active.updatedAt = new Date().toISOString();
  writeJsonAtomic(path.join(quotaDir, "active.json"), active);
}

/**
 * Adopt untracked pool-spawned Unity processes (identified by `-logFile <stateBaseDir>/<repo>/logs/unity-*.log`
 * or orphaned `repoState.managedUnity` entries missing from `_mq/active.json`) back into `_mq/active.json`
 * as `warm-idle` so they are never leaked as untouchable "external" zombies blocking quota/eviction.
 */
export function adoptOrphanManagedProcessesInMemory(
  globalActive,
  repoState,
  runningProcs,
  { stateBaseDir = null, knownSlots = null, repoRoot = null, repoDataDir = null, driverId = "unicli" } = {}
) {
  const now = Date.now();
  let mutatedGlobal = false;
  let mutatedRepo = false;
  const knownByKey = new Map();
  if (knownSlots) {
    for (const s of knownSlots.values()) knownByKey.set(s.key, s);
  }

  for (const proc of runningProcs || []) {
    const slotKey = proc.projectKey;
    if (!slotKey) continue;
    const known = knownByKey.get(slotKey) || null;
    const managed = repoState?.managedUnity?.[slotKey] || null;
    const hasActiveLease = Boolean(repoState?.leases?.[slotKey]);
    const isPoolSpawned = Boolean(
      proc.poolManaged === true ||
        (managed && (managed.pid === null || managed.pid === proc.pid)) ||
        (stateBaseDir && isPoolManagedCommandLine(proc.commandLine, stateBaseDir))
    );
    if (!isPoolSpawned) continue;

    if (known && !managed && repoState) {
      repoState.managedUnity[slotKey] = {
        pid: proc.pid,
        slotId: known.slotId,
        slotPath: known.path,
        projectPath: known.projectPath || known.path,
        mode: proc.mode || "headless",
        endpoint: proc.endpoint ?? null,
        driverId,
        startedAtMs: proc.startedAtMs || now,
        idleSinceMs: hasActiveLease ? null : proc.idleSinceMs ?? proc.startedAtMs ?? now,
      };
      mutatedRepo = true;
    }

    if (!globalActive.slots[slotKey] && !hasActiveLease) {
      const slotId = known?.slotId || managed?.slotId || `ext:${path.basename(proc.projectPath || slotKey)}`;
      const slotPath = known?.path || managed?.slotPath || proc.projectPath;
      const projectPath = known?.projectPath || managed?.projectPath || proc.projectPath || slotPath;
      const idleSinceMs =
        managed?.idleSinceMs ?? proc.idleSinceMs ?? proc.startedAtMs ?? managed?.startedAtMs ?? now;
      globalActive.slots[slotKey] = {
        repoRoot: known ? repoRoot : null,
        repoDataDir: known ? repoDataDir : null,
        slotId,
        slotPath,
        projectPath,
        driverId: managed?.driverId || driverId,
        state: "warm-idle",
        sessionId: null,
        holderPid: null,
        unityPid: proc.pid,
        endpoint: proc.endpoint ?? managed?.endpoint ?? null,
        mode: proc.mode || managed?.mode || "headless",
        persistent: true,
        external: false,
        adopted: true,
        idleSinceMs,
        updatedAtMs: now,
      };
      mutatedGlobal = true;
    }
  }

  return { mutatedGlobal, mutatedRepo };
}

/**
 * Reconcile `_mq/active.json` against live OS processes & PID liveness.
 * Returns any globally expired warm-idle slots eligible for shutdown outside locks.
 */
export function reconcileGlobalActiveInMemory(globalActive, runningProcs, idleKeepaliveSec = 240) {
  const now = Date.now();
  const keepaliveMs = Math.max(0, Number(idleKeepaliveSec ?? 240)) * 1000;
  let mutated = false;
  const expiredWarmIdle = [];

  for (const [slotKey, entry] of Object.entries(globalActive.slots)) {
    const liveProc = runningProcs.find((p) => p.projectKey === slotKey);

    if (entry.state === "leased") {
      const holderDead = entry.holderPid && !isPidAlive(entry.holderPid);
      const ttlExpired = !entry.holderPid && entry.expiresAtMs && now > entry.expiresAtMs;
      if (holderDead || ttlExpired) {
        if (liveProc && !liveProc.external) {
          entry.state = "warm-idle";
          entry.holderPid = null;
          entry.sessionId = null;
          entry.idleSinceMs = now;
          entry.unityPid = liveProc.pid;
          mutated = true;
        } else {
          delete globalActive.slots[slotKey];
          mutated = true;
        }
      }
      continue;
    }

    if (entry.state === "stopping") {
      if (entry.stopperPid && !isPidAlive(entry.stopperPid)) {
        if (liveProc && !liveProc.external) {
          entry.state = "warm-idle";
          entry.stopperPid = null;
          entry.idleSinceMs = now;
        } else {
          delete globalActive.slots[slotKey];
        }
        mutated = true;
      }
      continue;
    }

    if (entry.state === "warm-idle") {
      if (!liveProc) {
        delete globalActive.slots[slotKey];
        mutated = true;
        continue;
      }
      const idleSince = entry.idleSinceMs || entry.updatedAtMs || now;
      if (now - idleSince >= keepaliveMs) {
        expiredWarmIdle.push({ slotKey, ...entry });
      }
    }
  }

  return { mutated, expiredWarmIdle };
}

/**
 * Reconcile a single repo's `state.json` (queue, managedUnity, leases) against live OS processes.
 */
export function reconcileRepoStateInMemory(repoState, repoCfg, runningProcs) {
  const now = Date.now();
  const ttlMs = Math.max(30, Number(repoCfg.leaseTtlSeconds || 360)) * 1000;
  let mutated = false;
  const idleToStop = [];

  const prevQ = repoState.queue.length;
  repoState.queue = repoState.queue.filter((q) => {
    if (q.waiterPid && !isPidAlive(q.waiterPid)) return false;
    if (now - q.enqueuedAtMs > (repoCfg.queueTimeoutSeconds + 60) * 1000) return false;
    return true;
  });
  if (repoState.queue.length !== prevQ) mutated = true;

  for (const [slotKey, info] of Object.entries(repoState.managedUnity)) {
    const match = runningProcs.find((p) => p.projectKey === slotKey && (info.pid === null || p.pid === info.pid));
    if (!match) {
      delete repoState.managedUnity[slotKey];
      mutated = true;
    }
  }

  for (const [slotKey, lease] of Object.entries(repoState.leases)) {
    if (lease.holderPid) {
      if (isPidAlive(lease.holderPid)) {
        if (lease.expiresAtMs - now < ttlMs / 2) {
          lease.expiresAtMs = now + ttlMs;
          mutated = true;
        }
        continue;
      }
      delete repoState.leases[slotKey];
      if (repoState.managedUnity[slotKey]) repoState.managedUnity[slotKey].idleSinceMs = now;
      mutated = true;
    } else if (now > lease.expiresAtMs) {
      delete repoState.leases[slotKey];
      if (repoState.managedUnity[slotKey]) repoState.managedUnity[slotKey].idleSinceMs = now;
      mutated = true;
    }
  }

  const keepaliveMs = Math.max(0, Number(repoCfg.idleKeepaliveSeconds ?? 240)) * 1000;
  for (const [slotKey, info] of Object.entries(repoState.managedUnity)) {
    if (repoState.leases[slotKey]) continue;
    const idleSince = info.idleSinceMs || info.startedAtMs || now;
    if (now - idleSince >= keepaliveMs) {
      idleToStop.push({ slotKey, ...info });
    }
  }

  return { mutated, idleToStop };
}

/**
 * Stop a reserved `stopping` warm-idle Unity instance outside locks, then clean BOTH `_mq/active.json`
 * and its owning repo's `state.json` strictly under `global -> repo` lock order.
 */
export async function stopReservedSlotOutsideLock(driver, quotaDir, target) {
  let stopSucceeded = false;
  try {
    const closeRes = await driver.close(
      {
        slotId: target.slotId,
        slotPath: target.slotPath,
        projectPath: target.projectPath || target.slotPath,
        pid: target.unityPid ?? target.pid ?? null,
        endpoint: target.endpoint ?? null,
        mode: target.mode || "headless",
      },
      "stop"
    );
    stopSucceeded = closeRes?.clean !== false;
  } catch {
    stopSucceeded = false;
  } finally {
    const cleanup = () => {
      const ga = loadGlobalActive(quotaDir);
      const cur = ga.slots[target.slotKey];
      if (cur && (cur.stopperPid === process.pid || cur.state === "stopping")) {
        if (stopSucceeded) {
          delete ga.slots[target.slotKey];
        } else {
          // Process survived stop: keep tracked as warm-idle so it never leaks as an untracked zombie.
          cur.state = "warm-idle";
          cur.stopperPid = null;
          cur.idleSinceMs = Date.now();
          cur.updatedAtMs = Date.now();
        }
        saveGlobalActive(quotaDir, ga);
      }
      if (stopSucceeded && target.repoDataDir && target.repoRoot && fs.existsSync(target.repoDataDir)) {
        const rs = loadRepoState(target.repoDataDir, target.repoRoot);
        if (rs.managedUnity[target.slotKey]) {
          delete rs.managedUnity[target.slotKey];
          saveRepoState(target.repoDataDir, rs);
        }
      }
    };
    if (target.repoDataDir && fs.existsSync(target.repoDataDir)) {
      await withGlobalAndRepoLockAsync(quotaDir, target.repoDataDir, cleanup);
    } else {
      await withStateLockAsync(quotaDir, cleanup);
    }
  }
  return { stopped: stopSucceeded };
}
