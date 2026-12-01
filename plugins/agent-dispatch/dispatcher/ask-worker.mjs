#!/usr/bin/env node
/**
 * Detached background worker for non-blocking standalone cross-model jobs (`dispatch_submit`).
 */
import fs from "node:fs";
import { writeJsonAtomic } from "../core/fs-lock.mjs";
import { runStandaloneAsk } from "./dispatcher.mjs";

async function main() {
  const reqPath = process.argv[2];
  if (!reqPath || !fs.existsSync(reqPath)) {
    process.exit(2);
  }
  const req = JSON.parse(fs.readFileSync(reqPath, "utf8"));
  try {
    const res = await runStandaloneAsk(req.repoRoot, {
      ...(req.opts || {}),
      env: process.env,
    });
    if (!res.ok && req.jobPath && fs.existsSync(req.jobPath)) {
      try {
        const cur = JSON.parse(fs.readFileSync(req.jobPath, "utf8"));
        if (cur.status === "queued" || cur.status === "running") {
          writeJsonAtomic(req.jobPath, {
            ...cur,
            status: res.status || "failed",
            ok: false,
            exitCode: res.exitCode ?? 1,
            errorCode: res.errorCode || "WORKER_FAILED",
            error: res.error || "Standalone ask failed",
            finishedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      } catch {}
    }
    process.exit(res.ok ? 0 : res.exitCode || 1);
  } catch (err) {
    if (req.jobPath) {
      try {
        writeJsonAtomic(req.jobPath, {
          schemaVersion: "1.0.0",
          mode: "standalone-ask",
          askId: req.jobId,
          jobId: req.jobId,
          status: "failed",
          ok: false,
          errorCode: err?.code || "WORKER_EXCEPTION",
          error: err?.message || String(err),
          finishedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      } catch {}
    }
    process.exit(1);
  }
}

main();
