/**
 * Phase-End DocSync Adapter #1: LLM Wiki ACE Incremental Maintenance.
 * Implements the 4-member DocSyncAdapter contract from CONTRACTS.md Section 5.
 */
import { execFileSync } from "node:child_process";
import { listChangedFiles, normRel } from "../../core/workspace-hash.mjs";
import { checkRelativeMarkdownLinks } from "./md-links.mjs";

function checkAceDeletions(repoRoot, config = {}) {
  const guardedPaths =
    Array.isArray(config.guardedPaths) && config.guardedPaths.length > 0
      ? config.guardedPaths
      : ["docs", "AGENTS.md"];
  const minDel = Number(config.aceThreshold?.minDeletedLines ?? 20);
  const hardDel = Number(config.aceThreshold?.hardDeletedLines ?? 40);
  const maxRatio = Number(config.aceThreshold?.maxDeletedRatio ?? 0.25);

  let numstat = "";
  try {
    numstat = execFileSync(
      "git",
      ["--no-optional-locks", "-C", repoRoot, "-c", "core.quotepath=false", "diff", "HEAD", "--numstat", "--", ...guardedPaths],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
  } catch {
    return [];
  }
  if (!numstat) return [];

  const violations = [];
  for (const line of numstat.split(/\r?\n/)) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = Number(parts[0]);
    const deleted = Number(parts[1]);
    const rel = normRel(parts[2]);
    if (!Number.isFinite(deleted) || deleted < minDel) continue;

    let headLines = 0;
    try {
      const orig = execFileSync("git", ["--no-optional-locks", "-C", repoRoot, "show", `HEAD:${rel}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      headLines = orig.split(/\r?\n/).length;
    } catch {}

    const ratio = headLines > 0 ? deleted / headLines : 1;
    if (deleted >= hardDel || (deleted >= minDel && ratio >= maxRatio)) {
      violations.push({
        file: rel,
        addedLines: added,
        deletedLines: deleted,
        originalLines: headLines,
        deletedRatio: Number(ratio.toFixed(2)),
      });
    }
  }
  return violations;
}

export const llmWikiAceAdapter = {
  id: "llm-wiki-ace",

  docScopeGlobs(config = {}) {
    if (Array.isArray(config?.docScopeGlobs) && config.docScopeGlobs.length > 0) {
      return config.docScopeGlobs.map(normRel);
    }
    return ["docs/wiki/", "AGENTS.md", "README.md"];
  },

  record(ctx, input = {}, config = {}) {
    const violations = [];
    const warnings = [];
    const minSkip = Number(config.minSkipReasonLength ?? 8);
    const updatedFiles = (Array.isArray(input.updatedFiles) ? input.updatedFiles : [])
      .map(normRel)
      .filter(Boolean);
    const skipReason = String(input.skipReason || "").trim();
    const allowMajor = String(input.allowMajorRewriteReason || "").trim();

    if (updatedFiles.length === 0 && !skipReason) {
      violations.push({
        code: "DOC_SYNC_NOT_RECORDED",
        severity: "blocking",
        ruleId: "docsync.llm-wiki-ace.decision-required",
        layer: "docsync-adapter",
        message: "Provide either updatedFiles (--updated) or a skipReason (--skip-reason).",
      });
      return { decisionRecord: null, violations, warnings };
    }

    if (updatedFiles.length === 0 && skipReason.length < minSkip) {
      violations.push({
        code: "DOC_SYNC_NOT_RECORDED",
        severity: "blocking",
        ruleId: "docsync.llm-wiki-ace.skip-reason-length",
        layer: "docsync-adapter",
        message: `skipReason must be at least ${minSkip} characters.`,
      });
      return { decisionRecord: null, violations, warnings };
    }

    const aceHits = checkAceDeletions(ctx.repoRoot, config);
    if (aceHits.length > 0 && !allowMajor) {
      violations.push({
        code: "DOC_MAJOR_REWRITE_BLOCKED",
        severity: "blocking",
        ruleId: "docsync.llm-wiki-ace.ace-deletion-guard",
        layer: "docsync-adapter",
        message: `ACE Guard blocked large deletion in ${aceHits.map((h) => h.file).join(", ")}. Confirm with user and pass --allow-major-rewrite.`,
        details: { aceViolations: aceHits },
      });
    }

    const changedMd = listChangedFiles(ctx.repoRoot, { ignorePaths: ctx.scratchPrefixes || [] })
      .map((f) => f.path)
      .filter((p) => p.endsWith(".md"));
    const docsToLint = [...new Set([...updatedFiles, ...changedMd])];
    const broken = checkRelativeMarkdownLinks(ctx.repoRoot, docsToLint, {
      appendOnlyFiles: config.appendOnlyFiles || ["docs/wiki/log.md"],
      ignoredLinkSchemes: config.ignoredLinkSchemes,
    });
    if (broken.length > 0) {
      violations.push({
        code: "BROKEN_DOC_LINKS",
        severity: "blocking",
        ruleId: "docsync.llm-wiki-ace.markdown-links",
        layer: "docsync-adapter",
        message: `Broken relative markdown link(s): ${broken.map((b) => `${b.source} -> ${b.link}`).join("; ")}`,
        details: { brokenLinks: broken },
      });
    }

    const decisionRecord =
      violations.length === 0
        ? updatedFiles.length > 0
          ? {
              adapter: "llm-wiki-ace",
              mode: "updated",
              files: updatedFiles,
              allowMajorRewriteReason: allowMajor || null,
              recordedAt: new Date().toISOString(),
            }
          : {
              adapter: "llm-wiki-ace",
              mode: "skipped",
              reason: skipReason,
              allowMajorRewriteReason: allowMajor || null,
              recordedAt: new Date().toISOString(),
            }
        : null;

    return { decisionRecord, violations, warnings };
  },

  validate(ctx, recordedDecision, config = {}) {
    const violations = [];
    const warnings = [];
    if (!recordedDecision) {
      violations.push({
        code: "DOC_SYNC_NOT_RECORDED",
        severity: "blocking",
        ruleId: "docsync.llm-wiki-ace.missing-record",
        layer: "docsync-adapter",
        message: "Phase-End DocSync decision not recorded. Run 'record-docsync' first.",
      });
      return { violations, warnings };
    }

    const aceHits = checkAceDeletions(ctx.repoRoot, config);
    if (aceHits.length > 0 && !recordedDecision.allowMajorRewriteReason) {
      violations.push({
        code: "DOC_MAJOR_REWRITE_BLOCKED",
        severity: "blocking",
        ruleId: "docsync.llm-wiki-ace.ace-deletion-guard",
        layer: "docsync-adapter",
        message: `ACE Guard detected unapproved large deletion in ${aceHits.map((h) => h.file).join(", ")}.`,
        details: { aceViolations: aceHits },
      });
    }

    const changedMd = listChangedFiles(ctx.repoRoot, { ignorePaths: ctx.scratchPrefixes || [] })
      .map((f) => f.path)
      .filter((p) => p.endsWith(".md"));
    const docsToLint = [...new Set([...(recordedDecision.files || []), ...changedMd])];
    const broken = checkRelativeMarkdownLinks(ctx.repoRoot, docsToLint, {
      appendOnlyFiles: config.appendOnlyFiles || ["docs/wiki/log.md"],
      ignoredLinkSchemes: config.ignoredLinkSchemes,
    });
    if (broken.length > 0) {
      violations.push({
        code: "BROKEN_DOC_LINKS",
        severity: "blocking",
        ruleId: "docsync.llm-wiki-ace.markdown-links",
        layer: "docsync-adapter",
        message: `Broken relative markdown link(s): ${broken.map((b) => `${b.source} -> ${b.link}`).join("; ")}`,
        details: { brokenLinks: broken },
      });
    }

    return { violations, warnings };
  },
};
