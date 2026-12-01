/**
 * Host Adapter Registry & Auto-Detection.
 */
import { StandaloneCliHostAdapter } from "./standalone-cli.mjs";
import { hasT3Environment, T3_ENV_MARKERS, T3_WAIT_CAP_SECONDS, T3McpHostAdapter } from "./t3-mcp.mjs";

export { hasT3Environment, T3_ENV_MARKERS, T3_WAIT_CAP_SECONDS, T3McpHostAdapter, StandaloneCliHostAdapter };

export function detectHostAdapterId(env = process.env) {
  return hasT3Environment(env) ? "t3-mcp" : "standalone-cli";
}

export function createHostAdapter(env = process.env, forceAdapterId = null) {
  const id = forceAdapterId || detectHostAdapterId(env);
  if (id === "t3-mcp") return new T3McpHostAdapter(env);
  if (id === "standalone-cli") return new StandaloneCliHostAdapter(env);
  throw new Error(`[HOST_ADAPTER_UNKNOWN] Unsupported host adapter '${id}'.`);
}
