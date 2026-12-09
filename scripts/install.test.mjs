/**
 * Installer, Idempotency, Hook Mode, Strict Git Hook, Doctor, and Clean Uninstall Tests.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInstaller } from "./install.mjs";

const FAKE_CLIS = {
  codex: { found: true, path: "/usr/bin/codex" },
  claude: { found: true, path: "/usr/bin/claude" },
  agy: { found: true, path: "/usr/bin/agy" },
  gemini: { found: false, path: null },
};

test("1. Default install (--mode tools) registers MCPs & skills across 3 hosts, creates models.json & disabled cross-review, and injects ZERO hooks", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-inst1-"));
  try {
    const home = path.join(tmp, "home");
    const cfg = path.join(tmp, "cfg");
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });

    // Seed pre-existing user entries to verify non-destructive merging
    fs.writeFileSync(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { "user-custom-mcp": { command: "echo", args: ["keep"] } } }, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "other-mcp": { type: "stdio", command: "echo", args: ["keep"] } } }, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      'model = "gpt-5.4"\n\n[mcp_servers.user_existing]\ncommand = "echo"\nargs = ["ok"]\n',
      "utf8"
    );

    const res = runInstaller({ homeDir: home, configDir: cfg, clisOverride: FAKE_CLIS });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "tools");
    assert.deepEqual(res.hosts.sort(), ["antigravity", "claude", "codex"]);

    // Verify MCPs registered & existing preserved
    const agyMcp = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.ok(agyMcp.mcpServers["user-custom-mcp"]);
    assert.ok(agyMcp.mcpServers["agent-dispatch-mcp"]);
    assert.ok(agyMcp.mcpServers["unity-pool-mcp"]);
    assert.ok(agyMcp.mcpServers["agent-flow-mcp"]);

    const claudeMcp = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    assert.ok(claudeMcp.mcpServers["other-mcp"]);
    assert.ok(claudeMcp.mcpServers["agent-dispatch-mcp"]);
    assert.ok(claudeMcp.mcpServers["unity-pool-mcp"]);
    assert.ok(claudeMcp.mcpServers["agent-flow-mcp"]);

    const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /\[mcp_servers\.user_existing\]/);
    assert.match(codexToml, /\[mcp_servers\.agent-dispatch-mcp\]/);
    assert.match(codexToml, /\[mcp_servers\.unity-pool-mcp\]/);
    assert.match(codexToml, /\[mcp_servers\.agent-flow-mcp\]/);
    assert.equal((codexToml.match(/tool_timeout_sec = 1800/g) || []).length, 3);

    // Verify skills copied
    assert.equal(fs.existsSync(path.join(home, ".agents", "skills", "cross-model-dispatch", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(home, ".agents", "skills", "unity-pool", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(home, ".agents", "skills", "agent-flow", "SKILL.md")), true);

    // Verify models.json created with current default model ids & cross-review initialized disabled
    assert.equal(fs.existsSync(path.join(cfg, "models.json")), true);
    const models = JSON.parse(fs.readFileSync(path.join(cfg, "models.json"), "utf8"));
    assert.deepEqual(models.roles.reviewer.primary, {
      provider: "codex",
      model: "gpt-6.2-astra",
      options: { reasoningEffort: "xhigh" },
    });
    assert.deepEqual(models.roles.reviewer.fallbacks, [
      { provider: "claude", model: "claude-opus-5-5", options: { effort: "xhigh" } },
      { provider: "antigravity", model: "gemini-4-neon-high", options: {} },
    ]);
    assert.deepEqual(models.roles.implementer.primary, {
      provider: "claude",
      model: "claude-opus-5-5",
      options: { effort: "xhigh" },
    });
    assert.equal(models.tierDefaults.fast.model, "gemini-4-neon-high");
    const allModelIds = JSON.stringify(models);
    assert.doesNotMatch(allModelIds, /gpt-5\.4|claude-sonnet-4-6|gemini-2\.5-pro/, "Stale default model ids must not be generated");
    const templatePath = fileURLToPath(new URL("../templates/models.multi-cli.json", import.meta.url));
    const template = JSON.parse(fs.readFileSync(templatePath, "utf8"));
    assert.doesNotMatch(JSON.stringify(template), /gpt-5\.4|claude-sonnet-4-6|claude-opus-4-6|gemini-2\.5/, "Template must not ship stale model ids");
    const pol = JSON.parse(fs.readFileSync(path.join(cfg, "workflows", "cross-review.json"), "utf8"));
    assert.equal(pol.enabled, false);
    assert.equal(pol.enforcement, "off");

    // Verify ZERO hooks injected in tools mode
    assert.equal(fs.existsSync(path.join(home, ".claude", "settings.json")), false);
    assert.equal(fs.existsSync(path.join(home, ".codex", "hooks.json")), false);
    assert.equal(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json")), false);

    // Human edits to models.json must NEVER be overwritten on re-install
    fs.writeFileSync(path.join(cfg, "models.json"), JSON.stringify({ customHuman: true }), "utf8");
    const res2 = runInstaller({ homeDir: home, configDir: cfg, clisOverride: FAKE_CLIS });
    assert.equal(res2.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cfg, "models.json"), "utf8")), { customHuman: true });

    // Idempotency: Codex TOML has exact 1 section per server
    const codexToml2 = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.equal((codexToml2.match(/\[mcp_servers\.agent-dispatch-mcp\]/g) || []).length, 1);
    assert.equal((codexToml2.match(/\[mcp_servers\.agent-flow-mcp\]/g) || []).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. Opt-in hook/strict mode, idempotent hook merge, doctor check, and clean --uninstall", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-inst2-"));
  try {
    const home = path.join(tmp, "home");
    const cfg = path.join(tmp, "cfg");
    const sampleRepo = path.join(tmp, "sample-repo");
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.mkdirSync(sampleRepo, { recursive: true });
    execFileSync("git", ["-C", sampleRepo, "init"], { stdio: "ignore" });

    // Pre-existing user hook in Claude settings & user git pre-push
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }] }] } }, null, 2),
      "utf8"
    );
    const gitPrePush = path.join(sampleRepo, ".git", "hooks", "pre-push");
    fs.mkdirSync(path.dirname(gitPrePush), { recursive: true });
    fs.writeFileSync(gitPrePush, "#!/bin/sh\necho user-pre-push\n", "utf8");

    // Install with --mode strict + --install-git-hook
    const res = runInstaller({
      homeDir: home,
      configDir: cfg,
      mode: "strict",
      installGitHook: sampleRepo,
      clisOverride: FAKE_CLIS,
    });
    assert.equal(res.ok, true);
    assert.ok(res.notices.some((n) => n.includes("/hooks")));

    // Run twice to verify hook idempotency
    runInstaller({
      homeDir: home,
      configDir: cfg,
      mode: "strict",
      installGitHook: sampleRepo,
      clisOverride: FAKE_CLIS,
    });

    const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeSettings.hooks.Stop.length, 2); // 1 user hook + 1 managed hook (no duplicates!)
    const codexHooks = JSON.parse(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8"));
    assert.equal(codexHooks.hooks.Stop.length, 1);
    const agyHooks = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf8"));
    assert.equal(agyHooks.hooks.Stop.length, 1);

    const prePushText = fs.readFileSync(gitPrePush, "utf8");
    assert.match(prePushText, /echo user-pre-push/);
    assert.match(prePushText, /hook-runner\.mjs/);

    // Doctor reports accurate status
    const doc = runInstaller({ homeDir: home, configDir: cfg, doctor: true, clisOverride: FAKE_CLIS });
    assert.equal(doc.ok, true);
    assert.equal(doc.crossReviewPolicy.enabled, true);
    assert.equal(doc.crossReviewPolicy.enforcement, "strict");
    assert.ok(doc.mcpRegistered.antigravity.includes("agent-dispatch-mcp"));
    assert.ok(doc.mcpRegistered.antigravity.includes("agent-flow-mcp"));
    assert.ok(doc.mcpRegistered.claude.includes("agent-flow-mcp"));
    assert.ok(doc.mcpRegistered.codex.includes("agent-dispatch-mcp"));
    assert.ok(doc.mcpRegistered.codex.includes("agent-flow-mcp"));

    // Uninstalling ONLY unity-pool MUST preserve agent-dispatch hooks & cross-review enabled state
    const unUnityOnly = runInstaller({
      homeDir: home,
      configDir: cfg,
      plugins: "unity-pool",
      uninstall: true,
      installGitHook: sampleRepo,
      clisOverride: FAKE_CLIS,
    });
    assert.equal(unUnityOnly.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).hooks.Stop.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, "workflows", "cross-review.json"), "utf8")).enabled, true);

    // Clean full uninstall removes ONLY managed entries and preserves user hooks & models.json
    const un = runInstaller({
      homeDir: home,
      configDir: cfg,
      uninstall: true,
      installGitHook: sampleRepo,
      clisOverride: FAKE_CLIS,
    });
    assert.equal(un.ok, true);

    const claudeAfter = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeAfter.hooks.Stop.length, 1);
    assert.equal(claudeAfter.hooks.Stop[0].hooks[0].command, "echo user-hook");

    const codexHooksAfter = JSON.parse(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8"));
    assert.equal(codexHooksAfter.hooks, undefined);

    const prePushAfter = fs.readFileSync(gitPrePush, "utf8");
    assert.match(prePushAfter, /echo user-pre-push/);
    assert.doesNotMatch(prePushAfter, /hook-runner\.mjs/);

    // models.json preserved, cross-review disabled, agent-flow cleanly removed
    assert.equal(fs.existsSync(path.join(cfg, "models.json")), true);
    assert.equal(fs.existsSync(path.join(home, ".agents", "skills", "agent-flow")), false);
    const agyAfter = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.equal(agyAfter.mcpServers["agent-flow-mcp"], undefined);
    const polAfter = JSON.parse(fs.readFileSync(path.join(cfg, "workflows", "cross-review.json"), "utf8"));
    assert.equal(polAfter.enabled, false);
    assert.equal(polAfter.enforcement, "off");

    // Malformed host JSON MUST fail closed (refuse to overwrite & lose user settings)
    const malformedClaude = path.join(home, ".claude.json");
    fs.writeFileSync(malformedClaude, "{ invalid json", "utf8");
    assert.throws(
      () => runInstaller({ homeDir: home, configDir: cfg, hosts: "claude", clisOverride: FAKE_CLIS }),
      /Malformed JSON/
    );
    assert.equal(fs.readFileSync(malformedClaude, "utf8"), "{ invalid json");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. Codex TOML handles inline comments on managed/following headers and emits env_vars for agent-flow-mcp", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-inst3-"));
  try {
    const home = path.join(tmp, "home");
    const cfg = path.join(tmp, "cfg");
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });

    const codexTomlPath = path.join(home, ".codex", "config.toml");
    fs.writeFileSync(
      codexTomlPath,
      [
        'model = "gpt-6.2-astra"',
        "",
        '[mcp_servers.agent-flow-mcp] # managed section with inline comment',
        'command = "old-node"',
        'args = ["/old/path.mjs"]',
        "",
        '[mcp_servers.user_keep] # following section with [brackets] in comment',
        'command = "echo"',
        'args = ["preserve-me"]',
        "",
        '[[skills.config]] # array of tables after managed section',
        'path = "/tmp/example/SKILL.md"',
        'enabled = false',
        "",
      ].join("\n"),
      "utf8"
    );

    const res = runInstaller({
      homeDir: home,
      configDir: cfg,
      plugins: "agent-flow",
      hosts: "codex",
      clisOverride: FAKE_CLIS,
    });
    assert.equal(res.ok, true);

    const updated = fs.readFileSync(codexTomlPath, "utf8");
    assert.equal((updated.match(/\[mcp_servers\.agent-flow-mcp\]/g) || []).length, 1);
    assert.doesNotMatch(updated, /old-node/);
    assert.match(updated, /\[mcp_servers\.user_keep\] # following section/);
    assert.match(updated, /preserve-me/);
    assert.match(updated, /\[\[skills\.config\]\] # array of tables/);
    assert.match(updated, /tool_timeout_sec = 1800/);
    assert.match(updated, /env_vars = \["AGENT_FLOW_HOME", "AGENT_FLOW_STATE_DIR"\]/);

    // Also test [[array_of_tables]] and single-quoted [projects.'C:/Work/#assets'] immediately following (#8, #11)
    fs.writeFileSync(
      codexTomlPath,
      [
        '[mcp_servers.agent-flow-mcp]',
        'command = "old-node"',
        'args = ["/old.mjs"]',
        "",
        "[projects.'C:/Work/#assets']",
        'trust_level = "trusted"',
        "",
        '[[skills.config]]',
        'path = "/tmp/immediate/SKILL.md"',
        'enabled = true',
        "",
      ].join("\n"),
      "utf8"
    );
    runInstaller({ homeDir: home, configDir: cfg, plugins: "agent-flow", hosts: "codex", clisOverride: FAKE_CLIS });
    const afterImmediate = fs.readFileSync(codexTomlPath, "utf8");
    assert.match(afterImmediate, /\[projects\.'C:\/Work\/#assets'\]/);
    assert.match(afterImmediate, /trust_level = "trusted"/);
    assert.match(afterImmediate, /\[\[skills\.config\]\]/);
    assert.match(afterImmediate, /\/tmp\/immediate\/SKILL\.md/);

    // Uninstall must remove managed section without clobbering single-quoted section or [[skills.config]]
    const un = runInstaller({
      homeDir: home,
      configDir: cfg,
      plugins: "agent-flow",
      hosts: "codex",
      uninstall: true,
      clisOverride: FAKE_CLIS,
    });
    assert.equal(un.ok, true);
    const afterUn = fs.readFileSync(codexTomlPath, "utf8");
    assert.doesNotMatch(afterUn, /\[mcp_servers\.agent-flow-mcp\]/);
    assert.doesNotMatch(afterUn, /tool_timeout_sec = 1800/);
    assert.match(afterUn, /\[projects\.'C:\/Work\/#assets'\]/);
    assert.match(afterUn, /\[\[skills\.config\]\]/);
    assert.match(afterUn, /\/tmp\/immediate\/SKILL\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
