#!/usr/bin/env node
/**
 * Master Test Runner for the `agent-plugins` Monorepo.
 * Runs:
 *   1. plugins/agent-dispatch/tests/run-all.mjs (6 suites)
 *   2. plugins/unity-pool/tests/run-all.mjs (3 suites)
 *   3. plugins/agent-flow/tests/run-all.mjs (6 suites)
 *   4. scripts/install.test.mjs (installer/uninstaller/idempotency suite)
 *   5. scripts/privacy-audit.mjs (public-repo secret/path/identity gate)
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const STEPS = [
  { name: "agent-dispatch", args: [path.join(ROOT, "plugins/agent-dispatch/tests/run-all.mjs")] },
  { name: "unity-pool", args: [path.join(ROOT, "plugins/unity-pool/tests/run-all.mjs")] },
  { name: "agent-flow", args: [path.join(ROOT, "plugins/agent-flow/tests/run-all.mjs")] },
  { name: "installer", args: ["--test", path.join(ROOT, "scripts/install.test.mjs")] },
  { name: "privacy-audit", args: [path.join(ROOT, "scripts/privacy-audit.mjs")] },
];

let failed = false;
const summary = [];

for (const step of STEPS) {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, step.args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 360_000,
  });
  const ok = res.status === 0;
  if (!ok) failed = true;
  const durationMs = Date.now() - t0;
  summary.push({ name: step.name, ok, exitCode: res.status ?? 1, durationMs });
  console.log(`\n=== [${ok ? "PASS" : "FAIL"}] ${step.name} (${durationMs}ms) ===`);
  if (!ok) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
}

console.log(`\nMONOREPO SUMMARY: ${JSON.stringify({ ok: !failed, steps: summary }, null, 2)}`);
if (failed) process.exit(1);
