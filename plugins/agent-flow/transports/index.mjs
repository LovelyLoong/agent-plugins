/**
 * Protocol-Family Transport Registry & Dispatcher for agent-flow.
 *
 * Every transport implements:
 *   execute(action, input, ctx) -> Promise<{ ok, output, outcome, error?, meta? }>
 */
import * as agent from "./agent.mjs";
import * as cli from "./cli.mjs";
import * as composite from "./composite.mjs";
import * as http from "./http.mjs";
import * as mcp from "./mcp.mjs";
import * as moduleTransport from "./module.mjs";

export const SUPPORTED_TRANSPORTS = Object.freeze([
  "cli",
  "mcp",
  "http",
  "agent",
  "module",
  "composite",
]);

export const TRANSPORTS = Object.freeze({
  cli,
  mcp,
  http,
  agent,
  module: moduleTransport,
  composite,
});

export function getTransport(name) {
  if (typeof name !== "string") return null;
  return Object.prototype.hasOwnProperty.call(TRANSPORTS, name) ? TRANSPORTS[name] : null;
}

export async function executeTransport(action, input = {}, ctx = {}) {
  if (!action || typeof action !== "object") {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "executeTransport requires a valid action object.",
      meta: { code: "INVALID_ACTION" },
    };
  }

  const transport = getTransport(action.transport);
  if (!transport) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: `Unsupported transport '${String(action.transport ?? "")}'. Supported transports: ${SUPPORTED_TRANSPORTS.join(", ")}.`,
      meta: {
        code: "UNSUPPORTED_TRANSPORT",
        transport: action.transport ?? null,
      },
    };
  }

  return await transport.execute(action, input, ctx);
}
