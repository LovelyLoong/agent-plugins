/**
 * Content-addressed ArtifactBlackboard for durable workflow runs.
 *
 * Stores payloads under `<runDir>/artifacts/<sha256_16>.<ext>` and maintains an
 * atomic, locked `<runDir>/blackboard.json` index so concurrent `forEach`
 * fan-outs never corrupt artifact metadata.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isPathInsideRoot,
  readJsonSafe,
  sha256Hex,
  withStateLock,
  writeJsonAtomic,
} from "./dispatch-bridge.mjs";

const MIME_TO_EXT = {
  "application/json": "json",
  "text/markdown": "md",
  "text/plain": "txt",
  "application/octet-stream": "bin",
};

function resolveMime(data, explicitMime) {
  if (typeof explicitMime === "string" && explicitMime.trim()) {
    return explicitMime.trim().toLowerCase();
  }
  if (Buffer.isBuffer(data)) return "application/octet-stream";
  if (typeof data === "string") return "text/plain";
  return "application/json";
}

function resolveExt(mime) {
  if (MIME_TO_EXT[mime]) return MIME_TO_EXT[mime];
  if (mime.includes("json")) return "json";
  if (mime.includes("markdown")) return "md";
  if (mime.startsWith("text/")) return "txt";
  return "bin";
}

function serializePayload(data, mime) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === "string" && mime !== "application/json") {
    return Buffer.from(data, "utf8");
  }
  return Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function deriveSummary(data, explicitSummary) {
  if (typeof explicitSummary === "string" && explicitSummary.trim()) {
    const s = explicitSummary.trim();
    return s.length > 240 ? `${s.slice(0, 237)}...` : s;
  }
  if (Buffer.isBuffer(data)) {
    return `binary (${data.length} bytes)`;
  }
  if (typeof data === "string") {
    const collapsed = data.replace(/\s+/g, " ").trim();
    return collapsed.length > 160 ? `${collapsed.slice(0, 157)}...` : collapsed;
  }
  if (data !== null && typeof data === "object") {
    try {
      const compact = JSON.stringify(data);
      return compact.length > 160 ? `${compact.slice(0, 157)}...` : compact;
    } catch {
      return "object";
    }
  }
  return String(data ?? "");
}

function writeBufferAtomicIfAbsent(targetPath, buf) {
  if (fs.existsSync(targetPath)) return;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.t.${process.pid}.${crypto.randomBytes(2).toString("hex")}`;
  fs.writeFileSync(tmpPath, buf);
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    if (!fs.existsSync(targetPath)) {
      throw err;
    }
  }
}

export class ArtifactBlackboard {
  constructor(runDir) {
    if (!runDir) {
      throw new Error("ArtifactBlackboard requires a runDir.");
    }
    this.runDir = path.resolve(String(runDir));
    this.artifactsDir = path.join(this.runDir, "artifacts");
    this.indexPath = path.join(this.runDir, "blackboard.json");
  }

  _readIndex() {
    const idx = readJsonSafe(this.indexPath, null);
    if (!idx || typeof idx !== "object" || !idx.entries || typeof idx.entries !== "object") {
      return { schemaVersion: "1.0.0", entries: {} };
    }
    return idx;
  }

  get entries() {
    return { ...this._readIndex().entries };
  }

  put(key, data, { mime, summary, producer = null } = {}) {
    const k = String(key || "").trim();
    if (!k) {
      throw new Error("ArtifactBlackboard.put requires a non-empty key.");
    }
    const resolvedMime = resolveMime(data, mime);
    const ext = resolveExt(resolvedMime);
    const buf = serializePayload(data, resolvedMime);
    const fullHash = sha256Hex(buf);
    const hash16 = fullHash.slice(0, 16);
    const fileName = `${hash16}.${ext}`;
    const uri = `artifact://${fileName}`;
    const targetPath = path.join(this.artifactsDir, fileName);
    const resolvedSummary = deriveSummary(data, summary);

    return withStateLock(this.runDir, () => {
      fs.mkdirSync(this.artifactsDir, { recursive: true });
      writeBufferAtomicIfAbsent(targetPath, buf);

      const index = this._readIndex();
      const ref = {
        key: k,
        uri,
        file: `artifacts/${fileName}`,
        sha256: `sha256:${fullHash}`,
        bytes: buf.length,
        mime: resolvedMime,
        summary: resolvedSummary,
        producer: producer ? String(producer) : null,
        createdAt: new Date().toISOString(),
      };
      index.entries[k] = ref;
      writeJsonAtomic(this.indexPath, index);
      return ref;
    });
  }

  getRef(key) {
    if (!key) return null;
    const index = this._readIndex();
    return index.entries[String(key)] || null;
  }

  readByUri(uri) {
    if (typeof uri !== "string" || !uri.startsWith("artifact://")) {
      return null;
    }
    const fileName = uri.slice("artifact://".length).trim();
    if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) {
      return null;
    }
    const targetPath = path.join(this.artifactsDir, fileName);
    if (!isPathInsideRoot(targetPath, this.artifactsDir)) {
      return null;
    }
    if (!fs.existsSync(targetPath)) return null;

    if (fileName.endsWith(".bin")) {
      return fs.readFileSync(targetPath);
    }
    const raw = fs.readFileSync(targetPath, "utf8");
    if (fileName.endsWith(".json")) {
      return JSON.parse(raw);
    }
    return raw;
  }

  readContent(key) {
    const ref = this.getRef(key);
    if (!ref) return null;
    const byUri = this.readByUri(ref.uri);
    if (byUri !== null) return byUri;
    if (ref.file) {
      const targetPath = path.join(this.runDir, ref.file);
      if (!isPathInsideRoot(targetPath, this.runDir) || !fs.existsSync(targetPath)) {
        return null;
      }
      if (ref.mime === "application/octet-stream") {
        return fs.readFileSync(targetPath);
      }
      const raw = fs.readFileSync(targetPath, "utf8");
      if (ref.mime === "application/json") {
        return JSON.parse(raw);
      }
      return raw;
    }
    return null;
  }

  hasRefBlob(ref) {
    if (!ref || typeof ref !== "object") return false;
    let targetPath = null;
    if (typeof ref.uri === "string" && ref.uri.startsWith("artifact://")) {
      const fileName = ref.uri.slice("artifact://".length).trim();
      if (fileName && !fileName.includes("/") && !fileName.includes("\\") && !fileName.includes("..")) {
        const candidate = path.join(this.artifactsDir, fileName);
        if (isPathInsideRoot(candidate, this.artifactsDir) && fs.existsSync(candidate)) {
          targetPath = candidate;
        }
      }
    }
    if (!targetPath && typeof ref.file === "string" && ref.file.trim()) {
      const candidate = path.join(this.runDir, ref.file);
      if (isPathInsideRoot(candidate, this.runDir) && fs.existsSync(candidate)) {
        targetPath = candidate;
      }
    }
    if (!targetPath) return false;
    try {
      const st = fs.statSync(targetPath);
      if (!st.isFile()) return false;
      const buf = fs.readFileSync(targetPath);
      if (typeof ref.bytes === "number" && Number.isFinite(ref.bytes) && buf.length !== ref.bytes) {
        return false;
      }
      if (typeof ref.sha256 === "string" && ref.sha256.startsWith("sha256:")) {
        if (`sha256:${sha256Hex(buf)}` !== ref.sha256) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  restoreRef(key, ref) {
    const k = String(key || "").trim();
    if (!k || !this.hasRefBlob(ref)) return false;
    return withStateLock(this.runDir, () => {
      if (!this.hasRefBlob(ref)) return false;
      const index = this._readIndex();
      index.entries[k] = { ...ref, key: k };
      writeJsonAtomic(this.indexPath, index);
      return true;
    });
  }

  listRefs() {
    return Object.values(this._readIndex().entries);
  }
}
