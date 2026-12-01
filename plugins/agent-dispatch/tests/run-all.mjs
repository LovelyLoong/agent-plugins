#!/usr/bin/env node
/**
 * Master Test Runner for plugins/agent-dispatch/tests/.
 * Runs all 6 test suites and reports structured results with exact exit code.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SUITES = [
  "core-unit.test.mjs",
  "schema-conformance.test.mjs",
  "adversarial-canary.test.mjs",
  "python-wire.test.mjs",
  "dispatcher.test.mjs",
  "guard-workflow.test.mjs",
];

function main() {
  const results = [];
  let overallOk = true;

  for (const suite of SUITES) {
    const abs = path.join(__dirname, suite);
    const t0 = Date.now();
    const proc = spawnSync(process.execPath, ["--test", abs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const durationMs = Date.now() - t0;
    const ok = proc.status === 0;
    if (!ok) overallOk = false;
    results.push({
      suite,
      ok,
      exitCode: proc.status,
      durationMs,
      stdout: (proc.stdout || "").trim(),
      stderr: (proc.stderr || "").trim(),
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: overallOk,
        nodeVersion: process.version,
        suitesPassed: results.filter((r) => r.ok).length,
        suitesTotal: results.length,
        results,
      },
      null,
      2
    )
  );
  if (!overallOk) process.exit(1);
}

main();
