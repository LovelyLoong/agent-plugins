#!/usr/bin/env node
/**
 * Harness-Agnostic Workflow Core CLI & Cross-Language Stdin/Stdout JSON Wire Entrypoint.
 *
 * Commands:
 *   ping
 *   list-workflows [--all]
 *   init <slug> [--workflow <id>] [--level <levelId>] [--profile <profileName>] [--force]
 *   plan-dispatch [--slug <slug>] [--role reviewer] [--level <levelId>] [--escalate a,b]
 *                 [--target <provider:model>] [--effort <level>] [--profile <profileName>]
 *                 [--user-continue] [--replay] [--adapter <adapterId>]
 *   confirm-dispatch [--slug <slug>] --action <actionId> [--external-ref <ref>]
 *   verify-output [--slug <slug>] [--token <resumeToken>] [--report <path>] [--store-dir <id>=<dir>]
 *   record-docsync [--slug <slug>] [--updated a,b] [--skip-reason "..."] [--allow-major-rewrite "..."]
 *   check-ready [--slug <slug>] [--store-dir <id>=<dir>]
 *   status [--slug <slug>]
 *   route-model --role <roleId> [--target <provider:model>] [--effort <level>] [--profile <profileName>]
 *   --stdin-json   (reads { op, repo, payload } JSON from stdin, writes JSON response to stdout)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHostAdapter } from "../adapters/hosts/index.mjs";
import { loadRoleSpec } from "./gate.mjs";
import { resolveModelRouting } from "./model-router.mjs";
import {
  checkReady,
  confirmDispatch,
  getStatus,
  initTask,
  listWorkflows,
  loadProjectContext,
  planDispatch,
  recordDocSync,
  verifyOutput,
} from "./state-machine.mjs";
import { normRel } from "./workspace-hash.mjs";

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  const storeDirs = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
      const val =
        eq > 0
          ? a.slice(eq + 1)
          : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")
          ? argv[++i]
          : true;
      if (k === "store-dir" && typeof val === "string") {
        const idx = val.indexOf("=");
        if (idx > 0) storeDirs[val.slice(0, idx)] = val.slice(idx + 1);
      } else {
        flags[k] = val;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags, storeDirs };
}

function splitCsv(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function executeOp(op, repoRoot, payload = {}, env = process.env) {
  if (op === "ping") {
    return {
      ok: true,
      protocolVersion: "1.0.0",
      runtime: "node-esm",
      nodeVersion: process.version,
    };
  }

  if (op === "list-workflows") {
    return listWorkflows(repoRoot, { includeInactive: Boolean(payload.all) });
  }

  if (op === "init") {
    return initTask(repoRoot, {
      slug: payload.slug,
      workflowId: payload.workflow || null,
      level: payload.level || null,
      routingProfile: payload.profile || null,
      force: Boolean(payload.force),
    });
  }

  if (op === "plan-dispatch") {
    const effectiveEnv = payload.envOverride !== undefined ? payload.envOverride : env;
    const hostAdapter =
      payload.noHostAdapter === true
        ? null
        : createHostAdapter(effectiveEnv, payload.adapter || null);
    return planDispatch(repoRoot, {
      slug: payload.slug || null,
      roleId: payload.role || null,
      level: payload.level || null,
      escalatedChecks: payload.escalatedChecks || [],
      targetOverride: payload.target || null,
      effortOverride: payload.effort || null,
      profileOverride: payload.profile || null,
      userContinue: Boolean(payload.userContinue),
      forceConcurrent: Boolean(payload.forceConcurrent),
      replayPending: Boolean(payload.replay),
      hostAdapter,
      env: effectiveEnv,
    });
  }

  if (op === "confirm-dispatch") {
    return confirmDispatch(repoRoot, {
      slug: payload.slug || null,
      actionId: payload.actionId || null,
      externalRef: payload.externalRef || null,
    });
  }

  if (op === "verify-output") {
    return verifyOutput(repoRoot, {
      slug: payload.slug || null,
      resumeToken: payload.resumeToken !== undefined ? payload.resumeToken : null,
      reportPath: payload.reportPath || null,
      storeDirs: payload.storeDirs || {},
      env: payload.envOverride !== undefined ? payload.envOverride : env,
    });
  }

  if (op === "record-docsync") {
    return recordDocSync(repoRoot, {
      slug: payload.slug || null,
      updatedFiles: payload.updatedFiles || [],
      skipReason: payload.skipReason || "",
      allowMajorRewriteReason: payload.allowMajorRewriteReason || "",
    });
  }

  if (op === "check-ready") {
    return checkReady(repoRoot, {
      slug: payload.slug || null,
      storeDirs: payload.storeDirs || {},
      env: payload.envOverride !== undefined ? payload.envOverride : env,
    });
  }

  if (op === "status") {
    return getStatus(repoRoot, { slug: payload.slug || null });
  }

  if (op === "route-model") {
    const ctx = loadProjectContext(repoRoot);
    const roleId = payload.role || "reviewer";
    const roleRel = normRel(path.join(ctx.profile.rolesDir, `${roleId}.md`));
    const roleLoaded = fs.existsSync(path.join(ctx.roots.cwdRoot, roleRel))
      ? loadRoleSpec(ctx.roots.cwdRoot, roleRel)
      : null;
    const routing = resolveModelRouting({
      roleId,
      roleSpec: roleLoaded?.spec || null,
      repoSlug: ctx.profile.repoSlug,
      projectRoutingPath: ctx.routingPath,
      perRunTarget: payload.target || null,
      perRunEffort: payload.effort || null,
      routingProfile: payload.profile || null,
      env: payload.envOverride !== undefined ? payload.envOverride : env,
    });
    return { ok: true, roleId, routing };
  }

  const err = new Error(`[UNKNOWN_COMMAND] Unsupported command '${op}'.`);
  err.code = "UNKNOWN_COMMAND";
  throw err;
}

function main() {
  const { pos, flags, storeDirs } = parseArgs(process.argv.slice(2));

  if (flags["stdin-json"]) {
    const raw = fs.readFileSync(0, "utf8").trim();
    const req = raw ? JSON.parse(raw) : { op: "ping" };
    const res = executeOp(req.op, req.repo || flags.repo || process.cwd(), req.payload || {}, process.env);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    if (res && res.ok === false) process.exit(1);
    return;
  }

  const cmd = pos[0] || "status";
  const repoRoot = flags.repo || process.cwd();
  const payload = {
    slug: cmd === "init" ? pos[1] || flags.slug : flags.slug,
    workflow: typeof flags.workflow === "string" ? flags.workflow : null,
    all: Boolean(flags.all),
    level: flags.level || null,
    force: Boolean(flags.force),
    role: typeof flags.role === "string" ? flags.role : null,
    escalatedChecks: splitCsv(flags.escalate),
    target: flags.target || null,
    effort: flags.effort || null,
    profile: typeof flags.profile === "string" ? flags.profile : null,
    userContinue: Boolean(flags["user-continue"]),
    forceConcurrent: Boolean(flags["force-concurrent"]),
    replay: Boolean(flags.replay),
    adapter: flags.adapter || null,
    actionId: flags.action || null,
    externalRef: flags["external-ref"] || null,
    resumeToken: flags.token !== undefined ? flags.token : null,
    reportPath: flags.report || null,
    updatedFiles: splitCsv(flags.updated),
    skipReason: typeof flags["skip-reason"] === "string" ? flags["skip-reason"] : "",
    allowMajorRewriteReason:
      typeof flags["allow-major-rewrite"] === "string" ? flags["allow-major-rewrite"] : "",
    storeDirs,
  };

  const res = executeOp(cmd, repoRoot, payload, process.env);
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (res && res.ok === false) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, code: err.code || "CLI_ERROR", error: err.message })}\n`
    );
    process.exit(1);
  }
}
