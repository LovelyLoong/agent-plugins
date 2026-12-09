/**
 * Durable Composable Orchestration & Handoff Fabric — Small-Core FlowEngine.
 *
 * Features:
 *  - Topological DAG execution (from static validator)
 *  - Parallel `forEach` fan-out with locked blackboard & event-log writes
 *  - Bounded `loop` (`checkUses` / `fixUses` / `maxIterations`, error projection, evidence-only exit)
 *  - `suspend` + typed `handoff-capsule/v1` (<= 2048 UTF-8 bytes)
 *  - Cross-harness `resume(runId, { signal, harness })` via persisted `meta.json` + CAS 0-rerun skip
 *  - Pluggable policy hooks (`beforeRun`, `beforeStep`, `afterStep`, `afterRun`) via `policies` map or `policyResolver`
 *  - Built-in `READ_ONLY_VIOLATION` guard (`computeSafeWorkspaceHash`) & failure `compensate` hooks
 *  - Step-scoped lease lifecycle (`mintLease` / `revokeLease`) for `agent` steps with `allowedTools`
 *  - `composite` sub-workflow execution with cycle/depth guard & suspend propagation
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  canonicalJson,
  computeSafeWorkspaceHash,
  isPathInsideRoot,
  normKey,
  normSlash,
  readJsonSafe,
  sha256Digest,
  sha256Hex,
  withStateLock,
  writeJsonAtomic,
} from "./dispatch-bridge.mjs";
import { assertRunsDirOutsideWorkspace, resolveRunsBaseDir } from "./paths.mjs";
import { ArtifactBlackboard } from "./blackboard.mjs";
import {
  appendRunEvent,
  loadRunEvents,
  readRunMeta,
  replayRunState,
  writeRunMeta,
} from "./event-log.mjs";
import { buildHandoffCapsule } from "./capsule.mjs";
import { assertSafeId } from "./registry.mjs";
import { validateWorkflow } from "./validator.mjs";
import { computeActionDigest } from "../gateway/lease-manager.mjs";

const INTERNAL_CHILD_TOKEN = Symbol("agent-flow.internal-child-run");
export const MOCK_ORIGINAL_TRANSPORT = Symbol("agent-flow.mock-original-transport");
import { createDefaultPolicyResolver } from "../policies/index.mjs";
import { executeTransport } from "../transports/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY_PATH = normSlash(path.resolve(__dirname, "..", "cli.mjs"));
const RUN_WORKER_PATH = path.resolve(__dirname, "run-worker.mjs");

function writeTextAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.t.${process.pid}.${crypto.randomBytes(2).toString("hex")}`;
  fs.writeFileSync(tmpPath, String(text), "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readLockJsonSafe(lockPath) {
  try {
    if (!fs.existsSync(lockPath)) return null;
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function acquireRunLock(runDir, runId, { handoffNonce = null } = {}) {
  fs.mkdirSync(runDir, { recursive: true });
  const lockPath = path.join(runDir, "run.lock");
  const ownerNonce = crypto.randomBytes(8).toString("hex");
  const record = {
    pid: process.pid,
    nonce: ownerNonce,
    runId,
    acquiredAt: new Date().toISOString(),
  };

  return withStateLock(runDir, () => {
    if (fs.existsSync(lockPath)) {
      const existing = readLockJsonSafe(lockPath);
      const holderPid = Number(existing?.pid);
      const isHandoffSelf =
        Boolean(handoffNonce) &&
        holderPid === process.pid &&
        existing?.nonce === handoffNonce;
      if (!isHandoffSelf && holderPid && isPidAlive(holderPid)) {
        const busyErr = new Error(
          `[RUN_ALREADY_ACTIVE] Run '${runId}' is already executing (pid=${holderPid}).`
        );
        busyErr.code = "RUN_ALREADY_ACTIVE";
        throw busyErr;
      }
      // Dead PID, handoff takeover, or corrupt/empty lock file serialized under withStateLock -> safe reclamation
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
    writeJsonAtomic(lockPath, record);
    return { lockPath, runDir, pid: process.pid, nonce: ownerNonce };
  });
}

function releaseRunLock(lockHandle) {
  if (!lockHandle?.lockPath || !lockHandle?.runDir) return;
  try {
    withStateLock(lockHandle.runDir, () => {
      const existing = readLockJsonSafe(lockHandle.lockPath);
      if (existing && existing.pid === lockHandle.pid && existing.nonce === lockHandle.nonce) {
        try {
          fs.unlinkSync(lockHandle.lockPath);
        } catch {}
      }
    });
  } catch {}
}

function rebuildReceiptsFromEvents(events = []) {
  const receipts = {};
  for (const e of Array.isArray(events) ? events : []) {
    if (!e?.receipt) continue;
    if (e.type === "gateway.denied" || e.type === "policy.denied") {
      continue;
    }
    if (e.type === "gateway.invoke") {
      const gwKey =
        e.receipt.stepId ||
        `gateway.${e.stepId || "step"}.${e.actionId || e.receipt.actionId || "action"}`;
      receipts[gwKey] = {
        ...e.receipt,
        viaGateway: true,
        parentStepId: e.stepId || null,
        leaseId: e.leaseId || null,
      };
    } else if (e.type === "loop.check") {
      if (e.checkId) receipts[e.checkId] = e.receipt;
      if (e.actionId) receipts[e.actionId] = e.receipt;
      if (e.subStepId) receipts[e.subStepId] = e.receipt;
    } else if (e.type === "loop.fix") {
      if (e.subStepId) receipts[e.subStepId] = e.receipt;
    } else if (e.stepId) {
      receipts[e.stepId] = e.receipt;
    }
  }
  return receipts;
}

function getByPath(obj, pathParts) {
  if (!pathParts || pathParts.length === 0) return obj;
  let cur = obj;
  for (const part of pathParts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function getByDotPath(obj, dotPath) {
  if (!dotPath) return obj;
  return getByPath(obj, String(dotPath).split(".").filter(Boolean));
}

function resolveKeyedPath(rest, getter) {
  const exact = getter(rest);
  if (exact !== null && exact !== undefined) return exact;
  const parts = String(rest).split(".");
  for (let i = parts.length - 1; i >= 1; i--) {
    const key = parts.slice(0, i).join(".");
    const base = getter(key);
    if (base !== null && base !== undefined) {
      return getByPath(base, parts.slice(i));
    }
  }
  return undefined;
}

function resolveExpressionValue(value, scope) {
  if (typeof value === "string") {
    if (value === "$params") return scope.params;
    if (value.startsWith("$params.")) {
      return getByDotPath(scope.params, value.slice(8));
    }
    if (value.startsWith("$artifact.")) {
      return resolveKeyedPath(value.slice(10), (k) => scope.blackboard.readContent(k));
    }
    if (value.startsWith("$artifactRef.")) {
      return resolveKeyedPath(value.slice(13), (k) => scope.blackboard.getRef(k));
    }
    if (value.startsWith("$receipt.")) {
      return resolveKeyedPath(value.slice(9), (k) => scope.receipts[k]);
    }
    if (value === "$item") return scope.item;
    if (value.startsWith("$item.")) {
      return getByDotPath(scope.item, value.slice(6));
    }
    if (value === "$index") return scope.index;
    if (value === "$iter") return scope.iter;
    if (value === "$signal") return scope.signal;
    if (value.startsWith("$signal.")) {
      return getByDotPath(scope.signal, value.slice(8));
    }
    if (value === "$workspace") return scope.workspace;
    if (value === "$runId") return scope.runId;
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => resolveExpressionValue(item, scope));
  }

  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveExpressionValue(v, scope);
    }
    return out;
  }

  return value;
}

const ALLOWED_WHEN_KEYS = new Set([
  "all",
  "any",
  "not",
  "receiptOf",
  "outcome",
  "signalEquals",
  "paramTruthy",
]);

function evaluateWhenPredicate(when, { receipts, params, signal }) {
  if (when === null || when === undefined) return true;
  if (typeof when !== "object" || Array.isArray(when)) return false;

  const keys = Object.keys(when);
  if (keys.length === 0) return false;
  for (const k of keys) {
    if (!ALLOWED_WHEN_KEYS.has(k)) return false;
  }
  if (keys.every((k) => k === "outcome")) return false;

  if (Array.isArray(when.all)) {
    if (when.all.length === 0) return false;
    if (!when.all.every((sub) => evaluateWhenPredicate(sub, { receipts, params, signal }))) {
      return false;
    }
  }
  if (Array.isArray(when.any)) {
    if (when.any.length === 0) return false;
    if (!when.any.some((sub) => evaluateWhenPredicate(sub, { receipts, params, signal }))) {
      return false;
    }
  }
  if (when.not !== undefined) {
    if (evaluateWhenPredicate(when.not, { receipts, params, signal })) {
      return false;
    }
  }
  if (when.receiptOf !== undefined) {
    const expected = when.outcome ?? "pass";
    const rec =
      receipts[when.receiptOf] ||
      Object.values(receipts).find((r) => r && r.actionId === when.receiptOf) ||
      null;
    if (!rec || rec.outcome !== expected) return false;
  }
  if (when.signalEquals !== undefined) {
    const spec = when.signalEquals;
    const actual =
      spec && typeof spec === "object" && "path" in spec
        ? spec.path
          ? getByDotPath(signal, spec.path)
          : signal
        : signal;
    const expected = spec && typeof spec === "object" && "value" in spec ? spec.value : spec;
    if (actual !== expected) return false;
  }
  if (when.paramTruthy !== undefined) {
    const val = getByDotPath(params, when.paramTruthy);
    if (!val) return false;
  }
  return true;
}

function dedupList(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item) continue;
    const key = typeof item === "string" ? item : item.id || JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function generateRunId() {
  return `run_${crypto.randomBytes(6).toString("hex")}`;
}

export class FlowEngine {
  constructor({
    registry,
    runsDir = null,
    workspaceDir = process.cwd(),
    policies = {},
    policyResolver = null,
    leaseManager = null,
    agentHandler = null,
    mockAgentHandler = null,
    env = process.env,
    homeDir = os.homedir(),
    allowExternalStateDir = false,
    receiptStoreId = "agent-flow",
  } = {}) {
    if (!registry) {
      throw new Error("FlowEngine requires a registry");
    }
    this.registry = registry;
    this.workspaceDir = path.resolve(workspaceDir);
    this.env = env || process.env;
    this.homeDir = homeDir || os.homedir();
    this.runsDir = path.resolve(
      runsDir || resolveRunsBaseDir({ homeDir: this.homeDir, env: this.env })
    );
    this.allowExternalStateDir = Boolean(allowExternalStateDir);
    if (!this.allowExternalStateDir) {
      assertRunsDirOutsideWorkspace(this.runsDir, this.workspaceDir);
    }
    this.policies = policies || {};
    this.policyResolver =
      typeof policyResolver === "function"
        ? policyResolver
        : createDefaultPolicyResolver({ homeDir: this.homeDir, env: this.env });
    this.leaseManager = leaseManager || null;
    this.agentHandler = agentHandler || mockAgentHandler || null;
    this.receiptStoreId = receiptStoreId;
  }

  _resolvePolicy(spec) {
    if (!spec) return null;
    if (typeof spec === "object") {
      return spec;
    }
    let resolved = this.policies[spec];
    if (!resolved && this.policyResolver) {
      resolved = this.policyResolver(spec);
    }
    if (!resolved) return null;
    if (typeof resolved === "function") {
      return { id: spec, afterStep: resolved };
    }
    return { id: spec, ...resolved };
  }

  async _runPolicies(phase, specs, hookCtx) {
    const list = dedupList(specs || []);
    for (const spec of list) {
      const policy = this._resolvePolicy(spec);
      if (!policy) {
        if (typeof spec === "string" && spec.trim()) {
          return {
            allow: false,
            policyId: spec,
            phase,
            code: "UNKNOWN_POLICY",
            reason: `UNKNOWN_POLICY: policy '${spec}' could not be resolved.`,
          };
        }
        continue;
      }
      const fn = policy[phase];
      if (typeof fn !== "function") continue;
      const verdict = await fn({ ...hookCtx, policySpec: spec });
      if (verdict && verdict.allow === false) {
        return {
          allow: false,
          policyId: typeof spec === "string" ? spec : policy.id || "policy",
          phase,
          reason: verdict.reason || "POLICY_DENIED",
          code: verdict.code || null,
        };
      }
    }
    return { allow: true };
  }

  _computeActionDigest(action, workspaceDir = this.workspaceDir) {
    if (!action || typeof action !== "object") return null;
    let serverConfig = null;
    if (action.transport === "mcp") {
      if (action.server && typeof action.server === "object") {
        serverConfig = action.server;
      } else if (
        action.serverRef &&
        typeof this.registry?.getMcpServerConfig === "function"
      ) {
        serverConfig = this.registry.getMcpServerConfig(action.serverRef);
      }
    }
    return computeActionDigest(action, serverConfig, { workspaceDir });
  }

  _resolveRunDir(runId) {
    assertSafeId(runId, "runId");
    const runDir = path.resolve(this.runsDir, runId);
    if (!isPathInsideRoot(runDir, this.runsDir)) {
      const err = new Error(
        `[UNTRUSTED_STATE_DIR] Resolved run directory escapes runsDir for runId '${runId}'.`
      );
      err.code = "UNTRUSTED_STATE_DIR";
      throw err;
    }
    return runDir;
  }

  _resolveStepAction(step) {
    const action = this.registry.getAction(step.uses);
    if (action) return action;
    const subWf = this.registry.getWorkflow(step.uses);
    if (subWf) {
      return {
        id: subWf.id,
        transport: "composite",
        workflow: subWf.id,
        sideEffect: "composite",
        cacheable: step.cacheable !== false,
      };
    }
    throw new Error(`Unknown action or workflow: ${step.uses}`);
  }

  async execAction(action, input = {}, ctx = {}) {
    const workspaceDir = path.resolve(ctx.workspaceDir || this.workspaceDir);
    const sideEffect = action.sideEffect || "read-only";
    const preHashObj = computeSafeWorkspaceHash(workspaceDir);
    const preHash = preHashObj.hash;
    const startedAt = new Date().toISOString();
    const t0 = Date.now();

    const mockOriginalTransport =
      typeof action?.[MOCK_ORIGINAL_TRANSPORT] === "string"
        ? action[MOCK_ORIGINAL_TRANSPORT]
        : null;

    const receipt = {
      actionId: action.id,
      stepId: ctx.stepId || action.id,
      transport: action.transport,
      ...(mockOriginalTransport
        ? { mock: true, originalTransport: mockOriginalTransport }
        : {}),
      sideEffect,
      workspaceHash: preHash,
      hashSpecVersion: preHashObj.hashSpecVersion,
      isGitRepo: preHashObj.isGitRepo,
      outcome: "pass",
      startedAt,
    };

    const emitRunEvent = (evt) => {
      if (!ctx.runDir) return null;
      const saved = appendRunEvent(ctx.runDir, evt);
      if (typeof ctx.onEvent === "function") {
        ctx.onEvent(saved);
      }
      return saved;
    };

    let lease = null;
    let output = null;

    if (
      this.leaseManager &&
      action.transport === "agent" &&
      Array.isArray(ctx.allowedTools) &&
      ctx.allowedTools.length > 0
    ) {
      const actionDigests = {};
      for (const toolId of ctx.allowedTools) {
        const toolAction = this.registry.getAction(toolId);
        if (toolAction) {
          actionDigests[toolId] = this._computeActionDigest(toolAction, workspaceDir);
        }
      }
      const leasePolicies = (Array.isArray(ctx.leasePolicies) ? ctx.leasePolicies : []).filter(
        (p) => typeof p === "string" && p.trim().length > 0
      );
      lease = await this.leaseManager.mintLease({
        runId: ctx.runId || "adhoc",
        stepId: ctx.stepId || action.id,
        allowedActions: ctx.allowedTools,
        policies: leasePolicies,
        actionDigests,
        maxCalls: ctx.maxToolCalls ?? action.maxToolCalls ?? 20,
        ttlMs: ctx.leaseTtlMs ?? action.leaseTtlMs ?? 300000,
        workspaceDir,
      });
      emitRunEvent({
        type: "lease.minted",
        stepId: ctx.stepId || action.id,
        leaseId: lease?.leaseId || lease?.id || null,
        allowedActions: ctx.allowedTools,
      });
    }

    try {
      const execCtx = {
        runId: ctx.runId || "adhoc",
        stepId: ctx.stepId || action.id,
        workspaceDir,
        blackboard: ctx.blackboard || null,
        receipts: ctx.receipts || {},
        registry: this.registry,
        env: {
          ...(ctx.env || this.env || process.env),
          AGENT_FLOW_STATE_DIR: this.runsDir,
        },
        homeDir: ctx.homeDir || this.homeDir,
        params: ctx.params || {},
        harness: ctx.harness || null,
        timeoutMs: ctx.timeoutMs ?? action.timeoutMs,
        signal: ctx.signal,
        iter: ctx.iter ?? null,
        lease: lease || ctx.lease || null,
        agentHandler: ctx.agentHandler || this.agentHandler || null,
        runSubWorkflow: ctx.runSubWorkflow || null,
        allowExternalCwd: ctx.allowExternalCwd ?? action.allowExternalCwd ?? false,
        _depth: ctx._depth || 0,
        maxDepth: ctx.maxDepth ?? 5,
        maxCompositeDepth: ctx.maxDepth ?? 5,
      };

      const transportRes = await executeTransport(action, input, execCtx);

      if (action.transport === "composite" && transportRes && transportRes.suspended === true) {
        const subRunResult = transportRes.subRunResult || transportRes.output || transportRes;
        receipt.outcome = "suspended";
        receipt.durationMs = Date.now() - t0;
        receipt.finishedAt = new Date().toISOString();
        return {
          ok: true,
          suspended: true,
          subRunResult,
          output: subRunResult,
          receipt,
        };
      }

      output = transportRes ? transportRes.output : null;
      receipt.outcome = transportRes?.outcome || (transportRes?.ok ? "pass" : "fail");
      if (transportRes?.error) receipt.error = transportRes.error;
      if (transportRes?.meta) receipt.meta = transportRes.meta;
    } catch (err) {
      receipt.outcome = "error";
      receipt.error = err?.message || String(err);
    } finally {
      if (lease && this.leaseManager) {
        try {
          await this.leaseManager.revokeLease(lease.token || lease.leaseId || lease.id);
          emitRunEvent({
            type: "lease.revoked",
            stepId: ctx.stepId || action.id,
            leaseId: lease?.leaseId || lease?.id || null,
          });
        } catch {
          // Best-effort revocation; never mask primary outcome
        }
      }
    }

    // Reconcile any gateway invocations recorded on disk for this step's lease (including from child processes)
    if (lease) {
      const leaseId = lease.leaseId || lease.id || null;
      const diskEvents = ctx.runDir && leaseId ? loadRunEvents(ctx.runDir) : [];
      const invokeEvents = diskEvents.filter((e) => e?.type === "gateway.invoke" && e.leaseId === leaseId);
      const deniedEvents = diskEvents.filter((e) => e?.type === "gateway.denied" && e.leaseId === leaseId);
      const stepLabel = ctx.stepId || action.id;

      for (const gwEvt of [...invokeEvents, ...deniedEvents]) {
        if (typeof ctx.onEvent === "function") {
          ctx.onEvent(gwEvt);
        }
      }
      if (ctx.receipts && typeof ctx.receipts === "object") {
        for (const gwEvt of invokeEvents) {
          if (!gwEvt?.receipt) continue;
          const gwKey =
            gwEvt.receipt.stepId ||
            `gateway.${gwEvt.stepId || stepLabel}.${gwEvt.actionId || gwEvt.receipt.actionId || "action"}`;
          ctx.receipts[gwKey] = {
            ...gwEvt.receipt,
            viaGateway: true,
            parentStepId: gwEvt.stepId || stepLabel,
            leaseId,
          };
        }
      }

      receipt.meta = {
        ...(receipt.meta || {}),
        gateway: {
          leaseId,
          calls: invokeEvents.length,
          passedCalls: invokeEvents.filter(
            (e) => e.ok === true && (e.outcome === "pass" || e.receipt?.outcome === "pass")
          ).length,
          deniedCalls: deniedEvents.length,
          actions: [...new Set(invokeEvents.map((e) => e.actionId).filter(Boolean))],
          invocations: invokeEvents.map((e) => ({
            actionId: e.actionId,
            ok: Boolean(e.ok),
            outcome: e.outcome || e.receipt?.outcome || (e.ok ? "pass" : "fail"),
            ...(e.violation ? { violation: e.violation } : {}),
            stepId: e.receipt?.stepId || `gateway.${e.stepId || stepLabel}.${e.actionId}`,
          })),
        },
      };
    }

    const postHashObj = computeSafeWorkspaceHash(workspaceDir);
    const postHash = postHashObj.hash;
    receipt.postWorkspaceHash = postHash;
    receipt.durationMs = Date.now() - t0;
    receipt.finishedAt = new Date().toISOString();

    // Built-in Read-Only Guard (always enforced for read-only actions)
    if (sideEffect === "read-only" && preHash !== postHash) {
      receipt.outcome = "denied";
      receipt.violation = "READ_ONLY_VIOLATION";
      receipt.error =
        receipt.error || "READ_ONLY_VIOLATION: workspace mutated during read-only action";
      emitRunEvent({
        type: "policy.violation",
        stepId: ctx.stepId || action.id,
        actionId: action.id,
        violation: "READ_ONLY_VIOLATION",
        preHash,
        postHash,
      });
      return { ok: false, output, receipt };
    }

    // Compensation hook on failed workspace-write / external-write actions
    const failed = receipt.outcome !== "pass";
    const rawComp = ctx.compensate ?? action.compensate;
    const compActionId =
      typeof rawComp === "string"
        ? rawComp
        : rawComp && typeof rawComp === "object" && typeof rawComp.uses === "string"
          ? rawComp.uses
          : null;
    if (
      failed &&
      (sideEffect === "workspace-write" || sideEffect === "external-write") &&
      compActionId &&
      !ctx._isCompensating
    ) {
      const compAction = this.registry.getAction(compActionId);
      if (compAction) {
        const compStepId = `${ctx.stepId || action.id}.compensate`;
        const compInput = {
          failedStep: ctx.stepId || action.id,
          failedAction: action.id,
          reason: receipt.error || receipt.outcome,
          originalInput: input,
        };
        const compPolicies = dedupList([
          ...(Array.isArray(ctx.policies) ? ctx.policies : []),
          ...(Array.isArray(compAction.policies) ? compAction.policies : []),
        ]);
        const compStep = {
          id: compStepId,
          uses: compAction.id,
          policies: compPolicies,
        };
        const compHookBase = {
          workflow: ctx.workflow || { id: "compensate" },
          step: compStep,
          action: compAction,
          input: compInput,
          runId: ctx.runId || "adhoc",
          params: ctx.params || {},
          harness: ctx.harness || "engine",
          workspaceDir,
          blackboard: ctx.blackboard || null,
          receipts: ctx.receipts || {},
          events: ctx.events || [],
          registry: this.registry,
          engine: this,
        };

        const beforeComp =
          compPolicies.length > 0
            ? await this._runPolicies("beforeStep", compPolicies, compHookBase)
            : { allow: true };

        if (!beforeComp.allow) {
          receipt.compensated = false;
          receipt.compensation = {
            actionId: compAction.id,
            ok: false,
            outcome: "denied",
            code: beforeComp.code || "POLICY_DENIED",
            error: beforeComp.reason || "Policy denied compensation action.",
          };
        } else {
          const compRes = await this.execAction(compAction, compInput, {
            ...ctx,
            compensate: null,
            stepId: compStepId,
            _isCompensating: true,
          });
          const afterComp =
            compPolicies.length > 0
              ? await this._runPolicies("afterStep", compPolicies, {
                  ...compHookBase,
                  res: compRes,
                  receipt: compRes.receipt,
                })
              : { allow: true };
          if (!afterComp.allow) {
            receipt.compensated = false;
            receipt.compensation = {
              actionId: compAction.id,
              ok: false,
              outcome: "denied",
              code: afterComp.code || "POLICY_DENIED",
              error: afterComp.reason || "Policy denied compensation result.",
            };
          } else {
            receipt.compensated = Boolean(compRes.ok);
            receipt.compensation = {
              actionId: compAction.id,
              ok: Boolean(compRes.ok),
              outcome: compRes.receipt?.outcome || "fail",
              error: compRes.receipt?.error || null,
            };
          }
        }
      } else {
        receipt.compensated = false;
        receipt.compensation = {
          actionId: compActionId,
          ok: false,
          outcome: "fail",
          error: `Unknown compensate action: ${compActionId}`,
        };
      }
      emitRunEvent({
        type: "step.compensated",
        stepId: ctx.stepId || action.id,
        actionId: action.id,
        compensateActionId: compActionId,
        ok: receipt.compensated,
        outcome: receipt.compensation.outcome,
        error: receipt.compensation.error,
      });
    }

    return { ok: receipt.outcome === "pass", output, receipt };
  }

  async run(
    workflowId,
    {
      runId = generateRunId(),
      params = {},
      resumeSignal = null,
      harness = "cli",
      manualConfirm = false,
      maxCompositeDepth = 5,
      _depth = 0,
      _internalChildToken = null,
      _lockHandoffNonce = null,
      abortSignal = null,
      onProgress = null,
      inheritedPolicies = [],
      inheritedEvents = [],
      parentRunId = null,
    } = {}
  ) {
    const wf = this.registry.getWorkflow(workflowId);
    if (!wf) {
      const err = new Error(`Unknown workflow: ${workflowId}`);
      err.code = "UNKNOWN_WORKFLOW";
      throw err;
    }

    const validation = validateWorkflow(wf, this.registry, {
      maxCompositeDepth,
      knownPolicies: this.policies,
      policyResolver: this.policyResolver,
    });
    if (!validation.valid) {
      const err = new Error(`VALIDATION_FAILED: ${validation.errors.join("; ")}`);
      err.code = "VALIDATION_FAILED";
      err.errors = validation.errors;
      throw err;
    }

    const stepById = new Map(wf.steps.map((s) => [s.id, s]));
    const orderedSteps =
      Array.isArray(validation.topoOrder) && validation.topoOrder.length === wf.steps.length
        ? validation.topoOrder.map((id) => stepById.get(id)).filter(Boolean)
        : wf.steps;

    const runDir = this._resolveRunDir(runId);

    const makeManualDeniedResult = () => ({
      ok: false,
      status: "denied",
      code: "MANUAL_TRIGGER_REQUIRED",
      reason: `MANUAL_TRIGGER_REQUIRED: Workflow '${workflowId}' has triggerMode="manual" and cannot be triggered automatically. Only invoke it when explicitly requested by the user (pass manualConfirm: true in flow_run or --manual on the CLI).`,
      runId,
      workflowId,
      receipts: {},
      artifacts: {},
      executedThisTurn: [],
      cacheHits: [],
    });

    if (
      wf.triggerMode === "manual" &&
      manualConfirm !== true &&
      !fs.existsSync(path.join(runDir, "meta.json"))
    ) {
      return makeManualDeniedResult();
    }

    const runLock = acquireRunLock(runDir, runId, { handoffNonce: _lockHandoffNonce });

    const emitProgress = (info) => {
      if (typeof onProgress !== "function") return;
      try {
        onProgress({ runId, workflowId, ...info });
      } catch {}
    };

    try {
    const existingMeta = readRunMeta(runDir);
    if (!existingMeta && wf.triggerMode === "manual" && manualConfirm !== true) {
      return makeManualDeniedResult();
    }
    if (existingMeta) {
      if (existingMeta.parentRunId && _internalChildToken !== INTERNAL_CHILD_TOKEN) {
        const err = new Error(
          `[CHILD_RUN_DIRECT_RESUME_FORBIDDEN] Run '${runId}' is a composite child of '${existingMeta.parentRunId}'; resume via the parent run.`
        );
        err.code = "CHILD_RUN_DIRECT_RESUME_FORBIDDEN";
        throw err;
      }
      if (existingMeta.workflowId && existingMeta.workflowId !== workflowId) {
        const err = new Error(
          `[RUN_IDENTITY_MISMATCH] Run '${runId}' belongs to workflow '${existingMeta.workflowId}', cannot run '${workflowId}'.`
        );
        err.code = "RUN_IDENTITY_MISMATCH";
        throw err;
      }
      if (
        existingMeta.workspaceDir &&
        normKey(path.resolve(existingMeta.workspaceDir)) !== normKey(path.resolve(this.workspaceDir))
      ) {
        const err = new Error(
          `[RUN_IDENTITY_MISMATCH] Run '${runId}' belongs to a different workspaceDir.`
        );
        err.code = "RUN_IDENTITY_MISMATCH";
        throw err;
      }
    }
    const nowIso = new Date().toISOString();
    const effectiveParams =
      existingMeta && Object.keys(params || {}).length === 0 && existingMeta.params
        ? existingMeta.params
        : params || {};

    const effectiveParentRunId = parentRunId || existingMeta?.parentRunId || null;
    const effectiveManualConfirm = Boolean(manualConfirm || existingMeta?.manualConfirm);
    const meta = {
      schema: "flow-run-meta/v1",
      runId,
      workflowId,
      ...(effectiveParentRunId ? { parentRunId: effectiveParentRunId } : {}),
      manualConfirm: effectiveManualConfirm,
      params: effectiveParams,
      workspaceDir: normSlash(this.workspaceDir),
      createdAt: existingMeta?.createdAt || nowIso,
      updatedAt: nowIso,
      lastHarness: harness,
      status: "running",
      pausedAtStep: null,
    };
    writeRunMeta(runDir, meta);

    const blackboard = new ArtifactBlackboard(runDir);
    const events = loadRunEvents(runDir);
    const recordEvent = (evt) => {
      const saved = appendRunEvent(runDir, evt);
      events.push(saved);
      return saved;
    };
    const onExecEvent = (saved) => {
      if (saved) events.push(saved);
    };
    const replay = replayRunState(events);
    const previousPausedAtStep = replay.pausedAtStep || existingMeta?.pausedAtStep || null;

    const completed =
      replay.completed instanceof Map
        ? new Map(replay.completed)
        : new Map(Object.entries(replay.completed || {}));
    const receipts = rebuildReceiptsFromEvents(events);
    const executedThisTurn = [];
    const cacheHits = [];
    const skippedSteps = [];

    // Keep activeSignal at its historical value (null before the first suspend);
    // completed suspend steps update it as we walk past them, and a pending
    // suspend step consumes resumeSignal only at the gate itself (#6).
    let activeSignal = null;
    const hasIncomingSignal = resumeSignal !== null && resumeSignal !== undefined;
    let signalConsumed = false;

    recordEvent({
      type: hasIncomingSignal ? "run.resumed" : "run.started",
      runId,
      workflowId,
      harness,
      resumed: hasIncomingSignal,
    });
    emitProgress({
      phase: hasIncomingSignal ? "resumed" : "started",
      message: `${hasIncomingSignal ? "resumed" : "started"} workflow=${workflowId} runId=${runId}`,
    });

    const parentEventsList = Array.isArray(inheritedEvents) ? inheritedEvents : [];
    const getPolicyEvents = () =>
      parentEventsList.length > 0 ? [...parentEventsList, ...events] : events;

    const wfPolicies = dedupList([
      ...(Array.isArray(inheritedPolicies) ? inheritedPolicies : []),
      ...(Array.isArray(wf.policies) ? wf.policies : []),
    ]);

    const makeDeniedResult = (verdict, stepId = null, receipt = null) => {
      recordEvent({
        type: "policy.denied",
        runId,
        stepId,
        policyId: verdict.policyId,
        phase: verdict.phase,
        reason: verdict.reason,
        code: verdict.code,
        receipt,
      });
      recordEvent({
        type: "run.denied",
        runId,
        stepId,
        policyId: verdict.policyId,
        reason: verdict.reason,
      });
      writeRunMeta(runDir, { ...meta, status: "denied", updatedAt: new Date().toISOString() });
      return {
        status: "denied",
        runId,
        workflowId,
        deniedStep: stepId,
        policyId: verdict.policyId,
        phase: verdict.phase,
        reason: verdict.reason,
        code: verdict.code,
        receipt,
        receipts,
        artifacts: blackboard.entries,
        executedThisTurn,
        cacheHits,
      };
    };

    const makeFailedResult = (failedStep, { reason = null, receipt = null } = {}) => {
      const effectiveReason = reason || receipt?.violation || receipt?.error || "STEP_FAILED";
      const effectiveCode = receipt?.meta?.code || null;
      recordEvent({
        type: "run.failed",
        runId,
        failedStep,
        reason: effectiveReason,
        ...(effectiveCode ? { code: effectiveCode } : {}),
        receipt,
      });
      writeRunMeta(runDir, { ...meta, status: "failed", updatedAt: new Date().toISOString() });
      return {
        status: "failed",
        runId,
        workflowId,
        failedStep,
        ...(reason ? { reason } : receipt?.error ? { reason: receipt.error } : {}),
        ...(effectiveCode ? { code: effectiveCode } : {}),
        ...(receipt ? { receipt } : {}),
        receipts,
        artifacts: blackboard.entries,
        executedThisTurn,
        cacheHits,
      };
    };

    const beforeRunVerdict = await this._runPolicies("beforeRun", wfPolicies, {
      workflow: wf,
      runId,
      params: effectiveParams,
      harness,
      workspaceDir: this.workspaceDir,
      runsDir: this.runsDir,
      blackboard,
      receipts,
      events: getPolicyEvents(),
      registry: this.registry,
      engine: this,
    });
    if (!beforeRunVerdict.allow) {
      return makeDeniedResult(beforeRunVerdict, null, null);
    }

    const resolveInputs = (rawWith = {}, { item = null, index = null, iter = null } = {}) => {
      const scope = {
        params: effectiveParams,
        blackboard,
        receipts,
        item,
        index,
        iter,
        signal: activeSignal,
        workspace: normSlash(this.workspaceDir),
        runId,
      };
      return resolveExpressionValue(rawWith || {}, scope);
    };

    const buildEffectiveStepPolicies = (step, action = null, extraStepPolicies = null) => {
      const scopedPolicies = Array.isArray(extraStepPolicies) ? extraStepPolicies : [];
      const merged = dedupList([
        ...wfPolicies,
        ...(Array.isArray(step.policies) ? step.policies : []),
        ...scopedPolicies,
        ...(Array.isArray(action?.policies) ? action.policies : []),
      ]);
      const stepAttached = dedupList([
        ...(Array.isArray(step.policies) ? step.policies : []),
        ...scopedPolicies,
        ...(Array.isArray(action?.policies) ? action.policies : []),
      ]);
      return {
        policies: merged,
        stepView: stepAttached.length > 0 ? { ...step, policies: stepAttached } : step,
      };
    };

    const computeStepCasKey = (stepId, action, input, effectivePolicies) => {
      const actionDigest = this._computeActionDigest(action);
      const policyKeys = (effectivePolicies || []).map((p) =>
        typeof p === "string" ? p : p?.id || "inline"
      );
      return sha256Digest(
        canonicalJson({
          stepId,
          actionId: action.id,
          actionDigest,
          policies: policyKeys,
          input,
        })
      );
    };

    const tryIntraRunCasHit = (casKey, step) => {
      if (!completed.has(casKey) || step.rerunOnResume === true) return false;
      const prevEvt = completed.get(casKey);
      if (prevEvt?.outputKey && prevEvt?.outputRef) {
        return blackboard.restoreRef(prevEvt.outputKey, prevEvt.outputRef);
      }
      return true;
    };

    const deriveBlackboardSummary = (action, res) => {
      if (typeof res?.receipt?.meta?.summary === "string" && res.receipt.meta.summary.trim()) {
        return res.receipt.meta.summary.trim();
      }
      if (action?.transport === "http") {
        const m = res?.receipt?.meta?.method || action.method || "HTTP";
        const st = res?.receipt?.meta?.status ?? res?.receipt?.outcome ?? "done";
        return `HTTP ${m} -> ${st}`;
      }
      return undefined;
    };

    const makeSubWorkflowRunner =
      (parentStepId, childInheritedPolicies = [], explicitResumeSignal = undefined) =>
      async (subWorkflowId, subParams = {}, subOpts = {}) => {
        const nextDepth = subOpts.depth ?? _depth + 1;
        if (nextDepth > maxCompositeDepth) {
          const err = new Error(
            `MAX_COMPOSITE_DEPTH_EXCEEDED: depth ${nextDepth} exceeds limit ${maxCompositeDepth}`
          );
          err.code = "MAX_COMPOSITE_DEPTH_EXCEEDED";
          throw err;
        }
        const rawSubKey = String(subOpts.stepId || parentStepId || subWorkflowId);
        const safePart = rawSubKey.replace(/[^a-zA-Z0-9_-]/g, "_");
        const subRunId = `${runId}__${safePart}_${sha256Hex(rawSubKey).slice(0, 8)}`;
        let subSignal;
        if (subOpts.resumeSignal !== undefined) {
          subSignal = subOpts.resumeSignal;
        } else if (explicitResumeSignal !== undefined) {
          subSignal = explicitResumeSignal;
        } else if (
          hasIncomingSignal &&
          !signalConsumed &&
          (!previousPausedAtStep || previousPausedAtStep === parentStepId)
        ) {
          subSignal = resumeSignal;
          signalConsumed = true;
        } else {
          subSignal = null;
        }
        const subRes = await this.run(subWorkflowId, {
          runId: subRunId,
          params: subParams,
          resumeSignal: subSignal,
          harness,
          manualConfirm: effectiveManualConfirm,
          maxCompositeDepth,
          _depth: nextDepth,
          _internalChildToken: INTERNAL_CHILD_TOKEN,
          abortSignal,
          inheritedPolicies: dedupList([...wfPolicies, ...childInheritedPolicies]),
          inheritedEvents: getPolicyEvents(),
          parentRunId: runId,
        });
        if (subSignal !== null && subRes.status !== "suspended") {
          signalConsumed = true;
        }
        return subRes;
      };

    const persistSuspend = (stepId, { prompt, options = [], subRunResult = null }) => {
      const capsuleRes = buildHandoffCapsule({
        runId,
        workflowId,
        pausedAtStep: stepId,
        question: prompt || "Decision required",
        options: options || [],
        blackboard,
        receipts,
        nextCommand: `node "${CLI_ENTRY_PATH}" resume --run ${runId} --signal '<json>'`,
      });
      writeTextAtomic(path.join(runDir, "handoff-capsule.json"), capsuleRes.json);
      recordEvent({
        type: "run.suspended",
        runId,
        stepId,
        capsuleBytes: capsuleRes.bytes,
      });
      writeRunMeta(runDir, {
        ...meta,
        status: "suspended",
        pausedAtStep: stepId,
        updatedAt: new Date().toISOString(),
      });
      return {
        status: "suspended",
        runId,
        workflowId,
        pausedAtStep: stepId,
        capsule: capsuleRes.capsule,
        capsuleBytes: capsuleRes.bytes,
        ...(subRunResult ? { subRunResult } : {}),
        receipts,
        artifacts: blackboard.entries,
        executedThisTurn,
        cacheHits,
      };
    };

    for (const step of orderedSteps) {
      if (abortSignal?.aborted) {
        return makeFailedResult(step.id, { reason: "ABORTED" });
      }
      emitProgress({
        phase: "step",
        stepId: step.id,
        message: `runId=${runId} step=${step.id}`,
      });
      if (
        step.when &&
        !evaluateWhenPredicate(step.when, {
          receipts,
          params: effectiveParams,
          signal: activeSignal,
        })
      ) {
        recordEvent({
          type: "step.skipped",
          stepId: step.id,
          reason: "WHEN_FALSE",
          when: step.when,
        });
        skippedSteps.push(step.id);
        continue;
      }

      const stepPolicies = dedupList([...wfPolicies, ...(step.policies || [])]);

      // --- 1. Suspend / Wait-for-Signal ---
      if (step.kind === "suspend") {
        const stepKey = `${step.id}:signal`;
        if (completed.has(stepKey)) {
          cacheHits.push(step.id);
          const prevSuspendEvt = completed.get(stepKey);
          if (
            prevSuspendEvt &&
            Object.prototype.hasOwnProperty.call(prevSuspendEvt, "signal") &&
            prevSuspendEvt.signal !== undefined
          ) {
            activeSignal = prevSuspendEvt.signal;
          } else if (prevSuspendEvt?.outputRef && blackboard.hasRefBlob(prevSuspendEvt.outputRef)) {
            activeSignal = blackboard.readByUri(prevSuspendEvt.outputRef.uri);
          } else {
            const stored = blackboard.readContent(step.outputKey || step.id);
            if (stored !== null && stored !== undefined) activeSignal = stored;
          }
          continue;
        }
        const signalMatchesGate =
          hasIncomingSignal &&
          !signalConsumed &&
          (!previousPausedAtStep || previousPausedAtStep === step.id);
        if (signalMatchesGate) {
          signalConsumed = true;
          activeSignal = resumeSignal;
          const sigOutKey = step.outputKey || step.id;
          const sigOutRef = blackboard.put(sigOutKey, activeSignal, {
            producer: step.id,
            summary: `Signal from ${harness}`,
          });
          const suspendReceipt = {
            actionId: "builtin.suspend",
            stepId: step.id,
            transport: "suspend",
            sideEffect: "read-only",
            outcome: "pass",
            harness,
            finishedAt: new Date().toISOString(),
          };
          receipts[step.id] = suspendReceipt;
          recordEvent({
            type: "step.completed",
            stepId: step.id,
            stepKey,
            signal: activeSignal,
            outputKey: sigOutKey,
            outputRef: sigOutRef,
            harness,
            receipt: suspendReceipt,
          });
          executedThisTurn.push(step.id);
          continue;
        }
        return persistSuspend(step.id, {
          prompt: step.question || step.prompt || "Decision required",
          options: step.options || [],
        });
      }

      // --- 2. Bounded Loop (Evidence-Only Exit) ---
      if (step.kind === "loop") {
        const maxIter = Number(step.maxIterations || 3);
        const checkAction = this.registry.getAction(step.checkUses);
        const fixAction = step.fixUses ? this.registry.getAction(step.fixUses) : null;
        if (!checkAction) {
          return makeFailedResult(step.id, {
            reason: `Unknown checkUses action: ${step.checkUses}`,
          });
        }
        const { policies: loopCheckPolicies } = buildEffectiveStepPolicies(
          step,
          checkAction,
          step.checkPolicies
        );
        const { policies: loopFixPolicies } = fixAction
          ? buildEffectiveStepPolicies(step, fixAction, step.fixPolicies)
          : { policies: [] };
        const loopKey = sha256Digest(
          canonicalJson({
            kind: "loop",
            stepId: step.id,
            checkUses: step.checkUses,
            checkActionDigest: this._computeActionDigest(checkAction),
            checkWith:
              step.checkWith && typeof step.checkWith === "object"
                ? resolveInputs(step.checkWith, { iter: 1 })
                : step.with && typeof step.with === "object"
                  ? resolveInputs(step.with, { iter: 1 })
                  : effectiveParams,
            fixUses: step.fixUses || null,
            fixActionDigest: fixAction ? this._computeActionDigest(fixAction) : null,
            policies: dedupList([...loopCheckPolicies, ...loopFixPolicies]).map((p) =>
              typeof p === "string" ? p : p?.id || "inline"
            ),
            ...(Array.isArray(step.checkPolicies) && step.checkPolicies.length > 0
              ? {
                  checkPolicies: loopCheckPolicies.map((p) =>
                    typeof p === "string" ? p : p?.id || "inline"
                  ),
                }
              : {}),
            ...(Array.isArray(step.fixPolicies) && step.fixPolicies.length > 0
              ? {
                  fixPolicies: loopFixPolicies.map((p) =>
                    typeof p === "string" ? p : p?.id || "inline"
                  ),
                }
              : {}),
          })
        );
        if (tryIntraRunCasHit(loopKey, step)) {
          cacheHits.push(step.id);
          continue;
        }

        for (let iter = 1; iter <= maxIter; iter++) {
          if (abortSignal?.aborted) {
            return makeFailedResult(step.id, { reason: "ABORTED" });
          }
          const checkStepId = `${step.id}.check#${iter}`;
          const checkInput =
            step.checkWith && typeof step.checkWith === "object"
              ? resolveInputs(step.checkWith, { iter })
              : step.with && typeof step.with === "object"
                ? resolveInputs(step.with, { iter })
                : { ...effectiveParams, iter };

          const { policies: checkPolicies, stepView: rawCheckStepView } = buildEffectiveStepPolicies(
            step,
            checkAction,
            step.checkPolicies
          );
          const checkStepView = Array.isArray(step.checkAllowedTools)
            ? { ...rawCheckStepView, allowedTools: step.checkAllowedTools }
            : rawCheckStepView;

          const beforeCheck = await this._runPolicies("beforeStep", checkPolicies, {
            workflow: wf,
            step: checkStepView,
            action: checkAction,
            input: checkInput,
            runId,
            params: effectiveParams,
            harness,
            workspaceDir: this.workspaceDir,
            blackboard,
            receipts,
            events: getPolicyEvents(),
            registry: this.registry,
            engine: this,
          });
          if (!beforeCheck.allow) {
            return makeDeniedResult(beforeCheck, checkStepId, null);
          }

          const checkRes = await this.execAction(checkAction, checkInput, {
            runId,
            runDir,
            onEvent: onExecEvent,
            stepId: checkStepId,
            blackboard,
            receipts,
            allowedTools: step.checkAllowedTools,
            leasePolicies: checkPolicies,
            policies: checkPolicies,
            workflow: wf,
            params: effectiveParams,
            harness,
            events: getPolicyEvents(),
            iter,
            signal: abortSignal,
            runSubWorkflow: makeSubWorkflowRunner(checkStepId, checkPolicies),
            _depth,
            maxDepth: maxCompositeDepth,
          });

          const checkKey = step.checkId || step.checkUses;
          receipts[checkKey] = checkRes.receipt;
          receipts[checkAction.id] = checkRes.receipt;
          receipts[checkStepId] = checkRes.receipt;
          executedThisTurn.push(checkStepId);
          recordEvent({
            type: "loop.check",
            stepId: step.id,
            checkId: checkKey,
            subStepId: checkStepId,
            iter,
            actionId: checkAction.id,
            outcome: checkRes.receipt.outcome,
            receipt: checkRes.receipt,
          });

          const afterCheck = await this._runPolicies("afterStep", checkPolicies, {
            workflow: wf,
            step: checkStepView,
            action: checkAction,
            input: checkInput,
            res: checkRes,
            receipt: checkRes.receipt,
            runId,
            params: effectiveParams,
            harness,
            workspaceDir: this.workspaceDir,
            blackboard,
            receipts,
            events: getPolicyEvents(),
            registry: this.registry,
            engine: this,
          });
          if (!afterCheck.allow) {
            return makeDeniedResult(afterCheck, checkStepId, checkRes.receipt);
          }

          if (checkRes.receipt.outcome === "pass") {
            const loopOutKey = step.outputKey || step.id;
            const loopOutRef = blackboard.put(loopOutKey, checkRes.output, {
              producer: step.id,
              summary: deriveBlackboardSummary(checkAction, checkRes),
            });
            const loopReceipt = { ...checkRes.receipt, loopStepId: step.id };
            receipts[step.id] = loopReceipt;
            recordEvent({
              type: "step.completed",
              stepId: step.id,
              stepKey: loopKey,
              outputKey: loopOutKey,
              outputRef: loopOutRef,
              receipt: loopReceipt,
              iterations: iter,
            });
            break;
          }

          if (checkRes.receipt.outcome === "error" || checkRes.receipt.outcome === "denied") {
            return makeFailedResult(step.id, {
              reason:
                checkRes.receipt.error ||
                `LOOP_CHECK_${String(checkRes.receipt.outcome).toUpperCase()}`,
              receipt: checkRes.receipt,
            });
          }

          if (iter === maxIter) {
            return makeFailedResult(step.id, {
              reason: "LOOP_BUDGET_EXHAUSTED",
              receipt: checkRes.receipt,
            });
          }

          if (!fixAction) {
            return makeFailedResult(step.id, {
              reason: `Unknown fixUses action: ${step.fixUses}`,
              receipt: checkRes.receipt,
            });
          }

          const fixStepId = `${step.id}.fix#${iter}`;
          const projectedErrors = Array.isArray(checkRes.output?.errors)
            ? checkRes.output.errors
            : checkRes.receipt.error
              ? [checkRes.receipt.error]
              : [];
          const targetFiles = Array.isArray(checkRes.output?.files) ? checkRes.output.files : [];
          const fixInput = {
            ...resolveInputs(step.fixWith || {}, { iter }),
            iter,
            projectedErrors,
            targetFiles,
          };

          const { policies: fixPolicies, stepView: rawFixStepView } = buildEffectiveStepPolicies(
            step,
            fixAction,
            step.fixPolicies
          );
          const fixAllowedTools = step.allowedTools || step.fixAllowedTools;
          const fixStepView = Array.isArray(fixAllowedTools)
            ? { ...rawFixStepView, allowedTools: fixAllowedTools }
            : rawFixStepView;

          const beforeFix = await this._runPolicies("beforeStep", fixPolicies, {
            workflow: wf,
            step: fixStepView,
            action: fixAction,
            input: fixInput,
            runId,
            params: effectiveParams,
            harness,
            workspaceDir: this.workspaceDir,
            blackboard,
            receipts,
            events: getPolicyEvents(),
            registry: this.registry,
            engine: this,
          });
          if (!beforeFix.allow) {
            return makeDeniedResult(beforeFix, fixStepId, null);
          }

          const fixRes = await this.execAction(fixAction, fixInput, {
            runId,
            runDir,
            onEvent: onExecEvent,
            stepId: fixStepId,
            blackboard,
            receipts,
            allowedTools: step.allowedTools || step.fixAllowedTools,
            leasePolicies: fixPolicies,
            policies: fixPolicies,
            workflow: wf,
            params: effectiveParams,
            harness,
            events: getPolicyEvents(),
            iter,
            signal: abortSignal,
            runSubWorkflow: makeSubWorkflowRunner(fixStepId, fixPolicies),
            _depth,
            maxDepth: maxCompositeDepth,
          });
          receipts[fixStepId] = fixRes.receipt;
          executedThisTurn.push(fixStepId);
          recordEvent({
            type: "loop.fix",
            stepId: step.id,
            subStepId: fixStepId,
            iter,
            actionId: fixAction.id,
            outcome: fixRes.receipt.outcome,
            receipt: fixRes.receipt,
          });

          const afterFix = await this._runPolicies("afterStep", fixPolicies, {
            workflow: wf,
            step: fixStepView,
            action: fixAction,
            input: fixInput,
            res: fixRes,
            receipt: fixRes.receipt,
            runId,
            params: effectiveParams,
            harness,
            workspaceDir: this.workspaceDir,
            blackboard,
            receipts,
            events: getPolicyEvents(),
            registry: this.registry,
            engine: this,
          });
          if (!afterFix.allow) {
            return makeDeniedResult(afterFix, fixStepId, fixRes.receipt);
          }

          if (!fixRes.ok) {
            return makeFailedResult(fixStepId, { receipt: fixRes.receipt });
          }
        }
        continue;
      }

      // --- 3. Parallel Fan-Out (`forEach`) ---
      if (step.forEach !== undefined) {
        const rawItems = Array.isArray(step.forEach)
          ? step.forEach
          : resolveExpressionValue(step.forEach, {
              params: effectiveParams,
              blackboard,
              receipts,
              item: null,
              index: null,
              signal: activeSignal,
              workspace: normSlash(this.workspaceDir),
              runId,
            });
        const items = Array.isArray(rawItems) ? rawItems : [];
        const action = this._resolveStepAction(step);

        const { policies: itemPolicies, stepView: itemStepView } = buildEffectiveStepPolicies(
          step,
          action
        );

        // #1: Target incoming resumeSignal to at most ONE matching paused forEach child synchronously
        let resumeTargetIdx = -1;
        if (hasIncomingSignal && !signalConsumed) {
          for (let i = 0; i < items.length; i++) {
            if (previousPausedAtStep === `${step.id}[${i}]`) {
              resumeTargetIdx = i;
              signalConsumed = true;
              break;
            }
          }
        }

        const outcomes = await Promise.all(
          items.map(async (item, idx) => {
            const subId = `${step.id}[${idx}]`;
            const input = resolveInputs(step.with || {}, { item, index: idx });
            const casKey = computeStepCasKey(subId, action, input, itemPolicies);
            if (tryIntraRunCasHit(casKey, step)) {
              return { kind: "cached", subId };
            }

            const beforeVerdict = await this._runPolicies("beforeStep", itemPolicies, {
              workflow: wf,
              step: itemStepView,
              action,
              input,
              runId,
              params: effectiveParams,
              harness,
              workspaceDir: this.workspaceDir,
              blackboard,
              receipts,
              events: getPolicyEvents(),
              registry: this.registry,
              engine: this,
            });
            if (!beforeVerdict.allow) {
              return { kind: "denied", subId, verdict: beforeVerdict, receipt: null };
            }

            const childSignal = idx === resumeTargetIdx ? resumeSignal : null;
            const res = await this.execAction(action, input, {
              runId,
              runDir,
              onEvent: onExecEvent,
              stepId: subId,
              blackboard,
              receipts,
              allowedTools: step.allowedTools,
              leasePolicies: itemPolicies,
              policies: itemPolicies,
              workflow: wf,
              params: effectiveParams,
              harness,
              events: getPolicyEvents(),
              timeoutMs: step.timeoutMs,
              compensate: step.compensate,
              signal: abortSignal,
              runSubWorkflow: makeSubWorkflowRunner(subId, itemPolicies, childSignal),
              _depth,
              maxDepth: maxCompositeDepth,
            });

            if (res.suspended === true) {
              return { kind: "suspended", subId, res };
            }

            receipts[subId] = res.receipt;

            const afterVerdict = await this._runPolicies("afterStep", itemPolicies, {
              workflow: wf,
              step: itemStepView,
              action,
              input,
              res,
              receipt: res.receipt,
              runId,
              params: effectiveParams,
              harness,
              workspaceDir: this.workspaceDir,
              blackboard,
              receipts,
              events: getPolicyEvents(),
              registry: this.registry,
              engine: this,
            });
            if (!afterVerdict.allow) {
              return { kind: "denied", subId, verdict: afterVerdict, receipt: res.receipt };
            }

            if (!res.ok) {
              return { kind: "failed", subId, res };
            }

            const outKey = `${step.outputKey || step.id}_${idx}`;
            const outRef = blackboard.put(outKey, res.output, {
              producer: subId,
              summary: deriveBlackboardSummary(action, res),
            });
            recordEvent({
              type: "step.completed",
              stepId: subId,
              stepKey: casKey,
              outputKey: outKey,
              outputRef: outRef,
              receipt: res.receipt,
            });
            return { kind: "ok", subId };
          })
        );

        // Preserve deterministic item order in cacheHits & executedThisTurn
        for (const o of outcomes) {
          if (o.kind === "cached") cacheHits.push(o.subId);
          else if (o.kind === "ok" || o.kind === "failed" || o.kind === "denied") {
            executedThisTurn.push(o.subId);
          }
        }

        const firstDenied = outcomes.find((o) => o.kind === "denied");
        if (firstDenied) {
          return makeDeniedResult(firstDenied.verdict, firstDenied.subId, firstDenied.receipt);
        }
        const firstFailed = outcomes.find((o) => o.kind === "failed");
        if (firstFailed) {
          return makeFailedResult(firstFailed.subId, { receipt: firstFailed.res.receipt });
        }
        const firstSuspended = outcomes.find((o) => o.kind === "suspended");
        if (firstSuspended) {
          const subCap = firstSuspended.res.subRunResult?.capsule || {};
          return persistSuspend(firstSuspended.subId, {
            prompt: subCap.question || step.prompt || "Sub-workflow decision required",
            options: subCap.options || step.options || [],
            subRunResult: firstSuspended.res.subRunResult,
          });
        }
        continue;
      }

      // --- 4. Standard Single Step (including composite) ---
      const action = this._resolveStepAction(step);
      const input = resolveInputs(step.with || {});
      const { policies: effectiveStepPolicies, stepView } = buildEffectiveStepPolicies(step, action);
      const casKey = computeStepCasKey(step.id, action, input, effectiveStepPolicies);
      if (tryIntraRunCasHit(casKey, step)) {
        cacheHits.push(step.id);
        continue;
      }

      const beforeVerdict = await this._runPolicies("beforeStep", effectiveStepPolicies, {
        workflow: wf,
        step: stepView,
        action,
        input,
        runId,
        params: effectiveParams,
        harness,
        workspaceDir: this.workspaceDir,
        blackboard,
        receipts,
        events: getPolicyEvents(),
        registry: this.registry,
        engine: this,
      });
      if (!beforeVerdict.allow) {
        return makeDeniedResult(beforeVerdict, step.id, null);
      }

      const res = await this.execAction(action, input, {
        runId,
        runDir,
        onEvent: onExecEvent,
        stepId: step.id,
        blackboard,
        receipts,
        allowedTools: step.allowedTools,
        leasePolicies: effectiveStepPolicies,
        policies: effectiveStepPolicies,
        workflow: wf,
        params: effectiveParams,
        harness,
        events: getPolicyEvents(),
        timeoutMs: step.timeoutMs,
        compensate: step.compensate,
        signal: abortSignal,
        runSubWorkflow: makeSubWorkflowRunner(step.id, effectiveStepPolicies),
        _depth,
        maxDepth: maxCompositeDepth,
      });

      if (res.suspended === true) {
        const subCap = res.subRunResult?.capsule || {};
        return persistSuspend(step.id, {
          prompt: subCap.question || step.prompt || "Sub-workflow decision required",
          options: subCap.options || step.options || [],
          subRunResult: res.subRunResult,
        });
      }

      receipts[step.id] = res.receipt;
      executedThisTurn.push(step.id);

      const afterVerdict = await this._runPolicies("afterStep", effectiveStepPolicies, {
        workflow: wf,
        step: stepView,
        action,
        input,
        res,
        receipt: res.receipt,
        runId,
        params: effectiveParams,
        harness,
        workspaceDir: this.workspaceDir,
        blackboard,
        receipts,
        events: getPolicyEvents(),
        registry: this.registry,
        engine: this,
      });
      if (!afterVerdict.allow) {
        return makeDeniedResult(afterVerdict, step.id, res.receipt);
      }

      if (!res.ok) {
        return makeFailedResult(step.id, { receipt: res.receipt });
      }

      const outKey = step.outputKey || step.id;
      const outRef = blackboard.put(outKey, res.output, {
        producer: step.id,
        summary: deriveBlackboardSummary(action, res),
      });
      recordEvent({
        type: "step.completed",
        stepId: step.id,
        stepKey: casKey,
        outputKey: outKey,
        outputRef: outRef,
        receipt: res.receipt,
      });
    }

    const result = {
      status: "completed",
      runId,
      workflowId,
      receipts,
      artifacts: blackboard.entries,
      executedThisTurn,
      cacheHits,
      ...(skippedSteps.length > 0 ? { skippedSteps } : {}),
    };

    const afterRunVerdict = await this._runPolicies("afterRun", wfPolicies, {
      workflow: wf,
      result,
      runId,
      params: effectiveParams,
      harness,
      workspaceDir: this.workspaceDir,
      blackboard,
      receipts,
      events: getPolicyEvents(),
      registry: this.registry,
      engine: this,
    });
    if (!afterRunVerdict.allow) {
      return makeDeniedResult(afterRunVerdict, null, null);
    }

    recordEvent({ type: "run.completed", runId, workflowId });
    writeRunMeta(runDir, {
      ...meta,
      status: "completed",
      pausedAtStep: null,
      updatedAt: new Date().toISOString(),
    });

    return result;
    } finally {
      releaseRunLock(runLock);
    }
  }

  submit(
    workflowId,
    {
      runId = generateRunId(),
      params = {},
      harness = "mcp",
      manualConfirm = false,
      maxCompositeDepth = 5,
    } = {}
  ) {
    const wf = this.registry.getWorkflow(workflowId);
    if (!wf) {
      const err = new Error(`Unknown workflow: ${workflowId}`);
      err.code = "UNKNOWN_WORKFLOW";
      throw err;
    }

    const validation = validateWorkflow(wf, this.registry, {
      maxCompositeDepth,
      knownPolicies: this.policies,
      policyResolver: this.policyResolver,
    });
    if (!validation.valid) {
      const err = new Error(`VALIDATION_FAILED: ${validation.errors.join("; ")}`);
      err.code = "VALIDATION_FAILED";
      err.errors = validation.errors;
      throw err;
    }

    const runDir = this._resolveRunDir(runId);

    if (
      wf.triggerMode === "manual" &&
      manualConfirm !== true &&
      !fs.existsSync(path.join(runDir, "meta.json"))
    ) {
      return {
        ok: false,
        status: "denied",
        code: "MANUAL_TRIGGER_REQUIRED",
        reason: `MANUAL_TRIGGER_REQUIRED: Workflow '${workflowId}' has triggerMode="manual" and cannot be triggered automatically. Only invoke it when explicitly requested by the user (pass manualConfirm: true in flow_submit or --manual on the CLI).`,
        runId,
        workflowId,
        receipts: {},
        artifacts: {},
        executedThisTurn: [],
        cacheHits: [],
      };
    }

    const nowIso = new Date().toISOString();
    const handoffNonce = crypto.randomBytes(8).toString("hex");
    const reqPath = path.join(runDir, "submit-req.json");
    const lockPath = path.join(runDir, "run.lock");

    const prepared = withStateLock(runDir, () => {
      if (fs.existsSync(lockPath)) {
        const existingLock = readLockJsonSafe(lockPath);
        const holderPid = Number(existingLock?.pid);
        if (holderPid && isPidAlive(holderPid)) {
          const busyErr = new Error(
            `[RUN_ALREADY_ACTIVE] Run '${runId}' is already executing (pid=${holderPid}).`
          );
          busyErr.code = "RUN_ALREADY_ACTIVE";
          throw busyErr;
        }
      }

      const existingMeta = readRunMeta(runDir);
      if (!existingMeta && wf.triggerMode === "manual" && manualConfirm !== true) {
        return { deniedManual: true };
      }
      if (existingMeta) {
        if (existingMeta.parentRunId) {
          const err = new Error(
            `[CHILD_RUN_DIRECT_RESUME_FORBIDDEN] Run '${runId}' is a composite child of '${existingMeta.parentRunId}'; resume via the parent run.`
          );
          err.code = "CHILD_RUN_DIRECT_RESUME_FORBIDDEN";
          throw err;
        }
        if (existingMeta.workflowId && existingMeta.workflowId !== workflowId) {
          const err = new Error(
            `[RUN_IDENTITY_MISMATCH] Run '${runId}' belongs to workflow '${existingMeta.workflowId}', cannot run '${workflowId}'.`
          );
          err.code = "RUN_IDENTITY_MISMATCH";
          throw err;
        }
        if (
          existingMeta.workspaceDir &&
          normKey(path.resolve(existingMeta.workspaceDir)) !== normKey(path.resolve(this.workspaceDir))
        ) {
          const err = new Error(
            `[RUN_IDENTITY_MISMATCH] Run '${runId}' belongs to a different workspaceDir.`
          );
          err.code = "RUN_IDENTITY_MISMATCH";
          throw err;
        }
      }

      const effectiveParams =
        existingMeta && Object.keys(params || {}).length === 0 && existingMeta.params
          ? existingMeta.params
          : params || {};
      const effectiveManualConfirm = Boolean(manualConfirm || existingMeta?.manualConfirm);

      writeJsonAtomic(path.join(runDir, "meta.json"), {
        schema: "flow-run-meta/v1",
        runId,
        workflowId,
        manualConfirm: effectiveManualConfirm,
        params: effectiveParams,
        workspaceDir: normSlash(this.workspaceDir),
        createdAt: existingMeta?.createdAt || nowIso,
        submittedAt: nowIso,
        updatedAt: nowIso,
        lastHarness: harness,
        status: "queued",
        workerPid: null,
        pausedAtStep: null,
      });

      writeJsonAtomic(reqPath, {
        workflowId,
        runId,
        runDir,
        params: effectiveParams,
        harness,
        manualConfirm: effectiveManualConfirm,
        maxCompositeDepth,
        workspaceDir: this.workspaceDir,
        runsDir: this.runsDir,
        homeDir: this.homeDir,
        allowExternalStateDir: this.allowExternalStateDir,
        lockHandoffNonce: handoffNonce,
      });

      return { deniedManual: false };
    });

    if (prepared.deniedManual) {
      return {
        ok: false,
        status: "denied",
        code: "MANUAL_TRIGGER_REQUIRED",
        reason: `MANUAL_TRIGGER_REQUIRED: Workflow '${workflowId}' has triggerMode="manual" and cannot be triggered automatically. Only invoke it when explicitly requested by the user (pass manualConfirm: true in flow_submit or --manual on the CLI).`,
        runId,
        workflowId,
        receipts: {},
        artifacts: {},
        executedThisTurn: [],
        cacheHits: [],
      };
    }

    const child = spawn(process.execPath, [RUN_WORKER_PATH, reqPath], {
      cwd: os.tmpdir(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...this.env,
        AGENT_FLOW_STATE_DIR: this.runsDir,
      },
    });
    child.unref();

    withStateLock(runDir, () => {
      const curMeta = readRunMeta(runDir);
      if (curMeta && curMeta.status === "queued") {
        curMeta.workerPid = child.pid || null;
        curMeta.updatedAt = new Date().toISOString();
        writeJsonAtomic(path.join(runDir, "meta.json"), curMeta);
        if (child.pid && !fs.existsSync(lockPath)) {
          writeJsonAtomic(lockPath, {
            pid: child.pid,
            nonce: handoffNonce,
            runId,
            acquiredAt: nowIso,
            submitted: true,
          });
        }
      }
    });

    return {
      ok: true,
      status: "queued",
      runId,
      workflowId,
      workerPid: child.pid || null,
      submittedAt: nowIso,
    };
  }

  async resume(
    runId,
    { signal, harness = "cli", paramsOverride = null, abortSignal = null, onProgress = null } = {}
  ) {
    const runDir = this._resolveRunDir(runId);
    const meta = readRunMeta(runDir);
    if (!meta || !meta.workflowId) {
      const err = new Error(`RUN_NOT_FOUND: Cannot resume unknown run '${runId}'`);
      err.code = "RUN_NOT_FOUND";
      throw err;
    }
    const params =
      paramsOverride && typeof paramsOverride === "object"
        ? { ...(meta.params || {}), ...paramsOverride }
        : meta.params || {};
    return this.run(meta.workflowId, {
      runId,
      params,
      resumeSignal: signal,
      harness,
      abortSignal,
      onProgress,
      manualConfirm: Boolean(meta.manualConfirm),
    });
  }

  getRunStatus(runId, { tail = 30, artifactKey = null } = {}) {
    const runDir = this._resolveRunDir(runId);
    const meta = readRunMeta(runDir);
    if (!meta && !fs.existsSync(runDir)) {
      return {
        exists: false,
        runId,
        workflowId: null,
        status: "not_found",
        pausedAtStep: null,
        active: false,
        stale: false,
        resumable: false,
        process: null,
        meta: null,
        receipts: {},
        artifacts: {},
        totalEvents: 0,
        events: [],
        capsule: null,
      };
    }

    const events = loadRunEvents(runDir);
    const replay = replayRunState(events);
    const blackboard = new ArtifactBlackboard(runDir);
    const capsule = readJsonSafe(path.join(runDir, "handoff-capsule.json"), null);
    const tailEvents = tail > 0 ? events.slice(-tail) : [];
    const receipts = rebuildReceiptsFromEvents(events);
    const effectiveStatus = replay.status !== "pending" ? replay.status : meta?.status || "unknown";

    const lock = readLockJsonSafe(path.join(runDir, "run.lock"));
    const lockPid = Number.isInteger(Number(lock?.pid)) && Number(lock.pid) > 0 ? Number(lock.pid) : null;
    const workerPid =
      Number.isInteger(Number(meta?.workerPid)) && Number(meta.workerPid) > 0
        ? Number(meta.workerPid)
        : null;
    const ownerPid = lockPid || workerPid || null;
    const lockAlive = lockPid ? isPidAlive(lockPid) : false;
    const workerAlive = !lockPid && workerPid ? isPidAlive(workerPid) : false;
    const isInProgressStatus = effectiveStatus === "running" || effectiveStatus === "queued";
    const active = isInProgressStatus ? Boolean(lockAlive || workerAlive) : Boolean(lockAlive);
    const stale = isInProgressStatus && !active;
    const resumable = effectiveStatus === "suspended" || stale;

    const out = {
      exists: true,
      runId,
      workflowId: meta?.workflowId || null,
      status: effectiveStatus,
      pausedAtStep: replay.pausedAtStep ?? meta?.pausedAtStep ?? null,
      active,
      stale,
      resumable,
      process: {
        pid: ownerPid,
        alive: active,
        lockPresent: Boolean(lock),
        acquiredAt: lock?.acquiredAt ?? null,
      },
      meta,
      receipts,
      artifacts: blackboard.entries,
      totalEvents: events.length,
      events: tailEvents,
      capsule,
    };

    if (artifactKey) {
      out.artifactKey = artifactKey;
      out.artifactRef = blackboard.getRef(artifactKey);
      out.artifactContent = blackboard.readContent(artifactKey);
    }
    return out;
  }
}
