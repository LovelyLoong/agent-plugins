#!/usr/bin/env node
/**
 * Master test runner for standalone `tools/unity-pool-mcp/`.
 * Runs all test suites (golden hash parity, MCP stdio 10-tool + async worker/cancel, broker hardening,
 * Unity-project-in-subdirectory + official Unity CLI driver).
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const suites = [
  { name: "hash-golden", file: path.join(__dirname, "hash-golden.test.mjs") },
  { name: "mcp-server", file: path.join(__dirname, "mcp-server.test.mjs") },
  { name: "broker-hardening", file: path.join(__dirname, "broker-hardening.test.mjs") },
  { name: "unity-cli-subdir", file: path.join(__dirname, "unity-cli-subdir.test.mjs") },
];

const results = [];
let overallExit = 0;

for (const s of suites) {
  const start = Date.now();
  const res = spawnSync(process.execPath, ["--test", "--test-reporter=spec", s.file], {
    cwd: __dirname,
    encoding: "utf8",
    timeout: 120000,
  });
  const exitCode = res.status ?? 1;
  if (exitCode !== 0) overallExit = exitCode;
  results.push({
    suite: s.name,
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - start,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  });
}

for (const r of results) {
  console.log(`\n=== [${r.ok ? "PASS" : "FAIL"}] ${r.suite} (${r.durationMs}ms, exit=${r.exitCode}) ===`);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
}

console.log(
  `\nSUMMARY: ${JSON.stringify({
    overallOk: overallExit === 0,
    suites: results.map((r) => ({ suite: r.suite, ok: r.ok, exitCode: r.exitCode, durationMs: r.durationMs })),
  })}`
);
process.exit(overallExit);
