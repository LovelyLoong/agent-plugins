/**
 * T3 Code MCP Host Adapter.
 *
 * Isolates all T3-specific conventions outside Core:
 *   - Translates neutral routing.target.provider -> T3 'providerInstanceId'
 *   - Translates isolation.mode -> T3 'shared' | 'worktree'
 *   - Enforces T3's ~45s delegate_task wait cap via non-blocking async wakeup yield
 */

export const T3_WAIT_CAP_SECONDS = 45;

export const T3_ENV_MARKERS = [
  "T3CODE_THREAD_ID",
  "T3_ACP_MCP_ENDPOINT",
  "T3_ACP_MCP_CALL",
  "T3_THREAD_ID",
  "T3_MCP_URL",
];

export function hasT3Environment(env = process.env) {
  return T3_ENV_MARKERS.some((k) => Boolean(env && env[k] && String(env[k]).trim().length > 0));
}

const T3_ROLE_MAP = {
  implementer: "implementation",
  implementation: "implementation",
  reviewer: "review",
  review: "review",
  researcher: "research",
  research: "research",
  designer: "design",
  design: "design",
  tester: "test",
  test: "test",
  general: "general",
};

export function mapRoleToT3(roleId) {
  const key = String(roleId || "").trim().toLowerCase();
  return T3_ROLE_MAP[key] || "general";
}

function mapIsolationToT3(mode) {
  return mode === "isolated-worktree" ? "worktree" : "shared";
}

function mapTargetToT3(target) {
  return {
    providerInstanceId: target.provider,
    model: target.model,
    options: target.options || {},
  };
}

export class T3McpHostAdapter {
  constructor(env = process.env) {
    this.id = "t3-mcp";
    this.detectedMarkers = T3_ENV_MARKERS.filter((k) => Boolean(env && env[k]));
  }

  formatDispatch(dispatchAction) {
    const slug = dispatchAction.slug;
    const actionId = dispatchAction.actionId;
    return {
      adapterId: this.id,
      asyncMode: "non-blocking-yield",
      payload: {
        detectedMarkers: this.detectedMarkers,
        originalRoleId: dispatchAction.role.id,
        requiresPreflight: ["orchestrator_capabilities"],
        tool: "delegate_task",
        waitPolicy: {
          mode: "async_wakeup",
          maxBlockingWaitSeconds: T3_WAIT_CAP_SECONDS,
          neverPollInShell: true,
        },
        arguments: {
          role: mapRoleToT3(dispatchAction.role.id),
          mode: "async",
          clientRequestId: actionId,
          isolation: mapIsolationToT3(dispatchAction.isolation.mode),
          target: mapTargetToT3(dispatchAction.routing.target),
          task: dispatchAction.contextSlice.inlineBrief,
        },
        fallbackTargets: (dispatchAction.routing.fallbackTargets || []).map(mapTargetToT3),
        confirmCommand: `node tools/agent-wf/core/cli.mjs confirm-dispatch --slug ${slug} --action ${actionId}`,
        verifyCommand: dispatchAction.outputContract.postActionGateCommand,
        resumeToken: dispatchAction.resumeToken,
      },
    };
  }
}
