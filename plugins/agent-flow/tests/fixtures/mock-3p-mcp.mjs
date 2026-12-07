#!/usr/bin/env node
/**
 * Genuine Stdio JSON-RPC 2.0 Mock Third-Party MCP Server.
 *
 * Used by transport and engine test suites to exercise real newline-delimited
 * stdio JSON-RPC 2.0 handshakes, file-evidenced compile checks, notifications,
 * slow-tool timeouts, JSON-RPC errors, and early-exit crash handling.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

function writeFrame(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function reply(id, result) {
  writeFrame({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message, data) {
  writeFrame({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

const TOOL_LIST = [
  { name: "unity_compile", description: "Check fix-marker.txt evidence in workspace." },
  { name: "unity_compile_sim", description: "Alias for unity_compile." },
  { name: "lark_notify", description: "Simulate delivering a notification." },
  { name: "lark_notify_sim", description: "Alias for lark_notify." },
  { name: "slow_tool", description: "Delay before responding (for timeout tests)." },
  { name: "crash_tool", description: "Write to stderr and exit non-zero immediately." },
  { name: "error_tool", description: "Return a JSON-RPC error object." },
];

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;

  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: "2024-11-05",
      serverInfo: { name: "mock-3p-mcp", version: "1.0.0" },
      capabilities: { tools: {} },
    });
    return;
  }

  if (msg.method === "notifications/initialized") {
    return;
  }

  if (msg.method === "tools/list") {
    reply(msg.id, { tools: TOOL_LIST });
    return;
  }

  if (msg.method === "tools/call") {
    const { name, arguments: args = {} } = msg.params || {};

    if (name === "unity_compile" || name === "unity_compile_sim") {
      const targetDir =
        typeof args.workspaceDir === "string" && args.workspaceDir.trim()
          ? path.resolve(args.workspaceDir)
          : process.cwd();
      const fixed = fs.existsSync(path.join(targetDir, "fix-marker.txt"));
      const payload = fixed
        ? { outcome: "pass", assembliesCompiled: 4, errors: [] }
        : {
            outcome: "fail",
            assembliesCompiled: 0,
            errors: ["CS0103: Foo does not exist in Assets/Test.cs:14"],
            files: ["Assets/Test.cs"],
          };
      reply(msg.id, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        isError: !fixed,
      });
      return;
    }

    if (name === "lark_notify" || name === "lark_notify_sim") {
      reply(msg.id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              delivered: true,
              channel: args.channel || "dev",
              message: args.message || "",
            }),
          },
        ],
        isError: false,
      });
      return;
    }

    if (name === "slow_tool") {
      const delayMs = Math.max(0, Number(args.delayMs ?? 10_000));
      setTimeout(() => {
        reply(msg.id, {
          content: [{ type: "text", text: JSON.stringify({ ok: true, delayedMs: delayMs }) }],
          isError: false,
        });
      }, delayMs);
      return;
    }

    if (name === "crash_tool") {
      const code = Number.isInteger(Number(args.exitCode)) ? Number(args.exitCode) : 42;
      process.stderr.write("simulated fatal crash in mock-3p-mcp\n");
      process.exit(code);
      return;
    }

    if (name === "error_tool") {
      replyError(msg.id, -32001, String(args.message || "Simulated JSON-RPC failure"));
      return;
    }

    reply(msg.id, {
      content: [{ type: "text", text: JSON.stringify({ echoTool: name, args }) }],
      isError: false,
    });
  }
});
