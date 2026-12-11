#!/usr/bin/env node
/**
 * ============================================================================
 * MODULE CONTRACT CARD (ARCHITECTURE.md §4.2)
 * ----------------------------------------------------------------------------
 * Module: plugins/agent-flow/tests/run-all.mjs
 * Owner: Wave 1 initial v2 runner; Wave 3 (`redteam`) finalizes full ordering
 * Sole State Sovereignty:
 *   Discovers and executes all v2 `*.test.mjs` suites under `plugins/agent-flow/tests/`
 *   and emits structured JSON summary with strict non-zero exit on any failure.
 * Strict Non-Goals:
 *   - NEVER run v1 legacy tests or skip failing suites.
 * Linked Pre-Mortem Breakers:
 *   - All 8 Adversarial Redlines gate (ARCHITECTURE.md §4.3)
 * ============================================================================
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PREFERRED_ORDER = [
  "foundation.test.mjs",
  "membrane.test.mjs",
  "scheduler.test.mjs",
  "governance.test.mjs",
  "adversarial-eight.test.mjs",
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

  // 防退化因果说明: 任何单测或八大对抗性红线套件失败均必须以非零退出码阻断上线，严禁静默吞错或跳过失败套件。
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
