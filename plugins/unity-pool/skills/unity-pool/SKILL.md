---
name: unity-pool
description: >-
  Unity Editor concurrent lease pool MCP/CLI scheduler (unity-pool-mcp) driving Unity's official CLI (Unity 6+), UniCLI, or plain batchmode: safely run Unity compilation, EditMode/PlayMode tests, and GUI Play Mode validation across parallel AI agent sessions with machine-wide concurrency quotas and tamper-evident AttestationReceipt v1.0.0 proofs. Works when the Unity project sits in a subfolder of the Git repo.
---

# Unity Pool — `unity-pool-mcp` Concurrent Lease Broker

`unity-pool-mcp` is a standalone, zero-dependency MCP Stdio Server and CLI that coordinates concurrent AI agent access to Unity Editor instances. It prevents workspace lock races, runaway popup Editor launches, memory exhaustion, and dirty worktree leakage.

> **Important (Global MCP Usage)**: When `unity-pool-mcp` is installed globally (e.g. under `~/.agent-plugins`), **always pass `repo: "<absolute-path-to-unity-project>"`** on every MCP tool call (`unity_pool_status`, `unity_pool_submit`, `unity_pool_run`, `unity_pool_acquire`, `unity_pool_exec`, `unity_pool_release`, `unity_pool_doctor`, `unity_pool_get_receipt`). Either the Git repo root or the Unity project folder inside it works.

---

## Drivers

The MCP server and CLI pick a driver at startup (`--driver <id>` or `UNITY_POOL_DRIVER`; default `auto`):

| Driver | When `auto` picks it | What it does |
|---|---|---|
| `unity-cli` | Unity's official CLI (`unity`) is installed (`winget install Unity.CLI`) | Headless: `unity run` (import + compile) and `unity test` (EditMode/PlayMode, NUnit report). GUI: attaches to an Editor you opened, through `unity recompile` / `unity command`; that needs the Unity Pipeline package in the project (`unity pipeline install`), which the driver never adds on its own. Unity 6+. |
| `unicli` | No official CLI, UniCLI installed | Persistent Editor over UniCLI named pipes |
| `batch-execute` | Neither CLI installed | Plain `Unity.exe -batchmode`; nothing to install |

## Unity Project in a Subfolder

Slots are always whole Git worktrees (`<repo>_wt1`, `<repo>_wt2`), so sync and reset cover the entire repo; Unity is pointed at the project folder inside the worktree. That folder is resolved in this order: `projectSubdir` in `<repo>/.unity-pool.json` -> the `repo` path you passed, when it is (or is inside) a Unity project -> the repo root -> the only Unity project found within two folder levels. Several projects and no hint is refused rather than guessed. `unity_pool_status` shows both `path` (the worktree) and `projectPath` (what Unity opens) for every slot. Background jobs (`unity_pool_submit`) keep the project folder you passed as `repo`, so a repo with several projects works without a `.unity-pool.json`. A new worktree slot warm-copies `<repo>/<project>/Library` (Windows, when the main Editor is idle).

---

## Core Rules

1. **Never bypass the lease pool**: Do not launch `Unity.exe` directly, never manually delete `Temp/UnityLockfile`, and never run raw `unicli exec` without holding an active lease (when PATH shims are installed, unleased agent invocations exit with code **`73`**).
2. **Global quota, main-workspace protection, and slot isolation**:
   - Machine-wide quota defaults to `maxConcurrentUnity = 3` (tracked across `leased` and `warm-idle` editors in `_mq/active.json`; evicts oldest `warm-idle` instance across repos when full).
   - Main workspace defaults to `mainPolicy = attach-only` (protects human-opened GUI Unity Editors; never force-kills or cold-boots popups on the main repo).
   - **Dual-mode workspace routing**:
     - Headless checks (`mode: "headless"`, `slot: "auto"`) borrow a clean background Git worktree slot (`wt1` / `wt2`), sync `HEAD + git diff --binary + untracked files`, and cleanly restore the slot on release.
     - Interactive GUI Play Mode checks pass `mode: "gui"` to attach to the user's open GUI editor cleanly.
   - **Failure quarantine (`taintedSlots`)**: If driver close or slot reset fails, the slot is quarantined (`SLOT_QUARANTINED`) until cleared via `unity_pool_doctor` (`clearTainted: true`).
3. **Optional workflow attestation pass-through**: If paired with an attestation gate, pass per-step `checkId` / `challengeId` plus `hashIgnorePaths` and `crlfTolerantPaths` so every `AttestationReceipt v1.0.0` matches the caller's workspace hash policy bit-for-bit.

---

## Preferred Interface: MCP Tools (`unity-pool-mcp`, 10 Tools)

| Tool | Typical Usage |
|---|---|
| `unity_pool_status` | Inspect slots, global `_mq/` quota, active leases, `quarantined` flags, and queue |
| `unity_pool_submit` + `unity_pool_job_status` + `unity_pool_cancel` | **Preferred for long compile/test runs (non-blocking)**: runs in a detached worker process; poll `phase` (`queued \| acquiring \| executing \| releasing \| completed \| failed \| cancelled`) or `cancel` cleanly |
| `unity_pool_run` | Synchronous one-shot (`acquire -> sync -> steps -> release`) for quick single-step checks |
| `unity_pool_acquire` / `unity_pool_exec` / `unity_pool_release` | Multi-step interactive session (e.g. GUI Play Mode: `console_clear` -> `compile` -> open startup scene -> `playmode_enter` -> inspect logs -> `playmode_exit`). Always call `unity_pool_release` at the end |
| `unity_pool_doctor` | Clean orphan `Temp/UnityLockfile`, engine side effects, or clear `taintedSlots` (`fix: true, clearTainted: true`) |
| `unity_pool_get_receipt` | Fetch an `AttestationReceipt v1.0.0` record by `receiptId` from the external tamper-evident JSONL store |

### Example MCP Payload (`unity_pool_submit`)

```json
{
  "repo": "/abs/path/to/your/unity-project",
  "slot": "auto",
  "mode": "headless",
  "hashIgnorePaths": [".agents/workspace/", "docs/", "AGENTS.md", "README.md"],
  "crlfTolerantPaths": ["ProjectSettings/ProjectSettings.asset"],
  "steps": [
    { "operation": "compile", "checkId": "unity.compile" },
    { "operation": "test_editmode", "checkId": "unity.editmode", "params": { "groupNames": "MyProject.EditorTests" } }
  ]
}
```

Standardized `operation` values: `compile`, `test_editmode`, `test_playmode`, `build_player_compile` (`params: { target: "Android" }`, persistent UniCLI driver only), `playmode_enter`, `playmode_exit`, `refresh`, `console_clear`, `console_get_log`.

### Long Steps, GPU Availability, Builds, and Drift

- **Step timeout**: each step gets 240 s unless it sets `timeoutMs`. For long first imports, builds or big test runs pass `stepTimeoutMs` on `unity_pool_run` / `unity_pool_submit` (CLI: `--step-timeout <seconds>`), or `timeoutMs` on a structured step. `waitSec` / `--wait` only bounds the queue wait for a slot.
- **Which routes have a GPU** (headless mode):

  | Route | Graphics device |
  |---|---|
  | `compile`, `refresh`, `test_editmode`, `custom` (`executeMethod`) with `unity-cli` / `batch-execute` | none (`-nographics`): fine for compiling, logic tests and editor build methods, not for rendering checks |
  | `test_playmode` with `unity-cli` / `batch-execute` | started without `-nographics`, so a graphics device is created; record the device in your test if it matters |
  | UniCLI persistent Editor in headless mode | none (`-batchmode -nographics`) |
  | `mode: "gui"` | the user's open Editor |

  A built player is a separate process: launch it yourself and check its own exit code and output.
- **Player builds** with `unity-cli` / `batch-execute`: use `{ "operation": "custom", "params": { "executeMethod": "MyCompany.BuildScript.BuildWindows" } }` where the static Editor method calls `BuildPipeline.BuildPlayer` and throws when `BuildReport.summary.result` is not `Succeeded` (an exception makes the batch Editor exit non-zero). Write the player outside the repo so the slot stays clean.
- **Drift fails the step on purpose**: the workspace hash is checked before and after every step, and a step that changes non-ignored files fails with `drifted: true` and the exact `driftedPaths` (the receipt could not prove what was tested otherwise). When Unity regenerates tracked files on first open (for example `Packages/packages-lock.json` or `ProjectSettings/*.asset`), commit the regenerated files in your repo, or add the paths to `hashIgnorePaths` (generated, non-semantic files) / `crlfTolerantPaths` (line-ending-only rewrites).
- **Hooks** (`.unity-pool.json`): `postInitHook` runs once after a worktree slot is created; `postSyncHook` runs after the slot fully mirrors the source (committed state, uncommitted diff, untracked files), so it can copy ignored assets into the slot.

---

## Fallback CLI

```bash
# Status
node ~/.agent-plugins/plugins/unity-pool/cli.mjs status --repo /abs/path/to/unity-project

# Headless compile (default driver: auto -> unity-cli / unicli / batch-execute)
node ~/.agent-plugins/plugins/unity-pool/cli.mjs run --repo /abs/path/to/unity-project \
  --slot auto --mode headless -- Compile

# Long steps (first import, a large EditMode suite): raise the per-step timeout to 1 hour
node ~/.agent-plugins/plugins/unity-pool/cli.mjs run --repo /abs/path/to/unity-project \
  --slot auto --mode headless --step-timeout 3600 -- Compile 'TestRunner.RunEditMode --groupNames MyProject.EditorTests'

# Doctor / clear quarantined slots
node ~/.agent-plugins/plugins/unity-pool/cli.mjs doctor --repo /abs/path/to/unity-project --clear-tainted

# Optional: install PATH enforcement shims (~/.local/bin/{unicli,unity-pool-mcp})
node ~/.agent-plugins/plugins/unity-pool/cli.mjs install-shims
```

---

## Audit Receipts (`AttestationReceipt v1.0.0`)

Every leased execution appends a SHA-256 hash-chained `AttestationReceipt v1.0.0` to the out-of-repo store (`%LOCALAPPDATA%/UnityPool/<repoKey>/receipts.jsonl` on Windows or `~/.local/share/UnityPool/<repoKey>/receipts.jsonl` on POSIX; override via `UNITY_POOL_RECEIPT_DIR`), recording workspace hash (`ws-hash/v1`), `hashPolicyDigest`, `correlation.challengeId`, and flattened test/compile metrics.
