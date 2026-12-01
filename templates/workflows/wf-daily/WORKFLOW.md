# `wf-daily` — Daily Attested Engineering Workflow

A project-agnostic task workflow powered by `agent-dispatch/core/cli.mjs` and `agent-dispatch-mcp`.

## Lifecycle

1. **Initialize task & fill `spec.md`**:
   ```bash
   node ~/.agent-plugins/plugins/agent-dispatch/core/cli.mjs init <slug> --workflow wf-daily
   ```
   Fill out `.agents/workspace/<slug>/spec.md` with clear goal, scope, and verifiable checklist items (`C1`, `C2`, ...).
2. **Implement & run attested checks**:
   - Edit source files and run required build/test commands through your attested runner (e.g. `core/attest-run.mjs` or `unity-pool-mcp`).
3. **Plan & execute independent cross-model blind review**:
   ```bash
   node ~/.agent-plugins/plugins/agent-dispatch/core/cli.mjs plan-dispatch --slug <slug>
   ```
   Execute via `dispatch_workflow_run({ repo: "<abs-repo>", slug: "<slug>" })` (or `dispatcher/cli.mjs run --slug <slug>`).
   - If the reviewer returns `FAIL` with blocking issues, fix them and open the next round (`plan-dispatch`).
   - If `HANDOFF_REQUIRED`, clarify with the user and resume via `dispatch_workflow_run({ repo, slug, answer })`.
4. **Phase-end documentation sync & completion gate**:
   ```bash
   node ~/.agent-plugins/plugins/agent-dispatch/core/cli.mjs record-docsync --slug <slug> --skip-reason "No reusable project facts changed"
   node ~/.agent-plugins/plugins/agent-dispatch/core/cli.mjs check-ready --slug <slug>
   ```
   Deliver only when `check-ready` returns `decision: "allow"`.
