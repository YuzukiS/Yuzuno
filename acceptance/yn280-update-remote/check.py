#!/usr/bin/env python3
"""YN-280: a managed Core update while a Claude Agent on an SSH machine is
in a Turn waiting for an approval, and a Job runs on that machine, on an
isolated Core, through Core's HTTP API (the entries the UI uses).

Real: OpenSSH (YN-279's lab: a user-level sshd on 127.0.0.1 with its own
host key, authorized key and config; its sessions get HOME in the lab), the
update itself (two lab release bundles of this checkout's Core and update
helper, installed in a managed root; Apply runs the packaged helper, which
stops release A through its control socket and starts release B against
the same data), Core's remote helper and Claude host (remote-host.mjs),
bridge.mjs with the pinned Agent SDK and the installed Claude Code CLI, and
the Jobs helper on the machine. Stand-ins: the model, YN-279's local
Messages API fixture (no account and no model call), and the machine's
identity and limits for Jobs (a synthetic machine-id and no systemd user
manager, the limited mode, as the loopback Jobs tests give it). Not shown:
a separate physical host; this is the same host over loopback.

The check, with "Keep busy Claude sessions running through updates" on:
- before: the Agent's Turn is running and its approval waits in A; a Job
  runs on the machine. A Codex Agent on a second machine entry for the
  same sshd, under an SSH alias of its own (not contained: Codex is
  refused on a contained one) has a Turn
  waiting for a command's approval too, its app-server (the installed
  Codex) started there by Core's helper; its model is a local Responses
  API stand-in (codex_restart.py's).
- Apply: the update does not wait for that Turn (its approval is never
  answered before the switch, so a wait could not end); A closes its SSH
  session to the host without a goodbye; the host keeps the Turn and the
  approval, denying nothing.
- after: B, started by the update, takes the same Turn and the approval
  back by itself (nobody presses Reconnect or sends a message), the
  approval shown once; allowed, the call runs once and a second answer
  reaches nothing; the model got the task once. The Codex Turn likewise:
  B takes the same thread and Turn back from the same app-server, the
  approval shown once; accepted, the command runs once, a second answer is
  refused and the model got the task once. The Job is the same attempt,
  started once, and ends as it would have.

Usage: check.py <report.json> <target-dir>, with <target-dir> holding debug
builds of yuzuno-workspace and yuzuno-update-helper. Also needs
runtimes/claude/node_modules (npm ci) and runtimes/result-validator/
validator.mjs (npm --prefix web run build:result-validator). The lab's
sockets go under $TMPDIR, whose path must be short; the release bundles,
the managed root and Core's data go under YN280_UPDATE_DIR (a new folder).
"""
import contextlib
import getpass  # noqa: F401 - the YN-279 lab module needs it at import
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading
import time
import types
import urllib.error
import urllib.request
import uuid
from http.server import ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
REPORT_PATH = Path(sys.argv[1]).resolve()
TARGET = Path(sys.argv[2]).resolve()
DISK = Path(os.environ["YN280_UPDATE_DIR"]).resolve()


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# YN-279's lab, as it is on main: sshd, the model stand-in, the host's files.
lab = load("yn279_lab", ROOT / "acceptance/yn279-remote-claude/check.py")
lab.SCENARIOS = ("update",)
lab.MODEL = lab.Model()
LAB = lab.LAB
# codex_restart.py's Responses API stand-in (its own copy of the YN-279 lab
# module names the same folders, so its marks are the lab's).
codex = load("yn280_codex", ROOT / "acceptance/yn280-update-remote/codex_restart.py")
CODEX_ROOT = LAB / "dc"
CODEX_TARGET = "yuzuno-lab-codex"
REPORT = {"fixture": "Isolated managed Core (lab release bundles A and B of this checkout) and a user-level sshd on "
                     "127.0.0.1 (the same physical host), real update helper, remote helper, Claude host, bridge.mjs, "
                     "Agent SDK and Claude Code CLI; the model is YN-279's local Messages API stand-in; the machine's "
                     "Jobs identity and limits are synthetic (machine-id file, no systemd user manager: limited mode)",
          "steps": [], "versions": {}}


def step(name, **facts):
    REPORT["steps"].append({"step": name, "at": time.time(), **facts})
    print(json.dumps({"step": name} | {k: v for k, v in facts.items() if not isinstance(v, (dict, list))}), flush=True)


def until(what, read, seconds=120):
    """read() until it answers; Core's API between two Cores answers
    nothing or 5xx, which is waited through."""
    end = time.monotonic() + seconds
    last = None
    while time.monotonic() < end:
        try:
            value = read()
            if value:
                return value
        except (urllib.error.URLError, ConnectionError, TimeoutError, OSError) as error:
            last = error
        time.sleep(0.25)
    raise AssertionError(f"{what} did not happen (last error: {last})")


def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] == "Z":
            return None
        return {"pid": pid, "startTicks": int(fields[19]), "executable": str(Path(f"/proc/{pid}/exe").readlink())}
    except OSError:
        return None


# --- The machine's Jobs identity, as the loopback Jobs tests give it -------

def jobs_environment():
    (LAB / "jobs").mkdir(mode=0o700)
    (LAB / "jobs" / "machine-id").write_text("0123456789abcdef0123456789abcdef\n")
    (LAB / "jobs" / "capabilities.json").write_text('{"manager": false, "busctl": false, "delegated": [], "linger": false}')
    return " ".join([f"YUZUNO_JOBS_MACHINE_ID_FILE={LAB / 'jobs' / 'machine-id'}",
                     f"YUZUNO_JOBS_CAPABILITIES_FILE={LAB / 'jobs' / 'capabilities.json'}",
                     f"GIT_CEILING_DIRECTORIES={LAB}"])


def setup_ssh(model_port):
    """YN-279's sshd, its sessions also given the Jobs stand-ins."""
    start = lab.start_sshd

    def patched():
        config = LAB / "sshd" / "sshd_config"
        text = config.read_text()
        config.write_text(text.replace("SetEnv ", f"SetEnv {jobs_environment()} ", 1))
        lab.start_sshd = start
        start()
    lab.start_sshd = patched
    lab.setup_ssh(model_port)
    # The Codex machine is a second entry for the same sshd, under an alias of
    # its own. Each machine with an Agent makes Core's Workspace MCP forward
    # (-R 127.0.0.1:<Core port>:…), which YN-279's wrapper binds on
    # 127.0.0.2: two machine entries for one host would bind the same address
    # there, which separate machines never do. The alias's forward is bound on
    # 127.0.0.3; nothing else is rewritten.
    config = LAB / "ssh" / "config"
    host = config.read_text()
    config.write_text(host + host.replace("Host yuzuno-lab\n", f"Host {CODEX_TARGET}\n", 1))
    wrapper = LAB / "bin" / "ssh"
    text = wrapper.read_text()
    assert text.count('arg="127.0.0.2:') == 1, "YN-279's ssh wrapper changed"
    text = text.replace("previous=\n", f'bind=127.0.0.2\nfor arg do [ "$arg" = {CODEX_TARGET} ] && bind=127.0.0.3; done\nprevious=\n', 1)
    wrapper.write_text(text.replace('arg="127.0.0.2:', 'arg="$bind:', 1))


# --- Two lab releases of this checkout ------------------------------------

def claude_input():
    """runtimes/claude as a release carries it, with its installed SDK (no
    claude-agent-sdk.json, so Core runs it as it is) but without the SDK's
    platform CLI packages, which a remote machine never uses."""
    source = ROOT / "runtimes/claude"
    target = DISK / "inputs/claude"

    def ignore(folder, names):
        skip = {".bin"} | {n for n in names if n.startswith("claude-agent-sdk-") and Path(folder).name == "@anthropic-ai"}
        if Path(folder) == source:
            skip |= {n for n in names if n.endswith(".test.mjs") or n in ("README.md", ".gitignore", "cswap-claude", "cswap-run.py")}
        return skip
    shutil.copytree(source, target, ignore=ignore, symlinks=False)
    return target


def bundles():
    packager = load("package_release", ROOT / "tools/package-release.py")
    inputs = DISK / "inputs"
    (inputs / "licenses").mkdir(parents=True)
    for name in ("LICENSE", "THIRD_PARTY_NOTICES-core.txt", "rust-std-COPYRIGHT-library.html", "THIRD_PARTY_NOTICES-claude-runtime.txt"):
        (inputs / "licenses" / name).write_text("YN-280 lab fixture; not a release\n")
    (inputs / "web/licenses").mkdir(parents=True)
    (inputs / "web/index.html").write_text("<html><head></head><body><h1>YN-280 lab Workspace</h1></body></html>\n")
    (inputs / "web/licenses/THIRD_PARTY_NOTICES.txt").write_text("YN-280 lab fixture\n")
    (inputs / "notes.txt").write_text("YN-280 lab fixture; never published\n")
    claude = claude_input()
    # The debug binaries without their debug sections (the same code, a
    # tenth of the size), so registering a release copies and hashes it in
    # seconds rather than minutes.
    (inputs / "bin").mkdir()
    for name in ("yuzuno-workspace", "yuzuno-update-helper"):
        subprocess.run(["strip", "--strip-debug", "-o", str(inputs / "bin" / name), str(TARGET / name)], check=True)
    sha = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    made = []
    for letter in ("a", "b"):
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            packager.assemble(types.SimpleNamespace(
                core=inputs / "bin/yuzuno-workspace", helper=inputs / "bin/yuzuno-update-helper",
                licenses=inputs / "licenses", web=inputs / "web", claude=claude,
                # A development build carries no pinned validator (YN-22).
                result_validator=ROOT / "runtimes/result-validator", unpinned_validator=True,
                # Nor a widget runner, as releases before it (YN-296) did.
                without_runner=True,
                windows_helper=ROOT / "runtimes/windows-jobs", build_json=None,
                out=DISK / f"bundle-{letter}", notes_file=inputs / "notes.txt",
                release_id=f"yn280{letter}-{uuid.uuid4().hex[:8]}", version=f"YN-280 lab {letter.upper()}", git_sha=sha))
        made.append(json.loads(printed.getvalue()))
    return sha, made


# --- The managed Core ------------------------------------------------------

class ManagedCore(lab.Core):
    """Release A of the managed root, started as the documented command
    starts it, with the lab's PATH (its `ssh` is the lab's wrapper), HOME
    and TMPDIR; the update helper starts B with the same."""

    def __init__(self, managed, release):
        super().__init__()
        self.managed, self.release = managed, release
        self.data, self.cwd = DISK / "data", DISK / "work"

    def start(self):
        for folder in ("core-home", "core-tmp", "core-run"):
            (LAB / folder).mkdir(mode=0o700, exist_ok=True)
        self.cwd.mkdir(exist_ok=True)
        env = {"PATH": f"{LAB / 'bin'}:{Path(lab.NODE).parent}:/usr/bin:/bin", "HOME": str(LAB / "core-home"),
               "TMPDIR": str(LAB / "core-tmp"), "XDG_RUNTIME_DIR": str(LAB / "core-run"), "LANG": "C.UTF-8"}
        executable = self.managed / "releases" / self.release / "bin/yuzuno-workspace"
        log = (DISK / "core-a.log").open("ab")
        self.process = subprocess.Popen([str(executable), "--install-dir", str(self.managed), "--port", str(self.port),
                                         "--data-dir", str(self.data), "--cwd", str(self.cwd), "--codex", str(DISK / "no-codex")],
                                        cwd=self.cwd, stdin=subprocess.DEVNULL, stdout=log, stderr=log, env=env,
                                        start_new_session=True)
        log.close()
        until("Core A to answer", lambda: self.health().get("releaseId") == self.release, 120)

    def health(self):
        return self.request("/health")

    def request(self, path, body=None, method=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json", "X-Yuzuno-Client": "desktop"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            error.msg = f"{error.msg} on {method or ('POST' if data else 'GET')} {path}: {error.read().decode(errors='replace')[:600]}"
            raise

    def serving(self):
        """The Core process serving now, from the update's record."""
        state = json.loads((self.managed / "updates/state.json").read_text())
        return (state.get("operation") or {}).get("newProcess")

    def stop(self):
        """Whichever Core serves: A if no update replaced it, else B, once
        identified by its executable under this managed root."""
        if self.process and self.process.poll() is None:
            self.process.send_signal(signal.SIGTERM)
            self.process.wait(timeout=60)
            return
        try:
            process = self.serving()
        except (OSError, ValueError):
            return
        if process and identity(process["pid"]) == process and Path(process["executable"]).is_relative_to(self.managed / "releases"):
            os.kill(process["pid"], signal.SIGTERM)
            until("Core B to end", lambda: identity(process["pid"]) != process, 60)


# --- The check -------------------------------------------------------------

def job(core, task, machine, agent):
    """A Job on the machine, owned by `agent`, that runs through the
    switch: it notes each start, waits, then notes its end."""
    folder = lab.WORK / "job"
    folder.mkdir()
    submitted = core.request("/jobs", {"requestId": "yn280-update-job", "taskId": task, "agentId": agent, "name": "Runs through the update",
                                       "machineId": machine, "cwd": str(folder), "guardGit": False,
                                       "argv": ["/bin/sh", "-c", "echo started >> starts.txt; sleep 120; echo finished >> ends.txt"],
                                       "resources": {"cpuMillis": 200, "memoryMiB": 64}, "timeoutSeconds": 600})
    job_id = submitted.get("jobId") or submitted.get("id") or submitted["job"]["id"]
    running = until("the Job to run on the machine", lambda: (lambda j: j if j["status"] == "running" else None)(core.request(f"/jobs/{job_id}")), 120)
    return job_id, folder, running


def codex_runtime():
    """The app-server the helper started for the Codex Agent (its runtime.json)."""
    found = list((CODEX_ROOT / "runtimes").glob("*/runtime.json"))
    return json.loads(found[0].read_text()) if len(found) == 1 else {}


def codex_setup(provider_port):
    """The installed Codex for the machine's helper, and its config: the
    stand-in model, no account."""
    CODEX_ROOT.mkdir(mode=0o700)  # the helper refuses a data root others can read
    (CODEX_ROOT / "bin").mkdir(mode=0o700)
    os.symlink(codex.CODEX, CODEX_ROOT / "bin" / "codex")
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


def update(core, bundle_b, managed):
    machine = core.request("/machines", {"name": "lab-loopback", "target": "yuzuno-lab", "codex": "codex", "defaultCwd": str(lab.WORK),
                                         "dataRoot": str(lab.DATA_ROOT), "contained": True, "limitMode": "limited"})["id"]
    task = core.request("/collaboration/task_create", {"requestId": "yn280-update", "title": "YN-280 update lab", "status": "doing"})
    task_id = task.get("id") or task.get("taskId") or task["task"]["id"]

    agent = lab.agent_on(machine, "yn280-update")
    turn_id, folder = lab.send(agent, "update")
    until("Claude to start answering", lambda: lab.MODEL.started["update"].is_set(), 300)
    lab.MODEL.gates["update"].set()
    shown = until("the approval in A", lambda: (lambda d: d if lab.answerable(d) else None)(core.detail(agent)), 300)
    assert lab.running_turn(shown) == turn_id, "the Turn runs"
    host_pid = json.loads((folder / "host.json").read_text())["pid"]
    attach_a = [p for p in lab.attach_processes() if p["ppid"] == core.process.pid]
    assert len(attach_a) == 1, attach_a
    step("approvalShownInA", turn=turn_id, approval=lab.answerable(shown)[0]["id"], hostPid=host_pid,
         remote={k: shown["agent"].get("remote", {}).get(k) for k in ("hostResumable", "hostHolds")})

    codex_machine = core.request("/machines", {"name": "lab-codex", "target": CODEX_TARGET, "codex": "codex", "defaultCwd": str(lab.WORK),
                                               "dataRoot": str(CODEX_ROOT)})["id"]
    codex_agent = core.request("/agents", {"name": "yn280-codex", "harness": "codex", "cwd": str(lab.WORK), "model": "gpt-5.1-codex",
                                           "machineId": codex_machine, "permissionPreset": "ask"})["id"]

    def codex_connected():
        agent = core.detail(codex_agent)["agent"]
        assert agent["status"] != "error", f"the Codex Agent failed to connect: {agent.get('error')}"
        return agent["connectionState"] == "connected"
    until("the Codex Agent to connect", codex_connected, 180)
    receipt = core.request(f"/agents/{codex_agent}/messages", {"clientMessageId": str(uuid.uuid4()), "text": "YN280-codex: run the check."})
    assert receipt.get("status") == "accepted", receipt
    codex_turn = receipt["turnId"]
    codex_shown = until("the Codex approval in A", lambda: (lambda d: d if lab.answerable(d) else None)(core.detail(codex_agent)), 180)
    app_server = codex_runtime()
    step("codexApprovalShownInA", turn=codex_turn, thread=codex_shown["agent"].get("threadId"),
         approval=lab.answerable(codex_shown)[0]["id"], method=lab.answerable(codex_shown)[0].get("method"),
         status=codex_shown["agent"].get("status"), appServer={k: app_server.get(k) for k in ("instanceId", "pid")})

    job_id, job_folder, job_before = job(core, task_id, machine, agent)
    step("jobRunning", job=job_id, attempt=job_before.get("attempt"))

    handoff = core.request("/updates/handoff", {"enabled": True})
    prepared_id = core.request("/updates/prepare", {"releaseId": bundle_b})["operationId"]
    until("B to be prepared", lambda: (core.request("/updates").get("operation") or {}).get("phase") == "prepared", 180)
    old = identity(core.process.pid)
    applied = core.request("/updates/apply", {"releaseId": bundle_b, "requestId": str(uuid.uuid4())})
    step("applied", operation=applied.get("operationId"), prepared=prepared_id,
         handoff={k: (handoff.get("handoff") or handoff).get(k) for k in ("supported", "enabled")})
    seen = REPORT["blockersSeen"] = []
    waiting = {}

    def finished():
        status = core.request("/updates")
        now = time.monotonic()
        held = set()
        for blocker in status.get("blockers") or []:
            row = {k: blocker.get(k) for k in ("agentId", "name", "reason", "handoff", "rides", "waits")}
            if row not in seen:
                seen.append(row)
            if not blocker.get("handoff"):
                key = (blocker.get("agentId"), blocker.get("waits"), blocker.get("reason"))
                held.add(key)
                waiting.setdefault(key, now)
        for key in list(waiting):
            if key not in held:
                del waiting[key]
        # A blocker the update does not keep holds it until its deadline: say which, at once.
        stuck = [key for key, since in waiting.items() if now - since >= 60]
        assert not stuck, f"the update waits for what it should keep: {stuck}"
        phase = (status.get("operation") or {}).get("phase")
        return status if phase in ("complete", "rolledBack", "failed", "cancelled") else None
    final = until("the update to end", finished, 600)
    assert final["operation"]["phase"] == "complete", final["operation"]
    health = core.health()
    assert health["releaseId"] == bundle_b, health
    new = core.serving()
    assert old and identity(old["pid"]) is None, "A ended"
    assert new and identity(new["pid"]) == new and new["pid"] != old["pid"], new
    events = lab.host_events(folder)
    assert "goodbye" not in events and "denied" not in events, events
    assert lab.alive(host_pid), "the host stayed"
    step("switched", phase=final["operation"]["phase"], releaseId=health["releaseId"], oldPid=old["pid"], newPid=new["pid"],
         blockersSeen=seen, handoff=final.get("handoff"), hostEvents=events)

    taken = until("B to take the Turn and its approval back by itself",
                  lambda: (lambda d: d if lab.answerable(d) and d["agent"]["connectionState"] == "connected" else None)(core.detail(agent)), 240)
    assert lab.running_turn(taken) == turn_id, "the same Turn"
    waiting = lab.answerable(taken)
    assert len(waiting) == 1 and len(taken["pending"]) == 1, taken["pending"]
    assert not lab.marks("update"), "nothing ran before the answer"
    attach_b = [p for p in lab.attach_processes() if p["ppid"] == new["pid"]]
    step("takenBackByB", turn=turn_id, approval=waiting[0]["id"], attachSessionsOfB=len(attach_b),
         agentError=taken["agent"].get("error"), items=[i.get("text") for i in lab.turn(taken, turn_id).get("items", []) if i.get("text")])

    core.request(f"/requests/{waiting[0]['id']}/respond", {"response": {"decision": "allow"}})
    done = until("the Turn to end", lambda: (lambda d: d if lab.turn(d, turn_id)["status"] == "completed" else None)(core.detail(agent)), 180)
    try:
        core.request(f"/requests/{waiting[0]['id']}/respond", {"response": {"decision": "allow"}})
        second = "accepted, reached nothing"
    except urllib.error.HTTPError as error:
        second = f"refused: HTTP {error.code}"
    time.sleep(2)
    ran = lab.marks("update")
    assert ran == ["ran"], ran
    tasks = lab.MODEL.count("update", "task")
    assert tasks == 1, f"the model got the task {tasks} times"
    later = core.detail(agent)
    turns_after = [t["id"] for t in later["turns"]]
    step("answeredOnce", ran=ran, secondAnswer=second, modelTasks=tasks, turnStatus=lab.turn(done, turn_id)["status"],
         turns=turns_after, final=[i.get("text") for i in lab.turn(done, turn_id).get("items", []) if i.get("text")][-2:])

    codex_taken = until("B to take the Codex Turn and its approval back by itself",
                        lambda: (lambda d: d if lab.answerable(d) and d["agent"]["connectionState"] == "connected" else None)(core.detail(codex_agent)), 240)
    after = codex_runtime()
    assert codex_taken["agent"].get("threadId") == codex_shown["agent"].get("threadId"), "the same thread"
    assert lab.turn(codex_taken, codex_turn)["status"] == "inProgress", "the same Turn"
    assert after.get("instanceId") == app_server.get("instanceId") and after.get("pid") == app_server.get("pid"), (app_server, after)
    codex_waiting = lab.answerable(codex_taken)
    assert len(codex_waiting) == 1 and len(codex_taken["pending"]) == 1, codex_taken["pending"]
    assert not lab.marks("codex"), "nothing ran before the answer"
    step("codexTakenBackByB", thread=codex_taken["agent"].get("threadId"), turn=codex_turn, approval=codex_waiting[0]["id"],
         appServer={k: after.get(k) for k in ("instanceId", "pid")}, agentError=codex_taken["agent"].get("error"))
    core.request(f"/requests/{codex_waiting[0]['id']}/respond", {"response": {"decision": "accept"}})
    codex_done = until("the Codex Turn to end", lambda: (lambda d: d if lab.turn(d, codex_turn)["status"] == "completed" else None)(core.detail(codex_agent)), 180)
    try:
        core.request(f"/requests/{codex_waiting[0]['id']}/respond", {"response": {"decision": "accept"}})
        codex_second = "accepted, reached nothing"
    except urllib.error.HTTPError as error:
        codex_second = f"refused: HTTP {error.code}"
    time.sleep(2)
    codex_ran = lab.marks("codex")
    assert codex_ran == ["ran"], codex_ran
    codex_tasks = sum(1 for r in codex.REPORT["providerRequests"] if r["kind"] == "task")
    assert codex_tasks == 1, f"the Codex model got the task {codex_tasks} times"
    step("codexAnsweredOnce", ran=codex_ran, secondAnswer=codex_second, modelTasks=codex_tasks,
         turnStatus=lab.turn(codex_done, codex_turn)["status"], turns=[t["id"] for t in codex_done["turns"]])

    ended = until("the Job to end", lambda: (lambda j: j if j["status"] not in ("queued", "running", "unknown") else None)(core.request(f"/jobs/{job_id}")), 240)
    starts = (job_folder / "starts.txt").read_text().splitlines()
    ends = (job_folder / "ends.txt").read_text().splitlines() if (job_folder / "ends.txt").exists() else []
    assert ended["status"] == "succeeded", ended.get("status")
    assert ended.get("attempt") == job_before.get("attempt"), (ended.get("attempt"), job_before.get("attempt"))
    assert starts == ["started"] and ends == ["finished"], (starts, ends)
    step("jobContinued", status=ended["status"], attempt=ended.get("attempt"), sameAttempt=True, starts=len(starts), ends=len(ends),
         startedAt=ended.get("startedAt"), finishedAt=ended.get("finishedAt"))


def main():
    assert not DISK.exists(), "use a new folder for YN280_UPDATE_DIR"
    DISK.mkdir(parents=True, mode=0o700)
    LAB.mkdir(mode=0o700)
    managed = DISK / "m"
    assert len(os.fsencode(managed / "updates/control.sock")) < 104, "YN280_UPDATE_DIR is too long for the control socket"
    assert len(os.fsencode(lab.DATA_ROOT / "claude" / ("0" * 24) / "claude.sock")) < 104, "TMPDIR is too long for the host's socket"
    for name, args in {"ssh": ["ssh", "-V"], "node": [lab.NODE, "--version"], "claude": [lab.CLAUDE, "--version"], "codex": [codex.CODEX, "--version"]}.items():
        out = subprocess.run(args, capture_output=True, text=True)
        REPORT["versions"][name] = (out.stdout or out.stderr).strip()
    REPORT["versions"]["agentSdk"] = json.loads((ROOT / "runtimes/claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json").read_text())["version"]
    sha, made = bundles()
    REPORT["releases"] = made
    REPORT["gitSha"] = sha
    REPORT["gitStatus"] = subprocess.run(["git", "-C", str(ROOT), "status", "--porcelain", "--untracked-files=no"],
                                         capture_output=True, text=True).stdout.splitlines()
    helper = DISK / "bundle-a/bin/yuzuno-update-helper"
    for index, bundle in enumerate(made):
        command = [str(helper), "register", "--install-dir", str(managed), "--bundle", bundle["path"],
                   "--manifest-sha256", bundle["manifestSha256"], "--reviewed-source", "YN-280 isolated lab fixture"]
        subprocess.run(command + (["--initialize"] if index == 0 else []), check=True, capture_output=True, timeout=600)
    server = ThreadingHTTPServer(("127.0.0.1", 0), lab.ModelHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    setup_ssh(server.server_address[1])
    provider = ThreadingHTTPServer(("127.0.0.1", 0), codex.Provider)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    codex_setup(provider.server_address[1])
    core = ManagedCore(managed, made[0]["releaseId"])
    lab.CORE = core
    ok = False
    try:
        core.start()
        step("coreA", releaseId=made[0]["releaseId"], pid=core.process.pid)
        update(core, made[1]["releaseId"], managed)
        ok = True
    except Exception as error:  # noqa: BLE001 - the failure is the report's
        REPORT["error"] = f"{type(error).__name__}: {error}"
        print(json.dumps({"error": REPORT["error"]}), flush=True)
    finally:
        for gate in lab.MODEL.gates.values():
            gate.set()
        try:
            core.stop()
        except Exception as error:  # noqa: BLE001
            REPORT["coreStop"] = str(error)
        for folder in lab.host_dirs():
            try:
                pid = json.loads((folder / "host.json").read_text())["pid"]
                args = Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace")
                if "remote-host.mjs" in args and str(folder) in args:
                    os.kill(pid, signal.SIGTERM)
            except (OSError, ValueError, KeyError):
                pass
        # The Codex app-server the helper started, by its record and arguments.
        record = codex_runtime()
        if record and lab.alive(record.get("pid", 0)):
            args = Path(f"/proc/{record['pid']}/cmdline").read_bytes().decode(errors="replace")
            if "app-server" in args:
                os.kill(record["pid"], signal.SIGTERM)
        if "process" in lab.SSHD:
            lab.stop_sshd()
        # ssh clients the Cores left (a shared connection's master), by
        # their executable and the lab's own config in their arguments.
        for pid, (_parent, args) in lab.processes().items():
            if args and args[0] in ("/usr/bin/ssh", "ssh") and str(LAB / "ssh" / "config") in args:
                with contextlib.suppress(OSError):
                    os.kill(pid, signal.SIGTERM)
        server.shutdown()
        provider.shutdown()
        REPORT["codexModelRequests"] = codex.REPORT["providerRequests"]
        REPORT["ok"] = ok
        REPORT["modelRequests"] = lab.MODEL.requests
        for name in ("core-a.log",):
            path = DISK / name
            REPORT[name] = path.read_text(errors="replace")[-4000:] if path.exists() else ""
        for path in sorted((managed / "updates").glob("*.log")):
            REPORT[path.name] = path.read_text(errors="replace")[-4000:]
        REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
        REPORT_PATH.write_text(json.dumps(REPORT, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({"report": str(REPORT_PATH), "ok": ok}))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
