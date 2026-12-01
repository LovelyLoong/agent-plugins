#!/usr/bin/env node
/**
 * Fake Unity official CLI (`unity`) for UnityCliDriver tests.
 *
 * Mirrors the real CLI's observable contract: `--format json` envelope on stdout
 * ({ success, command, data, errors, warnings }), exit code 6 on failure, an Editor log written to
 * `--log-file` (run) or a forwarded `-logFile` (test), and an NUnit report written to `--output`.
 *
 * Env controls:
 *   FAKE_UNITY_MODE    ok | compile-error | tests-fail   (default ok)
 *   FAKE_UNITY_EDITORS 1 => `status` reports one connected Editor
 *   FAKE_UNITY_RECORD  file to append one JSON line per invocation ({ argv, cwd })
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_UNITY_MODE || "ok";
if (process.env.FAKE_UNITY_RECORD) {
  fs.appendFileSync(process.env.FAKE_UNITY_RECORD, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`);
}

const cmd = argv[0];
const dd = argv.indexOf("--");
const own = dd >= 0 ? argv.slice(0, dd) : argv;
const forwarded = dd >= 0 ? argv.slice(dd + 1) : [];
const opt = (name) => {
  const i = own.indexOf(name);
  return i >= 0 ? own[i + 1] : null;
};
const out = (obj, code = 0) => {
  process.stdout.write(`${JSON.stringify({ command: cmd, warnings: [], errors: [], data: null, ...obj }, null, 2)}\n`);
  process.exit(code);
};
const fail = (message) => out({ success: false, errors: [{ code: "COMMAND_FAILED", message }] }, 6);

if (forwarded.includes("-quit")) fail("Forwarded argument '-quit' conflicts with a reserved Unity flag managed by this command.");

if (cmd === "run") {
  const projectPath = own[1];
  if (!fs.existsSync(path.join(projectPath, "ProjectSettings", "ProjectVersion.txt"))) fail(`Not a Unity project: ${projectPath}`);
  const logFile = opt("--log-file");
  const errLine = "Assets\\Broken.cs(1,42): error CS0029: Cannot implicitly convert type 'string' to 'int'";
  const log =
    mode === "compile-error"
      ? `-batchmode\n-quit\n-projectPath\n${projectPath}\n${errLine}\n${errLine}\n${errLine}\nScripts have compiler errors.\n`
      : `-batchmode\n-quit\n-projectPath\n${projectPath}\n-accessToken\nFAKE_SECRET_TOKEN\nExiting batchmode successfully now!\n`;
  if (logFile) fs.writeFileSync(logFile, log);
  // Like a first import that generates a settings file the repo does not track yet.
  if (mode === "drift") fs.writeFileSync(path.join(projectPath, "ProjectSettings", "Generated.asset"), "generated\n");
  if (mode === "compile-error") fail("Unity process exited with code 1.");
  out({ success: true, data: { projectPath } });
}

if (cmd === "test") {
  const projectPath = own[1];
  const output = opt("--output");
  const li = forwarded.indexOf("-logFile");
  if (li >= 0) fs.writeFileSync(forwarded[li + 1], "-runTests\nTest run finished\n");
  const total = mode === "no-tests" ? 0 : 2;
  const failed = mode === "tests-fail" ? 1 : 0;
  const passed = total - failed;
  fs.writeFileSync(
    output,
    `<?xml version="1.0" encoding="utf-8"?>\n<test-run id="2" testcasecount="${total}" result="${failed ? "Failed" : "Passed"}" total="${total}" passed="${passed}" failed="${failed}" skipped="0">\n</test-run>\n`
  );
  if (failed) fail("1 test failed.");
  out({ success: true, data: { projectPath, output, reports: { nunit: output, junit: null } } });
}

if (cmd === "status") {
  // Same envelope as `unity status --format json` (Unity CLI 1.1.0), including the no-Editor failure.
  const projectPath = opt("--project-path");
  const editors = process.env.FAKE_UNITY_EDITORS === "1" ? [{ port: 7800, projectPath, version: "6000.3.21f1", pid: 4242, state: "ready" }] : [];
  const data = { count: editors.length, instances: editors, items: editors, total: editors.length, nextPage: null, partial: false };
  if (editors.length === 0) {
    out({ success: false, data, errors: [{ code: "STATUS_NO_INSTANCES", message: "No Unity Editor with the Pipeline package found." }] }, 12);
  }
  out({ success: true, data });
}

if (cmd === "recompile") {
  out({ success: true, data: { projectPath: opt("--project-path"), errorCount: 0, warningCount: 2 } });
}

if (cmd === "command") {
  out({ success: true, data: { result: true } });
}

fail(`fake unity: unsupported command '${cmd}'`);
