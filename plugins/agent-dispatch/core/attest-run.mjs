#!/usr/bin/env node
/**
 * Generic Tamper-Resistant Attestation Runner (attest-run).
 *
 * Security invariants (CRITIQUE.md Section 3.1):
 *   - Required checks MUST execute via `--recipe <checkId> --challenge <chg>`, reading the
 *     pinned executable + argv strictly from `.agent-wf/verification-matrix.json`.
 *   - NEVER invokes a shell (`shell: false`), NEVER accepts arbitrary positional file paths
 *     or unallowlisted trailing flags.
 *   - Computes pre/post ws-hash/v1 `codeHash` + `hashPolicyDigest`, runs versioned semantic
 *     result parsers (catching `exit=0 / 0 tests`), and appends an integrity-chained
 *     `AttestationReceipt v1.0.0` strictly OUTSIDE the Git working tree.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createDocSyncAdapter } from "../adapters/docsync/index.mjs";
import { validateByName } from "../schemas/schema-validator.mjs";
import { readJsonSafe } from "./fs-lock.mjs";
import { computeRecipeDigest, validateNamedFilterValue } from "./gate.mjs";
import { appendAttestationReceipt, assertStoreOutsideRepo, resolveStoreRepoDir } from "./receipt-store.mjs";
import {
  buildCodeHashPolicy,
  canonicalJson,
  computeWorkspaceHash,
  normSlash,
  resolveGitRoots,
  sha256Digest,
} from "./workspace-hash.mjs";

const TOOL_ID = "attest-run";
const TOOL_VERSION = "1.0.0";

const TAP_FILE_WRAPPER_RE = /(?:^|[\/\\])[^\/\\]+\.(?:m|c)?[jt]sx?$/i;

function parseNodeTestTap(output) {
  const text = String(output || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\r\n/g, "\n");
  const grab = (label) => {
    const m = text.match(new RegExp(`^[#ℹ]\\s+${label}\\s+(\\d+)\\s*$`, "m"));
    return m ? Number.parseInt(m[1], 10) : null;
  };
  const totalDiscovered = grab("tests");
  const summaryPassed = grab("pass");
  const summaryFailed = grab("fail");
  const summarySkipped = grab("skipped") ?? 0;
  const summaryTodo = grab("todo") ?? 0;

  // Parse TAP test result lines (and Node 24+ default `spec` reporter lines when no TAP
  // lines are present) so file-only empty wrappers (e.g. `1..0` + `ok 1 - test\foo.test.mjs`
  // or `✔ test\foo.test.mjs (62.18ms)`) cannot spoof minTestsExecuted >= 1 when
  // --test-name-pattern matches 0 leaf tests.
  const tapLineRe = /^([ \t]*)(not ok|ok)\s+\d+(?:\s*-\s*(.*))?$/gm;
  const tapEntries = [];
  let m;
  while ((m = tapLineRe.exec(text)) !== null) {
    const rest = (m[3] || "").trim();
    const cleanName = rest.replace(/\s*#.*$/, "").trim();
    tapEntries.push({
      indent: m[1].length,
      isPass: m[2] === "ok",
      name: cleanName,
      isSkipped: /#\s*(?:SKIP|TODO)\b/i.test(rest),
    });
  }

  if (tapEntries.length === 0) {
    const specBody = text.split(/^(?:[✖✗]\s+failing tests:|ℹ\s+tests\s+\d+)\s*$/m)[0];
    const specLineRe = /^([ \t]*)([✔✓✖✗﹣⊘])\s+(.*)$/gm;
    while ((m = specLineRe.exec(specBody)) !== null) {
      const rest = (m[3] || "").trim();
      const isSkipped = m[2] === "﹣" || m[2] === "⊘" || /#\s*(?:SKIP|TODO)\b/i.test(rest);
      const cleanName = rest
        .replace(/\s*#.*$/, "")
        .replace(/\s*\(\d+(?:\.\d+)?\s*(?:ms|s)\)\s*$/i, "")
        .trim();
      tapEntries.push({
        indent: m[1].length,
        isPass: m[2] === "✔" || m[2] === "✓",
        name: cleanName,
        isSkipped,
      });
    }
  }

  let hasFileWrappers = false;
  const leafEntries = [];
  for (let i = 0; i < tapEntries.length; i++) {
    const cur = tapEntries[i];
    const rollsUpChildren = i > 0 && tapEntries[i - 1].indent > cur.indent;
    const isTopLevelFileWrapper = cur.indent === 0 && TAP_FILE_WRAPPER_RE.test(cur.name);
    if (isTopLevelFileWrapper) hasFileWrappers = true;
    if (rollsUpChildren || isTopLevelFileWrapper) continue;
    leafEntries.push(cur);
  }

  const hasEmptyPlan = /^\s*1\.\.0\s*$/m.test(text);
  let executed;
  let passed;
  let failed;
  let skipped;

  if (hasFileWrappers || hasEmptyPlan) {
    passed = leafEntries.filter((e) => e.isPass && !e.isSkipped).length;
    failed = leafEntries.filter((e) => !e.isPass && !e.isSkipped).length;
    skipped = leafEntries.filter((e) => e.isSkipped).length;
    executed = passed + failed;
  } else if (totalDiscovered !== null) {
    passed = summaryPassed ?? 0;
    failed = summaryFailed ?? 0;
    skipped = summarySkipped;
    executed = Math.max(0, totalDiscovered - summarySkipped - summaryTodo);
  } else if (leafEntries.length > 0) {
    passed = leafEntries.filter((e) => e.isPass && !e.isSkipped).length;
    failed = leafEntries.filter((e) => !e.isPass && !e.isSkipped).length;
    skipped = leafEntries.filter((e) => e.isSkipped).length;
    executed = passed + failed;
  } else {
    passed = (text.match(/^\s*[✔✓]\s+/gm) || []).length;
    failed = (text.match(/^\s*[✖✗]\s+/gm) || []).length;
    skipped = summarySkipped;
    executed = passed + failed;
  }

  return {
    parserId: "node-test-tap-v1",
    parserVersion: "1.0.0",
    metrics: {
      executed,
      passed,
      failed,
      skipped,
    },
  };
}

function parsePytestOutput(output) {
  const text = String(output || "");
  if (/no tests ran/i.test(text) || /collected\s+0\s+items/i.test(text)) {
    return {
      parserId: "pytest-v1",
      parserVersion: "1.0.0",
      metrics: { executed: 0, passed: 0, failed: 0, skipped: 0 },
    };
  }
  const grab = (word) => {
    const m = text.match(new RegExp(`(\\d+)\\s+${word}\\b`, "i"));
    return m ? Number.parseInt(m[1], 10) : 0;
  };
  const passed = grab("passed");
  const failed = grab("failed") + grab("error");
  const skipped = grab("skipped");
  const executed = passed + failed;
  return {
    parserId: "pytest-v1",
    parserVersion: "1.0.0",
    metrics: { executed, passed, failed, skipped },
  };
}

export function runSemanticParser(recipe, combinedOutput, exitCode) {
  const assertions = recipe?.semanticAssertions || {};
  const explicitParser = assertions.parserId || null;
  const isNodeTest =
    explicitParser === "node-test-tap-v1" ||
    (!explicitParser &&
      recipe?.executable === "node" &&
      Array.isArray(recipe?.argv) &&
      recipe.argv.includes("--test"));

  let parsed;
  if (isNodeTest) {
    parsed = parseNodeTestTap(combinedOutput);
  } else if (explicitParser === "pytest-v1") {
    parsed = parsePytestOutput(combinedOutput);
  } else {
    parsed = {
      parserId: explicitParser || "exit-code-v1",
      parserVersion: "1.0.0",
      metrics: null,
    };
  }

  const failureReasons = [];
  if (recipe?.requireExitZero !== false && exitCode !== 0) {
    failureReasons.push(`Process exited with code ${exitCode}.`);
  }
  if (assertions.minTestsExecuted !== undefined) {
    const ex = Number(parsed.metrics?.executed ?? 0);
    if (ex < assertions.minTestsExecuted) {
      failureReasons.push(`testsExecuted (${ex}) < minTestsExecuted (${assertions.minTestsExecuted}).`);
    }
  }
  if (assertions.maxFailed !== undefined) {
    const fl = Number(parsed.metrics?.failed ?? 0);
    if (fl > assertions.maxFailed) {
      failureReasons.push(`failed (${fl}) > maxFailed (${assertions.maxFailed}).`);
    }
  }

  return {
    metrics: parsed.metrics,
    semantic: {
      parserId: parsed.parserId,
      parserVersion: parsed.parserVersion,
      assertionsPassed: failureReasons.length === 0,
      ...(failureReasons.length > 0 ? { failureReasons } : {}),
    },
  };
}

function loadProjectHashPolicy(repoRoot) {
  const profile = readJsonSafe(path.join(repoRoot, ".agent-wf", "profile.json"), {}) || {};
  const docAdapterId = profile.docSyncAdapter || "noop";
  const docSyncConfigPath = profile.docSyncConfigPath
    ? path.join(repoRoot, profile.docSyncConfigPath)
    : path.join(repoRoot, ".agent-wf", "docsync-config.json");
  const docSyncConfig = readJsonSafe(docSyncConfigPath, {}) || {};
  const docAdapter = createDocSyncAdapter(docAdapterId);
  const docScopeGlobs = docAdapter.docScopeGlobs(docSyncConfig);
  return {
    profile,
    codeHashPolicy: buildCodeHashPolicy({ profile, docScopeGlobs }),
  };
}

export function runPinnedRecipe({
  repoRoot = process.cwd(),
  recipeId,
  challengeId = null,
  filters = {},
  extraTrailingArgs = [],
  slug = null,
  attemptId = null,
  actionId = null,
  storeDirs = {},
  env = process.env,
}) {
  if (!recipeId || typeof recipeId !== "string") {
    const err = new Error("[RECEIPT_COMMAND_MISMATCH] --recipe <checkId> is required for attested execution.");
    err.code = "RECEIPT_COMMAND_MISMATCH";
    throw err;
  }
  if (Array.isArray(extraTrailingArgs) && extraTrailingArgs.length > 0) {
    const err = new Error(
      `[RECEIPT_COMMAND_MISMATCH] Arbitrary trailing arguments (${extraTrailingArgs.join(" ")}) are forbidden under --recipe '${recipeId}'. Use allowlisted --filter <name>=<value> only.`
    );
    err.code = "RECEIPT_COMMAND_MISMATCH";
    throw err;
  }

  const roots = resolveGitRoots(repoRoot);
  if (!roots.isGitRepo) {
    throw new Error(`[WORKSPACE_HEALTH_VIOLATION] Not a git repository: ${repoRoot}`);
  }

  const { profile, codeHashPolicy } = loadProjectHashPolicy(roots.cwdRoot);
  const matrixRel = profile.verificationMatrixPath || ".agent-wf/verification-matrix.json";
  const matrixPath = path.join(roots.cwdRoot, matrixRel);
  const matrix = readJsonSafe(matrixPath, null);
  if (!matrix) {
    throw new Error(`[SCHEMA_VALIDATION_FAILED] Missing verification matrix at ${matrixRel}`);
  }
  const matrixCheck = validateByName("verification-matrix", matrix);
  if (!matrixCheck.valid) {
    throw new Error(
      `[SCHEMA_VALIDATION_FAILED] Invalid verification-matrix.json: ${JSON.stringify(matrixCheck.errors)}`
    );
  }

  const recipe = matrix.recipeCatalog?.[recipeId];
  if (!recipe) {
    const err = new Error(`[RECEIPT_COMMAND_MISMATCH] Recipe '${recipeId}' not found in verification-matrix.json.`);
    err.code = "RECEIPT_COMMAND_MISMATCH";
    throw err;
  }
  if (recipe.kind !== "cli-recipe" || !recipe.allowedToolIds.includes(TOOL_ID)) {
    const err = new Error(
      `[RECEIPT_COMMAND_MISMATCH] Recipe '${recipeId}' (kind=${recipe.kind}) cannot be executed by ${TOOL_ID}.`
    );
    err.code = "RECEIPT_COMMAND_MISMATCH";
    throw err;
  }
  if (recipe.allowShellWrapped !== false) {
    const err = new Error(`[RECEIPT_COMMAND_MISMATCH] Recipe '${recipeId}' must set allowShellWrapped=false.`);
    err.code = "RECEIPT_COMMAND_MISMATCH";
    throw err;
  }

  // Validate allowlisted filters strictly
  const finalArgv = [...recipe.argv];
  const validatedParams = {};
  const allowedFilters = recipe.allowlistedFilters || {};
  for (const [fName, fVal] of Object.entries(filters || {})) {
    const rule = allowedFilters[fName];
    if (!rule) {
      const err = new Error(
        `[RECEIPT_COMMAND_MISMATCH] Filter '${fName}' is not allowlisted for recipe '${recipeId}'.`
      );
      err.code = "RECEIPT_COMMAND_MISMATCH";
      throw err;
    }
    const chk = validateNamedFilterValue(fName, fVal, rule);
    if (!chk.ok) {
      const err = new Error(`[RECEIPT_COMMAND_MISMATCH] ${chk.reason}`);
      err.code = "RECEIPT_COMMAND_MISMATCH";
      throw err;
    }
    validatedParams[fName] = String(fVal);
    if (rule.flag) finalArgv.push(rule.flag, String(fVal));
    else finalArgv.push(String(fVal));
  }

  const storeRepoDir = resolveStoreRepoDir(TOOL_ID, roots.mainRepoRoot, { storeDirs, env });
  assertStoreOutsideRepo(storeRepoDir, roots.mainRepoRoot, roots.cwdRoot);

  const preSnap = computeWorkspaceHash(roots.cwdRoot, codeHashPolicy);
  const execCwd = path.resolve(roots.cwdRoot, recipe.workingDir || ".");
  const resolvedExe = recipe.executable === "node" ? process.execPath : recipe.executable;

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  // Strip inherited NODE_TEST_* context vars so nested `node --test` runs cleanly in isolation
  const childEnv = { ...env };
  for (const k of Object.keys(childEnv)) {
    if (/^NODE_TEST_/i.test(k)) delete childEnv[k];
  }
  const proc = spawnSync(resolvedExe, finalArgv, {
    cwd: execCwd,
    env: childEnv,
    shell: false,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const durationMs = Math.max(0, Date.now() - t0);
  const finishedAt = new Date().toISOString();
  const postSnap = computeWorkspaceHash(roots.cwdRoot, codeHashPolicy);

  const drifted = preSnap.hash !== postSnap.hash;
  const exitCode = typeof proc.status === "number" ? proc.status : 1;
  const stdout = proc.stdout || "";
  const stderr = proc.stderr || "";
  const combined = `${stdout}${stderr ? (stdout.endsWith("\n") ? "" : "\n") + stderr : ""}`;
  const snippet = combined.slice(0, 2000);
  const { metrics, semantic } = runSemanticParser(recipe, combined, exitCode);

  const receiptId = `rcpt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const logsDir = path.join(storeRepoDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const fullLogPath = path.join(logsDir, `${receiptId}.log`);
  fs.writeFileSync(fullLogPath, combined, "utf8");
  const outputSha256 = sha256Digest(Buffer.from(combined, "utf8"));

  const recipeDigest = computeRecipeDigest(recipe);
  const commandSha256 = sha256Digest(
    Buffer.from(
      canonicalJson({
        operation: null,
        executable: recipe.executable,
        argv: finalArgv,
        workingDir: recipe.workingDir,
      }),
      "utf8"
    )
  );

  const correlation = {};
  if (slug) correlation.slug = slug;
  if (attemptId) correlation.attemptId = attemptId;
  if (actionId) correlation.actionId = actionId;
  if (challengeId) correlation.challengeId = challengeId;
  correlation.checkDefinitionDigest = recipeDigest;

  const status = proc.error
    ? "error"
    : exitCode === 0 && semantic.assertionsPassed
    ? "pass"
    : "fail";

  const sessionId =
    env.AGENT_WF_SESSION_ID ||
    `cli-${os.userInfo().username}-${process.pid}`;

  const receiptWithoutIntegrity = {
    schemaVersion: "1.0.0",
    receiptId,
    timestamp: finishedAt,
    startedAt,
    finishedAt,
    correlation,
    repo: {
      mainRepoRoot: roots.mainRepoRoot,
      repoKey: roots.repoKey,
      executedPath: roots.cwdRoot,
      syncedFrom: null,
      headCommit: preSnap.headCommit,
    },
    workspaceSnapshot: {
      hashSpecVersion: preSnap.hashSpecVersion,
      hashPolicyDigest: preSnap.hashPolicyDigest,
      preExecCodeHash: preSnap.hash,
      postExecCodeHash: postSnap.hash,
      sourceCodeHash: drifted ? `drifted:${preSnap.hash}` : preSnap.hash,
      drifted,
    },
    executor: {
      toolId: TOOL_ID,
      toolVersion: TOOL_VERSION,
      driverId: "exec-file",
      sessionId,
      mode: "cli",
      hostPid: process.pid,
      workerPid: null,
    },
    invocation: {
      checkId: recipeId,
      ...(Object.keys(validatedParams).length > 0 ? { params: validatedParams } : {}),
      executable: recipe.executable,
      argv: finalArgv,
      command: [recipe.executable, ...finalArgv].join(" "),
      commandSha256,
      recipeDigest,
      workingDir: recipe.workingDir,
      shellWrapped: false,
    },
    outcome: {
      status,
      exitCode,
      durationMs,
      ...(metrics ? { metrics } : {}),
      semantic,
      artifactRefs: [
        {
          kind: "raw-log",
          path: normSlash(fullLogPath),
          sha256: outputSha256,
        },
      ],
      outputSnippet: snippet,
      fullLogPath: normSlash(fullLogPath),
      outputSha256,
    },
  };

  const stored = appendAttestationReceipt({
    storeId: TOOL_ID,
    mainRepoRoot: roots.mainRepoRoot,
    cwdRoot: roots.cwdRoot,
    storeDirs,
    env,
    receiptWithoutIntegrity,
  });

  return {
    ok: status === "pass" && !drifted,
    receipt: stored.receipt,
    journalPath: stored.journalPath,
  };
}

function parseCliArgs(argv) {
  const flags = {};
  const filters = {};
  let extraTrailingArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      extraTrailingArgs = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
      const val = eq > 0 ? a.slice(eq + 1) : argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      if (k === "filter" && typeof val === "string") {
        const fEq = val.indexOf("=");
        if (fEq <= 0) throw new Error("[RECEIPT_COMMAND_MISMATCH] --filter must use <name>=<value>.");
        filters[val.slice(0, fEq)] = val.slice(fEq + 1);
      } else {
        flags[k] = val;
      }
    }
  }
  return { flags, filters, extraTrailingArgs };
}

function main() {
  const { flags, filters, extraTrailingArgs } = parseCliArgs(process.argv.slice(2));
  const storeDirs = flags["store-dir"] ? { [TOOL_ID]: flags["store-dir"] } : {};
  const result = runPinnedRecipe({
    repoRoot: flags.repo || process.cwd(),
    recipeId: flags.recipe,
    challengeId: flags.challenge || null,
    filters,
    extraTrailingArgs,
    slug: flags.slug || null,
    attemptId: flags.attempt || null,
    actionId: flags.action || null,
    storeDirs,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, code: err.code || "ATTEST_RUN_ERROR", error: err.message })}\n`
    );
    process.exit(1);
  }
}
