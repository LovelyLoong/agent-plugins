/**
 * Phase-End DocSync Adapter #2: Standard README / CHANGELOG maintenance.
 * Implements the 4-member DocSyncAdapter contract from CONTRACTS.md Section 5.
 */
import { listChangedFiles, normRel } from "../../core/workspace-hash.mjs";
import { checkRelativeMarkdownLinks } from "./md-links.mjs";

export const readmeChangelogAdapter = {
  id: "readme-changelog",

  docScopeGlobs(config = {}) {
    if (Array.isArray(config?.docScopeGlobs) && config.docScopeGlobs.length > 0) {
      return config.docScopeGlobs.map(normRel);
    }
    return ["README.md", "CHANGELOG.md", "docs/"];
  },

  record(ctx, input = {}, config = {}) {
    const violations = [];
    const warnings = [];
    const minSkip = Number(config.minSkipReasonLength ?? 8);
    const updatedFiles = (Array.isArray(input.updatedFiles) ? input.updatedFiles : [])
      .map(normRel)
      .filter(Boolean);
    const skipReason = String(input.skipReason || "").trim();

    if (updatedFiles.length === 0 && skipReason.length < minSkip) {
      violations.push({
        code: "DOC_SYNC_NOT_RECORDED",
        severity: "blocking",
        ruleId: "docsync.readme-changelog.decision-required",
        layer: "docsync-adapter",
        message: `Provide --updated files or --skip-reason (>= ${minSkip} chars).`,
      });
      return { decisionRecord: null, violations, warnings };
    }

    const changedMd = listChangedFiles(ctx.repoRoot, { ignorePaths: ctx.scratchPrefixes || [] })
      .map((f) => f.path)
      .filter((p) => p.endsWith(".md"));
    const docsToLint = [...new Set([...updatedFiles, ...changedMd])];
    const broken = checkRelativeMarkdownLinks(ctx.repoRoot, docsToLint, {
      appendOnlyFiles: config.appendOnlyFiles || ["CHANGELOG.md"],
      ignoredLinkSchemes: config.ignoredLinkSchemes,
    });
    if (broken.length > 0) {
      violations.push({
        code: "BROKEN_DOC_LINKS",
        severity: "blocking",
        ruleId: "docsync.readme-changelog.markdown-links",
        layer: "docsync-adapter",
        message: `Broken relative markdown link(s): ${broken.map((b) => `${b.source} -> ${b.link}`).join("; ")}`,
        details: { brokenLinks: broken },
      });
    }

    const decisionRecord =
      violations.length === 0
        ? updatedFiles.length > 0
          ? {
              adapter: "readme-changelog",
              mode: "updated",
              files: updatedFiles,
              recordedAt: new Date().toISOString(),
            }
          : {
              adapter: "readme-changelog",
              mode: "skipped",
              reason: skipReason,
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
        ruleId: "docsync.readme-changelog.missing-record",
        layer: "docsync-adapter",
        message: "README/CHANGELOG phase-end decision not recorded. Run 'record-docsync' first.",
      });
      return { violations, warnings };
    }

    const changedMd = listChangedFiles(ctx.repoRoot, { ignorePaths: ctx.scratchPrefixes || [] })
      .map((f) => f.path)
      .filter((p) => p.endsWith(".md"));
    const docsToLint = [...new Set([...(recordedDecision.files || []), ...changedMd])];
    const broken = checkRelativeMarkdownLinks(ctx.repoRoot, docsToLint, {
      appendOnlyFiles: config.appendOnlyFiles || ["CHANGELOG.md"],
      ignoredLinkSchemes: config.ignoredLinkSchemes,
    });
    if (broken.length > 0) {
      violations.push({
        code: "BROKEN_DOC_LINKS",
        severity: "blocking",
        ruleId: "docsync.readme-changelog.markdown-links",
        layer: "docsync-adapter",
        message: `Broken relative markdown link(s): ${broken.map((b) => `${b.source} -> ${b.link}`).join("; ")}`,
        details: { brokenLinks: broken },
      });
    }

    return { violations, warnings };
  },
};
