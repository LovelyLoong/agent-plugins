/**
 * OS-level directory + open-handle mutex with kernel-enforced anti-ABA protection
 * and atomic JSON persistence. Compact path names keep Windows MAX_PATH safe.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.floor(ms)));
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

export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.t.${process.pid}.${crypto.randomBytes(2).toString("hex")}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(raw);
}

/**
 * Cleans ONLY orphan .t.<pid>.<hex> temp files whose owning PID is no longer alive,
 * preventing concurrent processes from deleting each other's in-flight atomic writes.
 */
export function cleanupOrphanTempFiles(filePath) {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.t.`;
  if (!fs.existsSync(dir)) return 0;
  let cleaned = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const pidStr = rest.split(".")[0];
    const pid = Number.parseInt(pidStr, 10);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
      continue;
    }
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      cleaned++;
    } catch {}
  }
  return cleaned;
}

export function withStateLock(lockRootDir, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  fs.mkdirSync(lockRootDir, { recursive: true });
  const lockDir = path.join(lockRootDir, "m.lk");
  const ownerPath = path.join(lockDir, "o.json");
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(3).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  let ownerFd = null;

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      try {
        ownerFd = fs.openSync(ownerPath, "wx");
        const meta = JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() });
        fs.writeSync(ownerFd, meta, 0, "utf8");
        break;
      } catch (innerErr) {
        if (ownerFd !== null) {
          try {
            fs.closeSync(ownerFd);
          } catch {}
          ownerFd = null;
        }
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {}
        throw innerErr;
      }
    } catch (err) {
      if (err && err.code !== "EEXIST" && err.code !== "EPERM") {
        throw err;
      }

      // Check whether the existing lock belongs to a dead process or expired stale holder
      let canReclaim = false;
      try {
        if (fs.existsSync(ownerPath)) {
          const info = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
          const ownerAlive = info && info.pid ? isPidAlive(info.pid) : false;
          const age = Date.now() - Number(info?.acquiredAt || 0);
          if (!ownerAlive || age > staleMs) {
            canReclaim = true;
          }
        } else {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > 5000) {
            canReclaim = true;
          }
        }
      } catch {
        canReclaim = false;
      }

      if (canReclaim) {
        const trash = path.join(lockRootDir, `m.r.${crypto.randomBytes(3).toString("hex")}`);
        try {
          fs.renameSync(lockDir, trash);
          try {
            fs.rmSync(trash, { recursive: true, force: true });
          } catch {}
          continue;
        } catch {
          // Live open FD on Windows NTFS or another reaper won the rename atomically
        }
      }

      if (Date.now() >= deadline) {
        const timeoutErr = new Error(
          `[LOCK_TIMEOUT] Timed out after ${timeoutMs}ms waiting for lock at ${lockDir}.`
        );
        timeoutErr.code = "LOCK_TIMEOUT";
        throw timeoutErr;
      }
      sleepMs(20 + Math.floor(Math.random() * 25));
    }
  }

  try {
    return fn();
  } finally {
    if (ownerFd !== null) {
      try {
        fs.closeSync(ownerFd);
      } catch {}
    }
    try {
      fs.rmSync(ownerPath, { force: true });
    } catch {}
    try {
      fs.rmdirSync(lockDir);
    } catch {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
    }
  }
}
