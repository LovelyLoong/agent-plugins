/**
 * Phase-End DocSync Adapter Registry.
 */
import { llmWikiAceAdapter } from "./llm-wiki-ace.mjs";
import { noopDocSyncAdapter } from "./noop.mjs";
import { readmeChangelogAdapter } from "./readme-changelog.mjs";

export const BUILTIN_DOCSYNC_ADAPTERS = {
  "llm-wiki-ace": llmWikiAceAdapter,
  "readme-changelog": readmeChangelogAdapter,
  noop: noopDocSyncAdapter,
};

export function createDocSyncAdapter(adapterId = "noop") {
  const adapter = BUILTIN_DOCSYNC_ADAPTERS[adapterId];
  if (!adapter) {
    throw new Error(
      `[DOCSYNC_ADAPTER_UNKNOWN] Unknown DocSync adapter '${adapterId}'. Built-in: ${Object.keys(BUILTIN_DOCSYNC_ADAPTERS).join(", ")}`
    );
  }
  return adapter;
}
