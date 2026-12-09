#!/usr/bin/env node
/**
 * Detached background worker process spawned by `FlowEngine.submit()` (`flow_submit`).
 *
 * Runs durable workflows out-of-process so long multi-step executions are immune to
 * MCP client tool-call timeouts and survive host session disconnects.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FlowEngine } from "./engine.mjs";
import { appendRunEvent, readRunMeta, writeRunMeta } from "./event-log.mjs";
import { createDefaultRegistry } from "./registry.mjs";
import { LeaseManager } from "../gateway/lease-manager.mjs";
import { createDefaultPolicyResolver } from "../policies/index.mjs";

async function main() {
  const reqPath = process.argv[2];
  if (!reqPath || !fs.existsSync(reqPath)) {
    process.exit(2);
  }

  let req;
  try {
    req = JSON.parse(fs.readFileSync(reqPath, "utf8"));
  } catch {
    process.exit(2);
  }

  const workspaceDir = path.resolve(req.workspaceDir || process.cwd());
  const runsDir = path.resolve(req.runsDir);
  const homeDir = path.resolve(req.homeDir || os.homedir());
  const runDir = path.resolve(req.runDir || path.join(runsDir, req.runId));

  try {
    const registry = createDefaultRegistry({
      workspaceDir,
      homeDir,
      env: process.env,
    });
    const leaseManager = new LeaseManager({
      runsDir,
      defaultWorkspaceDir: workspaceDir,
    });
    const engine = new FlowEngine({
      registry,
      runsDir,
      workspaceDir,
      policyResolver: createDefaultPolicyResolver({ homeDir, env: process.env }),
      leaseManager,
      env: process.env,
      homeDir,
      allowExternalStateDir: Boolean(req.allowExternalStateDir),
    });

    const res = await engine.run(req.workflowId, {
      runId: req.runId,
      params: req.params || {},
      harness: req.harness || "mcp",
      manualConfirm: req.manualConfirm === true,
      maxCompositeDepth: req.maxCompositeDepth ?? 5,
      _lockHandoffNonce: req.lockHandoffNonce || null,
    });

    const ok = res?.status === "completed" || res?.status === "suspended";
    process.exitCode = ok ? 0 : 1;
  } catch (err) {
    try {
      const curMeta = readRunMeta(runDir);
      if (!curMeta || curMeta.status === "queued" || curMeta.status === "running") {
        const message = err?.message || String(err);
        const code = err?.code || "WORKER_EXCEPTION";
        appendRunEvent(runDir, {
          type: "run.failed",
          runId: req.runId,
          failedStep: null,
          reason: message,
          code,
        });
        writeRunMeta(runDir, {
          ...(curMeta || {
            schema: "flow-run-meta/v1",
            runId: req.runId,
            workflowId: req.workflowId,
            params: req.params || {},
            workspaceDir,
            createdAt: new Date().toISOString(),
          }),
          status: "failed",
          error: message,
          errorCode: code,
          updatedAt: new Date().toISOString(),
        });
      }
    } catch {}
    process.exitCode = 1;
  } finally {
    try {
      fs.rmSync(reqPath, { force: true });
    } catch {}
  }
}

main().finally(() => {
  process.exit(process.exitCode ?? 0);
});
