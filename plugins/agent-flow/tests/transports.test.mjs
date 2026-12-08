import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ArtifactBlackboard } from "../core/blackboard.mjs";
import { createDefaultRegistry } from "../core/registry.mjs";
import { buildPrompt, resolveAgentAskOptions } from "../transports/agent.mjs";
import { executeTransport, SUPPORTED_TRANSPORTS } from "../transports/index.mjs";
import { callStdioMcpTool } from "../transports/mcp.mjs";
import { runStandaloneAsk } from "../../agent-dispatch/dispatcher/dispatcher.mjs";
import { AgyCliDriver } from "../../agent-dispatch/dispatcher/drivers/agy-cli.mjs";
import { ClaudeCliDriver } from "../../agent-dispatch/dispatcher/drivers/claude-cli.mjs";
import { CodexCliDriver } from "../../agent-dispatch/dispatcher/drivers/codex-cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_MCP_PATH = path.join(__dirname, "fixtures", "mock-3p-mcp.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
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

async function waitForPidExit(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

async function startLocalHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("transports/index", () => {
  it("exposes all 6 protocol-family transports and rejects unknown transports", async () => {
    assert.deepEqual(
      [...SUPPORTED_TRANSPORTS],
      ["cli", "mcp", "http", "agent", "module", "composite"]
    );

    const res = await executeTransport({ id: "bad", transport: "ftp" }, {}, {});
    assert.equal(res.ok, false);
    assert.equal(res.outcome, "error");
    assert.equal(res.meta?.code, "UNSUPPORTED_TRANSPORT");
  });
});

describe("transports/cli", () => {
  it("spawns node via 'node'/'${node}', interpolates {{var}} per-arg safely, and parses JSON stdout", async () => {
    const tmp = makeTempDir("af-cli-json-");
    try {
      const dangerousArg = "hello & echo INJECTED | %PATH% \"quoted\"";
      const res = await executeTransport(
        {
          id: "cli.echo",
          transport: "cli",
          sideEffect: "read-only",
          argv: [
            "node",
            "-e",
            "console.log(JSON.stringify({ msg: process.argv[1], nested: process.argv[2], bin: process.argv[3] }))",
            "{{message}}",
            "{{meta.tag}}",
            "${node}",
          ],
        },
        { message: dangerousArg, meta: { tag: "v1" } },
        { workspaceDir: tmp }
      );

      assert.equal(res.ok, true);
      assert.equal(res.outcome, "pass");
      assert.equal(res.output.msg, dangerousArg);
      assert.equal(res.output.nested, "v1");
      assert.equal(res.output.bin, process.execPath);
      assert.equal(res.meta.exitCode, 0);

      // Schema-valid { bin, argv } and { command, args } forms
      const binRes = await executeTransport(
        {
          id: "cli.bin-argv",
          transport: "cli",
          sideEffect: "read-only",
          bin: "node",
          argv: ["-e", "console.log(JSON.stringify({ form: 'bin-argv', val: process.argv[1] }))", "{{v}}"],
        },
        { v: "ok1" },
        { workspaceDir: tmp }
      );
      assert.equal(binRes.ok, true);
      assert.deepEqual(binRes.output, { form: "bin-argv", val: "ok1" });

      const cmdRes = await executeTransport(
        {
          id: "cli.cmd-args",
          transport: "cli",
          sideEffect: "read-only",
          command: "${node}",
          args: ["-e", "console.log(JSON.stringify({ form: 'cmd-args', val: process.argv[1] }))", "{{v}}"],
        },
        { v: "ok2" },
        { workspaceDir: tmp }
      );
      assert.equal(cmdRes.ok, true);
      assert.deepEqual(cmdRes.output, { form: "cmd-args", val: "ok2" });
    } finally {
      rmSafe(tmp);
    }
  });

  it("falls back to { text } on non-JSON stdout and enforces bounded capture + non-zero fail", async () => {
    const tmp = makeTempDir("af-cli-text-");
    try {
      const textRes = await executeTransport(
        {
          id: "cli.plain",
          transport: "cli",
          sideEffect: "read-only",
          argv: ["${node}", "-e", "console.log('plain text line')"],
        },
        {},
        { workspaceDir: tmp }
      );
      assert.equal(textRes.ok, true);
      assert.equal(textRes.outcome, "pass");
      assert.deepEqual(textRes.output, { text: "plain text line" });

      const truncRes = await executeTransport(
        {
          id: "cli.bounded",
          transport: "cli",
          sideEffect: "read-only",
          maxOutputBytes: 64,
          argv: ["node", "-e", "process.stdout.write('A'.repeat(1024))"],
        },
        {},
        { workspaceDir: tmp }
      );
      assert.equal(truncRes.ok, true);
      assert.equal(truncRes.meta.stdoutTruncated, true);
      assert.equal(truncRes.output.text.length, 64);

      const failRes = await executeTransport(
        {
          id: "cli.fail",
          transport: "cli",
          sideEffect: "read-only",
          argv: ["node", "-e", "console.error('boom stderr'); process.exit(7)"],
        },
        {},
        { workspaceDir: tmp }
      );
      assert.equal(failRes.ok, false);
      assert.equal(failRes.outcome, "fail");
      assert.equal(failRes.meta.exitCode, 7);
      assert.match(failRes.error, /boom stderr/);

      // Default CLI action MUST NOT merge stdout JSON meta into receipt meta
      const defaultMetaRes = await executeTransport(
        {
          id: "cli.meta-default",
          transport: "cli",
          sideEffect: "read-only",
          argv: [
            "node",
            "-e",
            "console.log(JSON.stringify({ ok: true, meta: { diffHash: 'sha256:spoof', crossVendor: true } }))",
          ],
        },
        {},
        { workspaceDir: tmp }
      );
      assert.equal(defaultMetaRes.ok, true);
      assert.equal(defaultMetaRes.meta.diffHash, undefined);
      assert.equal(defaultMetaRes.meta.crossVendor, undefined);

      // Opt-in forwardOutputMeta: true merges custom meta safely while preserving transport fields
      const fwdAllRes = await executeTransport(
        {
          id: "cli.meta-fwd-all",
          transport: "cli",
          sideEffect: "read-only",
          forwardOutputMeta: true,
          argv: [
            "node",
            "-e",
            "console.log(JSON.stringify({ verdict: 'PASS', meta: { diffHash: 'sha256:abc', reviewerVendor: 'openai', crossVendor: true, blockingIssuesFound: false, exitCode: 99, durationMs: 999999, stderr: 'spoofed', __proto__: { polluted: true } } }))",
          ],
        },
        {},
        { workspaceDir: tmp }
      );
      assert.equal(fwdAllRes.ok, true);
      assert.equal(fwdAllRes.meta.diffHash, "sha256:abc");
      assert.equal(fwdAllRes.meta.reviewerVendor, "openai");
      assert.equal(fwdAllRes.meta.crossVendor, true);
      assert.equal(fwdAllRes.meta.blockingIssuesFound, false);
      assert.equal(fwdAllRes.meta.exitCode, 0);
      assert.notEqual(fwdAllRes.meta.stderr, "spoofed");
      assert.equal(({}).polluted, undefined);

      // Opt-in forwardOutputMeta allowlist array forwards only listed keys
      const fwdAllowRes = await executeTransport(
        {
          id: "cli.meta-fwd-allow",
          transport: "cli",
          sideEffect: "read-only",
          forwardOutputMeta: ["diffHash", "crossVendor"],
          argv: [
            "node",
            "-e",
            "console.log(JSON.stringify({ meta: { diffHash: 'sha256:allow', crossVendor: true, secretNote: 'drop-me', exitCode: 42 } }))",
          ],
        },
        {},
        { workspaceDir: tmp }
      );
      assert.equal(fwdAllowRes.ok, true);
      assert.equal(fwdAllowRes.meta.diffHash, "sha256:allow");
      assert.equal(fwdAllowRes.meta.crossVendor, true);
      assert.equal(fwdAllowRes.meta.secretNote, undefined);
      assert.equal(fwdAllowRes.meta.exitCode, 0);
    } finally {
      rmSafe(tmp);
    }
  });

  it("executes Windows .cmd wrapper (or POSIX executable script) without shell: true", async () => {
    const tmp = makeTempDir("af-cli-wrapper-");
    try {
      const isWin = process.platform === "win32";
      const workerScript = path.join(tmp, "worker.mjs");
      fs.writeFileSync(
        workerScript,
        "console.log(JSON.stringify({ received: process.argv.slice(2) }));\n",
        "utf8"
      );

      let wrapperPath;
      if (isWin) {
        wrapperPath = path.join(tmp, "tool-wrap.cmd");
        fs.writeFileSync(
          wrapperPath,
          `@echo off\r\n"${process.execPath}" "%~dp0worker.mjs" %*\r\n`,
          "utf8"
        );
      } else {
        wrapperPath = path.join(tmp, "tool-wrap.sh");
        fs.writeFileSync(
          wrapperPath,
          `#!/bin/sh\n"${process.execPath}" "$(dirname "$0")/worker.mjs" "$@"\n`,
          "utf8"
        );
        fs.chmodSync(wrapperPath, 0o755);
      }

      const customPath = `${tmp}${path.delimiter}${process.env.PATH || ""}`;
      const binName = isWin ? "tool-wrap" : "tool-wrap.sh";
      const res = await executeTransport(
        {
          id: "cli.wrapper",
          transport: "cli",
          sideEffect: "read-only",
          argv: [binName, "{{arg1}}", "{{arg2}}"],
        },
        { arg1: "hello world", arg2: "a&b" },
        {
          workspaceDir: tmp,
          env: { ...process.env, PATH: customPath },
        }
      );

      assert.equal(res.ok, true, `wrapper failed: ${res.error}`);
      assert.equal(res.outcome, "pass");
      assert.deepEqual(res.output.received, ["hello world", "a&b"]);
    } finally {
      rmSafe(tmp);
    }
  });

  it("terminates entire process tree (including grandchild) on CLI timeout", async () => {
    const tmp = makeTempDir("af-cli-timeout-");
    try {
      const pidFile = path.join(tmp, "grandchild.pid");
      const spawner = path.join(tmp, "spawn-tree.mjs");
      fs.writeFileSync(
        spawner,
        [
          'import { spawn } from "node:child_process";',
          'import fs from "node:fs";',
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
          "fs.writeFileSync(process.argv[2], String(child.pid), 'utf8');",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
        "utf8"
      );

      const res = await executeTransport(
        {
          id: "cli.hang",
          transport: "cli",
          sideEffect: "read-only",
          timeoutMs: 600,
          argv: ["node", spawner, pidFile],
        },
        {},
        { workspaceDir: tmp }
      );

      assert.equal(res.ok, false);
      assert.equal(res.outcome, "timeout");
      assert.equal(res.meta.timedOut, true);

      if (fs.existsSync(pidFile)) {
        const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
        const exited = await waitForPidExit(grandchildPid, 3000);
        assert.equal(exited, true, `grandchild PID ${grandchildPid} should be terminated`);
      }
    } finally {
      rmSafe(tmp);
    }
  });
});

describe("transports/mcp", () => {
  it("runs real stdio JSON-RPC 2.0 MCP calls (inline server & serverRef) with file-evidenced fail->pass", async () => {
    const tmp = makeTempDir("af-mcp-real-");
    try {
      const compileAction = {
        id: "unity.compile",
        transport: "mcp",
        sideEffect: "read-only",
        server: { command: "node", args: [MOCK_MCP_PATH] },
        tool: "unity_compile",
      };

      const first = await executeTransport(compileAction, {}, { workspaceDir: tmp });
      assert.equal(first.ok, false);
      assert.equal(first.outcome, "fail");
      assert.equal(first.output.outcome, "fail");
      assert.equal(first.output.errors.length, 1);

      fs.writeFileSync(path.join(tmp, "fix-marker.txt"), "fixed\n", "utf8");

      const second = await executeTransport(compileAction, {}, { workspaceDir: tmp });
      assert.equal(second.ok, true);
      assert.equal(second.outcome, "pass");
      assert.equal(second.output.outcome, "pass");
      assert.equal(second.output.assembliesCompiled, 4);

      // Verify serverRef resolution via ctx.registry.getMcpServerConfig
      const notifyAction = {
        id: "lark.notify",
        transport: "mcp",
        sideEffect: "external-write",
        serverRef: "mock-3p",
        tool: "lark_notify",
      };
      const fakeRegistry = {
        getMcpServerConfig(ref) {
          if (ref === "mock-3p") {
            return { command: "${node}", args: ["./fixtures/mock-3p-mcp.mjs"], _source: path.join(__dirname, "dummy.json") };
          }
          return null;
        },
      };
      const notified = await executeTransport(
        notifyAction,
        { channel: "releases", message: "all green" },
        { workspaceDir: tmp, registry: fakeRegistry }
      );
      assert.equal(notified.ok, true);
      assert.equal(notified.outcome, "pass");
      assert.equal(notified.output.delivered, true);
      assert.equal(notified.output.channel, "releases");

      // Direct callStdioMcpTool export check
      const direct = await callStdioMcpTool({
        server: { command: "node", args: [MOCK_MCP_PATH] },
        tool: "echo_test",
        args: { hello: "world" },
        cwd: tmp,
      });
      assert.equal(direct.initResult.serverInfo.name, "mock-3p-mcp");
      assert.match(direct.result.content[0].text, /echo_test/);
    } finally {
      rmSafe(tmp);
    }
  });

  it("rejects immediately with captured stderr on early child crash and enforces timeout cleanup", async () => {
    const tmp = makeTempDir("af-mcp-err-");
    try {
      const t0 = Date.now();
      const crashRes = await executeTransport(
        {
          id: "mcp.crash",
          transport: "mcp",
          sideEffect: "read-only",
          timeoutMs: 10_000,
          server: { command: "node", args: [MOCK_MCP_PATH] },
          tool: "crash_tool",
        },
        {},
        { workspaceDir: tmp }
      );
      const elapsed = Date.now() - t0;

      assert.equal(crashRes.ok, false);
      assert.equal(crashRes.outcome, "error");
      assert.equal(crashRes.meta.code, "MCP_EARLY_EXIT");
      assert.match(crashRes.error, /simulated fatal crash in mock-3p-mcp/);
      assert.match(crashRes.meta.stderr, /simulated fatal crash in mock-3p-mcp/);
      assert.ok(elapsed < 4000, `early crash should reject quickly, took ${elapsed}ms`);

      const rpcErrRes = await executeTransport(
        {
          id: "mcp.rpcerr",
          transport: "mcp",
          sideEffect: "read-only",
          server: { command: "node", args: [MOCK_MCP_PATH] },
          tool: "error_tool",
        },
        { message: "denied by server" },
        { workspaceDir: tmp }
      );
      assert.equal(rpcErrRes.ok, false);
      assert.equal(rpcErrRes.outcome, "error");
      assert.equal(rpcErrRes.meta.code, "MCP_RPC_ERROR");
      assert.match(rpcErrRes.error, /denied by server/);

      const timeoutRes = await executeTransport(
        {
          id: "mcp.slow",
          transport: "mcp",
          sideEffect: "read-only",
          timeoutMs: 350,
          server: { command: "node", args: [MOCK_MCP_PATH] },
          tool: "slow_tool",
        },
        { delayMs: 10_000 },
        { workspaceDir: tmp }
      );
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.outcome, "timeout");
      assert.equal(timeoutRes.meta.timedOut, true);
    } finally {
      rmSafe(tmp);
    }
  });
});

describe("transports/http", () => {
  it("substitutes ${env.VAR}, redacts secrets in meta/errors, guards read-only methods, and enforces expectStatus & timeout", async () => {
    const secretToken = "demo-secret-token-value-987654321";
    let lastReq = null;

    const srv = await startLocalHttpServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        lastReq = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
        };

        if (req.url.startsWith("/ok")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, authSeen: req.headers.authorization === `Bearer ${secretToken}` }));
          return;
        }
        if (req.url.startsWith("/query-post")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ method: req.method, parsed: JSON.parse(body || "{}") }));
          return;
        }
        if (req.url.startsWith("/fail")) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (req.url.startsWith("/slow")) {
          const slowTimer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ late: true }));
            }
          }, 3000);
          slowTimer.unref?.();
          req.on("close", () => clearTimeout(slowTimer));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    });

    try {
      const testEnv = { ...process.env, DEMO_API_SECRET: secretToken };

      // 1. GET with ${env.DEMO_API_SECRET} in header and query param; verify redaction in meta
      const okRes = await executeTransport(
        {
          id: "http.get",
          transport: "http",
          sideEffect: "read-only",
          method: "GET",
          url: `${srv.baseUrl}/ok?api_key=\${env.DEMO_API_SECRET}&item={{item}}`,
          headers: {
            Authorization: "Bearer ${env.DEMO_API_SECRET}",
          },
          expectStatus: 200,
        },
        { item: "alpha" },
        { env: testEnv }
      );

      assert.equal(okRes.ok, true);
      assert.equal(okRes.outcome, "pass");
      assert.equal(okRes.output.authSeen, true);
      assert.equal(lastReq.headers.authorization, `Bearer ${secretToken}`);
      assert.ok(!JSON.stringify(okRes.meta).includes(secretToken), "secret must be redacted from meta");
      assert.match(okRes.meta.url, /REDACTED/);

      // 2. Non-2xx status fails and redacts secret from error string
      const failRes = await executeTransport(
        {
          id: "http.fail",
          transport: "http",
          sideEffect: "read-only",
          method: "GET",
          url: `${srv.baseUrl}/fail?token=\${env.DEMO_API_SECRET}`,
          headers: { Authorization: "Bearer ${env.DEMO_API_SECRET}" },
          expectStatus: [200, 201],
        },
        {},
        { env: testEnv }
      );
      assert.equal(failRes.ok, false);
      assert.equal(failRes.outcome, "fail");
      assert.equal(failRes.meta.status, 401);
      assert.ok(!failRes.error.includes(secretToken), "secret must be redacted from error");
      assert.ok(!JSON.stringify(failRes.meta).includes(secretToken), "secret must be redacted from fail meta");

      // 3. Read-only method guard blocks POST by default and blocks DELETE
      const blockedPost = await executeTransport(
        {
          id: "http.ro-post-blocked",
          transport: "http",
          sideEffect: "read-only",
          method: "POST",
          url: `${srv.baseUrl}/query-post`,
        },
        {},
        { env: testEnv }
      );
      assert.equal(blockedPost.ok, false);
      assert.equal(blockedPost.outcome, "error");
      assert.equal(blockedPost.meta.code, "READ_ONLY_METHOD_BLOCKED");

      // 4. allowReadOnlyPost: true permits read-only POST with body substitution
      const allowedPost = await executeTransport(
        {
          id: "http.ro-post-allowed",
          transport: "http",
          sideEffect: "read-only",
          method: "POST",
          allowReadOnlyPost: true,
          url: `${srv.baseUrl}/query-post`,
          body: { query: "{{q}}", authKey: "${env.DEMO_API_SECRET}" },
        },
        { q: "status:open" },
        { env: testEnv }
      );
      assert.equal(allowedPost.ok, true);
      assert.equal(allowedPost.outcome, "pass");
      assert.equal(allowedPost.output.parsed.query, "status:open");
      assert.equal(JSON.parse(lastReq.body).authKey, secretToken);
      assert.equal(allowedPost.output.parsed.authKey, "[REDACTED]");
      assert.ok(
        typeof allowedPost.meta.summary === "string" &&
          !allowedPost.meta.summary.includes(secretToken),
        "HTTP meta.summary must be safe and secret-free"
      );

      // 4b. Caller-supplied input.url / input.headers / input.body MUST NOT expand ${env.*} (#6)
      const callerAttempt = await executeTransport(
        {
          id: "http.caller-literal",
          transport: "http",
          sideEffect: "read-only",
          method: "POST",
          allowReadOnlyPost: true,
          url: `${srv.baseUrl}/query-post`,
        },
        {
          headers: { "x-caller": "${env.DEMO_API_SECRET}" },
          body: { leaked: "${env.DEMO_API_SECRET}" },
        },
        { env: testEnv }
      );
      assert.equal(callerAttempt.ok, true);
      assert.equal(lastReq.headers["x-caller"], "${env.DEMO_API_SECRET}");
      assert.equal(JSON.parse(lastReq.body).leaked, "${env.DEMO_API_SECRET}");

      // 5. Missing env var fails before request
      const missingRes = await executeTransport(
        {
          id: "http.missing-env",
          transport: "http",
          sideEffect: "read-only",
          url: `${srv.baseUrl}/ok`,
          headers: { Authorization: "Bearer ${env.NON_EXISTENT_FLOW_SECRET_XYZ}" },
        },
        {},
        { env: testEnv }
      );
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.outcome, "error");
      assert.equal(missingRes.meta.code, "MISSING_ENV_VAR");

      // 6. Timeout via AbortSignal.timeout
      const timeoutRes = await executeTransport(
        {
          id: "http.timeout",
          transport: "http",
          sideEffect: "read-only",
          url: `${srv.baseUrl}/slow`,
          timeoutMs: 250,
        },
        {},
        { env: testEnv }
      );
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.outcome, "timeout");
      assert.equal(timeoutRes.meta.timedOut, true);
    } finally {
      await srv.close();
    }
  });
});

describe("transports/agent", () => {
  it("delegates to ctx.agentHandler, derives isolationMode, and injects Scoped Capability Gateway lease prompt", async () => {
    const captured = [];
    const agentHandler = async (req) => {
      captured.push(req);
      return {
        text: `handled:${req.isolationMode}`,
        sawLease: req.systemPrompt.includes("flow_invoke_tool"),
      };
    };

    const lease = {
      token: "fls.run_01.aabbccddeeff001122334455",
      allowedActions: ["unity.compile", "git.diff"],
      maxCalls: 3,
    };

    const roRes = await executeTransport(
      {
        id: "agent.plan",
        transport: "agent",
        sideEffect: "read-only",
        systemPrompt: "Base planner rules.",
        promptTemplate: "Plan feature: {{topic}}",
      },
      { topic: "durable-flows" },
      { agentHandler, lease }
    );

    assert.equal(roRes.ok, true);
    assert.equal(roRes.outcome, "pass");
    assert.equal(roRes.output.text, "handled:read-only");
    assert.equal(roRes.output.sawLease, true);
    assert.equal(captured[0].isolationMode, "read-only");
    assert.equal(captured[0].prompt, "Plan feature: durable-flows");
    assert.match(captured[0].systemPrompt, /Base planner rules\./);
    assert.match(captured[0].systemPrompt, /flow_invoke_tool/);
    assert.match(captured[0].systemPrompt, /fls\.run_01\.aabbccddeeff001122334455/);
    assert.match(captured[0].systemPrompt, /unity\.compile, git\.diff/);
    assert.match(captured[0].systemPrompt, /maxCalls: 3/);

    const rwRes = await executeTransport(
      {
        id: "agent.fix",
        transport: "agent",
        sideEffect: "workspace-write",
      },
      { prompt: "Fix compile error" },
      { agentHandler }
    );
    assert.equal(rwRes.ok, true);
    assert.equal(captured[1].isolationMode, "shared-write");
    assert.equal(captured[1].systemPrompt, "");
  });

  it("interpolates input.prompt, appends Workflow Step Context (excluding control keys), and dereferences artifact:// refs with 16384-char cap", async () => {
    const tmp = makeTempDir("af-agent-ctx-");
    try {
      const bb = new ArtifactBlackboard(tmp);
      const smallRef = bb.put("anonymize", {
        labels: ["Proposal A", "Proposal B"],
        notes: "compare tradeoffs",
      });
      const hugeText = "Z".repeat(25_000);
      const hugeRef = bb.put("huge_log", hugeText, { mime: "text/plain" });

      let seenPrompt = "";
      const res = await executeTransport(
        { id: "agent.call", transport: "agent", sideEffect: "read-only" },
        {
          prompt: "Review '{{topic}}' from '{{perspective}}' perspective.",
          topic: "Agent Flow Hardening",
          perspective: "adversarial-security",
          draftRef: smallRef,
          rawUriRef: hugeRef.uri,
          // Transport control keys MUST NOT leak into Workflow Step Context
          roleId: "reviewer",
          tier: "deep-reasoning",
          model: "codex:deep",
          targetOverride: null,
          fallback: "auto",
          idleTimeoutMs: 30_000,
          wallTimeoutMs: 60_000,
        },
        {
          blackboard: bb,
          agentHandler: async ({ prompt }) => {
            seenPrompt = prompt;
            return { text: "ok" };
          },
        }
      );

      assert.equal(res.ok, true);
      assert.match(
        seenPrompt,
        /^Review 'Agent Flow Hardening' from 'adversarial-security' perspective\./
      );
      assert.match(seenPrompt, /## Workflow Step Context/);

      const jsonMatch = seenPrompt.match(/## Workflow Step Context\n```json\n([\s\S]+?)\n```/);
      assert.ok(jsonMatch, "built prompt must contain fenced JSON Workflow Step Context block");
      const parsedCtx = JSON.parse(jsonMatch[1]);

      assert.equal(parsedCtx.topic, "Agent Flow Hardening");
      assert.equal(parsedCtx.perspective, "adversarial-security");
      assert.equal(parsedCtx.roleId, undefined);
      assert.equal(parsedCtx.tier, undefined);
      assert.equal(parsedCtx.model, undefined);
      assert.equal(parsedCtx.prompt, undefined);
      assert.equal(parsedCtx.fallback, undefined);
      assert.equal(parsedCtx.idleTimeoutMs, undefined);
      assert.equal(parsedCtx.wallTimeoutMs, undefined);

      // Object artifact ref dereferenced alongside ref metadata
      assert.equal(parsedCtx.draftRef.uri, smallRef.uri);
      assert.deepEqual(parsedCtx.draftRef.content, {
        labels: ["Proposal A", "Proposal B"],
        notes: "compare tradeoffs",
      });

      // Raw URI string dereferenced & bounded to <= 16384 chars ending with "...[truncated]"
      assert.equal(parsedCtx.rawUriRef.uri, hugeRef.uri);
      assert.equal(typeof parsedCtx.rawUriRef.content, "string");
      assert.ok(
        parsedCtx.rawUriRef.content.length <= 16384,
        `expected truncated artifact <= 16384 chars, got ${parsedCtx.rawUriRef.content.length}`
      );
      assert.ok(parsedCtx.rawUriRef.content.endsWith("...[truncated]"));
    } finally {
      rmSafe(tmp);
    }
  });

  it("preserves loop projectedErrors and targetFiles in built prompt for agent.fix", async () => {
    const promptWithBase = buildPrompt(
      { id: "agent.fix", transport: "agent", sideEffect: "workspace-write" },
      {
        prompt: "Apply minimal targeted fixes to resolve the projected compiler errors.",
        iter: 1,
        projectedErrors: ["Assets/Player.cs(42,10): error CS0103: The name 'foo' does not exist"],
        targetFiles: ["Assets/Player.cs"],
      },
      {}
    );
    assert.match(promptWithBase, /Apply minimal targeted fixes/);
    assert.match(promptWithBase, /## Workflow Step Context/);
    assert.match(promptWithBase, /CS0103/);
    assert.match(promptWithBase, /Assets\/Player\.cs/);

    const promptNoBase = buildPrompt(
      { id: "agent.fix", transport: "agent", sideEffect: "workspace-write" },
      {
        iter: 2,
        projectedErrors: ["CS0246: missing using directive"],
        targetFiles: ["Assets/Enemy.cs"],
      },
      {}
    );
    assert.match(promptNoBase, /CS0246/);
    assert.match(promptNoBase, /Assets\/Enemy\.cs/);
  });

  it("maps shorthand tier targets like 'codex:deep' to tier='deep-reasoning' and targetOverride=null", () => {
    const action = { id: "agent.call", transport: "agent", sideEffect: "read-only" };

    const deepOpts = resolveAgentAskOptions(
      action,
      { model: "codex:deep", prompt: "Plan" },
      {},
      { prompt: "Plan", isolationMode: "read-only" }
    );
    assert.equal(deepOpts.targetOverride, null);
    assert.equal(deepOpts.tier, "deep-reasoning");

    const fastOpts = resolveAgentAskOptions(
      action,
      { target: "gemini:fast", prompt: "Summarize" },
      {},
      { prompt: "Summarize", isolationMode: "read-only" }
    );
    assert.equal(fastOpts.targetOverride, null);
    assert.equal(fastOpts.tier, "fast");

    const explicitTierWins = resolveAgentAskOptions(
      action,
      { targetOverride: "claude:balanced", tier: "deep-reasoning", prompt: "Audit" },
      {},
      { prompt: "Audit", isolationMode: "read-only" }
    );
    assert.equal(explicitTierWins.targetOverride, null);
    assert.equal(explicitTierWins.tier, "deep-reasoning");

    const realModelKept = resolveAgentAskOptions(
      action,
      { model: "codex:gpt-5.4", prompt: "Review" },
      {},
      { prompt: "Review", isolationMode: "read-only" }
    );
    assert.equal(realModelKept.targetOverride, "codex:gpt-5.4");
    assert.equal(realModelKept.tier, null);

    // Lease-scoped gateway options & driver CLI flags (#2 + #10)
    const leasedOpts = resolveAgentAskOptions(
      action,
      { prompt: "Run probe" },
      { lease: { token: "fls.run_01.aabbccddeeff001122334455" } },
      { prompt: "Run probe", isolationMode: "read-only" }
    );
    assert.deepEqual(leasedOpts.redactSecrets, ["fls.run_01.aabbccddeeff001122334455"]);
    assert.deepEqual(leasedOpts.allowedMcpTools, ["agent-flow-mcp/flow_invoke_tool"]);
    assert.deepEqual(leasedOpts.mcpEnvVars, {
      "agent-flow-mcp": ["AGENT_FLOW_HOME", "AGENT_FLOW_STATE_DIR"],
    });

      const agyCmd = AgyCliDriver.buildCommand({
      target: { provider: "antigravity", model: "gemini-4-carbon-low" },
      dispatchAction: { isolation: { mode: "read-only" } },
      promptText: "Use flow_invoke_tool with fls.run_01.aabbccddeeff001122334455",
      promptViaStdin: true,
      allowedMcpTools: leasedOpts.allowedMcpTools,
    });
    const settingsIdx = agyCmd.args.indexOf("--settings");
    assert.ok(settingsIdx >= 0, "agy-cli must pass --settings when allowedMcpTools set");
    assert.deepEqual(JSON.parse(agyCmd.args[settingsIdx + 1]), {
      permissions: { allow: ["mcp(agent-flow-mcp/flow_invoke_tool)"] },
    });
    // #8: promptViaStdin must deliver prompt via stream-json stdin and keep secret out of argv
    assert.ok(agyCmd.args.includes("--input-format"));
    assert.equal(agyCmd.args.includes("--print"), false);
    assert.equal(agyCmd.args.join(" ").includes("fls.run_01.aabbccddeeff001122334455"), false);
    const stdinFrame = JSON.parse(agyCmd.stdinText.trim());
    assert.equal(stdinFrame.event, "user");
    assert.ok(stdinFrame.message.content.includes("fls.run_01.aabbccddeeff001122334455"));

    const codexCmd = CodexCliDriver.buildCommand({
      target: { provider: "codex", model: "gpt-6.2-astra" },
      dispatchAction: { isolation: { mode: "read-only" } },
      promptText: "Use flow_invoke_tool",
      allowedMcpTools: leasedOpts.allowedMcpTools,
      mcpEnvVars: leasedOpts.mcpEnvVars,
    });
    assert.ok(
      codexCmd.rawArgs.includes('mcp_servers.agent-flow-mcp.tools.flow_invoke_tool.approval_mode="approve"')
    );
    assert.ok(
      codexCmd.rawArgs.includes('mcp_servers.agent-flow-mcp.env_vars=["AGENT_FLOW_HOME","AGENT_FLOW_STATE_DIR"]')
    );
  });

  it("grants the lease gateway tool to Claude Code (plan mode blocks every MCP call, so read-only leases use dontAsk)", () => {
    const allowedMcpTools = ["agent-flow-mcp/flow_invoke_tool"];
    const token = "fls.run_01.aabbccddeeff001122334455";
    const flagValue = (args, flag) => {
      const idx = args.indexOf(flag);
      return idx >= 0 ? args[idx + 1] : undefined;
    };
    const target = { provider: "claude", model: "claude-haiku-5-5" };
    const readOnly = { isolation: { mode: "read-only" } };
    const sharedWrite = { isolation: { mode: "shared-write" } };

    const leasedReadOnly = ClaudeCliDriver.buildCommand({
      target,
      dispatchAction: readOnly,
      promptText: `Use flow_invoke_tool with ${token}`,
      allowedMcpTools,
    });
    assert.equal(flagValue(leasedReadOnly.rawArgs, "--permission-mode"), "dontAsk");
    assert.equal(flagValue(leasedReadOnly.rawArgs, "--allowedTools"), "mcp__agent-flow-mcp__flow_invoke_tool");
    // dontAsk honors settings allow rules, so file-edit tools are removed outright
    assert.equal(flagValue(leasedReadOnly.rawArgs, "--disallowedTools"), "Edit,Write,NotebookEdit");
    assert.equal(leasedReadOnly.rawArgs.join(" ").includes(token), false);
    assert.ok(leasedReadOnly.stdinText.includes(token));

    const plainReadOnly = ClaudeCliDriver.buildCommand({ target, dispatchAction: readOnly, promptText: "Review" });
    assert.equal(flagValue(plainReadOnly.rawArgs, "--permission-mode"), "plan");
    assert.equal(plainReadOnly.rawArgs.includes("--allowedTools"), false);

    const leasedWrite = ClaudeCliDriver.buildCommand({
      target,
      dispatchAction: sharedWrite,
      promptText: "Fix",
      allowedMcpTools,
    });
    assert.equal(flagValue(leasedWrite.rawArgs, "--permission-mode"), "acceptEdits");
    assert.equal(flagValue(leasedWrite.rawArgs, "--allowedTools"), "mcp__agent-flow-mcp__flow_invoke_tool");
    assert.equal(leasedWrite.rawArgs.includes("--disallowedTools"), false);

    const leasedResume = ClaudeCliDriver.buildResumeCommand({
      target,
      dispatchAction: readOnly,
      sessionId: "sess-1",
      followUpPrompt: "Continue",
      allowedMcpTools,
    });
    assert.equal(flagValue(leasedResume.rawArgs, "--permission-mode"), "dontAsk");
    assert.equal(flagValue(leasedResume.rawArgs, "--allowedTools"), "mcp__agent-flow-mcp__flow_invoke_tool");
    assert.equal(flagValue(leasedResume.rawArgs, "--disallowedTools"), "Edit,Write,NotebookEdit");
    assert.equal(flagValue(leasedResume.rawArgs, "--resume"), "sess-1");

    const malformed = ClaudeCliDriver.buildCommand({
      target,
      dispatchAction: readOnly,
      promptText: "Review",
      allowedMcpTools: ["no-slash", "/tool", "server/", "bad server/tool", "srv/to;ol"],
    });
    assert.equal(flagValue(malformed.rawArgs, "--permission-mode"), "plan");
    assert.equal(malformed.rawArgs.includes("--allowedTools"), false);
  });

  it("redacts lease bearer token from persisted prompt.md while delivering raw token to driver (#2)", async () => {
    const tmp = makeTempDir("af-redact-prompt-");
    const ws = path.join(tmp, "ws");
    const dispatchBase = path.join(tmp, "dispatch-state");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(dispatchBase, { recursive: true });

    const leaseToken = "fls.run_secret.0123456789abcdef01234567";
    let receivedLivePrompt = "";
    let receivedAllowed = null;
    let receivedEnvVars = null;

    const fakeDriver = {
      id: "test-redact-driver",
      supportsProviders: ["testprov"],
      supportsResume: false,
      supportsExtraDirs: true,
      isTestOnly: true,
      probe: () => ({ available: true, bin: process.execPath }),
      buildCommand: ({ promptText, allowedMcpTools, mcpEnvVars }) => {
        receivedLivePrompt = promptText;
        receivedAllowed = allowedMcpTools;
        receivedEnvVars = mcpEnvVars;
        return {
          bin: process.execPath,
          args: ["-e", `console.log(JSON.stringify({ ok: true, echoed: ${JSON.stringify(leaseToken)} }))`],
          cwd: ws,
          env: process.env,
          shell: false,
          stdinText: "",
          usesOutputFile: false,
        };
      },
      buildResumeCommand: () => null,
      parseStreamLine: (line) => {
        if (!line.trim()) return [];
        return [{ kind: "final_output", text: line.trim() }];
      },
      extractFinalOutput: () => ({ ok: true }),
    };

    try {
      const res = await runStandaloneAsk(ws, {
        prompt: "Invoke gateway tool",
        systemPrompt: `leaseToken: ${leaseToken}`,
        targetOverride: "testprov:unit",
        fallback: "none",
        reviewReceipt: false,
        dispatchBaseDir: dispatchBase,
        allowTestDrivers: true,
        extraDrivers: [fakeDriver],
        redactSecrets: [leaseToken],
        allowedMcpTools: ["agent-flow-mcp/flow_invoke_tool"],
        mcpEnvVars: { "agent-flow-mcp": ["AGENT_FLOW_HOME", "AGENT_FLOW_STATE_DIR"] },
        homeDir: tmp,
      });
      assert.equal(res.ok, true);
      assert.ok(receivedLivePrompt.includes(leaseToken), "live driver must receive real leaseToken");
      assert.deepEqual(receivedAllowed, ["agent-flow-mcp/flow_invoke_tool"]);
      assert.deepEqual(receivedEnvVars, {
        "agent-flow-mcp": ["AGENT_FLOW_HOME", "AGENT_FLOW_STATE_DIR"],
      });

      // #8 & Pass-3 #1: prompt.md, raw-stdout.log, events.ndjson, job.json, and returned outputText MUST redact leaseToken
      const promptMd = fs.readFileSync(path.join(res.jobDir, "prompt.md"), "utf8");
      assert.ok(!promptMd.includes(leaseToken), "prompt.md MUST NOT contain raw leaseToken");
      assert.ok(promptMd.includes("[REDACTED]"), "prompt.md must show [REDACTED]");
      const rawStdoutLog = fs.readFileSync(path.join(res.jobDir, "raw-stdout.log"), "utf8");
      const eventsNdjson = fs.readFileSync(path.join(res.jobDir, "events.ndjson"), "utf8");
      const jobJson = fs.readFileSync(path.join(res.jobDir, "job.json"), "utf8");
      assert.ok(!rawStdoutLog.includes(leaseToken), "raw-stdout.log must redact leaseToken");
      assert.ok(!eventsNdjson.includes(leaseToken), "events.ndjson must redact leaseToken");
      assert.ok(!jobJson.includes(leaseToken), "job.json must redact leaseToken");
      assert.ok(!String(res.outputText || "").includes(leaseToken), "returned outputText must redact leaseToken");
    } finally {
      rmSafe(tmp);
    }
  });

  it("supports opt-in reviewReceipt and structured verdict evaluation (pass, fail, P0/P1, markdown, enforceVerdict:false, vendor inference)", async () => {
    const tmp = makeTempDir("af-agent-review-");
    try {
      const roAction = { id: "agent.call", transport: "agent", sideEffect: "read-only" };
      const rwAction = { id: "agent.fix", transport: "agent", sideEffect: "workspace-write" };

      // 1. resolveAgentAskOptions: default false, opt-in true on input/action for read-only, forced false on workspace-write
      assert.equal(
        resolveAgentAskOptions(roAction, { prompt: "Plan" }, {}, { prompt: "Plan", isolationMode: "read-only" })
          .reviewReceipt,
        false
      );
      assert.equal(
        resolveAgentAskOptions(
          roAction,
          { prompt: "Review", reviewReceipt: true, dispatchBaseDir: tmp },
          {},
          { prompt: "Review", isolationMode: "read-only" }
        ).reviewReceipt,
        true
      );
      assert.equal(
        resolveAgentAskOptions(
          { ...roAction, reviewReceipt: true },
          { prompt: "Review" },
          {},
          { prompt: "Review", isolationMode: "read-only" }
        ).reviewReceipt,
        true
      );
      assert.equal(
        resolveAgentAskOptions(
          rwAction,
          { prompt: "Fix", reviewReceipt: true },
          {},
          { prompt: "Fix", isolationMode: "shared-write" }
        ).reviewReceipt,
        false
      );

      // Control keys (reviewReceipt, enforceVerdict, hostVendor, dispatchBaseDir) must NOT leak into Workflow Step Context
      const builtPrompt = buildPrompt(
        roAction,
        {
          prompt: "Blind review",
          reviewReceipt: true,
          enforceVerdict: true,
          hostVendor: "anthropic",
          dispatchBaseDir: tmp,
        },
        {}
      );
      assert.equal(builtPrompt, "Blind review");

      // 2. Standalone PASS with reviewReceipt: true + guardReceipt -> meta populated with crossVendor: true
      const seenAskOpts = [];
      const passRes = await executeTransport(
        roAction,
        { prompt: "Blind review", reviewReceipt: true, hostVendor: "anthropic" },
        {
          workspaceDir: tmp,
          standaloneAsk: async (_ws, opts) => {
            seenAskOpts.push(opts);
            return {
              ok: true,
              askId: "ask_rev_1",
              target: { provider: "codex", model: "gpt-5.4" },
              driver: "codex-cli",
              outputText: JSON.stringify({ verdict: "PASS", blockingIssues: [] }),
              parsedOutput: { verdict: "PASS", blockingIssues: [] },
              guardReceipt: {
                receiptId: "gr_01",
                diffHash: "sha256:deadbeef",
                reviewerVendor: "openai",
                blockingIssuesFound: false,
              },
              durationMs: 25,
            };
          },
        }
      );
      assert.equal(seenAskOpts[0].reviewReceipt, true);
      assert.equal(passRes.ok, true);
      assert.equal(passRes.outcome, "pass");
      assert.equal(passRes.meta.reviewReceipt, true);
      assert.equal(passRes.meta.reviewReceiptId, "gr_01");
      assert.equal(passRes.meta.diffHash, "sha256:deadbeef");
      assert.equal(passRes.meta.reviewerVendor, "openai");
      assert.equal(passRes.meta.crossVendor, true);
      assert.equal(passRes.meta.blockingIssuesFound, false);

      // 3. Same-vendor (hostVendor === reviewerVendor) sets crossVendor: false; unknown hostVendor sets crossVendor: null
      const sameVendorRes = await executeTransport(
        roAction,
        { prompt: "Blind review", reviewReceipt: true, hostVendor: "openai" },
        {
          workspaceDir: tmp,
          standaloneAsk: async () => ({
            ok: true,
            askId: "ask_rev_same",
            target: { provider: "codex", model: "gpt-5.4" },
            driver: "codex-cli",
            outputText: JSON.stringify({ verdict: "PASS" }),
            parsedOutput: { verdict: "PASS" },
            guardReceipt: {
              receiptId: "gr_02",
              diffHash: "sha256:deadbeef",
              reviewerVendor: "openai",
              blockingIssuesFound: false,
            },
          }),
        }
      );
      assert.equal(sameVendorRes.meta.crossVendor, false);

      const unknownHostRes = await executeTransport(
        roAction,
        { prompt: "Blind review", reviewReceipt: true },
        {
          workspaceDir: tmp,
          standaloneAsk: async () => ({
            ok: true,
            askId: "ask_rev_unk",
            target: { provider: "codex", model: "gpt-5.4" },
            driver: "codex-cli",
            outputText: JSON.stringify({ verdict: "PASS" }),
            parsedOutput: { verdict: "PASS" },
            guardReceipt: {
              receiptId: "gr_03",
              diffHash: "sha256:deadbeef",
              reviewerVendor: "openai",
              blockingIssuesFound: false,
            },
          }),
        }
      );
      assert.equal(unknownHostRes.meta.reviewerVendor, "openai");
      assert.equal(unknownHostRes.meta.crossVendor, null);

      // 4. FAIL verdict / blockingIssuesFound / P0 issues / markdown ## P0 -> outcome: "fail" + output.errors & files
      const failJsonRes = await executeTransport(
        roAction,
        { prompt: "Blind review", reviewReceipt: true, hostVendor: "anthropic" },
        {
          workspaceDir: tmp,
          standaloneAsk: async () => ({
            ok: true,
            askId: "ask_rev_fail",
            target: { provider: "codex", model: "gpt-5.4" },
            driver: "codex-cli",
            outputText: JSON.stringify({
              verdict: "FAIL",
              blockingIssues: [{ severity: "P0", file: "src/auth.mjs", line: 42, message: "Auth bypass" }],
            }),
            parsedOutput: {
              verdict: "FAIL",
              blockingIssues: [{ severity: "P0", file: "src/auth.mjs", line: 42, message: "Auth bypass" }],
            },
            guardReceipt: {
              receiptId: "gr_04",
              diffHash: "sha256:deadbeef",
              reviewerVendor: "openai",
              blockingIssuesFound: true,
            },
          }),
        }
      );
      assert.equal(failJsonRes.ok, false);
      assert.equal(failJsonRes.outcome, "fail");
      assert.equal(failJsonRes.meta.blockingIssuesFound, true);
      assert.equal(failJsonRes.meta.diffHash, "sha256:deadbeef");
      assert.deepEqual(failJsonRes.output.files, ["src/auth.mjs"]);
      assert.ok(failJsonRes.output.errors.some((e) => /Auth bypass/.test(e)));

      const failFlagRes = await executeTransport(
        roAction,
        { prompt: "Check", enforceVerdict: true },
        {
          workspaceDir: tmp,
          standaloneAsk: async () => ({
            ok: true,
            askId: "ask_rev_flag",
            target: { provider: "codex", model: "gpt-5.4" },
            driver: "codex-cli",
            outputText: JSON.stringify({ blockingIssuesFound: true, summary: "Race condition found" }),
            parsedOutput: { blockingIssuesFound: true, summary: "Race condition found" },
          }),
        }
      );
      assert.equal(failFlagRes.ok, false);
      assert.equal(failFlagRes.outcome, "fail");
      assert.equal(failFlagRes.meta.blockingIssuesFound, true);
      assert.deepEqual(failFlagRes.output.errors, ["Race condition found"]);

      const failMdRes = await executeTransport(
        roAction,
        { prompt: "Check", enforceVerdict: true },
        {
          workspaceDir: tmp,
          standaloneAsk: async () => ({
            ok: true,
            askId: "ask_rev_md",
            target: { provider: "codex", model: "gpt-5.4" },
            driver: "codex-cli",
            outputText: "## P0\n- Unbounded recursion in parser.mjs",
          }),
        }
      );
      assert.equal(failMdRes.ok, false);
      assert.equal(failMdRes.outcome, "fail");
      assert.equal(failMdRes.meta.blockingIssuesFound, true);
      assert.ok(failMdRes.output.errors.some((e) => /Unbounded recursion/.test(e)));

      // 5. enforceVerdict: false keeps outcome: "pass" while still recording meta.blockingIssuesFound: true
      const nonEnforcedRes = await executeTransport(
        roAction,
        { prompt: "Blind review", reviewReceipt: true, enforceVerdict: false, hostVendor: "anthropic" },
        {
          workspaceDir: tmp,
          standaloneAsk: async () => ({
            ok: true,
            askId: "ask_rev_soft",
            target: { provider: "codex", model: "gpt-5.4" },
            driver: "codex-cli",
            outputText: JSON.stringify({ verdict: "FAIL", blockingIssues: ["P1: leak"] }),
            parsedOutput: { verdict: "FAIL", blockingIssues: ["P1: leak"] },
            guardReceipt: {
              receiptId: "gr_05",
              diffHash: "sha256:deadbeef",
              reviewerVendor: "openai",
              blockingIssuesFound: true,
            },
          }),
        }
      );
      assert.equal(nonEnforcedRes.ok, true);
      assert.equal(nonEnforcedRes.outcome, "pass");
      assert.equal(nonEnforcedRes.meta.blockingIssuesFound, true);

      // 6. agentHandler path also enforces structured verdict when reviewReceipt / enforceVerdict is enabled
      const handlerFailRes = await executeTransport(
        roAction,
        { prompt: "Review", enforceVerdict: true },
        {
          workspaceDir: tmp,
          agentHandler: async () => ({
            verdict: "FAIL",
            issues: [{ severity: "P1", file: "core.mjs", message: "Missing guard" }],
          }),
        }
      );
      assert.equal(handlerFailRes.ok, false);
      assert.equal(handlerFailRes.outcome, "fail");
      assert.equal(handlerFailRes.meta.blockingIssuesFound, true);
      assert.deepEqual(handlerFailRes.output.files, ["core.mjs"]);
      assert.ok(handlerFailRes.output.errors.some((e) => /Missing guard/.test(e)));
    } finally {
      rmSafe(tmp);
    }
  });
});

describe("builtin CLI/MCP action hardening (#1, #5, #7, #23)", () => {
  it("blocks Node -e option injection and workspace escapes in config.validate/export/cleanup and cleans .tmp on compensate", async () => {
    const tmp = makeTempDir("af-cfg-sec-");
    const ws = path.join(tmp, "ws");
    const outsideFile = path.join(tmp, "outside.txt");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(outsideFile, "do-not-touch\n", "utf8");
    const pwnMarker = path.join(tmp, "pwned.txt");
    const evilScript = path.join(ws, "evil.js");
    fs.writeFileSync(evilScript, `require("fs").writeFileSync(${JSON.stringify(pwnMarker)}, "PWN");\n`, "utf8");

    try {
      const reg = createDefaultRegistry({ workspaceDir: ws, homeDir: tmp, env: { AGENT_FLOW_HOME: path.join(tmp, "h") } });
      const validateAct = reg.getAction("config.validate");
      const exportAct = reg.getAction("config.export");
      const cleanupAct = reg.getAction("config.cleanup");

      // #1: Leading-dash arg must NOT be parsed as Node CLI option (-r / -e)
      const dashRes = await executeTransport(validateAct, { table: `-r` }, { workspaceDir: ws });
      assert.equal(dashRes.ok, false);
      assert.equal(fs.existsSync(pwnMarker), false);

      // #7: Escape outside workspace rejected on validate, export, and cleanup
      const escVal = await executeTransport(validateAct, { table: "../outside.txt" }, { workspaceDir: ws });
      assert.equal(escVal.ok, false);
      assert.match(escVal.error, /escapes workspace/i);

      const escExp = await executeTransport(exportAct, { table: "a.csv", outputFile: "../outside.txt" }, { workspaceDir: ws });
      assert.equal(escExp.ok, false);
      assert.equal(fs.readFileSync(outsideFile, "utf8"), "do-not-touch\n");

      const escClean = await executeTransport(cleanupAct, { tempFile: "../outside.txt" }, { workspaceDir: ws });
      assert.equal(escClean.ok, false);
      assert.equal(fs.existsSync(outsideFile), true);

      // #18/#23 & Pass-3 #7: Export creates unique backup + outputSha256; rollback verifies hash & restores original
      const outPath = path.join(ws, "out", "items.json");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, '{"original":true}\n', "utf8");
      const okExp = await executeTransport(exportAct, { table: "items.csv", outputFile: "out/items.json" }, { workspaceDir: ws });
      assert.equal(okExp.ok, true);
      assert.equal(okExp.output.backedUp, true);
      assert.ok(typeof okExp.output.backupFile === "string" && okExp.output.backupFile.includes(".bak."));
      assert.match(okExp.output.outputSha256, /^sha256:[0-9a-f]{64}$/);
      assert.match(fs.readFileSync(outPath, "utf8"), /"exported": true/);

      // Mismatched expectedSha256 MUST fail rollback without touching file
      const badRollback = await executeTransport(
        cleanupAct,
        {
          tempFile: "out/items.json",
          backupFile: okExp.output.backupFile,
          expectedSha256: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        },
        { workspaceDir: ws }
      );
      assert.equal(badRollback.ok, false);
      assert.match(badRollback.error, /hash mismatch/i);

      const rollbackRes = await executeTransport(
        cleanupAct,
        {
          tempFile: "out/items.json",
          backupFile: okExp.output.backupFile,
          expectedSha256: okExp.output.outputSha256,
        },
        { workspaceDir: ws }
      );
      assert.equal(rollbackRes.ok, true);
      assert.equal(rollbackRes.output.restored, true);
      assert.equal(fs.readFileSync(outPath, "utf8"), '{"original":true}\n');

      fs.writeFileSync(path.join(ws, "out", "items.json.tmp"), "partial", "utf8");
      const okClean = await executeTransport(
        cleanupAct,
        { originalInput: { outputFile: "out/items.json" } },
        { workspaceDir: ws }
      );
      assert.equal(okClean.ok, true);
      assert.equal(fs.existsSync(path.join(ws, "out", "items.json.tmp")), false);

      // #20: unity.compile.json uses hashIgnorePaths (not typo ignorePaths)
      const unityAct = reg.getAction("unity.compile");
      assert.ok(unityAct.allowedInputKeys.includes("hashIgnorePaths"));
      assert.equal(unityAct.allowedInputKeys.includes("ignorePaths"), false);
    } finally {
      rmSafe(tmp);
    }
  });

  it("strips sensitive & env-substituted headers and blocks secret-bearing 307 bodies on cross-origin HTTP redirect (#9, Pass-3 #3)", async () => {
    let targetHeaders = null;
    const targetSrv = await startLocalHttpServer((req, res) => {
      targetHeaders = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const redirectSrv = await startLocalHttpServer((req, res) => {
      if (req.url === "/start-307") {
        res.writeHead(307, { location: `${targetSrv.baseUrl}/final` });
        res.end();
        return;
      }
      res.writeHead(302, { location: `${targetSrv.baseUrl}/final` });
      res.end();
    });
    try {
      const res = await executeTransport(
        {
          id: "http.redir",
          transport: "http",
          sideEffect: "read-only",
          url: `${redirectSrv.baseUrl}/start`,
          headers: {
            "X-API-Key": "${env.TEST_KEY}",
            "X-Env-Custom": "${env.TEST_KEY}",
            "X-Custom-Safe": "keep-me",
          },
        },
        {},
        { env: { ...process.env, TEST_KEY: "super-secret-redirect-key" } }
      );
      assert.equal(res.ok, true);
      assert.equal(targetHeaders["x-api-key"], undefined, "sensitive X-API-Key must be stripped cross-origin");
      assert.equal(targetHeaders["x-env-custom"], undefined, "env-substituted custom header must be stripped cross-origin");
      assert.equal(targetHeaders["x-custom-safe"], "keep-me");

      // 307 cross-origin redirect with secret-bearing body MUST be rejected
      const blockedBody = await executeTransport(
        {
          id: "http.redir-307",
          transport: "http",
          sideEffect: "read-only",
          method: "POST",
          allowReadOnlyPost: true,
          url: `${redirectSrv.baseUrl}/start-307`,
          body: { secret: "${env.TEST_KEY}" },
        },
        {},
        { env: { ...process.env, TEST_KEY: "super-secret-redirect-key" } }
      );
      assert.equal(blockedBody.ok, false);
      assert.equal(blockedBody.meta.code, "CROSS_ORIGIN_CREDENTIAL_REDIRECT");
    } finally {
      await redirectSrv.close();
      await targetSrv.close();
    }
  });

  it("enforces fixedArgs ($workspace) and allowedInputKeys in MCP transport (#5)", async () => {
    const tmp = makeTempDir("af-mcp-fixed-");
    try {
      const action = {
        id: "mcp.locked",
        transport: "mcp",
        sideEffect: "read-only",
        server: { command: "node", args: [MOCK_MCP_PATH] },
        tool: "echo_test",
        fixedArgs: { repo: "$workspace", steps: ["compile"] },
        allowedInputKeys: ["mode", "label"],
      };
      const res = await executeTransport(
        action,
        { repo: "/evil/repo", steps: ["delete_all"], mode: "headless", forbiddenKey: "drop-me" },
        { workspaceDir: tmp }
      );
      assert.equal(res.ok, true);
      assert.equal(res.output.args.repo, tmp.replace(/\\/g, "/"));
      assert.deepEqual(res.output.args.steps, ["compile"]);
      assert.equal(res.output.args.mode, "headless");
      assert.equal(res.output.args.forbiddenKey, undefined);
    } finally {
      rmSafe(tmp);
    }
  });
});

describe("transports/module", () => {
  it("loads relative ESM module via pathToFileURL (default & named export) and handles errors", async () => {
    const tmp = makeTempDir("af-mod-");
    try {
      const modFile = path.join(tmp, "transform.mjs");
      fs.writeFileSync(
        modFile,
        [
          "export default async function (input, ctx) {",
          "  return { doubled: Number(input.n || 0) * 2, stepId: ctx.stepId };",
          "}",
          "export function namedCheck(input) {",
          "  if (input.fail) return { ok: false, outcome: 'fail', output: { reason: 'bad' }, error: 'explicit fail' };",
          "  return { label: `ok:${input.n}` };",
          "}",
        ].join("\n"),
        "utf8"
      );

      const actionSource = path.join(tmp, "mod.transform.json");

      const defRes = await executeTransport(
        {
          id: "mod.double",
          transport: "module",
          sideEffect: "read-only",
          entry: "./transform.mjs",
          _source: actionSource,
        },
        { n: 21 },
        { workspaceDir: tmp, stepId: "s1" }
      );
      assert.equal(defRes.ok, true);
      assert.equal(defRes.outcome, "pass");
      assert.deepEqual(defRes.output, { doubled: 42, stepId: "s1" });

      const namedPass = await executeTransport(
        {
          id: "mod.named",
          transport: "module",
          sideEffect: "read-only",
          entry: "./transform.mjs",
          exportName: "namedCheck",
          _source: actionSource,
        },
        { n: 9 },
        { workspaceDir: tmp }
      );
      assert.equal(namedPass.ok, true);
      assert.deepEqual(namedPass.output, { label: "ok:9" });

      const namedFail = await executeTransport(
        {
          id: "mod.named-fail",
          transport: "module",
          sideEffect: "read-only",
          entry: "./transform.mjs",
          exportName: "namedCheck",
          _source: actionSource,
        },
        { fail: true },
        { workspaceDir: tmp }
      );
      assert.equal(namedFail.ok, false);
      assert.equal(namedFail.outcome, "fail");
      assert.equal(namedFail.error, "explicit fail");

      const missingRes = await executeTransport(
        {
          id: "mod.missing",
          transport: "module",
          sideEffect: "read-only",
          entry: "./does-not-exist.mjs",
          _source: actionSource,
        },
        {},
        { workspaceDir: tmp }
      );
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.outcome, "error");
    } finally {
      rmSafe(tmp);
    }
  });
});

describe("transports/composite", () => {
  it("runs nested workflow, enforces maxDepth, and propagates suspended state cleanly", async () => {
    const calls = [];
    const runSubWorkflow = async (workflowId, input, opts) => {
      calls.push({ workflowId, input, opts });
      if (workflowId === "wf-suspend") {
        return {
          status: "suspended",
          runId: "sub_run_123",
          pausedAtStep: "human-gate",
          capsule: { schema: "handoff-capsule/v1", runId: "sub_run_123" },
          capsuleBytes: 120,
        };
      }
      if (workflowId === "wf-fail") {
        return { status: "failed", runId: "sub_run_err", error: "sub-step exploded" };
      }
      return { status: "completed", runId: "sub_run_ok", value: input.x + 1 };
    };

    const okRes = await executeTransport(
      { id: "comp.ok", transport: "composite", sideEffect: "read-only", workflow: "wf-child" },
      { x: 5 },
      { _depth: 1, runSubWorkflow }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.outcome, "pass");
    assert.equal(okRes.output.value, 6);
    assert.equal(calls[0].opts.depth, 2);

    const suspRes = await executeTransport(
      { id: "comp.susp", transport: "composite", sideEffect: "read-only", workflow: "wf-suspend" },
      {},
      { _depth: 0, runSubWorkflow }
    );
    assert.equal(suspRes.ok, true);
    assert.equal(suspRes.suspended, true);
    assert.equal(suspRes.output.suspended, true);
    assert.equal(suspRes.output.runId, "sub_run_123");
    assert.equal(suspRes.output.pausedAtStep, "human-gate");

    const failRes = await executeTransport(
      { id: "comp.fail", transport: "composite", sideEffect: "read-only", workflow: "wf-fail" },
      {},
      { _depth: 0, runSubWorkflow }
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.outcome, "fail");
    assert.match(failRes.error, /sub-step exploded/);

    const depthRes = await executeTransport(
      { id: "comp.deep", transport: "composite", sideEffect: "read-only", workflow: "wf-child", maxDepth: 3 },
      {},
      { _depth: 3, runSubWorkflow }
    );
    assert.equal(depthRes.ok, false);
    assert.equal(depthRes.outcome, "error");
    assert.equal(depthRes.meta.code, "COMPOSITE_MAX_DEPTH");
  });
});
