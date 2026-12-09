#!/usr/bin/env node
/**
 * Zero-Dependency Cross-Platform Installer for `agent-plugins`.
 *
 * Installs, updates, verifies, or uninstalls:
 *   - plugins/agent-dispatch (agent-dispatch-mcp + cross-model-dispatch skill + cross-review guard)
 *   - plugins/unity-pool     (unity-pool-mcp + unity-pool skill)
 *   - plugins/agent-flow     (agent-flow-mcp + agent-flow skill)
 *
 * Default behavior (`--mode tools`):
 *   - Installs pure tools only (MCP servers + skills + non-destructive models.json + cross-review.json with enabled:false).
 *   - Does NOT inject any blocking hooks into host configs unless `--mode hook` / `--enable-hooks` / `--mode strict` is explicitly requested.
 *
 * Usage:
 *   node scripts/install.mjs [--plugins all|agent-dispatch|unity-pool|agent-flow]
 *                            [--hosts auto|claude,codex,antigravity]
 *                            [--mode tools|hook|strict] [--enable-hooks]
 *                            [--install-git-hook <repoPath>]
 *                            [--uninstall] [--doctor] [--dry-run]
 *                            [--home <dir>] [--config-dir <dir>]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { saveGuardWorkflowConfig, loadGuardWorkflowConfig } from "../plugins/agent-dispatch/core/workflows.mjs";
import { resolveUserConfigDir } from "../plugins/agent-dispatch/core/model-router.mjs";
import { writeJsonAtomic } from "../plugins/agent-dispatch/core/fs-lock.mjs";
import { findExecutableOnPath } from "../plugins/agent-dispatch/dispatcher/driver-interface.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const PLUGIN_CATALOG = Object.freeze({
  "agent-dispatch": {
    id: "agent-dispatch",
    mcpName: "agent-dispatch-mcp",
    mcpEntryRel: "plugins/agent-dispatch/dispatcher/mcp-server.mjs",
    hookRunnerRel: "plugins/agent-dispatch/dispatcher/hook-runner.mjs",
    skillName: "cross-model-dispatch",
    skillSrcRel: "plugins/agent-dispatch/skills/cross-model-dispatch",
    codexToolTimeoutSec: 1800,
  },
  "unity-pool": {
    id: "unity-pool",
    mcpName: "unity-pool-mcp",
    mcpEntryRel: "plugins/unity-pool/mcp-server.mjs",
    hookRunnerRel: null,
    skillName: "unity-pool",
    skillSrcRel: "plugins/unity-pool/skills/unity-pool",
    codexToolTimeoutSec: 1800,
  },
  "agent-flow": {
    id: "agent-flow",
    mcpName: "agent-flow-mcp",
    mcpEntryRel: "plugins/agent-flow/mcp-server.mjs",
    hookRunnerRel: null,
    skillName: "agent-flow",
    skillSrcRel: "plugins/agent-flow/skills/agent-flow",
    codexEnvVars: ["AGENT_FLOW_HOME", "AGENT_FLOW_STATE_DIR"],
    codexToolTimeoutSec: 1800,
  },
});

const GIT_HOOK_BEGIN = "# >>> agent-plugins cross-review >>>";
const GIT_HOOK_END = "# <<< agent-plugins cross-review <<<";

function normPosix(p) {
  return String(p).replace(/\\/g, "/");
}

function readJsonObjSafe(filePath, { strict = true } = {}) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    if (strict) {
      throw new Error(`Expected JSON object in ${normPosix(filePath)}, refusing to overwrite.`);
    }
    return {};
  } catch (err) {
    if (strict) {
      throw new Error(`Malformed JSON in ${normPosix(filePath)}: ${err?.message || String(err)}. Refusing to overwrite.`);
    }
    return {};
  }
}

function writeJsonPretty(filePath, obj, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeJsonAtomic(filePath, obj);
}

function probeLocalClis(env = process.env) {
  const isWin = process.platform === "win32";
  const check = (names) => findExecutableOnPath(names, env);
  return {
    codex: check(isWin ? ["codex.cmd", "codex.exe", "codex"] : ["codex"]),
    claude: check(isWin ? ["claude.exe", "claude.cmd", "claude"] : ["claude"]),
    agy: check(isWin ? ["agy.exe", "agy"] : ["agy"]),
    gemini: check(isWin ? ["gemini.exe", "gemini.cmd", "gemini"] : ["gemini"]),
  };
}

function detectHosts({ homeDir, clis, requestedHosts = "auto" }) {
  if (requestedHosts && requestedHosts !== "auto") {
    const parsed = String(requestedHosts)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => ["claude", "codex", "antigravity"].includes(s));
    return [...new Set(parsed)];
  }
  const detected = [];
  if (fs.existsSync(path.join(homeDir, ".claude")) || fs.existsSync(path.join(homeDir, ".claude.json")) || clis.claude.found) {
    detected.push("claude");
  }
  if (fs.existsSync(path.join(homeDir, ".codex")) || clis.codex.found) {
    detected.push("codex");
  }
  if (fs.existsSync(path.join(homeDir, ".gemini")) || clis.agy.found) {
    detected.push("antigravity");
  }
  return detected;
}

function resolveSelectedPlugins(rawPlugins = "all") {
  const val = String(rawPlugins || "all").trim().toLowerCase();
  if (!val || val === "all") return ["agent-dispatch", "unity-pool", "agent-flow"];
  const list = val
    .split(",")
    .map((s) => s.trim())
    .filter((s) => Object.prototype.hasOwnProperty.call(PLUGIN_CATALOG, s));
  return [...new Set(list)];
}

function copyDirRecursive(srcDir, dstDir, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(s, d, dryRun);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function removeDirSafe(dirPath, dryRun) {
  if (dryRun || !fs.existsSync(dirPath)) return;
  fs.rmSync(dirPath, { recursive: true, force: true });
}

// ---------- Codex TOML [mcp_servers.<name>] Idempotent Merger ----------

function escapeTomlString(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

const TOML_SECTION_START_RE =
  /^\[\[?(?:[^\]"'#]|'[^']*'|"(?:\\.|[^"\\])*")+\]\]?\s*(?:#.*)?$/;

function updateMultilineDelimiter(line, currentDelim) {
  let delim = currentDelim;
  let i = 0;
  while (i < line.length) {
    if (delim === null) {
      const ch = line[i];
      if (ch === "#") break;
      if (ch === '"' && line.slice(i, i + 3) === '"""') {
        delim = '"""';
        i += 3;
        continue;
      }
      if (ch === "'" && line.slice(i, i + 3) === "'''") {
        delim = "'''";
        i += 3;
        continue;
      }
      if (ch === '"') {
        i++;
        while (i < line.length) {
          if (line[i] === "\\") {
            i += 2;
            continue;
          }
          if (line[i] === '"') {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === "'") {
        i++;
        while (i < line.length && line[i] !== "'") i++;
        if (i < line.length) i++;
        continue;
      }
      i++;
    } else if (delim === '"""') {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.slice(i, i + 3) === '"""') {
        delim = null;
        i += 3;
        continue;
      }
      i++;
    } else {
      if (line.slice(i, i + 3) === "'''") {
        delim = null;
        i += 3;
        continue;
      }
      i++;
    }
  }
  return delim;
}

function stripCodexTomlMcpSection(tomlText, serverName) {
  const headerRe = new RegExp(
    `^\\[mcp_servers\\.(?:"${serverName}"|'${serverName}'|${serverName})\\]\\s*(?:#.*)?$`
  );
  const lines = String(tomlText || "").split(/\r?\n/);

  const out = [];
  let skipping = false;
  let removed = false;
  let multilineDelim = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (multilineDelim === null) {
      if (headerRe.test(trimmed)) {
        skipping = true;
        removed = true;
        continue;
      }
      if (skipping && TOML_SECTION_START_RE.test(trimmed)) {
        skipping = false;
      }
    }
    multilineDelim = updateMultilineDelimiter(rawLine, multilineDelim);
    if (!skipping) out.push(rawLine);
  }
  return { out, removed };
}

function upsertCodexTomlMcp(tomlText, serverName, command, args, { envVars = [], toolTimeoutSec = null } = {}) {
  const { out } = stripCodexTomlMcpSection(tomlText, serverName);
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  const formattedArgs = args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  if (out.length > 0) out.push("");
  out.push(`[mcp_servers.${serverName}]`);
  out.push(`command = "${escapeTomlString(command)}"`);
  out.push(`args = [${formattedArgs}]`);
  if (Number.isFinite(Number(toolTimeoutSec)) && Number(toolTimeoutSec) > 0) {
    out.push(`tool_timeout_sec = ${Math.floor(Number(toolTimeoutSec))}`);
  }
  if (Array.isArray(envVars) && envVars.length > 0) {
    const formattedEnvVars = envVars.map((v) => `"${escapeTomlString(v)}"`).join(", ");
    out.push(`env_vars = [${formattedEnvVars}]`);
  }
  out.push("");
  return out.join("\n");
}

function removeCodexTomlMcp(tomlText, serverName) {
  const { out, removed } = stripCodexTomlMcpSection(tomlText, serverName);
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return { text: out.length > 0 ? `${out.join("\n")}\n` : "", removed };
}

// ---------- Host Stop Hook Merger ----------

function isManagedHookCommand(cmd) {
  return typeof cmd === "string" && cmd.includes("hook-runner.mjs");
}

function stripManagedStopHooks(stopArr) {
  if (!Array.isArray(stopArr)) return [];
  const cleaned = [];
  for (const item of stopArr) {
    if (!item || typeof item !== "object") continue;
    if (isManagedHookCommand(item.command)) continue;
    if (Array.isArray(item.hooks)) {
      const inner = item.hooks.filter((h) => !isManagedHookCommand(h?.command));
      if (inner.length === 0) continue;
      cleaned.push({ ...item, hooks: inner });
      continue;
    }
    cleaned.push(item);
  }
  return cleaned;
}

function upsertHostStopHook(filePath, host, hookRunnerAbs, dryRun) {
  const doc = readJsonObjSafe(filePath);
  if (!doc.hooks || typeof doc.hooks !== "object") doc.hooks = {};
  const existing = stripManagedStopHooks(doc.hooks.Stop);
  const cmd = `node "${normPosix(hookRunnerAbs)}" --host ${host}`;
  const entry =
    host === "antigravity"
      ? { matcher: "", hooks: [{ type: "command", command: cmd }] }
      : { hooks: [{ type: "command", command: cmd }] };
  doc.hooks.Stop = [...existing, entry];
  writeJsonPretty(filePath, doc, dryRun);
  return { filePath: normPosix(filePath), command: cmd };
}

function removeHostStopHook(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return false;
  const doc = readJsonObjSafe(filePath);
  if (!doc.hooks || !Array.isArray(doc.hooks.Stop)) return false;
  const before = JSON.stringify(doc.hooks.Stop);
  const cleaned = stripManagedStopHooks(doc.hooks.Stop);
  const after = JSON.stringify(cleaned);
  if (before === after) return false;
  if (cleaned.length === 0) {
    delete doc.hooks.Stop;
    if (Object.keys(doc.hooks).length === 0) delete doc.hooks;
  } else {
    doc.hooks.Stop = cleaned;
  }
  writeJsonPretty(filePath, doc, dryRun);
  return true;
}

// ---------- Git pre-push Hook Merger ----------

function resolveGitHooksDir(repoPath) {
  const absRepo = path.resolve(repoPath);
  const out = execFileSync("git", ["--no-optional-locks", "-C", absRepo, "rev-parse", "--git-path", "hooks"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!out) throw new Error(`Not a Git repository: ${repoPath}`);
  return path.isAbsolute(out) ? out : path.resolve(absRepo, out);
}

function upsertGitPrePushHook(repoPath, hookRunnerAbs, dryRun) {
  const hooksDir = resolveGitHooksDir(repoPath);
  const hookPath = path.join(hooksDir, "pre-push");
  const existing = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, "utf8") : "#!/bin/sh\n";
  const cleaned = removeGitHookBlock(existing).text;
  const block = [
    GIT_HOOK_BEGIN,
    `node "${normPosix(hookRunnerAbs)}" --host git-pre-push --repo "$(git rev-parse --show-toplevel)" || exit 1`,
    GIT_HOOK_END,
    "",
  ].join("\n");
  const next = cleaned.endsWith("\n") ? `${cleaned}${block}` : `${cleaned}\n${block}`;
  if (!dryRun) {
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(hookPath, next, { encoding: "utf8", mode: 0o755 });
  }
  return normPosix(hookPath);
}

function removeGitHookBlock(content) {
  const lines = String(content || "").split(/\r?\n/);
  const out = [];
  let inBlock = false;
  let removed = false;
  for (const line of lines) {
    if (line.trim() === GIT_HOOK_BEGIN) {
      inBlock = true;
      removed = true;
      continue;
    }
    if (inBlock && line.trim() === GIT_HOOK_END) {
      inBlock = false;
      continue;
    }
    if (!inBlock) out.push(line);
  }
  return { text: out.join("\n"), removed };
}

// ---------- Smart Initial models.json Builder ----------

/**
 * Default target per detected CLI, in routing priority order (first detected = primary).
 * Model ids must be ones the CLI accepts today: an id the CLI rejects silently turns every
 * routed call into a fallback. Antigravity encodes reasoning effort in the model id
 * (`agy models` lists them); Codex and Claude take it as an option.
 */
export const DEFAULT_MODEL_TARGETS = Object.freeze([
  { cli: "codex", target: { provider: "codex", model: "gpt-6.2-astra", options: { reasoningEffort: "xhigh" } } },
  { cli: "claude", target: { provider: "claude", model: "claude-opus-5-5", options: { effort: "xhigh" } } },
  { cli: "agy", target: { provider: "antigravity", model: "gemini-4-neon-high", options: {} } },
  { cli: "gemini", target: { provider: "gemini", model: "gemini-4-neon", options: {} } },
]);

export function buildInitialModelsConfig(clis) {
  const templatePath = path.join(REPO_ROOT, "templates", "models.multi-cli.json");
  const template = readJsonObjSafe(templatePath);
  const avail = DEFAULT_MODEL_TARGETS.filter(({ cli }) => clis[cli]?.found).map(({ target }) =>
    structuredClone(target)
  );

  if (avail.length === 0) return template;

  const [primary, ...fallbacks] = avail;
  return {
    schemaVersion: "1.0.0",
    _comment:
      "Auto-initialized by agent-plugins scripts/install.mjs based on detected local CLIs. Human-edited only; runtime never mutates this file.",
    providers: {
      codex: { enabled: Boolean(clis.codex?.found) },
      claude: { enabled: Boolean(clis.claude?.found) },
      antigravity: { enabled: Boolean(clis.agy?.found) },
      gemini: { enabled: Boolean(clis.gemini?.found) },
    },
    roles: {
      reviewer: {
        primary,
        profiles: {
          critical: {
            description: "High-risk core modules (auth, security, payments, concurrency, state machines)",
            primary: {
              ...primary,
              options: { ...(primary.options || {}), reasoningEffort: "xhigh" },
            },
            fallbacks,
          },
        },
        fallbacks,
      },
      implementer: {
        primary: fallbacks[0] || primary,
        fallbacks: fallbacks.length > 0 ? [primary, ...fallbacks.slice(1)] : [],
      },
    },
    tierDefaults: {
      "deep-reasoning": primary,
      balanced: fallbacks[0] || primary,
      fast: avail.find((c) => c.provider === "gemini" || c.provider === "antigravity") || primary,
    },
    projectOverrides: {},
  };
}

// ---------- Main Installer Engine ----------

export function runInstaller(opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : REPO_ROOT;
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const env = opts.configDir
    ? { ...(opts.env || process.env), AGENT_WF_HOME: path.resolve(opts.configDir) }
    : opts.env || process.env;
  const dryRun = Boolean(opts.dryRun);
  const uninstall = Boolean(opts.uninstall);
  const doctor = Boolean(opts.doctor);
  const rawMode = opts.enableHooks ? "hook" : String(opts.mode || "tools").toLowerCase();
  const mode = ["tools", "hook", "strict"].includes(rawMode) ? rawMode : "tools";
  const selectedPlugins = resolveSelectedPlugins(opts.plugins || "all");
  const clis = opts.clisOverride || probeLocalClis(env);
  const hosts = detectHosts({ homeDir, clis, requestedHosts: opts.hosts || "auto" });
  const userConfigDir = resolveUserConfigDir({ homeDir, env });
  const modelsPath = path.join(userConfigDir, "models.json");
  const policyPath = path.join(userConfigDir, "workflows", "cross-review.json");

  if (doctor) {
    const antigravityMcp = readJsonObjSafe(path.join(homeDir, ".gemini", "config", "mcp_config.json"));
    const claudeMcp = readJsonObjSafe(path.join(homeDir, ".claude.json"));
    const codexTomlPath = path.join(homeDir, ".codex", "config.toml");
    const codexToml = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, "utf8") : "";
    const policy = loadGuardWorkflowConfig("cross-review", { homeDir, env });
    return {
      ok: true,
      action: "doctor",
      repoRoot: normPosix(repoRoot),
      homeDir: normPosix(homeDir),
      detectedClis: Object.fromEntries(Object.entries(clis).map(([k, v]) => [k, Boolean(v?.found)])),
      detectedHosts: hosts,
      modelsJson: { path: normPosix(modelsPath), exists: fs.existsSync(modelsPath) },
      crossReviewPolicy: {
        path: normPosix(policyPath),
        exists: fs.existsSync(policyPath),
        enabled: policy.config?.enabled === true,
        enforcement: policy.config?.enforcement || "off",
      },
      mcpRegistered: {
        antigravity: Object.keys(antigravityMcp.mcpServers || {}).filter((k) => k.endsWith("-mcp")),
        claude: Object.keys(claudeMcp.mcpServers || {}).filter((k) => k.endsWith("-mcp")),
        codex: ["agent-dispatch-mcp", "unity-pool-mcp", "agent-flow-mcp"].filter((k) =>
          new RegExp(`\\[mcp_servers\\.(?:"${k}"|${k})\\]`).test(codexToml)
        ),
      },
    };
  }

  const actions = [];
  const notices = [];

  if (uninstall) {
    for (const pid of selectedPlugins) {
      const p = PLUGIN_CATALOG[pid];
      // Remove MCP entries from all 3 host configs if present
      const agyMcpPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
      if (fs.existsSync(agyMcpPath)) {
        const doc = readJsonObjSafe(agyMcpPath);
        if (doc.mcpServers && Object.prototype.hasOwnProperty.call(doc.mcpServers, p.mcpName)) {
          delete doc.mcpServers[p.mcpName];
          writeJsonPretty(agyMcpPath, doc, dryRun);
          actions.push(`removed mcp ${p.mcpName} from ${normPosix(agyMcpPath)}`);
        }
      }
      const claudeJsonPath = path.join(homeDir, ".claude.json");
      if (fs.existsSync(claudeJsonPath)) {
        const doc = readJsonObjSafe(claudeJsonPath);
        if (doc.mcpServers && Object.prototype.hasOwnProperty.call(doc.mcpServers, p.mcpName)) {
          delete doc.mcpServers[p.mcpName];
          writeJsonPretty(claudeJsonPath, doc, dryRun);
          actions.push(`removed mcp ${p.mcpName} from ${normPosix(claudeJsonPath)}`);
        }
      }
      const codexTomlPath = path.join(homeDir, ".codex", "config.toml");
      if (fs.existsSync(codexTomlPath)) {
        const cur = fs.readFileSync(codexTomlPath, "utf8");
        const res = removeCodexTomlMcp(cur, p.mcpName);
        if (res.removed) {
          if (!dryRun) fs.writeFileSync(codexTomlPath, res.text, "utf8");
          actions.push(`removed mcp ${p.mcpName} from ${normPosix(codexTomlPath)}`);
        }
      }

      // Remove skills from universal and host skill directories
      for (const skillRoot of [
        path.join(homeDir, ".agents", "skills"),
        path.join(homeDir, ".gemini", "config", "skills"),
        path.join(homeDir, ".claude", "skills"),
        path.join(homeDir, ".codex", "skills"),
      ]) {
        const targetDir = path.join(skillRoot, p.skillName);
        if (fs.existsSync(targetDir)) {
          removeDirSafe(targetDir, dryRun);
          actions.push(`removed skill ${p.skillName} from ${normPosix(targetDir)}`);
        }
      }
    }

    // Only touch Stop hooks / git pre-push / cross-review policy when agent-dispatch is selected
    if (selectedPlugins.includes("agent-dispatch")) {
      for (const hookFile of [
        path.join(homeDir, ".claude", "settings.json"),
        path.join(homeDir, ".codex", "hooks.json"),
        path.join(homeDir, ".gemini", "config", "hooks.json"),
      ]) {
        if (removeHostStopHook(hookFile, dryRun)) {
          actions.push(`removed managed Stop hook from ${normPosix(hookFile)}`);
        }
      }

      if (opts.installGitHook) {
        try {
          const hookPath = path.join(resolveGitHooksDir(opts.installGitHook), "pre-push");
          if (fs.existsSync(hookPath)) {
            const res = removeGitHookBlock(fs.readFileSync(hookPath, "utf8"));
            if (res.removed) {
              if (!dryRun) fs.writeFileSync(hookPath, res.text, "utf8");
              actions.push(`removed managed git pre-push block from ${normPosix(hookPath)}`);
            }
          }
        } catch {}
      }

      if (fs.existsSync(policyPath) && !dryRun) {
        saveGuardWorkflowConfig("cross-review", { enabled: false, enforcement: "off" }, { homeDir, env });
        actions.push(`disabled cross-review policy in ${normPosix(policyPath)}`);
      }
    }

    return {
      ok: true,
      action: "uninstall",
      dryRun,
      plugins: selectedPlugins,
      actions,
      notices: ["Preserved ~/.config/agent-wf/models.json (human-edited file is never deleted automatically)."],
    };
  }

  // ---------- Install / Update ----------
  for (const pid of selectedPlugins) {
    const p = PLUGIN_CATALOG[pid];
    const mcpAbs = normPosix(path.join(repoRoot, p.mcpEntryRel));
    const skillSrc = path.join(repoRoot, p.skillSrcRel);

    // 1. Register MCP server on each detected host
    if (hosts.includes("antigravity")) {
      const agyMcpPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
      const doc = readJsonObjSafe(agyMcpPath);
      if (!doc.mcpServers || typeof doc.mcpServers !== "object") doc.mcpServers = {};
      doc.mcpServers[p.mcpName] = { command: "node", args: [mcpAbs] };
      writeJsonPretty(agyMcpPath, doc, dryRun);
      actions.push(`registered MCP ${p.mcpName} in ${normPosix(agyMcpPath)}`);
    }
    if (hosts.includes("claude")) {
      const claudeJsonPath = path.join(homeDir, ".claude.json");
      const doc = readJsonObjSafe(claudeJsonPath);
      if (!doc.mcpServers || typeof doc.mcpServers !== "object") doc.mcpServers = {};
      doc.mcpServers[p.mcpName] = { type: "stdio", command: "node", args: [mcpAbs] };
      writeJsonPretty(claudeJsonPath, doc, dryRun);
      actions.push(`registered MCP ${p.mcpName} in ${normPosix(claudeJsonPath)}`);
    }
    if (hosts.includes("codex")) {
      const codexTomlPath = path.join(homeDir, ".codex", "config.toml");
      const cur = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, "utf8") : "";
      const envVars = Array.isArray(p.codexEnvVars) ? p.codexEnvVars : [];
      const next = upsertCodexTomlMcp(cur, p.mcpName, "node", [mcpAbs], {
        envVars,
        toolTimeoutSec: p.codexToolTimeoutSec ?? null,
      });
      if (!dryRun) {
        fs.mkdirSync(path.dirname(codexTomlPath), { recursive: true });
        fs.writeFileSync(codexTomlPath, next, "utf8");
      }
      actions.push(`registered MCP ${p.mcpName} in ${normPosix(codexTomlPath)}`);
    }

    // 2. Install skills cleanly into ~/.agents/skills and detected host skill dirs
    const skillTargets = [path.join(homeDir, ".agents", "skills", p.skillName)];
    if (hosts.includes("antigravity")) skillTargets.push(path.join(homeDir, ".gemini", "config", "skills", p.skillName));
    if (hosts.includes("claude")) skillTargets.push(path.join(homeDir, ".claude", "skills", p.skillName));
    if (hosts.includes("codex")) skillTargets.push(path.join(homeDir, ".codex", "skills", p.skillName));

    for (const dst of skillTargets) {
      copyDirRecursive(skillSrc, dst, dryRun);
      actions.push(`installed skill ${p.skillName} -> ${normPosix(dst)}`);
    }
  }

  // 3. Initialize models.json ONLY if missing (never overwrite human config)
  if (selectedPlugins.includes("agent-dispatch")) {
    if (!fs.existsSync(modelsPath)) {
      const initialModels = buildInitialModelsConfig(clis);
      writeJsonPretty(modelsPath, initialModels, dryRun);
      actions.push(`created initial models.json at ${normPosix(modelsPath)}`);
    } else {
      notices.push(`Kept existing ${normPosix(modelsPath)} untouched.`);
    }

    // 4. Initialize or update cross-review guard policy
    if (mode === "tools") {
      if (!fs.existsSync(policyPath)) {
        if (!dryRun) {
          saveGuardWorkflowConfig("cross-review", { enabled: false, enforcement: "off" }, { homeDir, env });
        }
        actions.push(`initialized cross-review policy (enabled: false) at ${normPosix(policyPath)}`);
      } else {
        notices.push(`Kept existing ${normPosix(policyPath)} untouched (tools-only mode).`);
      }
    } else {
      // Explicit --mode hook / --enable-hooks / --mode strict
      const enforcement = mode === "strict" ? "strict" : "hook";
      if (!dryRun) {
        saveGuardWorkflowConfig("cross-review", { enabled: true, enforcement }, { homeDir, env });
      }
      actions.push(`enabled cross-review policy (enforcement: ${enforcement}) at ${normPosix(policyPath)}`);

      const hookRunnerAbs = path.join(repoRoot, PLUGIN_CATALOG["agent-dispatch"].hookRunnerRel);
      if (hosts.includes("claude")) {
        const res = upsertHostStopHook(path.join(homeDir, ".claude", "settings.json"), "claude", hookRunnerAbs, dryRun);
        actions.push(`installed Claude Code Stop hook in ${res.filePath}`);
      }
      if (hosts.includes("codex")) {
        const res = upsertHostStopHook(path.join(homeDir, ".codex", "hooks.json"), "codex", hookRunnerAbs, dryRun);
        actions.push(`installed Codex CLI Stop hook in ${res.filePath}`);
        notices.push("Codex CLI notice: run `/hooks` once inside Codex CLI to trust the new Stop hook.");
      }
      if (hosts.includes("antigravity")) {
        const res = upsertHostStopHook(
          path.join(homeDir, ".gemini", "config", "hooks.json"),
          "antigravity",
          hookRunnerAbs,
          dryRun
        );
        actions.push(`installed Antigravity Stop hook in ${res.filePath}`);
      }
      if (opts.installGitHook) {
        const gp = upsertGitPrePushHook(opts.installGitHook, hookRunnerAbs, dryRun);
        actions.push(`installed git pre-push guard hook in ${gp}`);
      }
    }
  }

  notices.push("Start a new conversation (or reload MCP servers) in your agent host to activate newly registered tools.");

  return {
    ok: true,
    action: "install",
    mode,
    dryRun,
    repoRoot: normPosix(repoRoot),
    plugins: selectedPlugins,
    detectedClis: Object.fromEntries(Object.entries(clis).map(([k, v]) => [k, Boolean(v?.found)])),
    hosts,
    actions,
    notices,
  };
}

function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
    const v =
      eq > 0
        ? a.slice(eq + 1)
        : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")
        ? argv[++i]
        : true;
    flags[k] = v;
  }
  return flags;
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectEntrypoint()) {
  try {
    const f = parseCliArgs(process.argv.slice(2));
    const res = runInstaller({
      plugins: typeof f.plugins === "string" ? f.plugins : "all",
      hosts: typeof f.hosts === "string" ? f.hosts : "auto",
      mode: typeof f.mode === "string" ? f.mode : "tools",
      enableHooks: f["enable-hooks"] === true,
      installGitHook: typeof f["install-git-hook"] === "string" ? f["install-git-hook"] : null,
      uninstall: f.uninstall === true,
      doctor: f.doctor === true || f.check === true,
      dryRun: f["dry-run"] === true,
      homeDir: typeof f.home === "string" ? f.home : null,
      configDir: typeof f["config-dir"] === "string" ? f["config-dir"] : null,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
    process.exit(1);
  }
}
