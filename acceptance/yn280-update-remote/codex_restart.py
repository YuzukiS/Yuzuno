#!/usr/bin/env python3
"""YN-280 evidence for remote Codex: what a Codex Agent on an SSH machine
keeps when its Core stops while a Turn waits for an approval, and what the
next Core takes back. Run before deciding whether a remote Codex Agent may
ride a Core update as a remote Claude one does.

Real: OpenSSH (YN-279's lab sshd on 127.0.0.1, its sessions given a lab
HOME), Core built from this checkout (target/debug), its remote helper, and
the installed Codex app-server, started on the machine by the helper as for
any remote Codex Agent. A stand-in: the model, a local Responses API fixture
(ANTHROPIC/OpenAI accounts are never used) that asks for one shell command
needing approval. Not shown: a separate physical host.

Records, without asserting beyond what the run must have to go on: the
app-server's instance and process across the stop, the thread and Turn the
next Core shows, the approvals it shows (and whether answerable), how many
times the command ran once answered, and how many times the model got the
task. Usage: codex_restart.py <report.json>; $TMPDIR must be short.
"""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import threading
import time
import urllib.error
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
REPORT_PATH = Path(sys.argv[1]).resolve()


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


lab = load("yn279_lab", ROOT / "acceptance/yn279-remote-claude/check.py")
LAB = lab.LAB
MARKS = LAB / "m"
CODEX = lab.shutil.which("codex")
REPORT = {"fixture": "Isolated Core (target/debug) and YN-279's user-level sshd on 127.0.0.1 (the same physical host); "
                     "the installed Codex app-server started on the machine by Core's helper; the model is a local "
                     "Responses API stand-in", "steps": [], "versions": {}, "providerRequests": []}


def step(name, **facts):
    REPORT["steps"].append({"step": name, "at": time.time(), **facts})
    print(json.dumps({"step": name}), flush=True)


# --- The model: one shell call needing approval, then a final answer -------

class Provider(BaseHTTPRequestHandler):
    lock = threading.Lock()

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        raw = json.dumps(body.get("input", []))
        tools = [t.get("name") or t.get("type") for t in body.get("tools", [])]
        task = "YN280-codex" in raw
        answered = '"function_call_output"' in raw or '"custom_tool_call_output"' in raw
        kind = "result" if task and answered else ("task" if task else None)
        with Provider.lock:
            REPORT["providerRequests"].append({"path": self.path, "kind": kind, "tools": tools})
        rid, mid = "resp_" + uuid.uuid4().hex, "msg_" + uuid.uuid4().hex
        if kind == "task":
            call = self.call(body)
            output = [call]
        else:
            text = "Done codex." if kind == "result" else "ok"
            output = [{"id": mid, "type": "message", "role": "assistant", "status": "completed",
                       "content": [{"type": "output_text", "text": text, "annotations": []}]}]
        response = {"id": rid, "object": "response", "status": "completed", "output": output,
                    "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}}
        events = [{"type": "response.created", "response": dict(response, status="in_progress", output=[])}]
        for index, item in enumerate(output):
            events.append({"type": "response.output_item.added", "output_index": index, "item": dict(item, status="in_progress")})
            events.append({"type": "response.output_item.done", "output_index": index, "item": item})
        events.append({"type": "response.completed", "response": response})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in events:
            self.wfile.write(("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode())
        self.wfile.flush()

    @staticmethod
    def call(body):
        """A shell command that needs the user's approval, in whichever shell
        tool this Codex offers."""
        names = {t.get("name"): t for t in body.get("tools", []) if t.get("name")}
        command = f"echo ran >> {MARKS / 'codex'}"
        escalate = {"sandbox_permissions": "require_escalated", "justification": "YN-280 lab: write the mark outside the workspace"}
        call_id = "call_" + uuid.uuid4().hex[:20]
        for name, arguments in (("shell_command", {"command": command, **escalate}),
                                ("shell", {"command": ["bash", "-lc", command], **escalate}),
                                ("exec_command", {"cmd": command, **escalate})):
            if name in names:
                return {"id": "fc_" + uuid.uuid4().hex, "type": "function_call", "status": "completed", "call_id": call_id,
                        "name": name, "arguments": json.dumps(arguments)}
        raise RuntimeError(f"no shell tool among {sorted(names)}")


# --- The lab ---------------------------------------------------------------

def runtime_record():
    """The app-server the helper started for the Agent (its runtime.json)."""
    found = list((lab.DATA_ROOT / "runtimes").glob("*/runtime.json"))
    return json.loads(found[0].read_text()) if len(found) == 1 else None


def codex_setup(provider_port):
    (lab.DATA_ROOT / "bin").mkdir(parents=True, exist_ok=True)
    os.symlink(CODEX, lab.DATA_ROOT / "bin" / "codex")
    home = lab.REMOTE_HOME / ".codex"
    home.mkdir(parents=True, mode=0o700)
    (home / "config.toml").write_text(f'''cli_auth_credentials_store = "file"
model_provider = "fixture"
model = "gpt-5.1-codex"
[model_providers.fixture]
name = "YN-280 lab fixture"
base_url = "http://127.0.0.1:{provider_port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
''')


def main():
    LAB.mkdir(mode=0o700)
    for name, args in {"ssh": ["ssh", "-V"], "codex": [CODEX, "--version"]}.items():
        out = lab.subprocess.run(args, capture_output=True, text=True)
        REPORT["versions"][name] = (out.stdout or out.stderr).strip()
    provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    model = ThreadingHTTPServer(("127.0.0.1", 0), lab.ModelHandler)  # the Claude stand-in sshd's SetEnv names
    threading.Thread(target=model.serve_forever, daemon=True).start()
    lab.setup_ssh(model.server_address[1])
    codex_setup(provider.server_address[1])
    core = lab.CORE
    ok = False
    try:
        core.start()
        machine = core.request("/machines", {"name": "lab-codex", "target": "yuzuno-lab", "codex": "codex",
                                             "defaultCwd": str(lab.WORK), "dataRoot": str(lab.DATA_ROOT)})["id"]
        agent = core.request("/agents", {"name": "yn280-codex", "harness": "codex", "cwd": str(lab.WORK),
                                         "model": "gpt-5.1-codex", "machineId": machine, "permissionPreset": "ask"})["id"]
        lab.wait_for("the Agent to connect", lambda: core.detail(agent)["agent"]["connectionState"] == "connected", 120)
        receipt = core.request(f"/agents/{agent}/messages", {"clientMessageId": str(uuid.uuid4()), "text": "YN280-codex: run the check."})
        assert receipt.get("status") == "accepted", receipt
        turn_id = receipt["turnId"]
        shown = lab.wait_for("the approval in the first Core", lambda: (lambda d: d if lab.answerable(d) else None)(core.detail(agent)), 180)
        before = runtime_record()
        step("approvalShown", turn=turn_id, thread=shown["agent"].get("threadId"), approval=lab.answerable(shown)[0]["id"],
             method=lab.answerable(shown)[0].get("method"), runtime={k: (before or {}).get(k) for k in ("instanceId", "pid")},
             turnStatus=lab.turn(shown, turn_id)["status"])

        core.stop()
        # Its SSH sessions to the machine (the tunnel, the Workspace MCP
        # forward), ended with it as a stopped Core's are; never the
        # app-server, which the helper started in a session of its own.
        left = []
        for pid, (parent, args) in lab.processes().items():
            if args and args[0].endswith("ssh") and str(LAB / "ssh" / "config") in args:
                left.append(pid)
                with contextlib.suppress(OSError):
                    os.kill(pid, signal.SIGKILL)
        time.sleep(5)
        alive = before is not None and lab.alive(before["pid"])
        step("coreStopped", sshLeft=len(left), appServerAlive=alive, marks=lab.marks("codex"))

        core.start()
        taken = lab.wait_for("the next Core to connect by itself",
                             lambda: (lambda d: d if d["agent"]["connectionState"] == "connected" else None)(core.detail(agent)), 180)
        time.sleep(8)  # what it takes up arrives as the app-server sends it
        after = core.detail(agent)
        record = runtime_record()
        waiting = lab.answerable(after)
        step("takenBack", thread=after["agent"].get("threadId"), sameThread=after["agent"].get("threadId") == shown["agent"].get("threadId"),
             runtime={k: (record or {}).get(k) for k in ("instanceId", "pid")},
             sameAppServer=bool(record and before and record.get("instanceId") == before.get("instanceId")),
             turns=[(t["id"], t["status"]) for t in after["turns"]], answerable=[(p["id"], p.get("method")) for p in waiting],
             pending=[(p["id"], p.get("method"), p.get("stale")) for p in after["pending"]], agentError=after["agent"].get("error"),
             agentStatus=after["agent"].get("status"))
        if waiting:
            core.request(f"/requests/{waiting[0]['id']}/respond", {"response": {"decision": "accept"}})
            done = lab.wait_for("the Turn to end", lambda: (lambda d: d if not any(t["status"] == "inProgress" for t in d["turns"]) else None)(core.detail(agent)), 120)
            try:
                core.request(f"/requests/{waiting[0]['id']}/respond", {"response": {"decision": "accept"}})
                second = "accepted, reached nothing"
            except urllib.error.HTTPError as error:
                second = f"refused: HTTP {error.code}"
            time.sleep(2)
            step("answered", second=second, marks=lab.marks("codex"), turns=[(t["id"], t["status"]) for t in done["turns"]])
        tasks = sum(1 for r in REPORT["providerRequests"] if r["kind"] == "task")
        REPORT["summary"] = {"modelTasks": tasks, "marks": lab.marks("codex")}
        ok = True
    except Exception as error:  # noqa: BLE001 - the failure is the report's
        REPORT["error"] = f"{type(error).__name__}: {error}"
        print(json.dumps({"error": REPORT["error"]}), flush=True)
    finally:
        with contextlib.suppress(Exception):
            core.stop()
        record = runtime_record()
        if record and lab.alive(record.get("pid", 0)):
            args = Path(f"/proc/{record['pid']}/cmdline").read_bytes().decode(errors="replace")
            if "app-server" in args:
                os.kill(record["pid"], signal.SIGTERM)
        if "process" in lab.SSHD:
            lab.stop_sshd()
        for pid, (_parent, args) in lab.processes().items():
            if args and args[0].endswith("ssh") and str(LAB / "ssh" / "config") in args:
                with contextlib.suppress(OSError):
                    os.kill(pid, signal.SIGTERM)
        provider.shutdown()
        model.shutdown()
        REPORT["ok"] = ok
        REPORT["coreLogTail"] = (LAB / "core.log").read_text(errors="replace")[-6000:] if (LAB / "core.log").exists() else ""
        REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
        REPORT_PATH.write_text(json.dumps(REPORT, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({"report": str(REPORT_PATH), "ok": ok}))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
