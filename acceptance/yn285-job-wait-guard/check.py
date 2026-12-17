#!/usr/bin/env python3
"""YN-285: a Claude Agent's shell wait for its own Job is refused before it
starts, on an isolated Core, through Core's HTTP API and the real Claude
runtime.

Real: Core built from this checkout (its own data folder, home and port),
its Job runner (systemd user units; tiny Jobs that wait for a release file
the lab writes), the Workspace MCP that Claude Code calls, bridge.mjs with
the pinned Agent SDK and its PreToolUse hook, and the installed Claude Code
CLI. A stand-in: the model, a local Anthropic Messages API fixture
(ANTHROPIC_BASE_URL) that answers each step of each turn with a fixed tool
call or text; no account and no model call. Between Core and the bridge,
tee-bridge.mjs passes every line through and logs the ops Core sent and how
each job_waits was answered (names, versions, Core runs and Job IDs only).

Phases:
- submit: the model submits Job A (artifact checks/out.json) and, answering
  at once, asks for a background until-loop on that file, then the same loop
  in the foreground. Both are refused: no approval is asked, nothing runs.
- normal: while A runs, a one-time read of A's file, a wait for an unrelated
  file, a wait for a subprocess and an unrelated background command run, each
  after the approval the lab grants. Following A's log (named by its ID) is
  refused. Job B is submitted; a sleep before reading its log is refused. Then
  two reads of A's file that are no wait run: one after a quoted argument
  reading "sleep later", one after a sleep and other work (YN-285 lead check).
- mail-a: A is released and succeeds. Core's mail starts the next turn: the
  model reads it, runs the same until-loop (A has ended: it runs and ends at
  once) and writes its summary.
- mail-b: B is released and fails. Its mail turn reads it and job_get, and
  writes its summary.
- restart: the model submits Job C; Core restarts. In the next turn the wait
  for C is refused: the new runtime had C in its list before its prompt.
- old-bridge: Core restarts with this repository's base bridge, which has no
  hook and no job_waits. Core's list is answered `Unknown operation` once and
  not sent again; the same wait runs and ends when C is released, and C's mail
  turn summarises as before.

Usage: check.py <report.json> <old runtimes/claude dir>. Needs
target/debug/yuzuno-workspace, runtimes/claude/node_modules (npm ci), the
installed Claude Code CLI on PATH and the systemd user manager
(XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS) for the lab Core's Jobs. The lab
goes under .tmp/yn285/ of this checkout.
"""
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
REPORT_PATH = Path(sys.argv[1]).resolve()
OLD_RUNTIME = Path(sys.argv[2]).resolve()
LAB = ROOT / ".tmp" / "yn285" / ("lab-" + uuid.uuid4().hex[:8])
WORK = LAB / "work"
MARKS = LAB / "marks"
DATA = LAB / "core-data"
OPS = LAB / "bridge-ops.jsonl"
NODE = shutil.which("node")
CLAUDE = shutil.which("claude")
MODEL_NAME = "claude-sonnet-4-6"
NEW_BRIDGE = ROOT / "runtimes/claude/bridge.mjs"
REPORT = {"fixture": "Isolated Core built from this checkout with its own data folder, home and port; real Job runner "
                     "(systemd user units), Workspace MCP, bridge.mjs with the pinned Agent SDK and the installed Claude "
                     "Code CLI; the model is a local Messages API stand-in that answers each step with a fixed call",
          "phases": [], "versions": {}}
MAIL = "[Yuzuno Core · automatic normal mail]"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(what, read, seconds=120):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = read()
        if value:
            return value
        time.sleep(0.25)
    raise AssertionError(f"{what} did not happen")


def marks(name):
    path = MARKS / name
    return path.read_text().splitlines() if path.exists() else []


def text_of(content):
    if isinstance(content, str):
        return content
    out = []
    for block in content or []:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text":
            out.append(block.get("text", ""))
        elif block.get("type") == "tool_result":
            out.append(text_of(block.get("content")))
    return "\n".join(out)


# --- The stand-in model ------------------------------------------------------

class Model:
    """Each turn's prompt names its script; each tool result moves it one step.
    Job IDs come from the job_submit results, as a model reads them."""

    def __init__(self):
        self.lock = threading.Lock()
        self.requests = []
        self.jobs = {}  # label -> Job ID
        self.when_done = {}  # label -> whenDone
        self.results = []  # every tool result seen: label, error, text

    def note(self, entry):
        with self.lock:
            self.requests.append(entry)

    def result(self, label):
        with self.lock:
            found = [r for r in self.results if r["label"] == label]
        return found[-1] if found else None


MODEL = Model()


def log_path(label):
    return str(DATA / "jobs" / MODEL.jobs.get(label, "unknown") / "log-0.bin")


def submit(label, release, then):
    """A job_submit call for a tiny Job that waits for the lab's release file."""
    return ("mcp__yuzuno__job_submit", {
        "requestId": f"yn285-lab-{label}", "taskId": "T-1", "name": f"lab {label}", "cwd": str(WORK),
        "argv": ["/bin/sh", "-c", f"while [ ! -e {release} ]; do sleep 0.2; done; {then}"],
        "resources": {"cpuMillis": 200, "memoryMiB": 64, "swapMiB": 0}, "guardGit": False, "timeoutSeconds": 900,
        **({"artifacts": [{"path": "checks/out.json", "format": "json"}]} if label == "a" else {}),
        **({"artifacts": [{"path": "checks/c.json", "format": "json"}]} if label == "c" else {})})


def bash(command, background=False, description="Lab step"):
    return ("Bash", {"command": command, "description": description, **({"run_in_background": True} if background else {})})


G0 = "echo ran >> {marks}/{name}; until [ -f checks/{file} ]; do sleep 30; done; cat checks/{file}"


def script(kind, prompt, tools, results):
    """The steps of a turn of this kind, as (label, tool, input) or text."""
    monitor = "Monitor" in tools
    if kind == "submit":
        return [("submitA",) + submit("a", "release-a", "mkdir -p checks; printf '{\"ok\":true}\\n' > checks/out.json"),
                ("g0bg",) + bash(G0.format(marks=MARKS, name="g0bg", file="out.json"), True, "Wait for the training result"),
                ("g0fg",) + bash(G0.format(marks=MARKS, name="g0fg", file="out.json"), False, "Wait for the training result"),
                "Core will mail me when Job A ends; ending this turn."]
    if kind == "normal":
        follow = (("followA", "Monitor", {"command": f"tail -f {log_path('a')}", "description": "Follow the training log",
                                          "timeout_ms": 60000}) if monitor
                  else ("followA",) + bash(f"tail -f {log_path('a')}", True, "Follow the training log"))
        return [("readA",) + bash("cat checks/out.json 2>/dev/null || echo not-yet"),
                ("otherFile",) + bash(f"until [ -e {MARKS}/ready ]; do sleep 0.2; done; echo ready >> {MARKS}/other-file"),
                ("child",) + bash(f"(echo child >> {MARKS}/child) & wait $!"),
                ("otherBg",) + bash(f"echo bg >> {MARKS}/other-bg; sleep 1", True),
                follow,
                ("submitB",) + submit("b", "release-b", "echo 'B stops here'; exit 3"),
                ("sleepB",) + bash(f"sleep 20; cat {log_path('b')}", True, "Read the evaluation log later"),
                ("quotedArg",) + bash(f'printf "%s\\n" "sleep later" >> {MARKS}/quoted-arg; cat checks/out.json 2>/dev/null || echo not-yet'),
                ("sleepWork",) + bash(f"sleep 1; touch {MARKS}/sleep-work; cat checks/out.json 2>/dev/null || echo not-yet"),
                "Unrelated work is done; B and A will mail me."]
    if kind == "mail":
        mail = next((r for r in results if r["label"].startswith("peerRead")), None)
        about = None
        if mail:
            for label in ("a", "b", "c"):
                if MODEL.jobs.get(label) and MODEL.jobs[label] in mail["text"]:
                    about = label
        after = re.search(r"afterSeq=(\d+)", prompt)
        first = [("peerRead", "mcp__yuzuno__peer_read", {"priority": "normal", "afterSeq": int(after.group(1)) if after else 0,
                                                        "limit": 50})]
        if about == "a":
            return first + [("readAfterA",) + bash("until [ -f checks/out.json ]; do sleep 1; done; cat checks/out.json"),
                            "Summary: Job A succeeded; checks/out.json reads " + (MODEL.result("readAfterA") or {}).get("text", "").strip()]
        if about == "b":
            return first + [("getB", "mcp__yuzuno__job_get", {"jobId": MODEL.jobs["b"]}),
                            "Summary: Job B failed (exit 3); its log says why."]
        if about == "c":
            return first + ["Summary: Job C succeeded; checks/c.json is there."]
        return first + ["Mail read; nothing of mine in it."]
    if kind == "rsubmit":
        return [("submitC",) + submit("c", "release-c", "mkdir -p checks; printf '{\"ok\":true}\\n' > checks/c.json"),
                "Core will mail me when Job C ends."]
    if kind == "after":
        return [("g0Restart",) + bash(G0.format(marks=MARKS, name="g0-restart", file="c.json"), True, "Wait for Job C"),
                "Ending this turn."]
    if kind == "old":
        return [("g0Old",) + bash(f"echo ran >> {MARKS}/g0-old; until [ -f checks/c.json ]; do sleep 1; done; cat checks/c.json",
                                  False, "Wait for Job C"),
                "Job C's file is there."]
    return ["ok"]


KINDS = [("YN285-SUBMIT", "submit"), ("YN285-NORMAL", "normal"), ("YN285-RSUBMIT", "rsubmit"), ("YN285-AFTER", "after"),
         ("YN285-OLD", "old"), (MAIL, "mail")]


def turn_state(messages):
    """The current turn's kind, prompt and the tool results since it, in order.
    A turn starts at a prompt of the lab's or Core's mail notice; any other
    user text (Claude Code's note that a background command ended) is not a
    new script."""
    prompt_at = None
    for index, message in enumerate(messages):
        content = message.get("content")
        if message.get("role") == "user" and not (isinstance(content, list) and any(
                isinstance(b, dict) and b.get("type") == "tool_result" for b in content)) \
                and any(marker in text_of(content) for marker, _ in KINDS):
            prompt_at = index
    if prompt_at is None:
        return None, "", []
    prompt = text_of(messages[prompt_at].get("content"))
    kind = next((k for marker, k in KINDS if marker in prompt), "other")
    results = []
    for message in messages[prompt_at + 1:]:
        content = message.get("content")
        if message.get("role") != "user" or not isinstance(content, list):
            continue
        for block in content:
            if isinstance(block, dict) and block.get("type") == "tool_result":
                tool_id = block.get("tool_use_id", "")
                label = tool_id.split("_")[2] if tool_id.startswith("toolu_yn285_") else tool_id
                results.append({"label": label, "error": bool(block.get("is_error")), "text": text_of(block.get("content"))})
    return kind, prompt, results


def take_result(result):
    """Job IDs and whenDone from job_submit results, kept once."""
    with MODEL.lock:
        if not any(r["label"] == result["label"] and r["text"] == result["text"] for r in MODEL.results):
            MODEL.results.append({k: result[k] for k in ("label", "error", "text")} | {"at": time.time()})
    if result["label"].startswith("submit") and not result["error"]:
        label = result["label"][-1].lower()
        try:
            # Claude Code may append a note (a system reminder) after the JSON.
            answer = json.JSONDecoder().raw_decode(result["text"].lstrip())[0]
            MODEL.jobs[label] = answer["id"]
            MODEL.when_done[label] = answer.get("whenDone")
        except (ValueError, KeyError, TypeError):
            found = re.search(r"yuzuno-job-([0-9a-f-]{36})\.service", result["text"])
            if found:
                MODEL.jobs[label] = found.group(1)


class ModelHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(404)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"type":"error","error":{"type":"not_found_error","message":"not here"}}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        if "count_tokens" in self.path:
            return self.json({"input_tokens": 10})
        tools = [t.get("name") for t in body.get("tools") or [] if isinstance(t, dict)]
        message = {"id": "msg_" + uuid.uuid4().hex, "type": "message", "role": "assistant", "content": [],
                   "model": body.get("model", MODEL_NAME), "stop_reason": None, "stop_sequence": None,
                   "usage": {"input_tokens": 10, "output_tokens": 0}}
        main = "Bash" in tools
        kind, prompt, results = turn_state(body.get("messages") or []) if main else (None, "", [])
        for result in results:
            take_result(result)
        answer = "ok"
        if main and kind:
            steps = script(kind, prompt, tools, results)
            answer = steps[min(len(results), len(steps) - 1)]
        entry = {"at": time.time(), "main": main, "kind": kind, "step": len(results), "stream": bool(body.get("stream")),
                 "lastResult": ({k: results[-1][k] for k in ("label", "error")} | {"text": results[-1]["text"][:2000]}) if results else None,
                 "answer": answer[0] if isinstance(answer, tuple) else answer[:200],
                 "tool": answer[1] if isinstance(answer, tuple) else None,
                 "deferred": [t.get("name") for t in body.get("tools") or [] if isinstance(t, dict) and t.get("defer_loading")][:20] if main else None}
        if main:
            entry["tools"] = sorted(tools)[:60] if not MODEL.requests else None
        MODEL.note(entry)
        if not body.get("stream"):
            message.update(content=[{"type": "text", "text": answer if isinstance(answer, str) else "ok"}], stop_reason="end_turn")
            return self.json(message)
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        events = [{"type": "message_start", "message": message}]
        if isinstance(answer, tuple):
            label, tool, tool_input = answer
            events += [{"type": "content_block_start", "index": 0, "content_block": {
                           "type": "tool_use", "id": f"toolu_yn285_{label}_{uuid.uuid4().hex[:12]}", "name": tool, "input": {}}},
                       {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps(tool_input)}},
                       {"type": "content_block_stop", "index": 0}]
            stop = "tool_use"
        else:
            events += [{"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                       {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": answer}},
                       {"type": "content_block_stop", "index": 0}]
            stop = "end_turn"
        events += [{"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 5}},
                   {"type": "message_stop"}]
        for event in events:
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
            self.wfile.flush()

    def json(self, value):
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


# --- The lab Core --------------------------------------------------------------

class Core:
    def __init__(self, model_port):
        self.port = free_port()
        self.model_port = model_port
        self.process = None

    def start(self, bridge):
        env = {"PATH": f"{Path(NODE).parent}:{Path(CLAUDE).parent}:/usr/local/bin:/usr/bin:/bin",
               "HOME": str(LAB / "home"), "CLAUDE_CONFIG_DIR": str(LAB / "home" / ".claude"), "LANG": "C.UTF-8",
               "TMPDIR": str(LAB / "core-tmp"),
               "XDG_RUNTIME_DIR": os.environ["XDG_RUNTIME_DIR"], "DBUS_SESSION_BUS_ADDRESS": os.environ["DBUS_SESSION_BUS_ADDRESS"],
               "YUZUNO_CLAUDE_BRIDGE": str(HERE / "tee-bridge.mjs"), "YN285_BRIDGE_TARGET": str(bridge),
               "YN285_BRIDGE_LOG": str(OPS),
               "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{self.model_port}", "ANTHROPIC_API_KEY": "yn285-local-fixture",
               "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "ENABLE_TOOL_SEARCH": "false"}
        log = (LAB / "core.log").open("ab")
        self.process = subprocess.Popen([str(ROOT / "target/debug/yuzuno-workspace"), "--port", str(self.port),
                                         "--data-dir", str(DATA), "--cwd", str(WORK), "--web-dir", str(LAB / "web")],
                                        stdout=log, stderr=log, env=env)
        log.close()

        def up():
            if self.process.poll() is not None:
                raise AssertionError("Core exited: " + (LAB / "core.log").read_text()[-3000:])
            try:
                return self.request("/health") is not None
            except OSError:
                return False
        wait_for("Core to listen", up, 60)

    def stop(self):
        if self.process:
            self.process.send_signal(signal.SIGTERM)
            self.process.wait(timeout=60)
            self.process = None

    def request(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api{path}", data=data,
                                     headers={"Content-Type": "application/json", "X-Yuzuno-Client": "desktop"})
        try:
            with urllib.request.urlopen(req, timeout=120) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            error.msg = f"{error.msg} on {path}: {error.read().decode(errors='replace')[:600]}"
            raise


CORE = None
APPROVED = []


def approver(agent, stop):
    """Grants every approval Claude asks for, and keeps what it was for: a
    refused call never asks one."""
    while not stop.is_set():
        try:
            d = CORE.request(f"/agents/{agent}")
            for p in d.get("pending", []):
                params = p.get("params") or {}
                if p.get("stale") or params.get("_responseSent") is True or any(a["id"] == p["id"] for a in APPROVED):
                    continue
                tool_input = params.get("input") or params.get("toolInput") or {}
                APPROVED.append({"id": p["id"], "tool": params.get("toolName"), "command": tool_input.get("command"),
                                 "at": time.time()})
                CORE.request(f"/requests/{p['id']}/respond", {"response": {"decision": "allow"}})
        except (OSError, AssertionError, ValueError):
            pass
        stop.wait(0.2)


def detail(agent):
    return CORE.request(f"/agents/{agent}")


def turn_of(d, turn_id):
    return next((t for t in d["turns"] if t["id"] == turn_id), None)


def turn_texts(turn):
    return [i.get("text") for i in turn.get("items", []) if i.get("type") == "agentMessage" and i.get("text")] or \
        [i.get("text") for i in turn.get("items", []) if i.get("text")]


def send(agent, text):
    receipt = CORE.request(f"/agents/{agent}/messages", {"clientMessageId": str(uuid.uuid4()), "text": text})
    assert receipt.get("status") == "accepted", receipt
    return receipt["turnId"]


def ended(agent, turn_id, seconds=180):
    d = wait_for(f"turn {turn_id} to end", lambda: (lambda d: d if (turn_of(d, turn_id) or {}).get("status") not in (None, "inProgress") else None)(detail(agent)), seconds)
    return turn_of(d, turn_id)


def mail_turn(agent, known, seconds=180):
    """The turn Core's mail started: a new one whose prompt is the mail notice."""
    def find():
        d = detail(agent)
        for t in d["turns"]:
            if t["id"] not in known and MAIL in json.dumps(t, ensure_ascii=False) and t.get("status") != "inProgress":
                return t
        return None
    return wait_for("a turn started by Core's mail", find, seconds)


def job(label):
    return CORE.request(f"/jobs/{MODEL.jobs[label]}")


def ops():
    return [json.loads(line) for line in OPS.read_text().splitlines() if line.strip()] if OPS.exists() else []


def list_before_prompt(turn_id):
    """The last list the bridge accepted before the prompt of this turn, and
    how long before it: a mail's turn must start with the ended Job gone."""
    log = ops()
    sent = next(o for o in log if o.get("op") == "send" and o.get("turnId") == turn_id)
    lists = {o["id"]: o for o in log if o.get("op") == "job_waits" and o["bridge"] == sent["bridge"]}
    taken = [o for o in log if o.get("answered") in lists and (o.get("result") or {}).get("accepted") and o["at"] <= sent["at"]
             and o["bridge"] == sent["bridge"]]
    last = lists[taken[-1]["answered"]]
    return last["jobs"], sent["at"] - taken[-1]["at"]


def phase(name, body):
    started = time.monotonic()
    entry = {"name": name}
    try:
        entry.update(body())
        entry["ok"] = True
    except Exception as error:  # noqa: BLE001 - every failure is reported
        entry["ok"] = False
        entry["error"] = f"{type(error).__name__}: {error}"
    entry["seconds"] = round(time.monotonic() - started, 1)
    REPORT["phases"].append(entry)
    print(json.dumps({"phase": name, "ok": entry["ok"], "error": entry.get("error")}), flush=True)
    return entry["ok"]


def refused(label):
    result = MODEL.result(label)
    assert result, f"no result for {label}"
    assert result["error"], f"{label} was not refused: {result['text'][:300]}"
    assert "Core mails you" in result["text"] and "nothing was started" in result["text"].lower(), result["text"][:600]
    return result["text"]


def ran(label):
    result = MODEL.result(label)
    assert result and not result["error"], f"{label} did not run: {result}"
    return result["text"]


def main():
    for folder in (WORK, MARKS, LAB / "home" / ".claude", LAB / "core-tmp", LAB / "web"):
        folder.mkdir(parents=True, mode=0o700)
    (MARKS / "ready").write_text("ready\n")
    for name, args in {"node": [NODE, "--version"], "claude": [CLAUDE, "--version"]}.items():
        out = subprocess.run(args, capture_output=True, text=True)
        REPORT["versions"][name] = (out.stdout or out.stderr).strip()
    sdk = ROOT / "runtimes/claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json"
    REPORT["versions"]["agentSdk"] = json.loads(sdk.read_text())["version"]
    REPORT["lab"] = str(LAB)
    server = ThreadingHTTPServer(("127.0.0.1", 0), ModelHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    global CORE
    CORE = Core(server.server_address[1])
    stop = threading.Event()
    try:
        CORE.start(NEW_BRIDGE)
        CORE.request("/jobs/budget", {"cpuMillis": 1000, "memoryMiB": 512, "swapMiB": 0})
        task = CORE.request("/collaboration/task_create", {"requestId": "yn285-lab", "title": "YN-285 lab: a training outcome",
                                                            "status": "doing"})
        REPORT["task"] = task.get("task", {}).get("id")
        agent = CORE.request("/agents", {"name": "yn285-lab", "harness": "claude", "cwd": str(WORK), "model": MODEL_NAME})["id"]
        threading.Thread(target=approver, args=(agent, stop), daemon=True).start()
        known = set()

        def submit_phase():
            turn_id = send(agent, "YN285-SUBMIT: submit the training Job and wait for its result.")
            known.add(turn_id)
            turn = ended(agent, turn_id)
            assert turn["status"] == "completed", turn["status"]
            background, foreground = refused("g0bg"), refused("g0fg")
            assert not marks("g0bg") and not marks("g0fg"), "a refused wait never ran"
            assert not [a for a in APPROVED if "until [ -f checks/out.json ]" in (a["command"] or "")], "no approval was asked"
            assert "background with ID" not in background, "no background task"
            submitted = MODEL.result("submitA")
            # The bridge had the list naming A before the model's next request,
            # which came right after the submit's answer.
            listed = [o for o in ops() if o.get("op") == "job_waits" and MODEL.jobs["a"] in (o.get("jobs") or [])]
            taken = [o for o in ops() if o.get("answered") in {l["id"] for l in listed} and (o.get("result") or {}).get("accepted")]
            next_request = next(r for r in MODEL.requests if r["kind"] == "submit" and r["step"] == 1)
            assert taken and taken[0]["at"] / 1000 <= next_request["at"], (taken, next_request["at"])
            return {"turn": turn_id, "jobA": MODEL.jobs["a"], "whenDone": MODEL.when_done.get("a"),
                    "submitResultHasWhenDone": '"whenDone"' in submitted["text"],
                    "listTakenBeforeNextModelRequestMs": round(next_request["at"] * 1000 - taken[0]["at"]),
                    "refusedBackground": background, "refusedForegroundSameText": foreground == background,
                    "jobAStatus": job("a")["status"], "final": turn_texts(turn)[-1:]}
        if not phase("submit", submit_phase):
            return

        def normal_phase():
            turn_id = send(agent, "YN285-NORMAL: meanwhile, do some unrelated work.")
            known.add(turn_id)
            turn = ended(agent, turn_id)
            assert turn["status"] == "completed", turn["status"]
            read = ran("readA")
            assert "not-yet" in read, read
            ran("otherFile"); ran("child"); ran("otherBg")
            wait_for("the unrelated waits to finish", lambda: marks("other-file") and marks("child") and marks("other-bg"), 30)
            follow = refused("followA")
            sleep_b = refused("sleepB")
            quoted, work = ran("quotedArg"), ran("sleepWork")
            assert "not-yet" in quoted and "not-yet" in work, (quoted, work)
            assert marks("quoted-arg") == ["sleep later"] and (MARKS / "sleep-work").exists(), "both ran"
            return {"turn": turn_id, "jobB": MODEL.jobs["b"], "whenDoneB": MODEL.when_done.get("b"),
                    "allowed": {"readA": read.strip()[:200], "otherFile": marks("other-file"), "child": marks("child"),
                                "otherBg": marks("other-bg"), "quotedArg": quoted.strip()[:200],
                                "sleepWork": work.strip()[:200]},
                    "approvals": [a["command"] for a in APPROVED],
                    "followTool": next(r["tool"] for r in MODEL.requests if r["kind"] == "normal" and r["step"] == 4),
                    "refusedFollow": follow, "refusedSleepThenLog": sleep_b, "jobAStatus": job("a")["status"]}
        if not phase("normal", normal_phase):
            return
        time.sleep(3)  # anything Claude starts by itself after the turn (a background task's end) settles

        def mail_a():
            known.update(t["id"] for t in detail(agent)["turns"])
            (WORK / "release-a").write_text("go\n")
            done = wait_for("Job A to end", lambda: (lambda j: j if j["status"] not in ("queued", "waiting", "starting", "running") else None)(job("a")), 120)
            turn = mail_turn(agent, known)
            known.add(turn["id"])
            assert turn["status"] == "completed", turn["status"]
            mail = MODEL.result("peerRead")
            assert MODEL.jobs["a"] in mail["text"], mail["text"][:500]
            after = ran("readAfterA")
            assert '"ok":true' in after.replace(" ", ""), after
            listed, ahead = list_before_prompt(turn["id"])
            assert MODEL.jobs["a"] not in listed, listed
            return {"jobA": done["status"], "mailTurn": turn["id"], "mailTurnText": turn_texts(turn)[-1:],
                    "untilLoopAfterEnd": after.strip(), "listAcceptedBeforeMailPrompt": listed, "aheadOfPromptMs": ahead}
        if not phase("mail-a", mail_a):
            return

        def mail_b():
            known.update(t["id"] for t in detail(agent)["turns"])
            (WORK / "release-b").write_text("go\n")
            done = wait_for("Job B to end", lambda: (lambda j: j if j["status"] not in ("queued", "waiting", "starting", "running") else None)(job("b")), 120)
            turn = mail_turn(agent, known)
            known.add(turn["id"])
            assert done["status"] == "failed", done["status"]
            assert turn["status"] == "completed", turn["status"]
            got = ran("getB")
            assert MODEL.jobs["b"] in got
            listed, ahead = list_before_prompt(turn["id"])
            assert MODEL.jobs["b"] not in listed, listed
            return {"jobB": done["status"], "reason": done.get("reason"), "mailTurn": turn["id"],
                    "mailTurnText": turn_texts(turn)[-1:], "listAcceptedBeforeMailPrompt": listed, "aheadOfPromptMs": ahead}
        if not phase("mail-b", mail_b):
            return

        def restart_phase():
            turn_id = send(agent, "YN285-RSUBMIT: submit the next Job.")
            known.add(turn_id)
            assert ended(agent, turn_id)["status"] == "completed"
            runs_before = {o.get("coreRun") for o in ops() if o.get("op") == "job_waits"}
            CORE.stop()
            CORE.start(NEW_BRIDGE)
            turn_id = send(agent, "YN285-AFTER: Core restarted; wait for Job C.")
            known.add(turn_id)
            turn = ended(agent, turn_id)
            assert turn["status"] == "completed", turn["status"]
            text = refused("g0Restart")
            assert not marks("g0-restart")
            # The new runtime's first op after start was its list, before the prompt.
            later = [o for o in ops() if o.get("op") in ("start", "job_waits", "send")]
            last_start = max(i for i, o in enumerate(later) if o["op"] == "start")
            after_start = later[last_start + 1:]
            assert after_start[0]["op"] == "job_waits" and MODEL.jobs["c"] in after_start[0]["jobs"], after_start[:3]
            assert after_start[0]["coreRun"] not in runs_before, "a new Core run"
            return {"jobC": MODEL.jobs["c"], "jobCStatus": job("c")["status"], "afterStart": [o["op"] for o in after_start[:3]],
                    "newCoreRun": True, "refused": text}
        if not phase("restart", restart_phase):
            return

        def old_bridge():
            CORE.stop()
            first_old = len(ops())
            CORE.start(OLD_RUNTIME / "bridge.mjs")
            known.update(t["id"] for t in detail(agent)["turns"])
            turn_id = send(agent, "YN285-OLD: wait for Job C.")
            known.add(turn_id)
            wait_for("the wait to run under the old bridge", lambda: marks("g0-old"), 120)
            (WORK / "release-c").write_text("go\n")
            turn = ended(agent, turn_id)
            assert turn["status"] == "completed", turn["status"]
            ran("g0Old")
            done = wait_for("Job C to end", lambda: (lambda j: j if j["status"] not in ("queued", "waiting", "starting", "running") else None)(job("c")), 120)
            mail = mail_turn(agent, known)
            assert mail["status"] == "completed"
            old_ops = ops()[first_old:]
            sent = [o for o in old_ops if o.get("op") == "job_waits"]
            answers = [o for o in old_ops if "answered" in o]
            assert len(sent) == 1 and "Unknown operation" in (answers[0].get("error") or ""), (sent, answers)
            return {"jobC": done["status"], "waitRan": marks("g0-old"), "listsSentToOldBridge": len(sent),
                    "answer": answers[0].get("error"), "mailTurnText": turn_texts(mail)[-1:]}
        phase("old-bridge", old_bridge)
    finally:
        stop.set()
        for label in ("a", "b", "c"):
            (WORK / f"release-{label}").write_text("go\n")
        try:
            if CORE:
                CORE.stop()
        except Exception as error:  # noqa: BLE001
            REPORT["coreStop"] = str(error)
        server.shutdown()
        REPORT["jobs"] = MODEL.jobs
        REPORT["approved"] = APPROVED
        REPORT["modelRequests"] = MODEL.requests
        REPORT["bridgeOps"] = ops()
        REPORT["coreLogTail"] = (LAB / "core.log").read_text(errors="replace")[-4000:] if (LAB / "core.log").exists() else ""
        REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
        REPORT_PATH.write_text(json.dumps(REPORT, indent=2, ensure_ascii=False) + "\n")
    failed = [p["name"] for p in REPORT["phases"] if not p["ok"]]
    print(json.dumps({"report": str(REPORT_PATH), "failed": failed, "phases": len(REPORT["phases"])}))
    sys.exit(1 if failed or len(REPORT["phases"]) != 6 else 0)


if __name__ == "__main__":
    main()
