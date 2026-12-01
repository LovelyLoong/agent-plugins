---
name: unity-pool
description: >-
  Unity Editor & UniCLI concurrent lease pool MCP/CLI scheduler (unity-pool-mcp): safely run Unity compilation, EditMode/PlayMode tests, and GUI Play Mode validation across parallel AI agent sessions with machine-wide concurrency quotas and tamper-evident AttestationReceipt v1.0.0 proofs.
---

# Unity Pool — `unity-pool-mcp` Concurrent Lease Broker

`unity-pool-mcp` is a standalone, zero-dependency MCP Stdio Server and CLI that coordinates concurrent AI agent access to Unity Editor instances. It prevents workspace lock races, runaway popup Editor launches, memory exhaustion, and dirty worktree leakage.

> **Important (Global MCP Usage)**: When `unity-pool-mcp` is installed globally (e.g. under `~/.agent-plugins`), **always pass `repo: "<absolute-path-to-unity-project>"`** on every MCP tool call (`unity_pool_status`, `unity_pool_submit`, `unity_pool_run`, `unity_pool_acquire`, `unity_pool_exec`, `unity_pool_release`, `unity_pool_doctor`, `unity_pool_get_receipt`).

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

Standardized `operation` values: `compile`, `test_editmode`, `test_playmode`, `build_player_compile` (`params: { target: "Android" }`), `playmode_enter`, `playmode_exit`, `refresh`, `console_clear`, `console_get_log`.

---

## Fallback CLI

```bash
# Status
node ~/.agent-plugins/plugins/unity-pool/cli.mjs status --repo /abs/path/to/unity-project

# Headless compile (default driver: unicli; use --driver batch-execute if UniCLI is not installed)
node ~/.agent-plugins/plugins/unity-pool/cli.mjs run --repo /abs/path/to/unity-project \
  --slot auto --mode headless --driver unicli -- Compile

# Doctor / clear quarantined slots
node ~/.agent-plugins/plugins/unity-pool/cli.mjs doctor --repo /abs/path/to/unity-project --clear-tainted

# Optional: install PATH enforcement shims (~/.local/bin/{unicli,unity-pool-mcp})
node ~/.agent-plugins/plugins/unity-pool/cli.mjs install-shims
```

---

## Audit Receipts (`AttestationReceipt v1.0.0`)

Every leased execution appends a SHA-256 hash-chained `AttestationReceipt v1.0.0` to the out-of-repo store (`%LOCALAPPDATA%/UnityPool/<repoKey>/receipts.jsonl` on Windows or `~/.local/share/UnityPool/<repoKey>/receipts.jsonl` on POSIX; override via `UNITY_POOL_RECEIPT_DIR`), recording workspace hash (`ws-hash/v1`), `hashPolicyDigest`, `correlation.challengeId`, and flattened test/compile metrics.
