#!/usr/bin/env python3
"""YN-279: a Claude Agent on an SSH machine whose connection drops, on an
isolated Core, through Core's HTTP API (the entries the UI uses).

Real: OpenSSH (a user-level sshd on 127.0.0.1 with its own host key,
authorized key and config in this lab; its sessions get HOME in the lab),
Core built from this checkout with its remote helper and Claude host
(remote-host.mjs), bridge.mjs with the pinned Agent SDK, and the installed
Claude Code CLI. A stand-in: the model, a local Anthropic Messages API
fixture (ANTHROPIC_BASE_URL) that asks for one Bash call per task; no
account and no model call. Not shown: a separate physical host. This is the
same host over loopback, so Core's Workspace MCP forward listens on 127.0.0.2
there (see the lab's ssh wrapper).

The network is lost by stopping sshd and the sessions it holds, and comes
back when it starts again. Nobody presses Reconnect or sends a message:
Core connects again by itself.

Checks:
- away: the network goes while Claude streams its answer; the rest of it and
  its approval arrive while no one is attached. When the network is back:
  the same session and Turn, the output from while away, the approval
  answerable; allowed, the call runs once; a second answer reaches nothing.
- restart: Core stops while Claude streams its answer; the rest of it and
  its approval arrive while Core is stopped. Started again, by itself: the
  same Turn and the approval, the output between said to be unknown (待核),
  not claimed; denied, the call never runs; once the Turn ends, that output
  is read from Claude's saved session.
- ended: the Turn ends while the network is gone. When it is back, the
  Turn shows how it ended, and the session goes on.
- close: SSH drops while an approval waits and the user closes the Agent:
  its host is told goodbye (by the Close, or by the connection Core made
  again first), denies the approval (never allows it) and ends.
- unreachable: the user closes the Agent while its machine can't be
  reached: the Agent says its host wasn't told; the approval still waits
  there, never allowed, and nothing connects again.
- crash: Claude's bridge on the machine is killed (SIGKILL) while an
  approval waits and Core is attached: not a drop. The Turn ends as
  unknown, the Agent says Claude ended there, nothing connects again by
  itself, and nothing is answered, run or sent again.

Usage: check.py <report.json>. Needs target/debug/yuzuno-workspace and
runtimes/claude/node_modules (npm ci). The lab goes under $TMPDIR, whose
path must be short: the host's Unix socket path stays under 104 bytes.
"""
import getpass
import json
import os
from pathlib import Path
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
REPORT_PATH = Path(sys.argv[1]).resolve()
LAB = Path(os.environ["TMPDIR"]) / "l"
DATA_ROOT = LAB / "d"
REMOTE_HOME = LAB / "h"
WORK = REMOTE_HOME / "work"
MARKS = LAB / "m"
NODE = shutil.which("node")
CLAUDE = shutil.which("claude")
REPORT = {"fixture": "Isolated Core and a user-level sshd on 127.0.0.1 (the same physical host), real bridge.mjs, "
                     "Agent SDK and Claude Code CLI; the model is a local Messages API stand-in; on loopback the "
                     "Workspace MCP reverse forward listens on 127.0.0.2 (lab ssh wrapper), the Claude host's SSH "
                     "session is unchanged",
          "checks": [], "versions": {}}
SCENARIOS = ("away", "restart", "ended", "close", "unreachable", "crash")
SSHD = {}


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(what, read, seconds=90):
    end = time.monotonic() + seconds
    last = None
    while time.monotonic() < end:
        last = read()
        if last:
            return last
        time.sleep(0.25)
    raise AssertionError(f"{what} did not happen")


# The model: one task per scenario. Its first answer says something, waits
# for the scenario's gate, then says more and asks for one Bash call; after
# the call's result it says it is done.
class Model:
    def __init__(self):
        self.gates = {name: threading.Event() for name in SCENARIOS}
        self.started = {name: threading.Event() for name in SCENARIOS}
        self.requests = []
        self.lock = threading.Lock()

    def log(self, entry):
        with self.lock:
            self.requests.append(entry)

    def count(self, scenario, kind):
        with self.lock:
            return sum(1 for r in self.requests if r.get("scenario") == scenario and r.get("kind") == kind)


MODEL = Model()


def scenario_of(body):
    raw = json.dumps(body.get("messages", []))
    return next((name for name in SCENARIOS if f"YN279-{name}" in raw), None)


def answers_a_call(body):
    messages = body.get("messages") or [{}]
    content = messages[-1].get("content")
    return isinstance(content, list) and any(isinstance(c, dict) and c.get("type") == "tool_result" for c in content)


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
        scenario = scenario_of(body) if body.get("tools") else None
        kind = None if scenario is None else ("result" if answers_a_call(body) else "task")
        MODEL.log({"path": self.path, "scenario": scenario, "kind": kind, "stream": bool(body.get("stream"))})
        message = {"id": "msg_" + uuid.uuid4().hex, "type": "message", "role": "assistant", "content": [],
                   "model": body.get("model", "claude-sonnet-4-6"), "stop_reason": None, "stop_sequence": None,
                   "usage": {"input_tokens": 10, "output_tokens": 0}}
        if not body.get("stream"):
            message.update(content=[{"type": "text", "text": "ok"}], stop_reason="end_turn")
            return self.json(message)
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        text = lambda index, said: [
            {"type": "content_block_start", "index": index, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": said}},
            {"type": "content_block_stop", "index": index}]
        end = lambda reason: [{"type": "message_delta", "delta": {"stop_reason": reason, "stop_sequence": None},
                               "usage": {"output_tokens": 5}}, {"type": "message_stop"}]
        if kind == "task":
            self.events([{"type": "message_start", "message": message}] + text(0, f"Starting {scenario}."))
            MODEL.started[scenario].set()
            MODEL.gates[scenario].wait(600)
            if scenario == "ended":
                return self.events(text(1, " Finished while away.") + end("end_turn"))
            call = {"command": f"echo ran >> {MARKS / scenario}", "description": "Mark the check"}
            self.events(text(1, f" While away, {scenario} goes on.") + [
                {"type": "content_block_start", "index": 2,
                 "content_block": {"type": "tool_use", "id": "toolu_" + uuid.uuid4().hex[:20], "name": "Bash", "input": {}}},
                {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": json.dumps(call)}},
                {"type": "content_block_stop", "index": 2}] + end("tool_use"))
        else:
            said = f"Done {scenario}." if scenario else "ok"
            self.events([{"type": "message_start", "message": message}] + text(0, said) + end("end_turn"))

    def json(self, value):
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def events(self, events):
        for event in events:
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
            self.wfile.flush()


def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kwargs)


def setup_ssh(model_port):
    """Keys, the sshd config and the client config with its ssh wrapper;
    returns the sshd process."""
    for folder in ("client", "sshd", "ssh", "bin"):
        (LAB / folder).mkdir(mode=0o700)
    run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(LAB / "client" / "key")])
    shutil.copy(LAB / "client" / "key.pub", LAB / "client" / "authorized_keys")
    os.chmod(LAB / "client" / "authorized_keys", 0o600)
    run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(LAB / "sshd" / "host_key")])
    port = free_port()
    environment = " ".join([f"HOME={REMOTE_HOME}", f"ANTHROPIC_BASE_URL=http://127.0.0.1:{model_port}",
                            "ANTHROPIC_API_KEY=yn279-local-fixture", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
                            "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false", "DISABLE_AUTOUPDATER=1"])
    (LAB / "sshd" / "sshd_config").write_text(f"""Port {port}
ListenAddress 127.0.0.1
HostKey {LAB / 'sshd' / 'host_key'}
AuthorizedKeysFile {LAB / 'client' / 'authorized_keys'}
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
UsePAM no
StrictModes no
PidFile {LAB / 'sshd' / 'sshd.pid'}
GatewayPorts clientspecified
SetEnv {environment}
LogLevel INFO
""")
    host_public = (LAB / "sshd" / "host_key.pub").read_text().split()
    (LAB / "ssh" / "known_hosts").write_text(f"[127.0.0.1]:{port} {host_public[0]} {host_public[1]}\n")
    (LAB / "ssh" / "config").write_text(f"""Host yuzuno-lab
  HostName 127.0.0.1
  Port {port}
  User {getpass.getuser()}
  IdentityFile {LAB / 'client' / 'key'}
  IdentitiesOnly yes
  UserKnownHostsFile {LAB / 'ssh' / 'known_hosts'}
  GlobalKnownHostsFile /dev/null
""")
    # Loopback only: Core's Workspace MCP forward (-R 127.0.0.1:<Core port>:…)
    # would listen on this same host's 127.0.0.1:<Core port>, the lab Core's
    # own. It listens on 127.0.0.2 instead (GatewayPorts clientspecified), and
    # the remote side's MCP client reaches the lab Core's port, which serves
    # the same MCP router (collaboration_mcp.rs). Nothing else is rewritten:
    # the Claude host's own SSH session is as Core makes it.
    (LAB / "bin" / "ssh").write_text(f"""#!/bin/sh
previous=
for arg do
  shift
  if [ "$previous" = "-R" ]; then
    case "$arg" in 127.0.0.1:*:127.0.0.1:*) arg="127.0.0.2:${{arg#127.0.0.1:}}" ;; esac
  fi
  set -- "$@" "$arg"
  previous=$arg
done
exec /usr/bin/ssh -F {LAB / 'ssh' / 'config'} "$@"
""")
    os.chmod(LAB / "bin" / "ssh", 0o755)
    start_sshd()
    # The machine's tools: Node and Claude Code in its data root's bin, which
    # the remote helper puts first on PATH.
    (DATA_ROOT / "bin").mkdir(parents=True, mode=0o700)
    os.chmod(DATA_ROOT, 0o700)
    os.symlink(NODE, DATA_ROOT / "bin" / "node")
    os.symlink(CLAUDE, DATA_ROOT / "bin" / "claude")
    WORK.mkdir(parents=True)
    MARKS.mkdir()
    REPORT["sshd"] = {"listen": f"127.0.0.1:{port}", "remoteHome": str(REMOTE_HOME), "dataRoot": str(DATA_ROOT)}


def start_sshd():
    """The network is back: sshd listens again."""
    log = (LAB / "sshd.log").open("ab")
    SSHD["process"] = subprocess.Popen(["/usr/bin/sshd", "-D", "-e", "-f", str(LAB / "sshd" / "sshd_config")], stdout=log, stderr=log)
    log.close()
    wait_for("sshd to answer", lambda: subprocess.run([str(LAB / "bin" / "ssh"), "-o", "BatchMode=yes", "-o", "ConnectTimeout=3",
                                                       "yuzuno-lab", "true"], capture_output=True, timeout=15).returncode == 0, 20)


def processes():
    """Every process here: pid -> (parent, arguments)."""
    found = {}
    for proc in Path("/proc").iterdir():
        if proc.name.isdigit():
            try:
                fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
                args = [a.decode(errors="replace") for a in (proc / "cmdline").read_bytes().split(b"\0") if a]
            except OSError:
                continue
            found[int(proc.name)] = (int(fields[1]), args)
    return found


def stop_sshd():
    """The network goes: sshd and every session it holds, Core's included
    (the processes under this sshd, never a Claude host, which the helper
    started in a session of its own)."""
    process = SSHD.pop("process")
    table = processes()
    tree, grown = {process.pid}, True
    while grown:
        grown = False
        for pid, (parent, _args) in table.items():
            if parent in tree and pid not in tree:
                tree.add(pid)
                grown = True
    for pid in sorted(tree - {process.pid}):
        args = " ".join(table[pid][1])
        assert "remote-host.mjs" not in args and "bridge.mjs" not in args, args
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    process.kill()
    process.wait(timeout=15)


class Core:
    """The Core built from this checkout, with its own data folder, home,
    port and PATH (whose `ssh` is the lab's wrapper)."""

    def __init__(self):
        self.port = free_port()
        self.process = None

    def start(self):
        for folder in ("core-home", "core-cwd", "core-tmp", "core-run", "web"):
            (LAB / folder).mkdir(mode=0o700, exist_ok=True)
        env = {"PATH": f"{LAB / 'bin'}:{Path(NODE).parent}:/usr/bin:/bin", "HOME": str(LAB / "core-home"),
               # Its SSH control sockets, if any, stay in the lab too (jobs/ssh_mux.rs).
               "TMPDIR": str(LAB / "core-tmp"), "XDG_RUNTIME_DIR": str(LAB / "core-run"), "LANG": "C.UTF-8",
               "YUZUNO_CLAUDE_BRIDGE": str(ROOT / "runtimes/claude/bridge.mjs")}
        log = (LAB / "core.log").open("ab")
        self.process = subprocess.Popen([str(ROOT / "target/debug/yuzuno-workspace"), "--port", str(self.port),
                                         "--data-dir", str(LAB / "core-data"), "--cwd", str(LAB / "core-cwd"),
                                         "--web-dir", str(LAB / "web")], stdout=log, stderr=log, env=env)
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

    def request(self, path, body=None, method=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json", "X-Yuzuno-Client": "desktop"})
        try:
            with urllib.request.urlopen(req, timeout=300) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            # Core's own words for a refusal, in the report.
            error.msg = f"{error.msg} on {method or ('POST' if data else 'GET')} {path}: {error.read().decode(errors='replace')[:600]}"
            raise

    def detail(self, agent):
        return self.request(f"/agents/{agent}")


CORE = Core()


def attach_processes():
    """Core's SSH sessions to an Agent's host: ssh whose remote command
    joins a socket under this lab's data root."""
    found = []
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            args = [a.decode(errors="replace") for a in (proc / "cmdline").read_bytes().split(b"\0") if a]
            fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
        except OSError:
            continue
        if args and args[0].endswith("ssh") and any("claude.sock" in a and str(DATA_ROOT) in a for a in args):
            found.append({"pid": int(proc.name), "ppid": int(fields[1]), "start": fields[19], "args": args})
    return found


def drop_ssh(agent, folder):
    """SSH drops: Core's own session to this Agent's host (its socket in
    `folder`) is killed, as a lost network ends it, once identified by its
    parent, start and arguments."""
    sessions = [p for p in attach_processes()
                if p["ppid"] == CORE.process.pid and any(str(folder / "claude.sock") in a for a in p["args"])]
    assert len(sessions) == 1, [p["pid"] for p in sessions]
    session = sessions[0]
    stat = Path(f"/proc/{session['pid']}/stat").read_text().rsplit(")", 1)[1].split()
    assert stat[19] == session["start"], "the process changed"
    os.kill(session["pid"], signal.SIGKILL)
    return wait_for("Core to see SSH end", lambda: (lambda d: d if d["agent"]["connectionState"] == "disconnected" else None)(CORE.detail(agent)))


def host_dirs():
    return {p.parent for p in (DATA_ROOT / "claude").glob("*/host.json")}


def host_state(folder):
    try:
        return json.loads((folder / "state.json").read_text())
    except (OSError, ValueError):
        return {}


def host_log(folder):
    try:
        return (folder / "host.log").read_text()
    except OSError:
        return ""


def host_events(folder):
    """The events the host logged, by name (its `detached` line also has a
    goodbye field: names, not text, are compared)."""
    return [json.loads(line)["event"] for line in host_log(folder).splitlines() if line.strip()]


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def answerable(d):
    return [p for p in d["pending"] if not p.get("stale") and p["params"].get("_responseSent") is not True]


def running_turn(d):
    turns = [t for t in d["turns"] if t["status"] == "inProgress"]
    return turns[-1]["id"] if turns else None


def turn(d, turn_id):
    return next(t for t in d["turns"] if t["id"] == turn_id)


def says(d, turn_id, text):
    return any(text in (item.get("text") or "") for item in turn(d, turn_id).get("items", []))


def marks(scenario):
    path = MARKS / scenario
    return path.read_text().splitlines() if path.exists() else []


def agent_on(machine, name):
    agent = CORE.request("/agents", {"name": name, "harness": "claude", "cwd": str(WORK), "model": "claude-sonnet-4-6",
                                     "machineId": machine})
    return agent["id"]


def send(agent, scenario):
    before = host_dirs()
    receipt = CORE.request(f"/agents/{agent}/messages", {"clientMessageId": str(uuid.uuid4()),
                                                          "text": f"YN279-{scenario}: run the check."})
    assert receipt.get("status") == "accepted", receipt
    folder = wait_for("the Agent's host", lambda: next(iter(host_dirs() - before), None), 60)
    return receipt["turnId"], folder


def check(name, body):
    started = time.monotonic()
    entry = {"name": name}
    try:
        if "process" not in SSHD:
            start_sshd()  # an earlier check failed while the network was gone
        entry.update(body())
        entry["ok"] = True
    except Exception as error:  # noqa: BLE001 - every failure is reported
        entry["ok"] = False
        entry["error"] = f"{type(error).__name__}: {error}"
    entry["seconds"] = round(time.monotonic() - started, 1)
    REPORT["checks"].append(entry)
    print(json.dumps({"check": name, "ok": entry["ok"], "error": entry.get("error")}), flush=True)


def network_gone(agent):
    stop_sshd()
    return wait_for("Core to see SSH end", lambda: (lambda d: d if d["agent"]["connectionState"] == "disconnected" else None)(CORE.detail(agent)))


def away(machine):
    agent = agent_on(machine, "yn279-away")
    turn_id, folder = send(agent, "away")
    wait_for("Claude to start answering", lambda: MODEL.started["away"].is_set(), 300)
    dropped = network_gone(agent)
    assert running_turn(dropped) == turn_id, "the Turn goes on there"
    assert dropped["agent"]["status"] == "uncertain", dropped["agent"]
    MODEL.gates["away"].set()
    held = wait_for("the approval to wait at the host", lambda: (lambda s: s if s.get("pendingCount") == 1 else None)(host_state(folder)), 120)
    assert not marks("away"), "nothing ran while away"
    assert "denied" not in host_events(folder), "the drop denied nothing"
    time.sleep(8)
    down = CORE.detail(agent)
    assert down["agent"]["connectionState"] != "connected", "nothing to connect to while the network is gone"
    assert "不会被代为批准或拒绝" in (down["agent"].get("error") or ""), down["agent"]
    start_sshd()
    taken = wait_for("Core to take the Turn up again by itself, with what Claude said while away",
                     lambda: (lambda d: d if answerable(d) and says(d, turn_id, "While away") else None)(CORE.detail(agent)), 180)
    assert taken["agent"]["connectionState"] == "connected", taken["agent"]
    assert running_turn(taken) == turn_id, "the same Turn"
    waiting = answerable(taken)
    assert len(waiting) == 1, waiting
    CORE.request(f"/requests/{waiting[0]['id']}/respond", {"response": {"decision": "allow"}})
    done = wait_for("the Turn to end", lambda: (lambda d: d if turn(d, turn_id)["status"] == "completed" else None)(CORE.detail(agent)), 120)
    try:
        CORE.request(f"/requests/{waiting[0]['id']}/respond", {"response": {"decision": "allow"}})
        second = "accepted, reached nothing"
    except urllib.error.HTTPError as error:
        second = f"refused: HTTP {error.code}"
    time.sleep(1)
    assert marks("away") == ["ran"], marks("away")
    assert MODEL.count("away", "task") == 1, "the task was never sent again"
    return {"turn": turn_id, "droppedError": dropped["agent"].get("error"), "heldAtHost": {k: held.get(k) for k in ("holding", "pendingCount", "attached")},
            "whileDown": {k: down["agent"].get(k) for k in ("connectionState", "status", "error")},
            "afterReconnectError": taken["agent"].get("error"), "secondAnswer": second, "ran": marks("away"),
            "final": [i.get("text") for i in turn(done, turn_id).get("items", []) if i.get("text")][-1:]}


def restart(machine):
    agent = agent_on(machine, "yn279-restart")
    turn_id, folder = send(agent, "restart")
    wait_for("Claude to start answering", lambda: MODEL.started["restart"].is_set(), 300)
    CORE.stop()
    left = attach_processes()
    for p in left:
        os.kill(p["pid"], signal.SIGKILL)
    # The rest of the answer and its approval come while Core is stopped.
    MODEL.gates["restart"].set()
    held = wait_for("the approval to wait at the host", lambda: (lambda s: s if s.get("holding") is True and s.get("pendingCount") == 1 else None)(host_state(folder)), 120)
    assert "denied" not in host_events(folder), "Core's stop denied nothing"
    CORE.start()
    taken = wait_for("Core to read the approval again by itself", lambda: (lambda d: d if answerable(d) else None)(CORE.detail(agent)), 180)
    assert running_turn(taken) == turn_id, "the same Turn"
    assert "待核" in (taken["agent"].get("error") or ""), taken["agent"]
    assert not says(taken, turn_id, "While away"), "what came while Core was stopped is not claimed"
    waiting = answerable(taken)
    assert len(waiting) == 1 and len(taken["pending"]) == 1, taken["pending"]
    CORE.request(f"/requests/{waiting[0]['id']}/respond", {"response": {"decision": "deny", "message": "not now"}})
    wait_for("the Turn to end", lambda: turn(CORE.detail(agent), turn_id)["status"] == "completed", 120)
    filled = wait_for("the gap to be read from Claude's saved session",
                      lambda: (lambda d: d if not d["agent"].get("error") else None)(CORE.detail(agent)), 60)
    assert says(filled, turn_id, "While away, restart goes on"), turn(filled, turn_id)
    time.sleep(1)
    assert not marks("restart"), "denied: never run"
    assert MODEL.count("restart", "task") == 1, "the task was never sent again"
    return {"turn": turn_id, "sessionsLeftAtStop": len(left), "heldAtHost": {k: held.get(k) for k in ("holding", "pendingCount", "attached")},
            "afterReconnectError": taken["agent"].get("error"),
            "itemsAfterReconnect": [i.get("text") for i in turn(taken, turn_id).get("items", []) if i.get("text")],
            "itemsAfterTurn": [i.get("text") for i in turn(filled, turn_id).get("items", []) if i.get("text")]}


def ended(machine):
    agent = agent_on(machine, "yn279-ended")
    turn_id, folder = send(agent, "ended")
    wait_for("Claude to start answering", lambda: MODEL.started["ended"].is_set(), 300)
    network_gone(agent)
    MODEL.gates["ended"].set()
    wait_for("the host to close the idle bridge", lambda: "bridgeEnded" in host_events(folder), 120)
    start_sshd()
    back = wait_for("Core to read how the Turn ended, by itself",
                    lambda: (lambda d: d if d["agent"]["connectionState"] == "connected" and turn(d, turn_id)["status"] != "inProgress" else None)(CORE.detail(agent)), 180)
    assert turn(back, turn_id)["status"] == "completed", turn(back, turn_id)["status"]
    assert says(back, turn_id, "Finished while away"), turn(back, turn_id)
    assert MODEL.count("ended", "task") == 1, "the task was never sent again"
    return {"turn": turn_id, "status": turn(back, turn_id)["status"], "agent": {k: back["agent"].get(k) for k in ("status", "error")}}


def close(machine):
    MODEL.gates["close"].set()
    agent = agent_on(machine, "yn279-close")
    turn_id, folder = send(agent, "close")
    wait_for("the approval", lambda: answerable(CORE.detail(agent)), 300)
    drop_ssh(agent, folder)
    pid = json.loads((folder / "host.json").read_text())["pid"]
    assert CORE.request(f"/agents/{agent}/close", {}).get("closedAt")
    closed = CORE.detail(agent)
    assert turn(closed, turn_id)["status"] != "inProgress", turn(closed, turn_id)
    wait_for("the host to end", lambda: not alive(pid), 60)
    events = host_events(folder)
    assert "goodbye" in events, host_log(folder)[-2000:]
    time.sleep(1)
    assert not marks("close"), "never allowed"
    # A connection that takes the Turn over reads its frames (`replayed`);
    # the Close's own goodbye after a drop (claude_find) reads none.
    taken_up = "replayed" in events
    return {"turn": turn_id, "turnStatus": turn(closed, turn_id)["status"], "takenUpBeforeClose": taken_up,
            "goodbyeBy": "the connection Core made again first" if taken_up else "the Close, through the helper's claude_find",
            "hostLog": events}


def unreachable(machine):
    MODEL.gates["unreachable"].set()
    agent = agent_on(machine, "yn279-unreachable")
    turn_id, folder = send(agent, "unreachable")
    wait_for("the approval", lambda: answerable(CORE.detail(agent)), 300)
    network_gone(agent)
    closed = CORE.request(f"/agents/{agent}/close", {})
    assert closed.get("closedAt"), closed
    assert "没能通知" in (closed.get("error") or ""), closed
    start_sshd()
    time.sleep(10)
    state = host_state(folder)
    assert state.get("holding") is True and state.get("attached") is False and state.get("pendingCount") == 1, state
    assert "denied" not in host_events(folder) and not marks("unreachable"), "never allowed, nothing answered"
    assert CORE.detail(agent)["agent"]["connectionState"] == "disconnected", "nothing connects a closed Agent"
    return {"turn": turn_id, "closedError": closed.get("error"), "hostState": {k: state.get(k) for k in ("holding", "attached", "pendingCount")}}


def crash(machine):
    MODEL.gates["crash"].set()
    agent = agent_on(machine, "yn279-crash")
    turn_id, folder = send(agent, "crash")
    wait_for("the approval", lambda: answerable(CORE.detail(agent)), 300)
    # The bridge the host started, identified by its parent and arguments.
    host = json.loads((folder / "host.json").read_text())["pid"]
    started = [json.loads(line) for line in host_log(folder).splitlines() if '"bridgeStarted"' in line]
    pid = started[-1]["pid"]
    args = Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace")
    parent = int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
    assert parent == host and "bridge.mjs" in args, (parent, host, args)
    os.kill(pid, signal.SIGKILL)
    ended_turn = wait_for("Core to see Claude end", lambda: (lambda d: d if d["agent"]["connectionState"] == "disconnected" else None)(CORE.detail(agent)), 60)
    assert turn(ended_turn, turn_id)["status"] == "outcomeUnknown", turn(ended_turn, turn_id)["status"]
    error = ended_turn["agent"].get("error") or ""
    assert "已经结束" in error and "signal SIGKILL" in error, error
    assert not answerable(ended_turn), ended_turn["pending"]
    assert not ended_turn["agent"].get("remote", {}).get("hostHolds"), ended_turn["agent"].get("remote")
    wait_for("the host to end", lambda: not alive(host), 60)
    time.sleep(10)
    later = CORE.detail(agent)
    assert later["agent"]["connectionState"] == "disconnected" and later["agent"].get("error") == error, later["agent"]
    events = host_events(folder)
    assert "denied" not in events and not marks("crash"), "nothing answered or run"
    assert MODEL.count("crash", "task") == 1, "the task was never sent again"
    # Not `error`: that key is the check's own failure.
    return {"turn": turn_id, "turnStatus": turn(ended_turn, turn_id)["status"], "agentError": error,
            "agentAfter10s": {k: later["agent"].get(k) for k in ("connectionState", "status")}, "hostLog": events}


def main():
    LAB.mkdir(mode=0o700)
    socket_path = DATA_ROOT / "claude" / ("0" * 24) / "claude.sock"
    assert len(os.fsencode(socket_path)) < 104, f"TMPDIR is too long for the host's socket: {socket_path}"
    for name, args in {"ssh": ["ssh", "-V"], "node": [NODE, "--version"], "claude": [CLAUDE, "--version"]}.items():
        out = subprocess.run(args, capture_output=True, text=True)
        REPORT["versions"][name] = (out.stdout or out.stderr).strip()
    sdk = ROOT / "runtimes/claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json"
    REPORT["versions"]["agentSdk"] = json.loads(sdk.read_text())["version"]
    server = ThreadingHTTPServer(("127.0.0.1", 0), ModelHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    setup_ssh(server.server_address[1])
    try:
        CORE.start()
        machine = CORE.request("/machines", {"name": "lab-loopback", "target": "yuzuno-lab", "codex": "codex",
                                             "defaultCwd": str(WORK), "dataRoot": str(DATA_ROOT), "contained": True})["id"]
        check("away", lambda: away(machine))
        check("restart", lambda: restart(machine))
        check("ended", lambda: ended(machine))
        check("close", lambda: close(machine))
        check("unreachable", lambda: unreachable(machine))
        check("crash", lambda: crash(machine))
    finally:
        for gate in MODEL.gates.values():
            gate.set()
        try:
            CORE.stop()
        except Exception as error:  # noqa: BLE001
            REPORT["coreStop"] = str(error)
        for folder in host_dirs():
            try:
                pid = json.loads((folder / "host.json").read_text())["pid"]
                args = Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace")
                if "remote-host.mjs" in args and str(folder) in args:
                    os.kill(pid, signal.SIGTERM)
            except (OSError, ValueError, KeyError):
                pass
        if "process" in SSHD:
            stop_sshd()
        server.shutdown()
        REPORT["modelRequests"] = MODEL.requests
        REPORT["coreLogTail"] = (LAB / "core.log").read_text(errors="replace")[-4000:] if (LAB / "core.log").exists() else ""
        REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
        REPORT_PATH.write_text(json.dumps(REPORT, indent=2, ensure_ascii=False) + "\n")
    failed = [c["name"] for c in REPORT["checks"] if not c["ok"]]
    print(json.dumps({"report": str(REPORT_PATH), "failed": failed}))
    sys.exit(1 if failed or len(REPORT["checks"]) != len(SCENARIOS) else 0)


if __name__ == "__main__":
    main()
