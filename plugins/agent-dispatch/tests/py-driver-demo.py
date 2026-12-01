"""Cross-language Python workflow driver invoking tools/agent-wf/core/cli.mjs over stdin/stdout JSON."""
import json, os, subprocess, sys
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
CORE_CLI = TESTS_DIR.parent / "core" / "cli.mjs"
ATTEST_RUN = TESTS_DIR.parent / "core" / "attest-run.mjs"

def call_core(op: str, repo: str, payload: dict) -> dict:
    req = {"op": op, "repo": repo, "payload": payload}
    proc = subprocess.run(
        ["node", str(CORE_CLI), "--stdin-json"],
        input=json.dumps(req),
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
    )
    return json.loads(proc.stdout)

def main() -> None:
    repo = sys.argv[1]
    store_dir = sys.argv[2]
    slug = "py-e2e"

    init_res = call_core("init", repo, {"slug": slug})
    spec_path = Path(repo) / ".agents" / "workspace" / slug / "spec.md"
    spec_path.write_text("# Py Wire Task\n- [ ] C1: Implement feature and pass unit test\n", encoding="utf-8")

    empty_home = str(Path(store_dir) / "empty-home")
    plan = call_core("plan-dispatch", repo, {"slug": slug, "envOverride": {"AGENT_WF_HOME": empty_home}})
    action = plan["dispatchAction"]
    conf = call_core("confirm-dispatch", repo, {"slug": slug, "actionId": action["actionId"]})

    chg = action["contextSlice"]["requiredChecks"][0]["challengeId"]
    att_proc = subprocess.run(
        ["node", str(ATTEST_RUN), "--repo", repo, "--recipe", "js.unit", "--challenge", chg, "--store-dir", store_dir],
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
    )
    receipt = json.loads(att_proc.stdout)["receipt"]

    review_path = Path(repo) / action["outputContract"]["outputPath"]
    review_path.write_text(json.dumps({
        "round": action["round"],
        "attemptId": action["attemptId"],
        "verdict": "PASS",
        "attestations": [receipt["receiptId"]],
        "checklist": [{"id": "C1", "status": "pass", "evidence": f"Verified via Python wire driver and {receipt['receiptId']}."}],
        "findings": [],
    }), encoding="utf-8")

    verdict = call_core("verify-output", repo, {"slug": slug, "resumeToken": action["resumeToken"], "storeDirs": {"attest-run": store_dir}})
    ready = call_core("check-ready", repo, {"slug": slug})

    assert init_res["ok"] and conf["ok"] and action["hostAdapterPayload"]["adapterId"] == "standalone-cli"
    assert verdict["decision"] == "allow" and ready["decision"] == "allow"
    print(json.dumps({
        "ok": True,
        "driver": "python",
        "dispatchAction": action,
        "receipt": receipt,
        "verifyVerdict": verdict,
        "readyVerdict": ready,
    }))

if __name__ == "__main__":
    main()
