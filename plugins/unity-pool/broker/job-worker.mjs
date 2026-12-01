#!/usr/bin/env node
/**
 * Detached background worker process spawned by `PoolBroker.submit()`.
 *
 * Isolates long Unity compile/test executions out-of-process so the MCP stdio server's
 * JSON-RPC event loop NEVER freezes, and supports real AbortSignal + process-tree termination on cancel.
 */
import fs from "node:fs";
import path from "node:path";
import { withStateLock, writeJsonAtomic } from "./fs-lock.mjs";
import { PoolBroker } from "./pool-broker.mjs";
import { createDriverByName } from "../drivers/index.mjs";

async function main() {
  const reqFile = process.argv[2];
  if (!reqFile || !fs.existsSync(reqFile)) {
    process.exit(2);
  }
  const req = JSON.parse(fs.readFileSync(reqFile, "utf8"));
  const { jobId, jobFile, cancelFile } = req;
  const jobsDir = path.dirname(jobFile);

  const updateJob = (patch) => {
    withStateLock(jobsDir, () => {
      let cur = {};
      try {
        if (fs.existsSync(jobFile)) cur = JSON.parse(fs.readFileSync(jobFile, "utf8"));
      } catch {}
      writeJsonAtomic(jobFile, { ...cur, ...patch, jobId, workerPid: process.pid });
    });
  };

  const ac = new AbortController();
  const pollCancel = setInterval(() => {
    if (cancelFile && fs.existsSync(cancelFile)) {
      if (!ac.signal.aborted) ac.abort(new Error("Job cancelled by sentinel"));
    }
  }, 40);
  pollCancel.unref();

  const onSignal = () => {
    if (!ac.signal.aborted) ac.abort(new Error("Job cancelled by OS signal"));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  try {
    if (cancelFile && fs.existsSync(cancelFile)) {
      updateJob({ status: "cancelled", phase: "cancelled", cancelled: true, finishedAt: new Date().toISOString() });
      return;
    }

    let lastPhase = "acquiring";
    updateJob({ status: "running", phase: "acquiring", startedAt: new Date().toISOString() });
    const driver = createDriverByName(req.driverName, {
      ...(req.driverInitOpts || {}),
      stateBaseDir: req.stateBaseDir,
    });
    const broker = new PoolBroker({
      driver,
      stateBaseDir: req.stateBaseDir,
      receiptBaseDir: req.receiptBaseDir,
      sessionId: req.sessionId,
      repoConfigOverrides: req.repoConfigOverrides || {},
      globalConfigOverrides: req.globalConfigOverrides || {},
      driverInitOpts: req.driverInitOpts || {},
    });

    const result = await broker.run({
      ...req.runOpts,
      holderPid: process.pid,
      workerPid: process.pid,
      signal: ac.signal,
      onPhase: (phase, meta = null) => {
        if (phase === lastPhase && !(meta && meta.slotId)) return;
        lastPhase = phase;
        const patch = { phase };
        if (meta && meta.slotId) patch.slotId = meta.slotId;
        updateJob(patch);
      },
    });

    const wasCancelled = Boolean(ac.signal.aborted || result.aborted || (cancelFile && fs.existsSync(cancelFile)));
    const finalStatus = wasCancelled ? "cancelled" : result.ok ? "completed" : "failed";
    updateJob({
      status: finalStatus,
      phase: finalStatus,
      cancelled: wasCancelled,
      result,
      finishedAt: new Date().toISOString(),
    });
  } catch (err) {
    const wasCancelled = Boolean(ac.signal.aborted || (cancelFile && fs.existsSync(cancelFile)));
    const finalStatus = wasCancelled ? "cancelled" : "failed";
    updateJob({
      status: finalStatus,
      phase: finalStatus,
      cancelled: wasCancelled,
      error: { code: err.code || "JOB_FAILED", message: err.message || String(err) },
      finishedAt: new Date().toISOString(),
    });
  } finally {
    clearInterval(pollCancel);
    try {
      fs.rmSync(reqFile, { force: true });
    } catch {}
    try {
      if (cancelFile && fs.existsSync(cancelFile)) fs.rmSync(cancelFile, { force: true });
    } catch {}
  }
}

main().then(
  () => process.exit(0),
  () => process.exit(1)
);
