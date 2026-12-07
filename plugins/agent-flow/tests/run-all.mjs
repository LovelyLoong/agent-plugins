#!/usr/bin/env node
/**
 * Master Test Runner for plugins/agent-flow/tests/.
 * Runs all existing *.test.mjs suites and reports structured JSON results with exact exit code.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PREFERRED_ORDER = [
  "core.test.mjs",
  "transports.test.mjs",
  "engine.test.mjs",
  "policies.test.mjs",
  "mcp-server.test.mjs",
  "templates.test.mjs",
];

function discoverSuites() {
  const existing = fs
    .readdirSync(__dirname)
    .filter((f) => f.endsWith(".test.mjs"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const ordered = [];
  const seen = new Set();
  for (const name of PREFERRED_ORDER) {
    if (existing.includes(name)) {
      ordered.push(name);
      seen.add(name);
    }
  }
  for (const name of existing) {
    if (!seen.has(name)) {
      ordered.push(name);
    }
  }
  return ordered;
}

function main() {
  const suites = discoverSuites();
  const results = [];
  let overallOk = suites.length > 0;

  for (const suite of suites) {
    const abs = path.join(__dirname, suite);
    const t0 = Date.now();
    const proc = spawnSync(process.execPath, ["--test", abs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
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
