---
name: cross-model-dispatch
description: >-
  Universal multi-provider cross-model dispatch & blind-review guard (agent-dispatch-mcp): invoke any locally installed model CLI (Codex, Claude Code, Antigravity, Gemini) for second opinions, parallel design comparisons, debugging, and adaptive read-only blind reviews with out-of-repo diffHash receipts.
---

# Universal Cross-Model Dispatch (`agent-dispatch-mcp`)

This skill gives any MCP-compatible AI coding agent (Claude Code, Codex CLI, Antigravity, or terminal CLI) unified access to every locally installed model CLI (`codex-cli`, `claude-cli`, `agy-cli`, `gemini-cli`) via the zero-dependency **`agent-dispatch-mcp`** Stdio MCP Server.

> **Important (Global MCP Usage)**: Because `agent-dispatch-mcp` is installed globally (e.g. under `~/.agent-plugins`), **always pass `repo: "<absolute-path-to-current-workspace>"`** in every MCP tool call (`dispatch_list_capabilities`, `dispatch_call`, `dispatch_submit`, `dispatch_job_status`, `dispatch_cancel`, `dispatch_workflow_run`, `dispatch_policy`) so routing overrides, Git diff hashes, and read-only sandboxes target the exact repository you are working in.

---

## 1. MCP Tools (`agent-dispatch-mcp`, 7 Tools)

| Tool | Purpose | Typical Use |
|---|---|---|
| **`dispatch_list_capabilities`** | Probe installed local CLIs, preset role cards, active 3-tier routing (`primary` / `profiles` / `fallbacks` / `tierDefaults`), and provider cooldowns | Call first when unsure which models/vendors are available on this machine |
| **`dispatch_call`** | Synchronous cross-model invocation (default `isolation: "read-only"`). Auto-issues an out-of-repo `diffHash` receipt when a read-only call completes on a Git repo | Second-opinion design review, root-cause analysis, end-of-task blind review |
| **`dispatch_submit`** | Non-blocking async job in a detached worker process; returns `jobId` immediately | Parallel multi-model comparison (e.g. ask OpenAI + Anthropic + Google simultaneously) |
| **`dispatch_job_status`** | Poll async `jobId` status, recent events, and final `outputText` | Retrieve results from `dispatch_submit` |
| **`dispatch_cancel`** | Cancel an async job and terminate its process tree | Abort timed-out or unneeded jobs |
| **`dispatch_workflow_run`** | Run or resume a stateful task-workflow `DispatchAction` (`answer` resumes handoffs) | Structured task workflows (e.g. `wf-daily`) |
| **`dispatch_policy`** | Inspect, list, hot-update (`set`), or `reset` guard workflow policies such as `cross-review` (stored in `~/.config/agent-wf/workflows/<id>.json` or project `.agent-wf/workflows/<id>.json`) | Toggle or tune the `cross-review` Stop/pre-push guard conversationally without hand-editing JSON |

---

## 2. Adaptive Effort & Cross-Vendor Selection

1. **Always prefer a different model vendor (`openai` / `anthropic` / `google`) from your own host session** when running a blind review:
   - Running on **Anthropic (Claude)** -> prefer `openai` (`codex:...`) or `google` (`antigravity:gemini-...` / `gemini:...`).
   - Running on **OpenAI (Codex/GPT)** -> prefer `anthropic` (`claude:...` / `antigravity:claude-...`) or `google`.
   - Running on **Google (Gemini)** -> prefer `openai` (`codex:...`) or `anthropic`.
   - If only one vendor is installed locally, `sameVendorPolicy: "fresh-context"` still lets you get an independent fresh-context read-only review via `dispatch_call`.
2. **Scale reasoning effort to task risk & diff size**:
   - **Small patch** (<= 40 lines, low risk): `role: "reviewer", effort: "low"` (or `"medium"`).
   - **Standard feature / bugfix**: `role: "reviewer"` (default `"high"`).
   - **Core / high-risk modules** (auth, security, payments, state machines, concurrency, migrations): `role: "reviewer", profile: "critical"` (`"xhigh"`).
   - **Fast triage / formatting**: `tier: "fast"`.

---

## 3. Example Calls

### A. Adaptive Read-Only Blind Review (Auto-Attests `diffHash` Receipt)
```json
{
  "repo": "/abs/path/to/your/repo",
  "role": "reviewer",
  "effort": "medium",
  "isolation": "read-only",
  "prompt": "Read-only blind review of the current git diff. Check correctness, edge cases, security, and regressions. List P0/P1/P2/P3 issues and end with Verdict: PASS or FAIL."
}
```

### B. Parallel Multi-Vendor Design Comparison
Call `dispatch_submit` twice in parallel with the same prompt and `repo`, passing different explicit `target` values (discovered via `dispatch_list_capabilities`), then poll with `dispatch_job_status`.

### C. Toggle or Tune Guard Policy Conversationally (`dispatch_policy`)
- Check current policy:
  `dispatch_policy({ action: "get", workflow: "cross-review", repo: "/abs/path/to/repo" })`
- Enable `cross-review` hook mode globally:
  `dispatch_policy({ action: "set", workflow: "cross-review", scope: "user", patch: { enabled: true, enforcement: "hook" } })`
- Disable globally:
  `dispatch_policy({ action: "set", workflow: "cross-review", scope: "user", patch: { enabled: false, enforcement: "off" } })`
- Raise trigger threshold for a specific project only:
  `dispatch_policy({ action: "set", workflow: "cross-review", scope: "project", repo: "/abs/path/to/repo", patch: { trigger: { minChangedLines: 30 } } })`

---

## 4. Long-Running and Free-Form Jobs (planning, multi-model comparisons, write tasks)

| Option | Default | Use it when |
|---|---|---|
| `fallback: "none"` | `"auto"` | The answer must come from the exact `target` you named (comparing vendors, a pinned integrator). With `"auto"` a failed attempt may be answered by a routed fallback model; check `target` in the result. |
| `reviewReceipt: false` | `true` | The read-only call is **not** a code review (planning, brainstorming, research). Otherwise the answer is stamped as a cross-review receipt for the current diff. |
| `extraDirs: ["/abs/dir", ...]` | none | The model must read (or, with `shared-write`, edit) files outside `repo`. Without it, write-mode sessions are permission-denied outside the workspace. Targets whose driver cannot grant directory access are skipped. |
| `idleTimeoutMs` / `wallTimeoutMs` | call: 90 s / 10 min; submit: 20 min / 90 min | Raise for very long runs. Any output line from the model CLI (including "still thinking" heartbeats) counts as activity. |

Behavior to rely on:

- **Async jobs outlive your session.** `dispatch_submit` workers are detached; ending or restarting the host session does not cancel them. Poll the `jobId` from any later session. (`AGENT_WF_CANCEL_JOBS_ON_EXIT=1` on the MCP server restores cancel-on-exit.)
- **Truncated answers fail loudly.** If the model's answer was cut off by its output limit (provider max-token stop, or the answer ends inside an unclosed code block), the result is `ok: false`, `errorCode: "OUTPUT_TRUNCATED"`, and `outputText` holds the partial answer. Ask the same target to continue from where it stopped, or ask it to write long output to files and reply with a short summary.
- **Shared-write attempts never fall back after they ran.** If a write-mode attempt starts and then fails (stall, crash, tool loop, empty answer), the job ends with `errorCode: "ATTEMPT_FAILED"` instead of letting another model continue on top of half-done edits. Inspect the workspace, then retry deliberately. Provider refusals before work starts (missing CLI, auth, quota, rate limit, unknown model) still fall back.
- **`parsedOutput` is only set when the answer itself is JSON** (the whole answer, or a final fenced JSON block). Example objects quoted inside a long document are ignored.
- **Long prompts:** pass `promptFile` (or put the instructions in a file and send a one-line prompt that names it). For a write-mode task whose output is long, have the model write files instead of returning everything as one reply.

Example: three vendors draft the same plan in parallel, each answer guaranteed to come from the named model and never counted as a review:

```json
{ "repo": "/abs/repo", "target": "<provider>:<model>", "effort": "xhigh", "fallback": "none", "reviewReceipt": false, "promptFile": "/abs/repo/.tmp/brief.md" }
```
