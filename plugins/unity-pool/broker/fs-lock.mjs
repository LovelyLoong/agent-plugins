/**
 * OS-level directory + open-FD mutex (Windows NTFS anti-ABA safe) & atomic JSON helpers.
 * Uses compact rename suffixes (m.r.<hex6>, m.d.<hex6>) to stay well under Windows MAX_PATH.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sleepMsSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.floor(ms)));
}

export function asyncSleep(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(1, Math.floor(ms)));
    const onAbort = signal
      ? () => {
          clearTimeout(timer);
          reject(signal.reason || new Error("Aborted"));
        }
      : null;
    if (signal && onAbort) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `t.${crypto.randomBytes(3).toString("hex")}`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  let lastErr = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") && attempt < 9) {
        sleepMsSync(10 + attempt * 10);
        continue;
      }
      break;
    }
  }
  try {
    fs.rmSync(tmp, { force: true });
  } catch {}
  throw lastErr;
}

function tryAcquireLockOnce(dataDir, lockDir, metaPath, token) {
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    fs.mkdirSync(lockDir);
    let ownerFd = null;
    try {
      ownerFd = fs.openSync(metaPath, "wx");
      fs.writeFileSync(ownerFd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), "utf8");
      return { acquired: true, ownerFd };
    } catch (innerErr) {
      if (ownerFd !== null) {
        try {
          fs.closeSync(ownerFd);
        } catch {}
      }
      if (innerErr && (innerErr.code === "ENOENT" || innerErr.code === "EEXIST")) {
        return { acquired: false, retryNow: true };
      }
      throw innerErr;
    }
  } catch (err) {
    if (err && err.code !== "EEXIST") throw err;
    try {
      let shouldBreakOrphan = false;
      if (fs.existsSync(metaPath)) {
        let owner = null;
        try {
          const rawMeta = fs.readFileSync(metaPath, "utf8").trim();
          if (rawMeta) owner = JSON.parse(rawMeta);
        } catch {}
        if (owner && owner.pid) {
          if (!isPidAlive(owner.pid)) shouldBreakOrphan = true;
        } else if (Date.now() - fs.statSync(metaPath).mtimeMs > 5000) {
          shouldBreakOrphan = true;
        }
      } else if (fs.existsSync(lockDir) && Date.now() - fs.statSync(lockDir).mtimeMs > 5000) {
        shouldBreakOrphan = true;
      }
      if (shouldBreakOrphan) {
        // Atomic rename fails with EPERM/EBUSY on Windows NTFS if a live owner still holds ownerFd open.
        const trashDir = path.join(dataDir, `m.d.${crypto.randomBytes(3).toString("hex")}`);
        fs.renameSync(lockDir, trashDir);
        fs.rmSync(trashDir, { recursive: true, force: true });
        return { acquired: false, retryNow: true };
      }
    } catch {}
    return { acquired: false, retryNow: false };
  }
}

function releaseLockHandle(dataDir, lockDir, metaPath, ownerFd, token) {
  if (ownerFd !== null) {
    try {
      fs.closeSync(ownerFd);
    } catch {}
  }
  try {
    const relDir = path.join(dataDir, `m.r.${crypto.randomBytes(3).toString("hex")}`);
    fs.renameSync(lockDir, relDir);
    fs.rmSync(relDir, { recursive: true, force: true });
  } catch {
    try {
      if (fs.existsSync(metaPath)) {
        const cur = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (cur.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

/**
 * Synchronous OS-level critical section (for sub-5ms state updates).
 */
export function withStateLock(dataDir, fn, timeoutMs = 30000) {
  const lockDir = path.join(dataDir, "mutex.lock");
  const metaPath = path.join(lockDir, "owner.json");
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  let ownerFd = null;

  while (true) {
    const attempt = tryAcquireLockOnce(dataDir, lockDir, metaPath, token);
    if (attempt.acquired) {
      ownerFd = attempt.ownerFd;
      break;
    }
    if (attempt.retryNow) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms acquiring mutex lock at ${lockDir}`);
    }
    sleepMsSync(20 + Math.floor(Math.random() * 35));
  }

  try {
    return fn();
  } finally {
    releaseLockHandle(dataDir, lockDir, metaPath, ownerFd, token);
  }
}

/**
 * Non-blocking async lock acquisition for MCP server event loop responsiveness.
 * Runs fn() while holding the OS-level open-FD lock; never blocks event loop during lock contention.
 */
export async function withStateLockAsync(dataDir, fn, timeoutMs = 30000, signal = null) {
  const lockDir = path.join(dataDir, "mutex.lock");
  const metaPath = path.join(lockDir, "owner.json");
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  let ownerFd = null;

  while (true) {
    const attempt = tryAcquireLockOnce(dataDir, lockDir, metaPath, token);
    if (attempt.acquired) {
      ownerFd = attempt.ownerFd;
      break;
    }
    if (attempt.retryNow) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms acquiring async mutex lock at ${lockDir}`);
    }
    await asyncSleep(20 + Math.floor(Math.random() * 35), signal);
  }

  try {
    return await fn();
  } finally {
    releaseLockHandle(dataDir, lockDir, metaPath, ownerFd, token);
  }
}
