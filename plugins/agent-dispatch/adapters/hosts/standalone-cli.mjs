/**
 * Standalone / Native CLI Host Adapter.
 *
 * Clean, zero-crash degradation whenever T3* environment variables are absent.
 * Works across Codex CLI, Claude Code, Antigravity, CI runners, or plain developer shells.
 */

export class StandaloneCliHostAdapter {
  constructor(env = process.env) {
    this.id = "standalone-cli";
    this.detectedCliHints = [
      env?.CODEX_THREAD_ID || env?.CODEX_CI ? "codex-cli" : null,
      env?.CLAUDECODE ? "claude-code" : null,
      env?.ANTIGRAVITY_CONVERSATION_ID || env?.ANTIGRAVITY_AGENT ? "antigravity" : null,
    ].filter(Boolean);
  }

  formatDispatch(dispatchAction) {
    const slug = dispatchAction.slug;
    const actionId = dispatchAction.actionId;
    const mode = dispatchAction.isolation.mode;
    const isolationGuide =
      mode === "isolated-worktree"
        ? `Run inside an isolated git worktree (handoff=${dispatchAction.isolation.worktreePolicy?.handoff || "patch-export"}).`
        : mode === "read-only"
        ? "Run strictly read-only against the current checkout; mutate ONLY isolation.allowedWritePaths."
        : "Run against the shared checkout.";

    return {
      adapterId: this.id,
      asyncMode: "manual-handoff",
      payload: {
        degradedFromT3: true,
        detectedCliHints: this.detectedCliHints,
        role: dispatchAction.role.id,
        target: dispatchAction.routing.target,
        fallbackTargets: dispatchAction.routing.fallbackTargets || [],
        isolation: mode,
        isolationGuide,
        outputPath: dispatchAction.outputContract.outputPath,
        dispatchCommand: `node tools/agent-wf/dispatcher/cli.mjs run --slug ${slug} --action ${actionId}`,
        resumeCommand: `node tools/agent-wf/dispatcher/cli.mjs resume --slug ${slug} --action ${actionId} --answer "<answer>"`,
        statusCommand: `node tools/agent-wf/dispatcher/cli.mjs status --slug ${slug} --action ${actionId}`,
        confirmCommand: `node tools/agent-wf/core/cli.mjs confirm-dispatch --slug ${slug} --action ${actionId}`,
        verifyCommand: dispatchAction.outputContract.postActionGateCommand,
        resumeToken: dispatchAction.resumeToken,
        inlineBrief: dispatchAction.contextSlice.inlineBrief,
      },
    };
  }
}
