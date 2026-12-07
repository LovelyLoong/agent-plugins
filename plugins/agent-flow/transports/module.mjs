/**
 * Module Transport (`transport: "module"`).
 *
 * ESM `.mjs` escape hatch:
 * - Resolves `action.entry` relative to `path.dirname(action._source)` (or `ctx.workspaceDir`).
 * - Always converts the resolved filesystem path via `pathToFileURL(absPath).href`
 *   (mandatory Windows invariant: never pass raw `D:\...` paths to dynamic `import()`).
 * - Invokes `mod[action.exportName || "default"](input, ctx)`.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normSlash } from "../core/dispatch-bridge.mjs";

const VALID_OUTCOMES = new Set(["pass", "fail", "timeout", "error"]);

export async function execute(action, input = {}, ctx = {}) {
  const startedAt = Date.now();
  const entry = action?.entry;
  if (typeof entry !== "string" || !entry.trim()) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: "Module action requires a non-empty 'entry' path.",
      meta: { durationMs: Math.max(1, Date.now() - startedAt) },
    };
  }

  const baseDir = action?._source
    ? path.dirname(path.resolve(action._source))
    : path.resolve(ctx.workspaceDir || process.cwd());

  const absPath = path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(baseDir, entry);
  const exportName =
    typeof action?.exportName === "string" && action.exportName.trim()
      ? action.exportName.trim()
      : "default";

  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: `Module entry not found: ${normSlash(absPath)}`,
      meta: {
        entry: normSlash(absPath),
        exportName,
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }

  try {
    const moduleUrl = pathToFileURL(absPath).href;
    const mod = await import(moduleUrl);
    const fn = mod?.[exportName];
    if (typeof fn !== "function") {
      return {
        ok: false,
        output: null,
        outcome: "error",
        error: `Module '${normSlash(absPath)}' does not export function '${exportName}'.`,
        meta: {
          entry: normSlash(absPath),
          exportName,
          durationMs: Math.max(1, Date.now() - startedAt),
        },
      };
    }

    const raw = await fn(input ?? {}, ctx ?? {});
    const durationMs = Math.max(1, Date.now() - startedAt);

    if (
      raw &&
      typeof raw === "object" &&
      typeof raw.ok === "boolean" &&
      typeof raw.outcome === "string" &&
      VALID_OUTCOMES.has(raw.outcome)
    ) {
      return {
        ...raw,
        meta: {
          ...(raw.meta && typeof raw.meta === "object" ? raw.meta : {}),
          entry: normSlash(absPath),
          exportName,
          durationMs,
        },
      };
    }

    return {
      ok: true,
      output: raw,
      outcome: "pass",
      meta: {
        entry: normSlash(absPath),
        exportName,
        durationMs,
      },
    };
  } catch (err) {
    return {
      ok: false,
      output: null,
      outcome: "error",
      error: err?.message || String(err),
      meta: {
        code: err?.code ?? null,
        entry: normSlash(absPath),
        exportName,
        durationMs: Math.max(1, Date.now() - startedAt),
      },
    };
  }
}
