/**
 * Shared relative Markdown link checker for Phase-End DocSync adapters.
 * Respects append-only log files (validates newly added lines via git diff HEAD -U0)
 * and strips fenced code blocks to avoid matching example placeholders.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { normRel, normSlash } from "../../core/workspace-hash.mjs";

const DEFAULT_IGNORED_SCHEMES = [
  "http:",
  "https:",
  "mailto:",
  "file:",
  "t3-thread:",
  "conversation:",
];

export function checkRelativeMarkdownLinks(
  repoRoot,
  mdRelPaths,
  { appendOnlyFiles = [], ignoredLinkSchemes = DEFAULT_IGNORED_SCHEMES } = {}
) {
  const broken = [];
  const appendSet = new Set(appendOnlyFiles.map((p) => normRel(p).toLowerCase()));
  const schemePrefixes = (ignoredLinkSchemes || DEFAULT_IGNORED_SCHEMES).map((s) => s.toLowerCase());
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (const rawRel of mdRelPaths) {
    const rel = normRel(rawRel);
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;

    let content = "";
    if (appendSet.has(rel.toLowerCase())) {
      try {
        const diffOut = execFileSync("git", ["--no-optional-locks", "-C", repoRoot, "diff", "HEAD", "-U0", "--", rel], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        const addedLines = diffOut
          .split(/\r?\n/)
          .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
          .map((l) => l.slice(1));
        content = addedLines.length > 0 ? addedLines.join("\n") : "";
      } catch {
        content = fs.readFileSync(abs, "utf8");
      }
    } else {
      content = fs.readFileSync(abs, "utf8");
    }

    const stripped = content.replace(/```[\s\S]*?```/g, "");
    let m;
    while ((m = linkRe.exec(stripped)) !== null) {
      let target = m[1].trim().replace(/^<|>$/g, "");
      if (!target || target.startsWith("#")) continue;
      const lower = target.toLowerCase();
      if (schemePrefixes.some((prefix) => lower.startsWith(prefix))) continue;

      target = target.split("#")[0].split("?")[0].trim();
      if (!target) continue;
      const resolved = path.resolve(path.dirname(abs), target);
      if (!fs.existsSync(resolved)) {
        broken.push({
          source: rel,
          link: m[1],
          resolved: normSlash(resolved),
        });
      }
    }
  }
  return broken;
}
