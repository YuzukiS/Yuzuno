"""One-shot SSH helper; no resident Yuzuno worker or credential handling.

JSON request on stdin. Metadata responses are JSON; read returns bounded bytes.
Only an official app-server survives this helper's exit.
"""
import fcntl
import getpass
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
import uuid

MAX_FILE = 8 * 1024 * 1024
# A contained machine's session folders under its data root (remote.rs
# SESSION_FOLDERS): Claude's config, temporary files and the XDG folders.
SESSION_FOLDERS = (("CLAUDE_CONFIG_DIR", ("claude-config",)), ("TMPDIR", ("tmp",)),
                   ("XDG_CACHE_HOME", ("xdg", "cache")), ("XDG_CONFIG_HOME", ("xdg", "config")),
                   ("XDG_DATA_HOME", ("xdg", "data")), ("XDG_STATE_HOME", ("xdg", "state")))


def tool_path(request):
    """Where executables are found, Node and Claude Code included: the data
    root's bin and tools/*/bin (a machine can keep pinned tools there),
    Homebrew's (SSH non-login shells on macOS lack it), the session's own
    PATH, then ~/.local/bin, where Claude Code installs itself and which only
    login shells add."""
    folders = []
    try:
        root = data_root(request)
        folders += [str(root / "bin")] + sorted(str(p) for p in (root / "tools").glob("*/bin"))
    except (ValueError, OSError):
        pass
    folders += [p for p in ("/opt/homebrew/bin", "/usr/local/bin") if os.path.isdir(p)]
    folders += [os.environ.get("PATH", "/usr/bin:/bin"), str(Path.home() / ".local" / "bin")]
    os.environ["PATH"] = os.pathsep.join(folders)


def session_paths(base):
    """A contained machine's data root and its session folders, each folder
    before the ones inside it (SESSION_FOLDERS)."""
    paths = [base]
    for _, parts in SESSION_FOLDERS:
        for depth in range(1, len(parts) + 1):
            path = base.joinpath(*parts[:depth])
            if path not in paths:
                paths.append(path)
    return paths


def session_folders(request):
    """Whether a contained machine's session folders can be used: the one
    rule its check, its first sign-in and every start of its sessions keep
    (session_env). "ready" once all are made; "unset" while some are still
    missing and can be made: the data root's parent is a folder, and each
    missing one would be made in a folder this user may write to. Each one
    that exists must be a folder of this user's, open to no one else, and
    not a link. Otherwise ("refused", why). Reads only; makes nothing."""
    base = data_root(request)
    if not base.parent.is_dir():
        return "refused", f"{base.parent} 不存在；数据目录的上级目录必须已存在"
    missing = []
    for path in session_paths(base):
        try:
            info = path.lstat()
        except FileNotFoundError:
            missing.append(path)
            continue
        except OSError:
            return "refused", f"{path} 无法读取；数据目录及其会话目录必须是当前用户独占的目录"
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return "refused", f"{path} 必须是当前用户独占的目录，且不能是符号链接"
    for path in missing:
        made = path.parent
        while made in missing:
            made = made.parent
        if not os.access(made, os.W_OK | os.X_OK):
            return "refused", f"无法在 {made} 中创建 {path.name}：当前用户没有写入权限"
    return ("unset" if missing else "ready"), None


def session_env(request, create=True):
    """The environment native sessions start with. On a contained machine
    their own folders are under the data root, kept to session_folders'
    rule: with create, what is missing is made private, and each folder is
    checked again as it is made or found (a change since a check); without,
    only checked, and folders not all made yet are an error. Nothing of the
    session is written to this account's ~/.claude, cache or temp."""
    env = dict(os.environ)
    if request.get("contained") is not True:
        return env
    base = data_root(request)
    state, why = session_folders(request)
    if why:
        raise ValueError(why)
    if state == "unset" and not create:
        raise ValueError(f"{base} 下的会话目录尚不存在：这些会话目录在这台机器第一次启动 Claude 时创建，在那之前检查不运行它的 CLI")
    if create:
        for path in session_paths(base):
            private_dir(path)
    for name, parts in SESSION_FOLDERS:
        env[name] = str(base.joinpath(*parts))
    env["DISABLE_AUTOUPDATER"] = "1"
    return env


def canonical(path):
    path = Path(path).expanduser().resolve(strict=True)
    if not path.is_dir():
        raise ValueError("工作目录不是目录")
    return path


def executable(program):
    program = os.path.expanduser(program)
    found = shutil.which(program)
    if not found:
        raise ValueError("找不到指定的远程 Codex；请先安装官方 CLI")
    return str(Path(found).absolute())


def data_root(request):
    """The machine's data root Core names in each request (remote.rs
    validate_root): ~/<folder> in this account's home or an absolute folder."""
    given = request.get("root")
    if not isinstance(given, str):
        raise ValueError("请求没有指明数据目录")
    parts = given[2:].split("/") if given.startswith("~/") else given[1:].split("/") if given.startswith("/") else []
    if len(given) > 1024 or not parts or any(p in (".", "..") or not re.fullmatch(r"[A-Za-z0-9._-]+", p) for p in parts):
        raise ValueError("数据目录无效")
    return (Path.home() if given.startswith("~/") else Path("/")).joinpath(*parts)


def private_dir(path):
    """Makes `path` a folder only this user may use, or checks the one there:
    a folder of this user's, open to no one else and not a link. Why not, as
    a ValueError naming it."""
    try:
        path.mkdir(mode=0o700, exist_ok=True)
    except FileNotFoundError:
        raise ValueError(f"{path.parent} 不存在；数据目录的上级目录必须已存在") from None
    except PermissionError:
        raise ValueError(f"无法在 {path.parent} 中创建 {path.name}：当前用户没有写入权限") from None
    except FileExistsError:
        # Something not a folder there, or a link to nothing.
        raise ValueError(f"{path} 必须是当前用户独占的目录，且不能是符号链接") from None
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError(f"{path} 必须是当前用户独占的目录，且不能是符号链接")


def process_identity(pid):
    # Match both birth time and command/socket before trusting a persisted PID.
    result = subprocess.run(["ps", "-p", str(pid), "-o", "stat=", "-o", "lstart=", "-o", "args="],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            universal_newlines=True, timeout=5)
    fields = result.stdout.strip().split(None, 1)
    if result.returncode != 0 or len(fields) != 2 or fields[0].startswith("Z"):
        return None
    return fields[1]


def socket_alive(path):
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(0.3)
    try:
        client.connect(str(path))
        return True
    except OSError:
        return False
    finally:
        client.close()


def ready(runtime):
    identity = process_identity(runtime["pid"])
    return (identity is not None and birth(identity) == birth(runtime.get("processIdentity"))
            and runtime["socket"] in identity and "app-server" in identity)


def birth(identity):
    # lstart has five fields. exec() can change argv but not the process birth.
    return " ".join(identity.split()[:5]) if identity else None


def save_runtime(path, value):
    temporary = path.with_name("runtime." + uuid.uuid4().hex + ".tmp")
    fd = os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(str(temporary), str(path))


def ensure_runtime(request):
    workspace, agent = request["workspaceKey"], request["agentId"]
    if not isinstance(workspace, str) or not workspace or not isinstance(agent, str) or not agent:
        raise ValueError("Runtime 需要稳定的 Workspace 和 Agent 标识")
    if request.get("contained") is True:
        raise ValueError("这台机器把会话数据都放在数据目录下；Codex 把会话写在 ~/.codex，所以这里不运行 Codex Agent")
    codex = executable(request["codex"])
    base = data_root(request)
    private_dir(base)
    private_dir(base / "runtimes")
    key = hashlib.sha256(json.dumps([workspace, agent]).encode()).hexdigest()[:24]
    root = base / "runtimes" / key
    private_dir(root)
    sock = root / "rpc.sock"
    # Darwin sockaddr_un.sun_path is only 104 bytes including NUL.
    if len(os.fsencode(sock)) >= 104:
        raise ValueError("远程 Home 路径太长，无法建立私有 Unix socket")
    fd = os.open(str(root / "lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        deadline = time.monotonic() + 20
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise ValueError("另一连接正在启动这个 Runtime，请稍后重连")
                time.sleep(0.1)
        metadata = root / "runtime.json"
        if metadata.is_symlink():
            raise ValueError("Runtime 元数据不能是符号链接")
        previous = json.loads(metadata.read_text()) if metadata.exists() else None
        if previous:
            if previous.get("root") != str(root) or previous.get("socket") != str(sock):
                raise ValueError("Runtime 元数据与专属目录不一致")
            if ready(previous):
                if previous.get("codex") != codex:
                    raise ValueError("这个 Agent 的 Runtime 已使用另一 Codex 路径启动；不会静默替换")
                if not socket_alive(sock):
                    raise ValueError("远程 Runtime 仍存在但 socket 不可用；不会重复启动")
                return previous
            identity = process_identity(previous["pid"])
            if identity and (birth(identity) == birth(previous.get("processIdentity"))
                             or str(sock) in identity):
                raise ValueError("原 Runtime 仍在启动或身份尚未确认；不会重复启动")
        if socket_alive(sock):
            raise ValueError("专属 socket 已有服务但不能确认身份；不会覆盖")
        if sock.is_symlink():
            # Codex on macOS shortens long Unix paths by publishing a symlink
            # to its own /private/tmp/codex-daemon-<uid>/ socket. SIGKILL leaves
            # that link behind. At this point the recorded process is gone and
            # no listener answers. Remove only our private link, never its target.
            if not previous:
                raise ValueError("没有自有 Runtime 记录，不能替换未知 socket 链接")
            sock.unlink()
        elif sock.exists() and not stat.S_ISSOCK(sock.lstat().st_mode):
            raise ValueError("Runtime socket 路径不是预期的 Unix socket")
        if sock.exists():
            sock.unlink()
        log_fd = os.open(str(root / "runtime.log"),
                         os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        with os.fdopen(log_fd, "ab") as log:
            process = subprocess.Popen([codex, "app-server", "--listen", "unix://" + str(sock)],
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                       start_new_session=True, cwd=str(root), close_fds=True)
        runtime = {"root": str(root), "socket": str(sock), "pid": process.pid,
                   "codex": codex, "instanceId": uuid.uuid4().hex,
                   "processIdentity": process_identity(process.pid)}
        # Node's launcher may exec the native binary. Only the birth time is stable
        # until it has bound its socket; metadata is refreshed after readiness.
        save_runtime(metadata, runtime)
        deadline = time.monotonic() + 25
        while not socket_alive(sock):
            if process.poll() is not None:
                raise ValueError("远程 Codex 在 socket 就绪前退出；请检查专属 runtime.log")
            if time.monotonic() >= deadline:
                raise ValueError("远程 Codex socket 尚未就绪；保留 Runtime，不自动重复启动")
            time.sleep(0.1)
        runtime["processIdentity"] = process_identity(process.pid)
        save_runtime(metadata, runtime)
        return runtime



def claude_runtime_dir(request):
    """The installed Claude runtime for this content digest, or None."""
    digest = request.get("digest")
    if not isinstance(digest, str) or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("Claude Runtime 摘要无效")
    base = data_root(request)
    private_dir(base)
    private_dir(base / "claude-runtime")
    root = base / "claude-runtime" / digest
    if root.is_symlink():
        raise ValueError("Claude Runtime 目录不能是符号链接")
    complete = (root / "bridge.mjs").is_file() and (root / "remote-host.mjs").is_file() \
        and (root / "node_modules" / "@anthropic-ai" / "claude-agent-sdk" / "package.json").is_file()
    return root if complete else None


def claude_host_ready(host):
    identity = process_identity(host["pid"])
    return (identity is not None and birth(identity) == birth(host.get("processIdentity"))
            and "remote-host.mjs" in identity and host["root"] in identity)


def claude_host_root(request):
    """The private folder of this Workspace/Agent's Claude host."""
    workspace, agent = request["workspaceKey"], request["agentId"]
    if not isinstance(workspace, str) or not workspace or not isinstance(agent, str) or not agent:
        raise ValueError("Runtime 需要稳定的 Workspace 和 Agent 标识")
    key = hashlib.sha256(json.dumps([workspace, agent]).encode()).hexdigest()[:24]
    return data_root(request) / "claude" / key


def claude_find(request):
    """This Workspace/Agent's Claude host if one runs, never started for the
    asking (YN-279: Core's goodbye after its connection dropped), else
    {"absent": true}."""
    root = claude_host_root(request)
    metadata = root / "host.json"
    if metadata.is_symlink() or not metadata.is_file():
        return {"absent": True}
    host = json.loads(metadata.read_text())
    if host.get("root") != str(root) or not claude_host_ready(host) or not socket_alive(root / "claude.sock"):
        return {"absent": True}
    return host


def claude_ensure(request):
    """Start, or find, this Workspace/Agent's Claude host. A host whose earlier
    turn still runs without a client is never attached to or replaced, unless
    the request can resume it (`resume`, YN-279) and the host serves protocol
    2: its client then names the session it takes over (remote-host.mjs)."""
    root = claude_host_root(request)
    runtime = claude_runtime_dir(request)
    node = shutil.which("node")
    attempt = request.get("attempt")
    if (runtime is None or not node) and isinstance(attempt, str) and attempt:
        # A start that checks the runtime and Node in this call (YN-280):
        # told, by name, that it ended before any host was looked for,
        # reused or started, so Core may take back the launch mark it set.
        return {"notStarted": True, "attempt": attempt, "runtimeMissing": runtime is None, "nodeMissing": not node}
    if runtime is None:
        raise ValueError("Claude Runtime 尚未安装到这台机器")
    if not node:
        raise ValueError("远程机器找不到 Node.js；请先安装 Node 20 或更新版本")
    env = session_env(request)
    private_dir(root.parent)
    private_dir(root)
    sock = root / "claude.sock"
    if len(os.fsencode(sock)) >= 104:
        raise ValueError("远程 Home 路径太长，无法建立私有 Unix socket")
    fd = os.open(str(root / "lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        deadline = time.monotonic() + 20
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise ValueError("另一连接正在启动这个 Claude Runtime，请稍后重连")
                time.sleep(0.1)
        metadata = root / "host.json"
        if metadata.is_symlink():
            raise ValueError("Runtime 元数据不能是符号链接")
        previous = json.loads(metadata.read_text()) if metadata.exists() else None
        if previous and previous.get("root") == str(root) and claude_host_ready(previous):
            state_path = root / "state.json"
            state = json.loads(state_path.read_text()) if state_path.is_file() else {}
            resumable = request.get("resume") is True and state.get("protocol") == 2
            if state.get("busy") and not state.get("attached") and not resumable:
                raise ValueError("这个 Agent 上一轮仍在 {} 上运行（Yuzuno 断开时它正在执行）；它结束后会自行退出，届时再重连即可恢复同一 Session"
                                 .format(socket.gethostname()))
            if not state.get("stopping") and socket_alive(sock):
                return dict(previous, attached=bool(state.get("attached")))
            # Idle without a client: it is stopping on its own. Let it finish.
            deadline = time.monotonic() + 15
            while claude_host_ready(previous):
                if time.monotonic() >= deadline:
                    raise ValueError("上一个 Claude Runtime 正在退出；请稍后重连")
                time.sleep(0.2)
        if socket_alive(sock):
            raise ValueError("专属 socket 已有服务但不能确认身份；不会覆盖")
        if sock.exists() or sock.is_symlink():
            sock.unlink()
        log_fd = os.open(str(root / "host.out"),
                         os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        with os.fdopen(log_fd, "ab") as log:
            process = subprocess.Popen([node, str(runtime / "remote-host.mjs"), "serve", str(root)],
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=log, env=env,
                                       start_new_session=True, cwd=str(root), close_fds=True)
        host = {"root": str(root), "socket": str(sock), "pid": process.pid, "node": node,
                "runtime": str(runtime), "instanceId": uuid.uuid4().hex,
                "processIdentity": process_identity(process.pid)}
        save_runtime(metadata, host)
        deadline = time.monotonic() + 20
        while not socket_alive(sock):
            if process.poll() is not None:
                raise ValueError("远程 Claude Runtime 在 socket 就绪前退出；请检查专属 host.out")
            if time.monotonic() >= deadline:
                raise ValueError("远程 Claude Runtime socket 尚未就绪；保留 Runtime，不自动重复启动")
            time.sleep(0.1)
        # Right after the fork its command may not be Node's yet; record the
        # identity it has once it listens.
        host["processIdentity"] = process_identity(process.pid)
        save_runtime(metadata, host)
        return dict(host, attached=False)


def stop_runtime(request):
    """Stop only the runtime belonging to this exact Workspace/Agent instance."""
    workspace, agent = request["workspaceKey"], request["agentId"]
    if not isinstance(workspace, str) or not workspace or not isinstance(agent, str) or not agent:
        raise ValueError("Runtime 需要稳定的 Workspace 和 Agent 标识")
    key = hashlib.sha256(json.dumps([workspace, agent]).encode()).hexdigest()[:24]
    root = data_root(request) / "runtimes" / key
    if not root.exists():
        return {"stopped": True}
    for directory in (root.parent.parent, root.parent, root):
        private_dir(directory)
    sock = root / "rpc.sock"
    fd = os.open(str(root / "lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        deadline = time.monotonic() + 20
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise ValueError("另一连接正在操作这个 Runtime；Agent 未关闭")
                time.sleep(0.1)
        metadata = root / "runtime.json"
        if metadata.is_symlink():
            raise ValueError("Runtime 元数据不能是符号链接")
        if not metadata.exists():
            if socket_alive(sock):
                raise ValueError("无法确认远程服务身份；不会停止未知进程")
            return {"stopped": True}
        runtime = json.loads(metadata.read_text())
        if runtime.get("root") != str(root) or runtime.get("socket") != str(sock):
            raise ValueError("Runtime 元数据与专属目录不一致；不会停止进程")
        expected = request.get("runtime")
        if expected and any(runtime.get(field) != expected.get(field)
                            for field in ("instanceId", "pid", "root", "socket", "codex")):
            raise ValueError("远程 Runtime 已变化；请重连确认后再关闭")
        identity = process_identity(runtime["pid"])
        if identity is not None:
            if not ready(runtime):
                raise ValueError("远程进程身份无法确认；不会停止未知进程")
            # No process-group kill: background processes are distinct from the
            # harness runtime. Active turns must be interrupted natively first.
            os.kill(runtime["pid"], signal.SIGTERM)
            deadline = time.monotonic() + 8
            while process_identity(runtime["pid"]) is not None:
                if time.monotonic() >= deadline:
                    raise ValueError("远程 Runtime 尚未退出；Agent 未关闭")
                time.sleep(0.1)
        if socket_alive(sock):
            raise ValueError("远程 socket 仍有服务；无法确认关闭")
        return {"stopped": True, "instanceId": runtime["instanceId"]}


def read_artifact(cwd, requested):
    root = canonical(cwd)
    source = Path(requested)
    target = (source if source.is_absolute() else root / source).resolve(strict=True)
    try:
        relative = target.relative_to(root)
    except ValueError:
        raise ValueError("只能预览 Agent 工作目录内的文件") from None
    # Hold directory descriptors and refuse symlinks while opening, including
    # the absolute root's ancestors. A concurrent rename/symlink swap cannot
    # redirect a component outside the selected directory.
    directory = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in root.parts[1:] + relative.parts[:-1]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                              dir_fd=directory)
            os.close(directory)
            directory = next_fd
        if not relative.parts:
            raise ValueError("只能预览普通文件")
        fd = os.open(relative.parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                     dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("只能预览普通文件")
            if info.st_size > MAX_FILE:
                raise ValueError("文件超过 8 MB 预览上限")
            data = stream.read(MAX_FILE + 1)
            if len(data) > MAX_FILE:
                raise ValueError("文件超过 8 MB 预览上限")
            return data
    finally:
        os.close(directory)


# Quota reads (YN-175): this account's own logins, as routing reads the Core
# host's (routing_readings/quota.rs). Only usage comes back: never an email,
# organization, alias, account id or token. Both together stay well inside
# remote.rs's 65 s helper timeout.
CSWAP_SECONDS = 40
CODEX_SECONDS = 15


def number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def cswap_quota():
    """claude-swap's account marked as this account's default login, by its
    usage only. claude-swap reads the usage from Anthropic itself; this runs
    `cswap list --json` once."""
    found = shutil.which("cswap")
    if not found:
        return {"error": "cswapMissing"}
    try:
        listed = subprocess.run([found, "list", "--json"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=CSWAP_SECONDS)
    except subprocess.TimeoutExpired:
        return {"error": "cswapTimeout", "seconds": CSWAP_SECONDS}
    except OSError:
        return {"error": "cswapFailed"}
    try:
        answer = json.loads(listed.stdout.decode("utf-8"))
    except ValueError:
        answer = None
    if not isinstance(answer, dict):
        return {"error": "cswapFailed"}
    refused = answer.get("error")
    if isinstance(refused, dict) and isinstance(refused.get("type"), str):
        return {"error": "cswapError", "type": re.sub(r"[^A-Za-z0-9]", "", refused["type"])[:64]}
    rows = answer.get("accounts")
    if not isinstance(rows, list):
        return {"error": "cswapFailed"}
    out = {"schemaVersion": number(answer.get("schemaVersion"))}
    active = [row for row in rows if isinstance(row, dict) and row.get("active") is True]
    if active:
        status = active[0].get("usageStatus")
        usage = active[0].get("usage")
        week = usage.get("sevenDay") if isinstance(usage, dict) else None
        out["active"] = {
            "usageStatus": re.sub(r"[^A-Za-z0-9_-]", "", status)[:32] if isinstance(status, str) else None,
            "sevenDay": {"pct": number(week.get("pct")),
                         "resetsAt": week.get("resetsAt") if isinstance(week.get("resetsAt"), str) else None}
            if isinstance(week, dict) else None,
        }
    return out


def windows(limit):
    """A Codex limit's windows only: the share used of each, its length and when
    it resets. Its plan, credits and the like are not passed on."""
    out = {}
    for name in ("primary", "secondary"):
        window = limit.get(name)
        if isinstance(window, dict):
            out[name] = {key: window[key] for key in ("usedPercent", "windowDurationMins", "resetsAt")
                         if number(window.get(key)) is not None}
    return out


def codex_quota(program):
    """This account's Codex login: a model-less `codex app-server` on stdio is
    asked `account/read` and, for a ChatGPT login, `account/rateLimits/read`,
    then ended. Its type, and for ChatGPT the plan Codex named (YN-283) and the
    limits' windows; never an email or account ID. A read, never a sign-in."""
    try:
        codex = executable(program)
    except ValueError:
        return {"error": "codexMissing"}
    try:
        process = subprocess.Popen([codex, "app-server", "--stdio"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, start_new_session=True, cwd=str(Path.home()))
    except OSError:
        return {"error": "codexUnreadable"}
    deadline = time.monotonic() + CODEX_SECONDS
    pending = [b""]

    def send(message):
        process.stdin.write((json.dumps(message) + "\n").encode("utf-8"))
        process.stdin.flush()

    def reply(request):
        while True:
            while b"\n" in pending[0]:
                line, pending[0] = pending[0].split(b"\n", 1)
                try:
                    message = json.loads(line.decode("utf-8"))
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                if "method" in message and "id" in message:
                    # A read asks nothing of anyone: any request is refused.
                    send({"id": message["id"], "error": {"code": -32601, "message": "quota read only"}})
                elif message.get("id") == request:
                    return message
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([process.stdout], [], [], left)[0]:
                raise TimeoutError()
            chunk = os.read(process.stdout.fileno(), 65536)
            if not chunk or len(pending[0]) > 4 * 1024 * 1024:
                raise EOFError()
            pending[0] += chunk

    try:
        send({"id": 1, "method": "initialize",
              "params": {"clientInfo": {"name": "yuzuno_v2", "title": "Yuzuno", "version": "0.1.0"},
                         "capabilities": {"experimentalApi": True}}})
        if "error" in reply(1):
            return {"error": "codexUnreadable"}
        send({"method": "initialized"})
        send({"id": 2, "method": "account/read", "params": {"refreshToken": False}})
        read = reply(2)
        if "error" in read:
            return {"error": "codexUnreadable"}
        result = read.get("result")
        account = result.get("account") if isinstance(result, dict) else None
        if not isinstance(account, dict):
            return {"signedIn": False}
        kind = account.get("type") if isinstance(account.get("type"), str) else None
        out = {"signedIn": True, "accountType": kind}
        if kind == "chatgpt":
            plan = account.get("planType")
            if isinstance(plan, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,40}", plan):
                out["plan"] = plan
            send({"id": 3, "method": "account/rateLimits/read"})
            limits = reply(3)
            given = limits.get("result")
            if "error" in limits or not isinstance(given, dict):
                out["error"] = "limitsUnreadable"
            else:
                # The `codex` limit's windows, as routing reads them (quota.rs `codex_windows`).
                out["limits"] = {}
                if isinstance(given.get("rateLimits"), dict):
                    out["limits"]["rateLimits"] = windows(given["rateLimits"])
                by_id = given.get("rateLimitsByLimitId")
                if isinstance(by_id, dict) and isinstance(by_id.get("codex"), dict):
                    out["limits"]["rateLimitsByLimitId"] = {"codex": windows(by_id["codex"])}
        return out
    except TimeoutError:
        return {"error": "codexTimeout", "seconds": CODEX_SECONDS}
    except (OSError, EOFError):
        return {"error": "codexUnreadable"}
    finally:
        try:
            process.stdin.close()
        except OSError:
            pass
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            # Not reaped yet, so its group is still the one started above.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
            process.wait()


# The apiKeySource names Claude Code reports (machines.rs KEY_SOURCES).
KEY_SOURCES = ("ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key")


def auth_facts(status):
    """What a probe passes on of `claude auth status --json`: whether it is
    signed in, the method's and provider's short names, the folder, an API
    key's source by name and when a stored login is expected to end. Never
    its email, organization or any token."""
    out = {"claudeLoggedIn": status["loggedIn"]}
    for key, name in (("authMethod", "claudeAuthMethod"), ("apiProvider", "claudeApiProvider")):
        value = status.get(key)
        if isinstance(value, str) and 0 < len(value) <= 40 and re.fullmatch(r"[A-Za-z0-9._-]+", value):
            out[name] = value
    folder = status.get("configDirectory")
    if isinstance(folder, str) and 0 < len(folder) <= 4096:
        out["claudeConfigDir"] = folder
    if status.get("apiKeySource") in KEY_SOURCES:
        out["claudeApiKeySource"] = status["apiKeySource"]
    expires = status.get("loginExpiresAt")
    if (isinstance(expires, str) and len(expires) <= 64) or (isinstance(expires, int) and not isinstance(expires, bool)):
        out["claudeLoginExpiresAt"] = expires
    return out


# Sign-in launches (YN-283, sign_in_launch.rs): run only on the user's own
# consent in Yuzuno, one at a time. Each prints event lines only, never the
# CLI's own output, and ends on a `cancel` line, its stdin closing (Core's end
# of SSH gone), a hang-up or its time limit. A Claude sign-in also takes a
# `{"code": ...}` line: a code the user gave, typed at the CLI's prompt.
LOGIN_SECONDS = (1, 1200)
# How long Codex's own steps may take before the sign-in waits on the user.
CODEX_STEP_SECONDS = 30


def emit(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def words(value, limit=300):
    """A native message, bounded and without control characters."""
    if not isinstance(value, str):
        return None
    text = "".join(c for c in value if c.isprintable())[:limit].strip()
    return text or None


def login_seconds(request):
    seconds = request.get("seconds")
    if isinstance(seconds, bool) or not isinstance(seconds, (int, float)):
        raise ValueError("登录需要时限")
    return min(max(float(seconds), LOGIN_SECONDS[0]), LOGIN_SECONDS[1])


def claude_code_ok(code):
    """A code as Anthropic's page shows it, `<code>#<state>`: one line of
    printable ASCII with one `#` inside (sign_in_drivers.rs claude_code_ok)."""
    return (isinstance(code, str) and 8 <= len(code) <= 1024 and all("!" <= c <= "~" for c in code)
            and code.count("#") == 1 and not code.startswith("#") and not code.endswith("#"))


class Stop:
    """What Core said after the request, one line each: `cancel`, or a code
    for a Claude sign-in's prompt."""

    def __init__(self, rest):
        self.asked = False
        self.pending = b""
        self.codes = []
        signal.signal(signal.SIGHUP, self.hang_up)
        signal.signal(signal.SIGTERM, self.hang_up)
        self.take(rest, False)

    def hang_up(self, *_):
        self.asked = True

    def take(self, chunk, closed):
        self.pending += chunk
        while b"\n" in self.pending:
            line, self.pending = self.pending.split(b"\n", 1)
            self.line(line.strip())
        if len(self.pending) > 4096:
            self.pending = b""
        if closed:
            self.asked = True

    def line(self, line):
        if line == b"cancel":
            self.asked = True
            return
        try:
            said = json.loads(line.decode("utf-8"))
        except ValueError:
            return
        code = said.get("code") if isinstance(said, dict) else None
        if claude_code_ok(code):
            self.codes.append(code)

    def read(self):
        try:
            chunk = os.read(0, 4096)
        except OSError:
            chunk = b""
        self.take(chunk, not chunk)


def signal_group(pid, number):
    """To the group a sign-in's CLI leads and to the CLI itself, so it ends
    even where the group cannot be signalled."""
    for send in (os.killpg, os.kill):
        try:
            send(pid, number)
        except OSError:
            pass


def drain(fd):
    """Reads and drops what the CLI's terminal holds. On macOS a process
    cannot finish exiting while output it wrote to its terminal waits
    unread (a shell's "Terminated" for a child it lost, say)."""
    try:
        while select.select([fd], [], [], 0)[0]:
            if not os.read(fd, 65536):
                return
    except OSError:
        return


def end_group(pid, fd):
    """SIGTERM to the group a sign-in's CLI leads, SIGKILL after 3 s, its
    terminal drained all the while; its status, or None when it still had
    not ended 5 s after that."""
    signal_group(pid, signal.SIGTERM)
    for step in range(80):
        if step == 30:
            signal_group(pid, signal.SIGKILL)
        drain(fd)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            return status
        time.sleep(0.1)
    return None


OSC = re.compile(rb"\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)")
CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
ESCAPE = re.compile(rb"\x1b[ -/]*[0-~]?")
CONTROL = re.compile(rb"[\x00-\x09\x0b-\x1f\x7f]")
FAILED = ("Couldn't log in:", "Couldn\u2019t log in:")


# A run as long as a code could be, kept out of a refusal's words.
LONG_RUN = re.compile(r"[A-Za-z0-9_\-]{16,}")


class ClaudeScreen:
    """What Claude Code's sign-in prints, read for the few things Core is
    told (sign_in_drivers.rs ClaudeScreen): its link once it asks for a code
    (`authorize`), and how a code it was given, or a browser that came back
    to it, went (`codeIncomplete`, `loginFailed`). Its output itself is never
    passed on: given a code, the CLI prints it back. Kept only since the last
    step, bounded."""

    def __init__(self):
        self.raw = b""
        self.stage = "starting"
        self.code = None

    def mark(self, stage):
        self.raw = b""
        self.stage = stage

    def screen(self):
        """The text a terminal shows, and its hyperlinks' targets (OSC 8)."""
        links = []
        for body in OSC.findall(self.raw):
            parts = body.split(b";", 2)
            if len(parts) == 3 and parts[0] == b"8" and parts[2]:
                links.append(parts[2].decode("utf-8", "replace"))
        text = CSI.sub(b"", OSC.sub(b"", self.raw))
        text = CONTROL.sub(b"", ESCAPE.sub(b"", text.replace(b"\r", b"\n")))
        return text.decode("utf-8", "replace"), links

    def read(self, chunk):
        self.raw = (self.raw + chunk)[-65536:]
        text, links = self.screen()
        if self.stage == "starting":
            at = text.find("Paste code here")
            if at < 0:
                return None
            shown = [word for word in text[:at].split() if word.startswith("https://")]
            link = links[-1] if links else (shown[-1] if shown else None)
            self.mark("asking")
            return {"event": "authorize", "url": link if link and len(link) <= 2048 else None}
        if self.stage == "sent":
            if "look like the full code" in text:
                self.mark("asking")
                return {"event": "codeIncomplete"}
            return self.failure(text, False)
        if self.stage == "asking":
            return self.failure(text, False)
        return None

    def sent(self, code):
        self.code = code
        self.mark("sent")

    def finish(self):
        """Once it exited: a refusal it printed last without a line end."""
        return self.failure(self.screen()[0], True) if self.stage in ("sent", "asking") else None

    def failure(self, text, ended):
        for said in FAILED:
            at = text.find(said)
            if at < 0:
                continue
            rest = text[at + len(said):]
            if "\n" not in rest and not ended:
                return None
            message = rest.split("\n", 1)[0]
            code, self.code = self.code or "", None
            for part in [code] + code.split("#"):
                if len(part) >= 4:
                    message = message.replace(part, "\u2026")
            # A code from a browser that came back is unknown here: any long run that could be one.
            message = LONG_RUN.sub("\u2026", message)
            self.mark("done")
            return {"event": "loginFailed", "message": words(message)}
        return None


def last_words(fd, screen):
    """What the CLI printed last, read once it exited (why a code was
    refused, say): its events, until its terminal is closed or quiet."""
    events = []
    end = time.monotonic() + 1
    while time.monotonic() < end:
        try:
            if not select.select([fd], [], [], 0.2)[0]:
                break
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        event = screen.read(chunk)
        if event:
            events.append(event)
    event = screen.finish()
    if event:
        events.append(event)
    return events


class Recorder:
    """A BROWSER for Claude Code that opens nothing (sign_in_drivers.rs
    `Recorder`): a script, in a folder only this user can enter, that records
    the first link it is given there. Core checks the link where it takes it
    in, and forwards its return address before showing it."""

    def __init__(self):
        import tempfile
        self.folder = tempfile.mkdtemp(prefix="yuzuno-claude-")
        self.path = os.path.join(self.folder, "link")
        self.program = os.path.join(self.folder, "browser")
        self.given = False
        if "'" in self.path or any(ord(c) < 32 for c in self.path):
            self.close()
            raise OSError("no folder for the link")
        # Only the shell's own commands: nothing is looked up on its PATH.
        script = "#!/bin/sh\n[ -e '{0}' ] || printf '%s\\n' \"$1\" > '{0}'\n".format(self.path)
        fd = os.open(self.program, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
        with os.fdopen(fd, "w") as out:
            out.write(script)

    def link(self):
        """The link, once, when it is all written (with its line end)."""
        if self.given:
            return None
        try:
            with open(self.path, "rb") as given:
                text = given.read(2050)
        except OSError:
            return None
        if not text.endswith(b"\n") or text.count(b"\n") != 1:
            return None
        self.given = True
        return text[:-1].decode("ascii", "replace")

    def close(self):
        shutil.rmtree(self.folder, ignore_errors=True)


def claude_login(request, rest):
    """`claude auth login --claudeai` (its subscription sign-in), unmodified,
    under a terminal of its own, with the environment Agents here run Claude
    with; then `claude auth status` in it. Its link goes to Core once it asks
    for a code, and a code from Core is typed at its prompt; nothing else of
    its output is passed on. The link it would open in a browser here goes
    to Core as `returnPage` (`Recorder`): Core forwards its return address
    to the Core host, where a sign-in returns to it by itself. Asking for a
    code with no such link, it is `noReturn`."""
    stop = Stop(rest)
    seconds = login_seconds(request)
    try:
        env = session_env(request)
    except ValueError as error:
        # Its folders can't be used (session_folders): said why, by name,
        # and the CLI not started. The words name folders only.
        emit({"event": "ended", "reason": "foldersRefused", "message": str(error)[:300]})
        return
    found = shutil.which("claude")
    if not found:
        emit({"event": "ended", "reason": "claudeMissing"})
        return
    child_env = dict(env)
    child_env.setdefault("TERM", "xterm-256color")
    try:
        recorder = Recorder()
        child_env["BROWSER"] = recorder.program
    except OSError:
        recorder = None
    wait = request.get("noReturnAfter")
    no_return_after = 10 if isinstance(wait, bool) or not isinstance(wait, int) else min(max(wait, 1), 60)
    try:
        run_claude_login(found, env, child_env, stop, seconds, recorder, no_return_after)
    finally:
        if recorder:
            recorder.close()


def run_claude_login(found, env, child_env, stop, seconds, recorder, no_return_after):
    """`claude_login` once its BROWSER is set: the CLI, its link and codes."""
    import pty
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execve(found, [found, "auth", "login", "--claudeai"], child_env)
        finally:
            os._exit(127)
    emit({"event": "started"})
    screen = ClaudeScreen()
    deadline = time.monotonic() + seconds
    status, why = None, None
    # Its return link, given its BROWSER just after it asks for a code; none
    # within `noReturnAfter` seconds of that is `noReturn` (sign_in_drivers.rs
    # NO_RETURN_AFTER).
    looked, asked = False, None
    while status is None:
        if stop.asked:
            why = "cancelled"
            break
        left = deadline - time.monotonic()
        if left <= 0:
            why = "timedOut"
            break
        ready = select.select([fd, 0], [], [], min(left, 0.5))[0]
        if fd in ready:
            try:
                event = screen.read(os.read(fd, 65536))
            except OSError:
                event = None
                time.sleep(0.05)
            if event:
                if event["event"] == "authorize" and asked is None:
                    asked = time.monotonic()
                emit(event)
        if not looked:
            link = recorder.link() if recorder else None
            if link:
                looked = True
                emit({"event": "returnPage", "url": link})
            elif asked is not None and time.monotonic() - asked >= no_return_after:
                looked = True
                emit({"event": "noReturn"})
        if 0 in ready:
            stop.read()
        while stop.codes:
            code = stop.codes.pop(0)
            screen.sent(code)
            try:
                os.write(fd, code.encode("ascii") + b"\r")
            except OSError:
                pass
        done, waited = os.waitpid(pid, os.WNOHANG)
        if done:
            status = waited
    if status is None:
        status = end_group(pid, fd)
    else:
        for event in last_words(fd, screen):
            emit(event)
    if status is None:
        code = None
    elif os.WIFEXITED(status):
        code = os.WEXITSTATUS(status)
    else:
        code = 128 + os.WTERMSIG(status)
    ended = {"event": "exited", "code": code}
    if why:
        ended["stopped"] = why
    # Said before its terminal is closed, which is what Core waits for.
    emit(ended)
    os.close(fd)
    if why is None and code == 0:
        try:
            answer = json.loads(subprocess.run([found, "auth", "status", "--json"], stdin=subprocess.DEVNULL,
                                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                               universal_newlines=True, timeout=15, env=env).stdout or "null")
        except Exception:
            answer = None
        if isinstance(answer, dict) and isinstance(answer.get("loggedIn"), bool):
            emit(dict(auth_facts(answer), event="status"))
        else:
            emit({"event": "status", "unreadable": True})


def device_fields(result):
    """The device sign-in Codex started: its login ID, page and code. The page
    and code go to Core as Codex gave them, only bounded to fit an event line:
    Core checks the page where it takes it in (sign_in_launch.rs `apply`),
    shows only OpenAI's own, and otherwise cancels this sign-in."""
    url, code, login = result.get("verificationUrl"), result.get("userCode"), result.get("loginId")
    if result.get("type") != "chatgptDeviceCode" or not isinstance(login, str) or not login or len(login) > 200:
        return None
    if not isinstance(url, str) or len(url) > 512 or not isinstance(code, str) or len(code) > 64:
        return None
    return login, url, code


def codex_login(request, rest):
    """A ChatGPT device sign-in by this account's Codex, unmodified: a
    model-less `codex app-server` on stdio, in the CODEX_HOME Agents here use,
    asked `account/login/start` with `chatgptDeviceCode`; never an API key or
    any other way. The user enters the code on OpenAI's own page; Codex keeps
    what it is given."""
    stop = Stop(rest)
    seconds = login_seconds(request)
    if request.get("contained") is True:
        emit({"event": "ended", "reason": "contained"})
        return
    try:
        codex = executable(request["codex"])
    except (ValueError, KeyError, TypeError):
        emit({"event": "ended", "reason": "codexMissing"})
        return
    try:
        process = subprocess.Popen([codex, "app-server", "--stdio"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, start_new_session=True, cwd=str(Path.home()))
    except OSError:
        emit({"event": "ended", "reason": "codexUnreadable"})
        return
    pending = [b""]

    def send(message):
        process.stdin.write((json.dumps(message) + "\n").encode("utf-8"))
        process.stdin.flush()

    def message(deadline):
        """Codex's next reply or notification; None once Core asked to stop or
        the time is up. A request of Codex's is refused: a sign-in asks
        nothing of anyone."""
        while True:
            while b"\n" in pending[0]:
                line, pending[0] = pending[0].split(b"\n", 1)
                try:
                    got = json.loads(line.decode("utf-8"))
                except ValueError:
                    continue
                if not isinstance(got, dict):
                    continue
                if "method" in got and "id" in got:
                    send({"id": got["id"], "error": {"code": -32601, "message": "sign-in only"}})
                    continue
                return got
            if stop.asked:
                return None
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            ready = select.select([process.stdout, 0], [], [], min(left, 0.5))[0]
            if 0 in ready:
                stop.read()
            if process.stdout in ready:
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk or len(pending[0]) > 4 * 1024 * 1024:
                    raise EOFError()
                pending[0] += chunk

    def reply(number, deadline):
        while True:
            got = message(deadline)
            if got is None or got.get("id") == number:
                return got

    def step():
        return time.monotonic() + CODEX_STEP_SECONDS

    try:
        send({"id": 1, "method": "initialize",
              "params": {"clientInfo": {"name": "yuzuno_v2", "title": "Yuzuno", "version": "0.1.0"},
                         "capabilities": {"experimentalApi": True}}})
        answer = reply(1, step())
        if answer is None:
            emit({"event": "ended", "reason": "cancelled" if stop.asked else "codexTimeout"})
            return
        if "error" in answer:
            emit({"event": "ended", "reason": "codexUnreadable"})
            return
        send({"method": "initialized"})
        send({"id": 2, "method": "account/login/start", "params": {"type": "chatgptDeviceCode"}})
        answer = reply(2, step())
        if answer is None:
            emit({"event": "ended", "reason": "cancelled" if stop.asked else "codexTimeout"})
            return
        if "error" in answer:
            error = answer["error"] if isinstance(answer["error"], dict) else {}
            emit({"event": "startFailed", "message": words(error.get("message"))})
            return
        device = device_fields(answer.get("result") if isinstance(answer.get("result"), dict) else {})
        if device is None:
            emit({"event": "ended", "reason": "codexUnreadable"})
            return
        login, url, code = device
        emit({"event": "device", "verificationUrl": url, "userCode": code})
        deadline = time.monotonic() + seconds
        while True:
            got = message(deadline)
            if got is None:
                why = "cancelled" if stop.asked else "timedOut"
                send({"id": 3, "method": "account/login/cancel", "params": {"loginId": login}})
                stop.asked = False
                answer = reply(3, time.monotonic() + 5)
                result = answer.get("result") if isinstance(answer, dict) else None
                status = result.get("status") if isinstance(result, dict) else None
                emit({"event": "ended", "reason": why,
                      "cancel": status if status in ("canceled", "notFound") else "unknown"})
                return
            params = got.get("params") if isinstance(got.get("params"), dict) else {}
            if got.get("method") == "account/login/completed" and params.get("loginId") in (login, None):
                break
        if params.get("success") is not True:
            emit({"event": "completed", "success": False, "error": words(params.get("error"))})
            return
        emit({"event": "completed", "success": True})
        send({"id": 4, "method": "account/read", "params": {"refreshToken": False}})
        answer = reply(4, step())
        result = answer.get("result") if isinstance(answer, dict) else None
        account = result.get("account") if isinstance(result, dict) else None
        if not isinstance(account, dict):
            emit({"event": "account", "accountType": None})
            return
        kind = account.get("type") if account.get("type") in ("apiKey", "chatgpt", "amazonBedrock", "gcp") else "other"
        plan = account.get("planType") if kind == "chatgpt" else None
        emit({"event": "account", "accountType": kind,
              "planType": plan if isinstance(plan, str) and re.fullmatch(r"[a-z0-9_]{1,40}", plan) else None})
    except (OSError, EOFError):
        emit({"event": "ended", "reason": "codexEnded"})
    finally:
        try:
            process.stdin.close()
        except OSError:
            pass
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
            process.wait()


def read_request():
    """The request: its first line (Core sends one compact JSON line), or all
    of stdin when it has no newline. What follows it is a sign-in's own."""
    data = b""
    while b"\n" not in data:
        chunk = os.read(0, 65536)
        if not chunk:
            break
        data += chunk
    line, _, rest = data.partition(b"\n")
    return json.loads(line.decode("utf-8")), rest


# ---- Browse… in New agent: a folder's subfolders (folder_list.rs, YN-284) ----
# The same rules as the Core host's listing there: the folder resolved as
# this account resolves it, only subfolders (a link counts when it leads to
# one), sorted by name case folded then by the name, a page cut at `page`
# folders or `pageBytes` of entries and continued after a name, dot names
# only when asked for, names that aren't UTF-8 counted and left out. A
# refusal is an answer ({"ok": false, "code"}), not a failure of the helper.
FOLDER_REASONS = ("missing", "denied", "notFolder")


class FolderRefused(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code


def folder_said(path):
    return path if len(path) <= 300 else path[:300] + "\u2026"


def folder_os_refusal(error, said):
    if isinstance(error, PermissionError):
        return FolderRefused("denied", "No permission to open " + folder_said(said))
    if isinstance(error, (FileNotFoundError, NotADirectoryError)):
        return FolderRefused("missing", folder_said(said) + " isn\u2019t there")
    return FolderRefused("failed", folder_said(said) + ": " + str(error))


def folder_expand(raw):
    if raw == "~":
        return os.fsencode(str(Path.home()))
    if raw.startswith("~/"):
        return os.fsencode(str(Path.home())) + raw[1:].encode("utf-8")
    return raw.encode("utf-8")


def folder_resolve(path, said):
    path = os.path.realpath(path)
    try:
        info = os.stat(path)
    except OSError as error:
        raise folder_os_refusal(error, said)
    if not stat.S_ISDIR(info.st_mode):
        raise FolderRefused("notFolder", folder_said(said) + " isn\u2019t a folder")
    return path


def folder_text(path):
    try:
        return path.decode("utf-8")
    except UnicodeDecodeError:
        raise FolderRefused("badPath", "This folder\u2019s path isn\u2019t UTF-8: " + path.decode("utf-8", "replace"))


def folder_scan(path, said):
    found, unreadable = [], 0
    try:
        entries = list(os.scandir(path))
    except OSError as error:
        raise folder_os_refusal(error, said)
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                link = False
            elif entry.is_symlink() and entry.is_dir(follow_symlinks=True):
                link = True
            else:
                continue
        except OSError:
            continue
        try:
            name = entry.name.decode("utf-8")
        except UnicodeDecodeError:
            unreadable += 1
            continue
        found.append((name, link))
    return found, unreadable


def folder_page(found, hidden, after, through, limits):
    size, budget, extra = limits
    hidden_count = sum(1 for name, _ in found if name.startswith("."))
    if not hidden:
        found = [item for item in found if not item[0].startswith(".")]
    found.sort(key=lambda item: (item[0].lower(), item[0]))
    total = len(found)
    start = 0
    if after is not None:
        mark = (after.lower(), after)
        start = next((i for i, item in enumerate(found) if (item[0].lower(), item[0]) > mark), total)
    until = min(total, start + size)
    if through is not None:
        at = next((i for i, item in enumerate(found) if item[0] == through), None)
        if at is not None and at >= until:
            until = at + 1
    end, spent = start, 0
    while end < until:
        spent += len(json.dumps(found[end][0], ensure_ascii=False).encode("utf-8")) + extra
        if spent > budget and end > start:
            break
        end += 1
    following = found[end - 1][0] if start < end < total else None
    return found[start:end], total, hidden_count, following


def folder_list(path, said, hidden, after, through, limits):
    text = folder_text(path)
    found, unreadable = folder_scan(path, said)
    shown, total, hidden_count, following = folder_page(found, hidden, after, through, limits)
    entries = []
    for name, link in shown:
        entry = {"name": name}
        if name.startswith("."):
            entry["hidden"] = True
        if link:
            entry["link"] = True
        if not os.access(os.path.join(path, name.encode("utf-8")), os.R_OK | os.X_OK):
            entry["readable"] = False
        entries.append(entry)
    try:
        home = str(Path.home())
    except Exception:
        home = None
    return {"path": text, "home": home, "entries": entries, "total": total,
            "hiddenCount": hidden_count, "next": following, "unreadableNames": unreadable}


def folder_answer(ask, limits):
    hidden = ask.get("hidden") is True
    path, fallbacks = ask.get("path"), ask.get("fallbacks")
    child, after, through = ask.get("child"), ask.get("after"), ask.get("through")
    for name in (child, after, through):
        if name is not None and (not isinstance(name, str) or not name or "/" in name
                                 or "\0" in name or name in (".", "..")):
            raise FolderRefused("badName", "child, after and through are one folder name each, not a path")

    def opened(raw, after=None, through=None):
        return folder_list(folder_resolve(folder_expand(raw), raw), raw, hidden, after, through, limits)

    if child is not None:
        base = folder_resolve(folder_expand(path), path)
        target = os.path.join(base, child.encode("utf-8"))
        said = target.decode("utf-8", "replace")
        return folder_list(folder_resolve(target, said), said, hidden, None, None, limits)
    if fallbacks is None and (after is not None or through is not None or path):
        return opened(path, after, through)
    skipped = []
    candidates = ([(path, "path")] if path else []) + [(raw, "fallback") for raw in (fallbacks or []) if raw]
    for raw, start in candidates:
        try:
            listed = opened(raw)
        except FolderRefused as refused:
            if refused.code not in FOLDER_REASONS:
                raise
            skipped.append({"path": raw, "reason": refused.code})
            continue
        listed.update({"startedFrom": start, "skipped": skipped})
        return listed
    listed = opened("~")
    listed.update({"startedFrom": "home", "skipped": skipped})
    return listed


def folders(request):
    limits = (int(request["page"]), int(request["pageBytes"]), int(request["entryExtra"]))
    try:
        listed = folder_answer(request.get("ask") or {}, limits)
    except FolderRefused as refused:
        return {"ok": False, "code": refused.code, "message": str(refused)[:2000]}
    listed["ok"] = True
    return listed


def main():
    request, rest = read_request()
    action = request["action"]
    tool_path(request)
    if action == "claude_login":
        claude_login(request, rest)
        return
    if action == "codex_login":
        codex_login(request, rest)
        return
    if action == "read":
        sys.stdout.buffer.write(read_artifact(request["cwd"], request["path"]))
        return
    if action == "folders":
        # Names as they are, not \u-escaped: a page stays within its byte budget.
        sys.stdout.buffer.write(json.dumps(folders(request), ensure_ascii=False).encode("utf-8"))
        return
    if action == "canonicalize":
        response = str(canonical(request["path"]))
    elif action == "ensure":
        response = ensure_runtime(request)
    elif action == "stop":
        response = stop_runtime(request)
    elif action == "claude_runtime":
        root = claude_runtime_dir(request)
        # The folders a direct bridge (remote.rs claude_direct_command) uses,
        # and the PATH it runs with: this one, from tool_path.
        session_env(request)
        # The same Node claude_ensure starts the host with (PATH above).
        response = {"installed": root is not None, "node": shutil.which("node"), "path": os.environ["PATH"]}
    elif action == "claude_ensure":
        response = claude_ensure(request)
    elif action == "claude_find":
        response = claude_find(request)
    elif action == "quota":
        response = {}
        if request.get("cswap") is True:
            response["cswap"] = cswap_quota()
        if isinstance(request.get("codex"), str) and request["codex"]:
            response["codex"] = codex_quota(request["codex"])
    elif action == "probe":
        # Reaching this line means SSH and the helper work. A missing Codex or
        # folder is reported beside that fact instead of failing the probe.
        response = {"hostname": socket.gethostname(), "platform": platform.system(),
                    "home": str(Path.home())}
        try:
            response["user"] = getpass.getuser()[:256]
        except Exception:
            pass
        try:
            codex = executable(request["codex"])
            version = subprocess.run([codex, "--version"], stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, universal_newlines=True,
                                     timeout=10, check=True).stdout.strip()
            response.update({"codex": codex, "codexVersion": version})
        except Exception as error:
            response["codexError"] = str(error)[:500]
        try:
            response["defaultCwd"] = str(canonical(request["defaultCwd"]))
        except Exception as error:
            response["defaultCwdError"] = str(error)[:500]
        # Whether the data root can be used, without creating it.
        try:
            root = data_root(request)
            response["dataRoot"] = str(root)
            if root.is_symlink() or root.exists():
                info = root.lstat()
                if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise ValueError(f"{root} 必须是当前用户独占的目录，且不能是符号链接")
            elif not root.parent.is_dir():
                raise ValueError(f"{root.parent} 不存在；数据目录的上级目录必须已存在")
        except Exception as error:
            response["dataRootError"] = str(error)[:500]
        # Claude on this machine: its Node and its own installed CLI. Versions
        # only; the CLI's login stays its own and is not read here. On a
        # contained machine the CLI runs with its folders under the data root,
        # once they exist: the check creates nothing.
        version_env = None
        try:
            env = session_env(request, create=False)
        except Exception as error:
            env = None
            state, why = None, None
            if request.get("contained") is True:
                try:
                    state, why = session_folders(request)
                except Exception as problem:
                    why = str(problem)
            if state == "unset":
                # Not made yet, and they can be: the CLI is still looked for
                # and asked its version with the folder its sessions will
                # use, which `--version` doesn't make; its login there is not
                # asked, since that would start it in folders that don't exist
                # yet. A sign-in's start makes them (session_env).
                unset = str(data_root(request).joinpath(*dict(SESSION_FOLDERS)["CLAUDE_CONFIG_DIR"]))
                response.update({"claudeSessionUnset": True, "claudeConfigDir": unset})
                version_env = dict(os.environ, CLAUDE_CONFIG_DIR=unset, DISABLE_AUTOUPDATER="1")
            else:
                response["claudeError"] = (why or str(error))[:500]
        for name, key in (("node", "node"), ("claude", "claude")):
            found = shutil.which(name)
            if name == "claude" and env is None and version_env is None:
                # Something in the way of its folders: where the CLI is, so it
                # reads as found but not usable, not as missing; not run.
                if found:
                    response[key] = found
                continue
            if not found:
                response[key + "Error"] = "找不到 " + name
                continue
            try:
                version = subprocess.run([found, "--version"], stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, universal_newlines=True, timeout=10, check=True,
                                         env=version_env if name == "claude" and env is None else env).stdout.strip()
                response.update({key: found, key + "Version": version[:200]})
            except Exception as error:
                response[key + "Error"] = str(error)[:500]
                continue
            if name == "claude" and env is not None:
                # Whether this session can use the CLI's own login. No model
                # call; only these fields are kept, never account details.
                try:
                    status = json.loads(subprocess.run([found, "auth", "status", "--json"],
                                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                                       universal_newlines=True, timeout=15, env=env).stdout or "null")
                    if isinstance(status, dict) and isinstance(status.get("loggedIn"), bool):
                        response.update(auth_facts(status))
                except Exception:
                    pass
    else:
        raise ValueError("未知远程操作")
    print(json.dumps(response))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Never print requests or environment/authentication contents.
        print(str(error), file=sys.stderr)
        sys.exit(1)
