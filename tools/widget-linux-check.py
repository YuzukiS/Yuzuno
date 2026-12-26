#!/usr/bin/env python3
"""YN-296: one check of widget transforms on Linux x86_64 in an ordinary
launch, on a GitHub-hosted runner (design r2 §4.5, §4.10 and §8).

Only .github/workflows/widget-linux-check.yml runs it, and it ran once (run
51861838207, of main ad4e575b). It checks a reviewed commit where transforms
are closed, as main was then, and that the run's own checkout of it stays
closed (`closed`, before and after). PR 2-5 opened Linux x86_64 in the
repository since, so `closed` refuses every later main and the check does
not run again: it stays as the record of how that run checked. In an
isolated copy of that commit (a Git
worktree of the run), `open-in-this-run` changes the one line of
TRANSFORM_PLATFORMS; the workflow commits it there (never pushed),
`only-difference` checks that the one line is the only difference, and the
release build (tools/build-release-inputs-ci.py) builds that commit, B'.
`check`, from the reviewed checkout, then packages those inputs with
tools/package-release.py, installs the package with its own update helper
into a new folder, starts its Core with `updates/start start` as a user
would (no managed Job unit, no namespace), and checks:

1. before any read: capabilities say `ready`; a trial whose code is not
   confirmed is refused (409 code_not_confirmed) with no connection out and
   no runner;
2. read 1, the launch environment: a confirmed trial of W1 (busy 1.5 s, then
   the file's name and version) reads the file once, starts one runner and
   answers the file's values. While it runs, the runner's launch recipe is
   read from /proc (§4.5): its limits by the min rule against Core's own
   hard limits, fds 0-2 only, no environment, cwd /, no ignored or blocked
   signal, NoNewPrivs, oom_score_adj 1000, nice 10, a process group of its
   own and no terminal. cgroup and Seccomp are recorded, never counted;
3. read 2, S2: a confirmed trial of a memory bomb at the 64 MiB engine limit
   reads once and ends `transform_memory`, its runner's peak RSS, the
   kernel's VmHWM as last read during the run, under 80 MiB. Read at
   samples, that is a lower bound of this run's peak; the exact peak of a
   runner is other evidence (the same commit's CI, widget_runner s2, the
   helper's ru_maxrss), never this check's;
4. `updates/start stop` stops Core, and none of its processes is left.

Reads: two trials with a connection out, of the one fixed public file below,
each only once its step allows it. A watchdog samples Core's processes and
sockets every 2 ms and kills Core and its runners at once (each by PID,
start time and executable) on a connection out no step allows, a third
read, an endpoint outside the allowed set, a child of Core that runs
anything but the runner, or more runners than reads. Sampled, it can miss a
connection or a process shorter than the gap between two passes (the report
gives the longest gap): it guards the check, it does not prove that none
happened. Nothing is retried: the first failed check stops the check before
its next read.

Outputs: one report, built from an allowlist, and its digest: no log,
environment, binary or package. Every diagnostic, in the report and on the
console, is a fixed step, check, reason or error class, a number or an exit
status: never a command's output, a command line, an exception's text, an
answer of Core's as a whole or a local path. A string of any other form in
the report is replaced and counted (`hidden`), and `outputs` refuses a
report that still has one. The report names no host, user or local address
(only the remote addresses of Core's own reads), records the runner's own
kernel, image and limits, and covers that runner only.
"""
import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_common import digest, extract, inventory, read, verify_tree, write

ROOT = Path(__file__).resolve().parents[1]
RUNNER_RS = 'core/src/widgets/runner.rs'
CLOSED = 'pub const TRANSFORM_PLATFORMS: &[(&str, &str)] = &[];'
OPEN = 'pub const TRANSFORM_PLATFORMS: &[(&str, &str)] = &[("linux", "x86_64")];'

# The one file Core may read: public, at a fixed commit, and the same bytes
# as this checkout's copy, so the answers are checked without reading it.
SAMPLE = {
    'url': 'https://raw.githubusercontent.com/YuzukiS/Yuzuno/cd75a612460a465903fc654a4a84455e3fdcbf5d/runtimes/claude/package.json',
    'copy': 'runtimes/claude/package.json',
    'bytes': 427,
    'sha256': '5a48f1f0a2115c19301911b82e6f8e64e3cf89ce637ed7c59dc5eb5244b6ef56',
}
# GitHub's published ranges for raw.githubusercontent.com: an added limit on
# where Core's reads may go, not the host's identity (Core checks TLS).
ALLOWED = [ipaddress.ip_network('185.199.108.0/22'), ipaddress.ip_network('2606:50c0:8000::/46')]
FETCH_PORT = 443
READS = 2
ATTEMPTS_PER_READ = 8
PEAK_KIB = 80 << 10
DEADLINE_MS = 2000
SAMPLE_SECONDS = 0.002
CHECK_SECONDS = 1200
UNLISTED_SECONDS = 1.0
CALL_SECONDS = 60
STOP_SECONDS = 30
BINARIES = ['bin/yuzuno-workspace', 'bin/yuzuno-update-helper', 'bin/yuzuno-widget-run']
OUTPUTS = ['SHA256SUMS', 'report.json']

TITLE = 'YN-296 widget transforms on Linux x86_64, ordinary launch on a GitHub-hosted runner'
SCOPE = ('one GitHub-hosted runner (see host), an ordinary launch by updates/start, two trials; '
         'not any other Linux, launch or platform, and no scheduled refresh')
SAMPLING = ('processes and sockets are sampled: one shorter than the longest gap between two passes may go unseen; '
            'peaks are VmHWM as last read, a lower bound')
# The report's fields, and nothing else (outputs_problems checks).
REPORT_KEYS = ['check', 'scope', 'reviewed', 'lab', 'ciRun', 'sample', 'host', 'passed', 'failed', 'stopped', 'tripped',
               'checks', 'package', 'core', 'reads', 'recipe', 'connections', 'socketKinds', 'runners', 'processes',
               'sampler', 'leftAfterStop', 'hidden']
# The forms a string of the report may have: a token (a code, a digest, a
# version, an address and port, a number) or one of the fixed texts.
TOKEN = re.compile(r'\A[A-Za-z0-9][A-Za-z0-9_.:+\-]{0,79}\Z')
KNOWN_TEXT = {TITLE, SCOPE, SAMPLING, SAMPLE['url'], SAMPLE['copy']}
HIDDEN = 'not-shown'
SHA = re.compile(r'\A[0-9a-f]{40}\Z')

# Each check by its ID; the console prints the ID and this text, the report the ID.
CHECKS = {
    'build-json': "build.json: Linux x86_64, from the copy's commit",
    'package': 'the package: its manifest names that commit and Linux x86_64, and every file on disk',
    'register': 'register --initialize: exit 0, current.json names the package',
    'runner-file': "the runner Core takes: its release's file as the manifest says, mode 0555",
    'core-1': "Core 1: answered as the package's release, recorded its start, exited 0 after SIGTERM",
    'start': 'updates/start start: started this release and Workspace, with its PID, exit 0',
    'core-2': "Core 2: the package's Core in a session of its own; no runner, proxy, GitHub or Actions setting "
              'or token in its environment (names only)',
    'capabilities': 'GET /api/widgets: transforms ready, no widget',
    'run-limits': 'run limits: transforms on, deadline 500 ms, memory 64 MiB, output 256 KiB',
    'deadline': f'run limits: deadline {DEADLINE_MS} ms, read back',
    'offer-W1': 'W1: drafted as version 1; its offer names the one host and shows the code whole with its SHA-256',
    'offer-S2': 'S2: drafted as version 1; its offer names the one host and shows the code whole with its SHA-256',
    'refused': 'W1 tried without runCode: 409 code_not_confirmed; no connection out, no runner',
    'read-1': "read 1 (W1): one connection out established in all, one runner, Core's child",
    'read-1-output': "read 1: 200, no error, the output is the file's name and version, with a trial ID",
    'read-1-recipe': "read 1: the runner's launch recipe as §4.5 has it (only what the recipe sets)",
    'read-2': "read 2 (S2): two connections out established in all, one more runner, Core's child",
    'read-2-error': 'read 2: 200, transform_memory',
    'read-2-peak': f'read 2: the runner was sampled, its peak RSS (VmHWM) as last read under {PEAK_KIB} KiB',
    'stop': 'updates/start stop: stopped, exit 0',
    'left': "none of Core's processes is left; no runner but the two of the reads",
}
# /proc/<pid>/limits by its rows' names.
LIMIT_KEYS = {'Max cpu time': 'cpu', 'Max file size': 'fsize', 'Max data size': 'data', 'Max stack size': 'stack',
              'Max core file size': 'core', 'Max resident set': 'rss', 'Max processes': 'nproc',
              'Max open files': 'nofile', 'Max locked memory': 'memlock', 'Max address space': 'as',
              'Max file locks': 'locks', 'Max pending signals': 'sigpending', 'Max msgqueue size': 'msgqueue',
              'Max nice priority': 'nice', 'Max realtime priority': 'rtprio', 'Max realtime timeout': 'rttime'}

W1_CODE = ("// YN-296 live check W1: busy for 1.5 s, then the file's name and version.\n"
           "function transform({name, version}) {\n"
           "  const until = Date.now() + 1500;\n"
           "  while (Date.now() < until) {}\n"
           "  return {metrics: [{label: 'name', value: name}, {label: 'version', value: version}]};\n"
           "}\n")
S2_CODE = 'function transform() { const kept = []; for (;;) kept.push(new Array(1 << 16).fill(1)); }'
WIDGETS = {
    'W1': {'spec': 2, 'title': 'YN-296 Linux check W1 (code, busy 1.5 s)', 'intervalMinutes': 60, 'size': 'wide',
           'source': {'type': 'http', 'url': SAMPLE['url'], 'headers': {}},
           'transform': {'lang': 'js', 'fields': {'name': {'path': '/name'}, 'version': {'path': '/version'}}, 'code': W1_CODE},
           'display': {}},
    'S2': {'spec': 2, 'title': 'YN-296 Linux check S2 (memory bomb)', 'intervalMinutes': 60, 'size': 'wide',
           'source': {'type': 'http', 'url': SAMPLE['url'], 'headers': {}},
           'transform': {'lang': 'js', 'fields': {'version': {'path': '/version'}}, 'code': S2_CODE},
           'display': {}},
}

TCP_STATES = {'01': 'ESTABLISHED', '02': 'SYN_SENT', '03': 'SYN_RECV', '04': 'FIN_WAIT1', '05': 'FIN_WAIT2',
              '06': 'TIME_WAIT', '07': 'CLOSE', '08': 'CLOSE_WAIT', '09': 'LAST_ACK', '0A': 'LISTEN', '0B': 'CLOSING',
              '0C': 'NEW_SYN_RECV'}
# States only a connection that was established reaches.
WAS_UP = {'01', '04', '05', '06', '08', '09', '0B'}
# Core's network namespace's socket tables and the column of each one's inode.
NET_TABLES = {'tcp': 9, 'tcp6': 9, 'udp': 9, 'udp6': 9, 'udplite': 9, 'udplite6': 9, 'raw': 9, 'raw6': 9,
              'icmp': 9, 'icmp6': 9, 'unix': 6, 'netlink': 9, 'packet': 8}


class Stopped(Exception):
    """A stop of the check: a fixed kind and safe fields only (tokens, numbers)."""

    def __init__(self, kind, **fields):
        super().__init__(kind)
        self.kind, self.fields = kind, fields


def error_kind(error):
    """An exception as the outputs name it: by its class, never its text."""
    name = type(error).__name__
    return name if TOKEN.match(name) else 'other'


def sanitize(value):
    """value with each string of no safe form, and each key that is not a
    token, replaced; and how many were."""
    hidden = 0

    def walk(item):
        nonlocal hidden
        if item is None or isinstance(item, (bool, int, float)):
            return item
        if isinstance(item, str):
            if TOKEN.match(item) or item in KNOWN_TEXT:
                return item
            hidden += 1
            return HIDDEN
        if isinstance(item, (list, tuple)):
            return [walk(x) for x in item]
        if isinstance(item, dict):
            found = {}
            for index, (key, x) in enumerate(item.items()):
                key = str(key)
                if not TOKEN.match(key):
                    hidden += 1
                    key = f'key-{index}'
                found[key] = walk(x)
            return found
        hidden += 1
        return HIDDEN

    return walk(value), hidden


def open_in_this_run(text):
    """runner.rs with Linux x86_64 as the one platform transforms are open on:
    only from the closed line, exactly once."""
    if text.count(CLOSED) != 1 or OPEN in text:
        raise ValueError(f'{RUNNER_RS} does not have the closed TRANSFORM_PLATFORMS line exactly once')
    return text.replace(CLOSED, OPEN, 1)


def closed_problems(head, reviewed, dirty, text):
    """The run's checkout of the reviewed commit: that commit, unchanged, closed."""
    found = []
    if head != reviewed:
        found.append(f'the checkout is at {head}, not the reviewed {reviewed}')
    if dirty:
        found.append('tracked files of the checkout differ from the reviewed commit')
    if text.count(CLOSED) != 1 or OPEN in text:
        found.append(f'transforms are not closed in the checkout\'s {RUNNER_RS}')
    return found


def difference_problems(reviewed, parent, changed, dirty, reviewed_text, lab_text):
    """The isolated copy's commit, B': on the reviewed one, and the one line its only difference."""
    found = []
    if parent != reviewed:
        found.append(f'the copy\'s commit is on {parent}, not on the reviewed {reviewed}')
    if changed != [RUNNER_RS]:
        found.append(f'the copy\'s commit changes {len(changed)} files, not {RUNNER_RS} only')
    if dirty:
        found.append('tracked files of the copy differ from its commit')
    try:
        if lab_text != open_in_this_run(reviewed_text):
            found.append(f'{RUNNER_RS} in the copy\'s commit is not the reviewed one with the one line opened')
    except ValueError as error:
        found.append(str(error))
    return found


def os_release_of(text):
    found = {}
    for line in text.splitlines():
        key, _, value = line.partition('=')
        if key in ('ID', 'VERSION_ID'):
            found[key] = value.strip().strip('"')
    return found


def kib_of(text):
    """'12345 kB' (a /proc status or meminfo value) as KiB."""
    try:
        return int(str(text).split()[0])
    except (IndexError, ValueError):
        return None


def mem_total_kib(text):
    for line in text.splitlines():
        if line.startswith('MemTotal:'):
            return kib_of(line.split(':', 1)[1])
    return None


def host_facts():
    """The runner as the report names it: its kernel, image and size; no hostname, user or address."""
    def text(path):
        try:
            return Path(path).read_text()
        except OSError:
            return ''
    release = os_release_of(text('/etc/os-release'))
    return {'kernel': os.uname().release, 'machine': os.uname().machine, 'os': [release.get('ID'), release.get('VERSION_ID')],
            'image': [os.environ.get('ImageOS'), os.environ.get('ImageVersion')], 'cpus': os.cpu_count(),
            'memTotalKiB': mem_total_kib(text('/proc/meminfo')),
            'cgroup2': Path('/sys/fs/cgroup/cgroup.controllers').is_file()}


def address(word, v6):
    """An address as /proc/net/{tcp,udp}[6] prints it: 32-bit words, each in the host's (little-endian) order."""
    raw = bytes.fromhex(word)
    if not v6:
        return ipaddress.IPv4Address(raw[::-1])
    return ipaddress.IPv6Address(b''.join(raw[i:i + 4][::-1] for i in range(0, 16, 4)))


def endpoint(text, v6):
    host, port = text.split(':')
    return address(host, v6), int(port, 16)


def plain(ip):
    """An IPv4-mapped IPv6 address as the IPv4 address it is."""
    return ip.ipv4_mapped if ip.version == 6 and ip.ipv4_mapped else ip


def within(ip, networks):
    ip = plain(ip)
    return any(ip.version == net.version and ip in net for net in networks)


def remote(ip, port):
    """A remote end as the report may name it: a public address, else only its port."""
    return {'remote': f'{ip}:{port}'} if ip.is_global else {'nonPublic': True, 'port': port}


def classify(table, fields, *, port, nameservers, by_core):
    """What one socket of Core's is: (kind, detail, final, state). `by_core`:
    held by Core alone, or with its children before their exec. Kinds:
    listen, loopback, fetch, address-sort, dns, dns-tcp, unconnected-tcp and
    unconnected-udp (looked at again), unix, netlink, violation (with a
    fixed `why`)."""
    if table in ('tcp', 'tcp6'):
        v6 = table == 'tcp6'
        (lip, lport), (rip, rport) = endpoint(fields[1], v6), endpoint(fields[2], v6)
        st = fields[3]
        state = TCP_STATES.get(st, 'unknown')
        lip, rip = plain(lip), plain(rip)
        if st == '0A':
            if lip.is_loopback and lport == port:
                return 'listen', {'port': lport}, True, state
            return 'violation', {'why': 'listen-other-port' if lip.is_loopback else 'listen-beyond-loopback', 'port': lport}, True, state
        if rip.is_unspecified and rport == 0:
            return 'unconnected-tcp', {}, False, state
        # Before loopback: the resolver may be a local stub (127.0.0.53).
        if rport == 53 and rip in nameservers:
            return 'dns-tcp', {}, True, state
        if rip.is_loopback:
            if port in (lport, rport):
                return 'loopback', {'ports': sorted({lport, rport})}, True, state
            return 'violation', {'why': 'loopback-other-port', 'port': rport}, True, state
        if rport == FETCH_PORT and within(rip, ALLOWED):
            if not by_core:
                return 'violation', {'why': 'fetch-not-by-core-only', 'remote': f'{rip}:{rport}'}, True, state
            return 'fetch', {'remote': f'{rip}:{rport}'}, False, state
        return 'violation', dict(remote(rip, rport), why='tcp-outside-allowed'), True, state
    if table in ('udp', 'udp6', 'udplite', 'udplite6'):
        v6 = table.endswith('6')
        rip, rport = endpoint(fields[2], v6)
        rip = plain(rip)
        if rip.is_unspecified and rport == 0:
            return 'unconnected-udp', {}, False, None
        # glibc's getaddrinfo orders the addresses it found (RFC 6724) by
        # connect(2) of a UDP socket to each, which sends nothing. Core asks
        # with no service (std getaddrinfo(host, NULL)), so port 0. UDP to
        # port 443 (QUIC) would be a request: a violation.
        if rport == 0 and within(rip, ALLOWED):
            return 'address-sort', {'remote': str(rip)}, True, None
        if rport == 53 and rip in nameservers:
            return 'dns', {}, True, None
        return 'violation', dict(remote(rip, rport), why='udp-outside-allowed', table=table), True, None
    if table == 'unix':
        return 'unix', {'type': fields[4], 'st': fields[5]}, True, None
    if table == 'netlink':
        return 'netlink', {'protocol': int(fields[1])}, True, None
    return 'violation', {'why': 'other-socket-table', 'table': table}, True, None


def nameservers_of(text):
    """The nameserver addresses of a resolv.conf; nothing else of it is kept."""
    found = set()
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == 'nameserver':
            try:
                found.add(plain(ipaddress.ip_address(parts[1].split('%')[0])))
            except ValueError:
                pass
    return found


def search_domains_of(text):
    """The search domains of a resolv.conf: only to scrub them from the outputs."""
    found = []
    for line in text.splitlines():
        parts = line.split()
        if parts and parts[0] in ('search', 'domain'):
            found += parts[1:]
    return found


def limits_of(text):
    """/proc/<pid>/limits: {key: [soft, hard]}, by LIMIT_KEYS."""
    found = {}
    for line in text.splitlines()[1:]:
        name, rest = line[:26].strip(), line[26:].split()
        if name in LIMIT_KEYS and len(rest) >= 2:
            found[LIMIT_KEYS[name]] = rest[:2]
    return found


def stat_of(text):
    """/proc/<pid>/stat: the fields after the command's parentheses."""
    rest = text[text.rindex(')') + 2:].split()
    return {'state': rest[0], 'ppid': int(rest[1]), 'pgrp': int(rest[2]), 'session': int(rest[3]),
            'ttyNr': int(rest[4]), 'nice': int(rest[16]), 'threads': int(rest[17]), 'starttime': int(rest[19])}


def status_of(text):
    found = {}
    for line in text.splitlines():
        key, _, value = line.partition(':')
        found[key] = value.strip()
    return found


def uid_of(status):
    try:
        return int(status.get('Uid', '').split()[0])
    except (IndexError, ValueError):
        return None


def fd_kind(target):
    """An open file of a runner as the report names it: never its path."""
    if target.startswith('pipe:'):
        return 'pipe'
    if target.startswith('socket:'):
        return 'socket'
    return 'null' if target == '/dev/null' else 'other'


def expected_limits(deadline_ms, memory_mib, core_limits):
    """The limits the launch recipe gives a runner (runner.rs `Limits::os`,
    recipe::apply): each target as both soft and hard limit, but never above
    Core's own hard limit (§4.5, the min rule)."""
    seconds = -(-deadline_ms // 1000)
    targets = {'as': (max(512 << 20, (memory_mib << 20) * 8),) * 2, 'cpu': (seconds + 1, seconds + 2),
               'nofile': (8, 8), 'fsize': (0, 0), 'core': (0, 0), 'nproc': (0, 0)}

    def number(text):
        return float('inf') if text == 'unlimited' else int(text)

    found = {}
    for name, (soft, hard) in targets.items():
        core_hard = number(core_limits[name][1])
        found[name] = [str(min(soft, core_hard)), str(min(hard, core_hard))]
    return found


RECIPE = {'NoNewPrivs': '1', 'SigIgn': '0000000000000000', 'SigBlk': '0000000000000000', 'oomScoreAdj': '1000',
          'nice': 10, 'environ': [], 'cwd': 'root', 'fds': {'0': 'pipe', '1': 'pipe', '2': 'null'}, 'ttyNr': 0,
          'ownGroup': True}


def recipe_problems(seen, limits, core_stat):
    """The keys of a runner's /proc reading that are not the recipe: only
    what the recipe itself sets counts (§4.5); cgroup and Seccomp are not here."""
    expected = dict(RECIPE, session=core_stat['session'])
    found = [key for key, value in expected.items() if seen.get(key) != value]
    found += [f'limit-{name}' for name, value in limits.items() if (seen.get('limits') or {}).get(name) != value]
    return found


class Scrubber:
    """Outputs name no host, search domain or local folder of the runner."""

    def __init__(self, root, hostname, domains):
        pairs = [(str(root), '$T')]
        pairs += [(name, '<host>') for name in {hostname, hostname.split('.')[0]} if len(name) >= 3]
        pairs += [(domain, '<domain>') for domain in domains if len(domain) >= 3]
        self.pairs = sorted(pairs, key=lambda pair: -len(pair[0]))

    def text(self, text):
        for old, new in self.pairs:
            text = text.replace(old, new)
        return text

    def value(self, value):
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, list):
            return [self.value(item) for item in value]
        if isinstance(value, dict):
            return {self.text(str(key)): self.value(item) for key, item in value.items()}
        return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """This check's own requests follow no redirect."""

    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def proc_text(pid, name):
    return Path(f'/proc/{pid}/{name}').read_text()


def cgroup_of(text):
    """Whether a process is in a cgroup v2, and that cgroup's memory.max where it can be read; never its path."""
    path = next((line[3:] for line in text.splitlines() if line.startswith('0::')), None)
    found = {'v2': path is not None, 'memoryMax': None}
    if path:
        try:
            found['memoryMax'] = Path('/sys/fs/cgroup' + path, 'memory.max').read_text().strip()
        except OSError:
            pass
    return found


class Check:
    def __init__(self, product, reviewed, lab, ci_run, out):
        self.product, self.reviewed, self.lab, self.ci_run, self.out = product, reviewed, lab, ci_run, out
        self.root = Path(tempfile.mkdtemp(prefix='wc-', dir=os.environ.get('RUNNER_TEMP'))).resolve()
        resolv = Path('/etc/resolv.conf').read_text() if Path('/etc/resolv.conf').is_file() else ''
        self.nameservers = nameservers_of(resolv)
        self.scrubber = Scrubber(self.root, socket.gethostname(), search_domains_of(resolv))
        self.checks, self.notes, self.tripped = [], {}, []
        # The sampler's records: written by its thread, read by the steps, under this lock.
        self.lock = threading.RLock()
        self.done = threading.Event()
        self.step = 'setup'
        # What Core may do by now: reads (established connections out) and runner starts.
        self.allowed = {'reads': 0, 'runners': 0}
        self.core = None
        self.core_exe = self.runner_exe = None
        self.port = free_port()
        self.processes, self.runners, self.sockets, self.final = {}, {}, {}, set()
        self.passes, self.longest_gap, self.last_pass = 0, 0.0, None
        self.child_lists = None
        self.started = time.monotonic()
        self.host = host_facts()
        self.env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LANG': 'C.UTF-8', 'HOME': str(self.root / 'home'),
                    'TMPDIR': str(self.root / 't')}

    # ---- checks and the stop

    def check(self, name, expected, actual):
        assert name in CHECKS, name
        ok = expected == actual
        self.checks.append({'id': name, 'step': self.step, 'ok': ok, 'expected': expected, 'actual': actual})
        print(f'{"ok" if ok else "FAILED"} [{self.step}] {name}: {CHECKS[name]}', flush=True)
        return ok

    def gate(self):
        """The first failed check, or the watchdog, stops the check here."""
        if self.tripped:
            raise Stopped('watchdog', reason=self.tripped[0]['reason'])
        failed = [c['id'] for c in self.checks if not c['ok']]
        if failed:
            raise Stopped('check-failed', check=failed[0])

    def kill_identified(self, pid, starttime, exe, group=False):
        """SIGKILL only to the process read now as the one identified (PID, start time, executable)."""
        try:
            stat, now_exe = stat_of(proc_text(pid, 'stat')), os.readlink(f'/proc/{pid}/exe')
        except (OSError, ValueError, IndexError):
            return 'gone'
        if stat['starttime'] != starttime or now_exe != exe:
            return 'not-identified'
        if group and stat['pgrp'] != pid:
            return 'not-own-group'
        try:
            (os.killpg if group else os.kill)(pid, signal.SIGKILL)
        except ProcessLookupError:
            return 'gone'
        except OSError:
            return 'not-killed'
        return 'killed'

    def trip(self, reason, **detail):
        """The watchdog: the check stops; Core and its runners are killed, each by identity."""
        with self.lock:
            if self.tripped:
                return
            self.tripped.append(dict(detail, reason=reason, step=self.step, allowed=dict(self.allowed),
                                     at=round(time.monotonic() - self.started, 3)))
        killed = []
        if self.core:
            killed.append({'what': 'core', 'pid': self.core['pid'],
                           'result': self.kill_identified(self.core['pid'], self.core['starttime'], self.core['exe'])})
        for pid, info in list(self.runners.items()):
            if 'goneAt' not in info:
                killed.append({'what': 'runner', 'pid': pid,
                               'result': self.kill_identified(pid, info['starttime'], info['exe'], group=True)})
        self.tripped[0]['killed'] = killed
        print(f'watchdog [{self.step}] {reason}: '
              + (', '.join(f'{k["what"]} {k["pid"]} {k["result"]}' for k in killed) or 'nothing to kill'), flush=True)

    # ---- the sampler and its watchdog

    def children(self, pid):
        """A process's children: from each of its threads' children list, or,
        on a kernel without that list, by every process's parent."""
        found = set()
        if self.child_lists is None:
            self.child_lists = Path(f'/proc/{pid}/task/{pid}/children').exists()
        if not self.child_lists:
            for entry in os.listdir('/proc'):
                if entry.isdigit():
                    try:
                        if stat_of(proc_text(entry, 'stat'))['ppid'] == pid:
                            found.add(int(entry))
                    except (OSError, ValueError, IndexError):
                        pass
            return found
        try:
            for task in os.listdir(f'/proc/{pid}/task'):
                try:
                    found.update(int(child) for child in proc_text(pid, f'task/{task}/children').split())
                except FileNotFoundError:
                    pass
        except (OSError, ValueError):
            pass
        return found

    def tree(self, pid):
        found, pending = [pid], [pid]
        while pending:
            for child in self.children(pending.pop()):
                if child not in found:
                    found.append(child)
                    pending.append(child)
        return found

    def exe_kind(self, exe):
        """An executable as the report names it: never its path."""
        if self.core_exe is not None and exe == str(self.core_exe):
            return 'core'
        if self.runner_exe is not None and exe == str(self.runner_exe):
            return 'runner'
        return 'other'

    def look(self, pid, now):
        """A process of Core's tree, seen now: Core, a runner, or a child of
        Core before its exec; anything else stops the check."""
        try:
            stat = stat_of(proc_text(pid, 'stat'))
        except (OSError, ValueError, IndexError):
            return
        try:
            exe = os.readlink(f'/proc/{pid}/exe')
        except OSError:
            exe = None
        info = self.processes.setdefault(pid, {'firstAt': round(now - self.started, 4), 'ppid': stat['ppid'],
                                               'starttime': stat['starttime'], 'exes': []})
        info['lastAt'] = round(now - self.started, 4)
        if exe and exe not in info['exes']:
            info['exes'].append(exe)
        if not self.core or pid == self.core['pid'] or exe is None or exe == self.core['exe']:
            return
        if exe != str(self.runner_exe):
            self.trip('child-not-runner', pid=pid, exe=self.exe_kind(exe))
            return
        runner = self.runners.get(pid)
        if runner is None:
            runner = self.runners[pid] = {'firstAt': round(now - self.started, 4), 'step': self.step, 'ppid': stat['ppid'],
                                          'starttime': stat['starttime'], 'exe': exe, 'hwmKiB': 0, 'samples': 0}
            if len(self.runners) > self.allowed['runners']:
                self.trip('runners-beyond-allowance', runners=len(self.runners))
        runner['lastAt'] = round(now - self.started, 4)
        try:
            fields = status_of(proc_text(pid, 'status'))
            runner['hwmKiB'] = max(runner['hwmKiB'], kib_of(fields.get('VmHWM', '0 kB')) or 0)
            runner['samples'] += 1
        except (OSError, ValueError):
            return
        if 'recipe' not in runner:
            try:
                fds = {fd: fd_kind(os.readlink(f'/proc/{pid}/fd/{fd}')) for fd in sorted(os.listdir(f'/proc/{pid}/fd'), key=int)}
                runner['recipe'] = {
                    'NoNewPrivs': fields.get('NoNewPrivs'), 'SigIgn': fields.get('SigIgn'), 'SigBlk': fields.get('SigBlk'),
                    'SigCgt': fields.get('SigCgt'), 'Seccomp': fields.get('Seccomp'), 'CapEff': fields.get('CapEff'),
                    'uid': uid_of(fields), 'oomScoreAdj': proc_text(pid, 'oom_score_adj').strip(), 'nice': stat['nice'],
                    'ttyNr': stat['ttyNr'], 'ownGroup': stat['pgrp'] == pid, 'session': stat['session'],
                    'limits': limits_of(proc_text(pid, 'limits')),
                    'environ': sorted(v.split(b'=', 1)[0].decode(errors='replace')
                                      for v in Path(f'/proc/{pid}/environ').read_bytes().split(b'\0') if v),
                    'cwd': 'root' if os.readlink(f'/proc/{pid}/cwd') == '/' else 'other', 'fds': fds,
                    'cgroup': cgroup_of(proc_text(pid, 'cgroup'))}
            except (OSError, ValueError):
                pass

    def sockets_of(self, pid):
        found = set()
        try:
            for fd in os.listdir(f'/proc/{pid}/fd'):
                target = os.readlink(f'/proc/{pid}/fd/{fd}')
                if target.startswith('socket:['):
                    found.add(int(target[8:-1]))
        except (OSError, ValueError):
            pass
        return found

    def net_tables(self, pid):
        """inode -> (table, fields) for Core's network namespace, read now. Kept
        for this pass only: what is not Core's is never written."""
        found = {}
        for table, column in NET_TABLES.items():
            try:
                lines = proc_text(pid, f'net/{table}').splitlines()[1:]
            except OSError:
                continue
            for line in lines:
                fields = line.split()
                if len(fields) > column and fields[column].isdigit() and fields[column] != '0':
                    found[int(fields[column])] = (table, fields)
        return found

    def by_core(self, holders):
        return all(pid == self.core['pid'] or set(self.processes.get(pid, {}).get('exes', [])) <= {self.core['exe']}
                   for pid in holders) and self.core['pid'] in holders

    def track_sockets(self, holding, now):
        pending = [inode for inode in holding if inode not in self.final]
        table = self.net_tables(self.core['pid']) if pending else {}
        for inode in pending:
            rec = self.sockets.get(inode)
            if rec is None:
                rec = self.sockets[inode] = {'first': round(now - self.started, 4), 'step': self.step, 'kind': None, 'states': []}
            entry = table.get(inode)
            if entry is None:
                rec.setdefault('unlistedSince', now)
                if now - rec['unlistedSince'] > UNLISTED_SECONDS:
                    rec['kind'] = 'violation'
                    self.final.add(inode)
                    self.trip('socket-in-no-table', inode=inode)
                continue
            rec.pop('unlistedSince', None)
            kind, detail, final, state = classify(*entry, port=self.port, nameservers=self.nameservers,
                                                  by_core=self.by_core(holding[inode]))
            if kind == 'fetch' and rec['kind'] != 'fetch':
                # A connection out first seen once the reads allowed by now
                # are all established is one more read: stopped at once,
                # before its TLS or HTTP.
                before = sum(1 for other, r in self.sockets.items() if other != inode and 'up' in r)
                if before >= self.allowed['reads']:
                    rec['beyondAllowed'] = True
                    self.trip('read-beyond-allowance', reads=before, remote=detail.get('remote'))
            rec['kind'] = kind
            rec.update(detail)
            if state and state not in rec['states']:
                rec['states'].append(state)
            if kind == 'fetch' and entry[1][3] in WAS_UP and 'up' not in rec:
                rec['up'], rec['upStep'] = round(now - self.started, 4), self.step
            if kind.startswith('unconnected') and now - (self.started + rec['first']) > UNLISTED_SECONDS:
                rec['kind'], rec['why'], final = 'violation', f'{kind}-too-long', True
            if final or 'up' in rec:
                self.final.add(inode)
            if rec['kind'] == 'violation':
                self.trip(rec.get('why', 'socket-outside-allowed'), inode=inode,
                          **{key: rec[key] for key in ('remote', 'nonPublic', 'port', 'table') if key in rec})

    def watchdog(self, now):
        up = sum(1 for r in self.sockets.values() if 'up' in r)
        tried = sum(1 for r in self.sockets.values() if r.get('kind') == 'fetch' or 'up' in r)
        if up > self.allowed['reads']:
            self.trip('established-beyond-allowance', established=up)
        elif tried and (not self.allowed['reads'] or tried > ATTEMPTS_PER_READ * self.allowed['reads']):
            self.trip('tried-beyond-allowance', tried=tried)
        if now - self.started > CHECK_SECONDS:
            self.trip('check-time-over', seconds=CHECK_SECONDS)

    def sample_pass(self):
        with self.lock:
            self.sample_locked()

    def sample_locked(self):
        now = time.monotonic()
        if self.last_pass is not None:
            self.longest_gap = max(self.longest_gap, now - self.last_pass)
        self.last_pass = now
        self.passes += 1
        core = self.core
        if not core:
            return
        holding = {}
        for pid in self.tree(core['pid']):
            self.look(pid, now)
            for inode in self.sockets_of(pid):
                holding.setdefault(inode, set()).add(pid)
        for pid, info in self.runners.items():
            if 'goneAt' not in info and not Path(f'/proc/{pid}').exists():
                info['goneAt'] = round(now - self.started, 4)
        if holding:
            self.track_sockets(holding, now)
        self.watchdog(now)

    def sample(self):
        while not self.done.is_set():
            try:
                self.sample_pass()
            except Exception as error:  # a sampler that fails stops the check
                self.trip('sampler-failed', error=error_kind(error))
                return
            time.sleep(SAMPLE_SECONDS)

    # ---- Core

    def call(self, path, method='GET', body=None):
        self.gate()
        headers = {'x-yuzuno-client': 'desktop'}
        data = None
        if body is not None:
            headers['content-type'] = 'application/json'
            data = json.dumps(body).encode()
        elif method != 'GET':
            data = b''
        request = urllib.request.Request(f'http://127.0.0.1:{self.port}{path}', method=method, headers=headers, data=data)
        try:
            with OPENER.open(request, timeout=CALL_SECONDS) as response:
                code, text = response.status, response.read().decode(errors='replace')
        except urllib.error.HTTPError as error:
            code, text = error.code, error.read().decode(errors='replace')
        except OSError as error:
            return None, {'error': error_kind(error)}
        try:
            value = json.loads(text)
        except ValueError:
            value = {'unparsed': True}
        return code, value if isinstance(value, dict) else {'unparsed': True}

    def healthy(self, release):
        code, health = self.call('/api/health')
        if code == 200 and health.get('apiReady') and health.get('storageReady') and health.get('releaseId') == release:
            return health
        return None

    def until(self, predicate, limit, waiting):
        deadline = time.monotonic() + limit
        while time.monotonic() < deadline:
            self.gate()
            value = predicate()
            if value:
                return value
            time.sleep(0.05)
        raise Stopped('timeout', waiting=waiting, seconds=limit)

    def identify(self, pid):
        stat = stat_of(proc_text(pid, 'stat'))
        return {'pid': pid, 'starttime': stat['starttime'], 'exe': os.readlink(f'/proc/{pid}/exe'), 'session': stat['session']}

    def entry(self, command, workspace):
        """updates/start <command>: its one JSON line and exit status; nothing else of its output."""
        done = subprocess.run([str(self.managed / 'updates/start'), command, '--install-dir', str(self.managed),
                               '--port', str(self.port), '--workspace-id', workspace],
                              capture_output=True, text=True, env=self.env, timeout=180)
        lines = [line for line in done.stdout.splitlines() if line.strip()]
        try:
            value = json.loads(lines[-1])
        except (IndexError, ValueError):
            value = None
        return (value if isinstance(value, dict) else {'unparsed': True}), done.returncode

    def core_reading(self, pid):
        status = status_of(proc_text(pid, 'status'))
        return {key: status.get(key) for key in ('SigIgn', 'SigBlk', 'SigCgt', 'NoNewPrivs', 'Seccomp', 'CapEff')} | {
            'rssKiB': kib_of(status.get('VmRSS')), 'limits': limits_of(proc_text(pid, 'limits')),
            'stat': stat_of(proc_text(pid, 'stat')), 'cgroup': cgroup_of(proc_text(pid, 'cgroup'))}

    # ---- the steps

    def package(self):
        self.step = 'package'
        build = read(self.product / 'build.json')
        self.check('build-json', ['linux-x86_64', self.lab], [build.get('platform'), build.get('source')])
        self.gate()
        inputs = self.root / 'inputs'
        extract(self.product / 'inputs.tar.gz', inputs)
        verify_tree(inputs, build['files'])
        self.release = f'yn296-check-{self.lab[:12]}'
        notes = self.root / 'notes.txt'
        notes.write_text('YN-296 Linux check: a test package with transforms open, for this run only; never published\n')
        bundle = self.root / 'bundle'
        argv = [sys.executable, '-I', str(ROOT / 'tools/package-release.py'), '--core', inputs / 'bin/yuzuno-workspace',
                '--helper', inputs / 'bin/yuzuno-update-helper', '--runner', inputs / 'bin/yuzuno-widget-run',
                '--licenses', inputs / 'licenses', '--web', inputs / 'web', '--claude', inputs / 'claude',
                '--result-validator', inputs / 'result-validator', '--windows-helper', inputs / 'windows-jobs',
                '--build-json', self.product / 'build.json', '--out', bundle, '--notes-file', notes,
                '--release-id', self.release, '--version', f'YN-296 Linux check {self.lab[:12]}', '--git-sha', self.lab]
        # Its output stays here: only its exit status is reported.
        done = subprocess.run(list(map(str, argv)), capture_output=True, text=True, cwd=ROOT)
        if done.returncode:
            raise Stopped('package-failed', exit=done.returncode)
        manifest = read(bundle / 'manifest.json')
        files = {k: v for k, v in inventory(bundle).items() if k != 'manifest.json'}
        self.check('package', [self.lab, 'linux-x86_64', self.release, True],
                   [manifest.get('gitSha'), manifest.get('platform'), manifest.get('releaseId'), files == manifest.get('files')])
        self.notes['package'] = {'releaseId': self.release, 'manifestSha256': digest(bundle / 'manifest.json'),
                                 'files': len(manifest['files']),
                                 'binaries': {name: manifest['files'][name]['sha256'] for name in BINARIES},
                                 'inputs': {'buildJson': digest(self.product / 'build.json'),
                                            'archive': digest(self.product / 'inputs.tar.gz')}}
        self.bundle, self.manifest_sha = bundle, digest(bundle / 'manifest.json')
        self.gate()

    def register(self):
        self.step = 'register'
        self.managed = self.root / 'm'
        for name in ('home', 't', 'work'):
            (self.root / name).mkdir()
        done = subprocess.run([str(self.bundle / 'bin/yuzuno-update-helper'), 'register', '--install-dir', str(self.managed),
                               '--bundle', str(self.bundle), '--manifest-sha256', self.manifest_sha,
                               '--reviewed-source', f'YN-296 Linux check: a test package of {self.lab}, never published',
                               '--initialize'], capture_output=True, text=True, env=self.env, timeout=240)
        current = read(self.managed / 'current.json') if (self.managed / 'current.json').is_file() else {}
        self.check('register', [0, self.release, self.manifest_sha],
                   [done.returncode, current.get('releaseId'), current.get('manifestSha256')])
        self.gate()
        release = self.managed / 'releases' / self.release
        self.core_exe, self.runner_exe = release / 'bin/yuzuno-workspace', release / 'bin/yuzuno-widget-run'
        manifest = read(release / 'manifest.json')
        self.check('runner-file', [manifest['files']['bin/yuzuno-widget-run']['sha256'], 0o555],
                   [digest(self.runner_exe), self.runner_exe.stat().st_mode & 0o777])
        self.gate()

    def first_core(self):
        """Core started once directly, as an install's first start: it records how it started."""
        self.step = 'core-1'
        log = (self.root / 'core-1.log').open('wb')
        child = subprocess.Popen([str(self.core_exe), '--install-dir', str(self.managed), '--data-dir', str(self.root / 'd'),
                                  '--port', str(self.port), '--cwd', str(self.root / 'work'), '--codex', str(self.root / 'no-codex')],
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, env=self.env)
        log.close()
        try:
            self.core = self.identify(child.pid)

            def answered():
                if child.poll() is not None:
                    raise Stopped('core-1-exited', exit=child.returncode)
                return self.healthy(self.release)
            health = self.until(answered, 90, 'core-1-health')
            self.workspace = health['workspaceId']
            self.until(lambda: (self.managed / 'updates/launch.json').is_file() and (self.managed / 'updates/start').is_symlink(),
                       30, 'core-1-launch-record')
            child.send_signal(signal.SIGTERM)
            code = child.wait(30)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            self.core = None
        self.check('core-1', 0, code)
        self.gate()

    def start(self):
        self.step = 'core-2'
        started, code = self.entry('start', self.workspace)
        self.notes['start'] = {'state': started.get('state'), 'releaseId': started.get('releaseId'), 'exit': code}
        self.check('start', ['started', self.release, self.workspace, True, 0],
                   [started.get('state'), started.get('releaseId'), started.get('workspaceId'), isinstance(started.get('pid'), int), code])
        self.gate()
        with self.lock:
            self.core = self.identify(started['pid'])
        self.until(lambda: self.healthy(self.release), 90, 'core-2-health')
        reading = self.notes['core'] = self.core_reading(self.core['pid'])
        names = sorted({v.split(b'=', 1)[0].decode(errors='replace')
                        for v in Path(f'/proc/{self.core["pid"]}/environ').read_bytes().split(b'\0') if b'=' in v})
        forbidden = [n for n in names if n.startswith(('YUZUNO_WIDGET_RUNNER', 'GITHUB_', 'ACTIONS_', 'RUNNER_'))
                     or 'proxy' in n.lower() or 'token' in n.lower()]
        reading['environment'] = {'names': len(names), 'forbidden': forbidden}
        self.check('core-2', [True, True, []],
                   [self.core['exe'] == str(self.core_exe), reading['stat']['session'] == self.core['pid'], forbidden])
        self.gate()

    def before_reads(self):
        self.step = 'before-reads'
        code, listed = self.call('/api/widgets')
        self.check('capabilities', [200, 'ready', []],
                   [code, (listed.get('capabilities') or {}).get('transforms'), listed.get('widgets')])
        code, limits = self.call('/api/widgets/run-limits')
        self.check('run-limits', [200, 'on', 500, 64, 256],
                   [code, limits.get('transforms'), limits.get('transformDeadlineMs'), limits.get('transformMemoryMiB'),
                    limits.get('transformOutputKiB')])
        code, saved = self.call('/api/widgets/run-limits', 'PUT', {'transformDeadlineMs': DEADLINE_MS, 'version': limits.get('version')})
        code_back, back = self.call('/api/widgets/run-limits')
        self.check('deadline', [200, 200, DEADLINE_MS], [code, code_back, back.get('transformDeadlineMs')])
        self.ids, self.offers = {}, {}
        for key, spec in WIDGETS.items():
            code, drafted = self.call('/api/widgets', 'POST', {'spec': spec})
            self.ids[key] = drafted.get('id')
            code_shown, shown = self.call(f'/api/widgets/{self.ids[key]}/versions/1')
            offer = shown.get('offer') or {}
            self.offers[key] = offer
            transform = offer.get('transform') or {}
            self.check(f'offer-{key}', [200, 200, ['raw.githubusercontent.com'], digest_text(spec['transform']['code']), True],
                       [code, code_shown, offer.get('targets'), transform.get('sha256'), transform.get('code') == spec['transform']['code']])
        self.gate()
        code, refused = self.call(self.trial_path('W1'), 'POST', self.offered('W1', run_code=False))
        time.sleep(0.5)
        with self.lock:
            runners = len(self.runners)
        self.check('refused', [409, 'code_not_confirmed', 0, 0], [code, refused.get('error'), self.fetches(), runners])
        self.gate()

    def trial_path(self, key):
        return f'/api/widgets/{self.ids[key]}/versions/1/trial'

    def offered(self, key, run_code=True):
        offer = self.offers[key]
        body = {'hash': offer.get('hash'), 'targets': offer.get('targets'), 'account': offer.get('account'),
                'flowDigest': offer.get('flowDigest')}
        if run_code:
            body['runCode'] = {'sha256': offer['transform']['sha256']}
        return body

    def fetches(self):
        with self.lock:
            return sum(1 for r in self.sockets.values() if r.get('kind') == 'fetch' or 'up' in r)

    def established(self):
        with self.lock:
            return sum(1 for r in self.sockets.values() if 'up' in r)

    def settled(self):
        """Every runner gone and no connection out still held by Core."""
        with self.lock:
            if any('goneAt' not in info for info in self.runners.values()):
                return False
            held = set()
            for pid in self.tree(self.core['pid']):
                held |= self.sockets_of(pid)
            return not any(inode in held for inode, r in self.sockets.items() if r.get('kind') == 'fetch')

    def read(self, number, key):
        self.step = f'read-{number}'
        rss_before = kib_of(status_of(proc_text(self.core['pid'], 'status')).get('VmRSS'))
        with self.lock:
            known = set(self.runners)
            self.allowed = {'reads': number, 'runners': number}
        began = time.monotonic()
        code, answer = self.call(self.trial_path(key), 'POST', self.offered(key))
        took = time.monotonic() - began
        self.until(self.settled, 30, f'read-{number}-settled')
        rss_after = kib_of(status_of(proc_text(self.core['pid'], 'status')).get('VmRSS'))
        with self.lock:
            new = [dict(self.runners[pid]) for pid in self.runners if pid not in known]
        self.notes[f'read-{number}'] = {'widget': key, 'answer': answer, 'seconds': round(took, 3),
                                        'coreRssKiB': [rss_before, rss_after], 'runners': new}
        self.check(f'read-{number}', [number, 1, [self.core['pid']]], [self.established(), len(new), [r['ppid'] for r in new]])
        return code, answer, new

    def reads(self):
        code, answer, new = self.read(1, 'W1')
        expected = json.loads((ROOT / SAMPLE['copy']).read_text())
        matches = answer.get('output') == {'metrics': [{'label': 'name', 'value': expected['name']},
                                                       {'label': 'version', 'value': expected['version']}]}
        self.notes['read-1']['outputMatches'] = matches
        self.check('read-1-output', [200, None, True, True],
                   [code, answer.get('error'), matches, isinstance(answer.get('trialId'), str)])
        seen = (new[0] if new else {}).get('recipe') or {}
        core_limits = self.notes['core']['limits']
        limits = expected_limits(DEADLINE_MS, 64, core_limits)
        self.notes['recipe'] = {'runner': seen, 'expectedLimits': limits, 'coreHard': {n: core_limits[n][1] for n in limits}}
        self.check('read-1-recipe', [True, []],
                   [bool(seen), recipe_problems(seen, limits, self.notes['core']['stat']) if seen else ['not-read']])
        self.gate()
        code, answer, new = self.read(2, 'S2')
        peak = max((r['hwmKiB'] for r in new), default=0)
        self.check('read-2-error', [200, 'transform_memory'], [code, answer.get('error')])
        self.check('read-2-peak', [True, True], [bool(new and new[0]['samples']), 0 < peak < PEAK_KIB])
        self.gate()

    def stop(self):
        self.step = 'stop'
        stopped, code = self.entry('stop', self.workspace)
        self.notes['stop'] = {'state': stopped.get('state'), 'exit': code}
        self.check('stop', ['stopped', 0], [stopped.get('state'), code])
        self.until(lambda: not Path(f'/proc/{self.core["pid"]}').exists(), 30, 'core-2-exit')
        with self.lock:
            left = [pid for pid in self.tree(self.core['pid']) if pid != self.core['pid']]
            left += [pid for pid, info in self.runners.items() if Path(f'/proc/{pid}').exists()]
            runners = len(self.runners)
        self.check('left', [[], 2], [left, runners])

    def run(self):
        sampler = threading.Thread(target=self.sample, daemon=True)
        sampler.start()
        stopped = None
        try:
            for step in (self.package, self.register, self.first_core, self.start, self.before_reads, self.reads, self.stop):
                step()
        except Stopped as stop:
            stopped = dict(stop.fields, kind=stop.kind, step=self.step)
        except Exception as error:  # any error stops the check; reported by its class, never retried
            stopped = {'kind': 'error', 'error': error_kind(error), 'step': self.step}
        finally:
            self.done.set()
            sampler.join(5)
            self.end_left()
        if stopped:
            shown, _ = sanitize(stopped)
            print('stopped: ' + ' '.join(f'{key}={value}' for key, value in shown.items()), flush=True)
        return self.report(stopped)

    def end_left(self):
        """After a stop: Core asked to stop as a user would, then, if it is
        still there, killed by identity, and so is any runner left."""
        left = {}
        try:
            core = self.core
            if core and Path(f'/proc/{core["pid"]}').exists() and not self.tripped and getattr(self, 'workspace', None):
                try:
                    answer, code = self.entry('stop', self.workspace)
                    left['stop'] = {'state': answer.get('state'), 'exit': code}
                except (OSError, subprocess.SubprocessError) as error:
                    left['stop'] = {'error': error_kind(error)}
                deadline = time.monotonic() + STOP_SECONDS
                while Path(f'/proc/{core["pid"]}').exists() and time.monotonic() < deadline:
                    time.sleep(0.05)
            if core and Path(f'/proc/{core["pid"]}').exists():
                left['core'] = self.kill_identified(core['pid'], core['starttime'], core['exe'])
            for pid, info in list(self.runners.items()):
                if Path(f'/proc/{pid}').exists():
                    left[f'runner-{pid}'] = self.kill_identified(pid, info['starttime'], info['exe'], group=True)
        except Exception as error:  # the report is still written
            left['error'] = error_kind(error)
        if left:
            self.notes['leftAfterStop'] = left

    def report(self, stopped):
        self.out.mkdir(parents=True)
        with self.lock:
            return self.write_report(stopped)

    def write_report(self, stopped):
        """report.json from an allowlist of what the check read, and its digest; nothing else is written."""
        def runner_row(info):
            return {key: info.get(key) for key in ('step', 'ppid', 'firstAt', 'lastAt', 'goneAt', 'hwmKiB', 'samples')}
        each = {}
        for number in (1, 2):
            note = self.notes.get(f'read-{number}')
            if note:
                answer = note['answer']
                each[str(number)] = {'widget': note['widget'], 'seconds': note['seconds'], 'coreRssKiB': note['coreRssKiB'],
                                     'answer': {'ok': answer.get('ok'), 'error': answer.get('error'),
                                                'trialId': isinstance(answer.get('trialId'), str)},
                                     'outputMatches': note.get('outputMatches'),
                                     'runners': [runner_row(r) for r in note['runners']]}
        fetches = [r for r in self.sockets.values() if r.get('kind') == 'fetch']
        report = {'check': TITLE, 'scope': SCOPE, 'reviewed': self.reviewed, 'lab': self.lab, 'ciRun': self.ci_run,
                  'sample': SAMPLE, 'host': self.host,
                  'passed': sum(c['ok'] for c in self.checks), 'failed': sum(not c['ok'] for c in self.checks),
                  'stopped': stopped, 'tripped': self.tripped, 'checks': self.checks,
                  'package': self.notes.get('package'),
                  'core': {'start': self.notes.get('start'), 'reading': self.notes.get('core'), 'stop': self.notes.get('stop')},
                  'reads': {'established': self.established(), 'tried': self.fetches(),
                            'remotes': sorted({r['remote'] for r in fetches}), 'each': each},
                  'recipe': self.notes.get('recipe'),
                  'connections': [{key: r.get(key) for key in ('step', 'first', 'states', 'remote', 'up', 'upStep', 'beyondAllowed')}
                                  for r in fetches],
                  'socketKinds': {kind: sum(1 for r in self.sockets.values() if (r.get('kind') or 'unknown') == kind)
                                  for kind in sorted({r.get('kind') or 'unknown' for r in self.sockets.values()})},
                  'runners': {str(pid): runner_row(info) for pid, info in self.runners.items()},
                  'processes': {'seen': len(self.processes),
                                'kinds': sorted({self.exe_kind(exe) for info in self.processes.values() for exe in info['exes']})},
                  'sampler': {'everySeconds': SAMPLE_SECONDS, 'passes': self.passes, 'longestGapSeconds': round(self.longest_gap, 4),
                              'children': 'task-children' if self.child_lists else 'parent-scan', 'note': SAMPLING},
                  'leftAfterStop': self.notes.get('leftAfterStop'), 'hidden': 0}
        assert list(report) == REPORT_KEYS
        clean, hidden = sanitize(self.scrubber.value(report))
        clean['hidden'] = hidden
        write(self.out / 'report.json', clean)
        (self.out / 'SHA256SUMS').write_text(''.join(f'{digest(self.out / name)}  {name}\n' for name in OUTPUTS if name != 'SHA256SUMS'))
        ok = not stopped and not self.tripped and report['failed'] == 0 and report['passed'] > 0
        print(f'{"PASS" if ok else "FAIL"}: {report["passed"]} passed, {report["failed"]} failed, {hidden} values not shown', flush=True)
        return ok


def digest_text(text):
    return hashlib.sha256(text.encode()).hexdigest()


def outputs_problems(out):
    """The upload carries only the allowlisted report and its digest, every string of it of a safe form."""
    names = sorted(path.name for path in out.iterdir()) if out.is_dir() else []
    if names != sorted(OUTPUTS):
        return [f'the outputs are not exactly {" and ".join(OUTPUTS)}']
    found = [f'{name} is not a regular file' for name in OUTPUTS if (out / name).is_symlink() or not (out / name).is_file()]
    if found:
        return found
    try:
        sums = {name: sha for sha, name in (line.split('  ', 1) for line in (out / 'SHA256SUMS').read_text().splitlines())}
    except ValueError:
        sums = {}
    found += [f'{name} differs from SHA256SUMS' for name in OUTPUTS if name != 'SHA256SUMS' and sums.get(name) != digest(out / name)]
    try:
        report = json.loads((out / 'report.json').read_text())
    except ValueError:
        return found + ['report.json is not JSON']
    if not isinstance(report, dict) or list(report) != REPORT_KEYS:
        found.append('report.json does not have exactly the allowlisted fields')
    else:
        unsafe = sanitize(report)[1]
        if unsafe:
            found.append(f'report.json has {unsafe} values or keys not of a safe form')
    return found


def git(*args, cwd=ROOT):
    return subprocess.run(['git', *args], cwd=cwd, capture_output=True, text=True, check=True).stdout.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('open-in-this-run', help=f'Open transforms on Linux x86_64 in {RUNNER_RS} of this checkout')
    closed = commands.add_parser('closed', help='Check this checkout is the reviewed commit, unchanged, transforms closed')
    closed.add_argument('--reviewed', required=True)
    only = commands.add_parser('only-difference', help='Check this checkout\'s commit is the reviewed one with the one line opened')
    only.add_argument('--reviewed', required=True)
    run = commands.add_parser('check', help='Package, install, start and check; write the outputs')
    run.add_argument('product', type=Path, help='The directory with build.json and inputs.tar.gz')
    run.add_argument('--reviewed', required=True, help='The reviewed commit of main this run checks')
    run.add_argument('--lab', required=True, help='The copy\'s commit: the reviewed one with transforms open')
    run.add_argument('--ci-run', required=True, help='The passed push CI run of the reviewed commit')
    run.add_argument('--out', type=Path, required=True, help='A new folder for the outputs')
    listed = commands.add_parser('outputs', help='Check the outputs folder before its upload')
    listed.add_argument('out', type=Path)
    args = parser.parse_args()
    if args.command == 'open-in-this-run':
        path = ROOT / RUNNER_RS
        try:
            path.write_text(open_in_this_run(path.read_text()))
        except ValueError as error:
            print(f'::error::{error}')
            return 1
        return 0
    if args.command in ('closed', 'only-difference'):
        if not SHA.match(args.reviewed):
            print('::error::--reviewed is not a full commit SHA')
            return 1
        dirty = bool(git('status', '--porcelain', '--untracked-files=no'))
        if args.command == 'closed':
            found = closed_problems(git('rev-parse', 'HEAD'), args.reviewed, dirty, (ROOT / RUNNER_RS).read_text())
        else:
            found = difference_problems(args.reviewed, git('rev-parse', 'HEAD^'),
                                        git('diff', '--name-only', args.reviewed, 'HEAD').splitlines(), dirty,
                                        git('show', f'{args.reviewed}:{RUNNER_RS}'), git('show', f'HEAD:{RUNNER_RS}'))
        for problem in found:
            print(f'::error::{problem}')
        if not found:
            print(f'{args.command}: ok, {git("rev-parse", "HEAD")}')
        return 1 if found else 0
    if args.command == 'outputs':
        found = outputs_problems(args.out)
        for problem in found:
            print(f'::error::{problem}')
        return 1 if found else 0
    if not (SHA.match(args.reviewed) and SHA.match(args.lab) and re.fullmatch(r'[1-9][0-9]{0,19}', args.ci_run)):
        print('::error::--reviewed and --lab must be full commit SHAs and --ci-run a run ID')
        return 1
    if args.out.exists():
        print('::error::the outputs folder exists; give a new one')
        return 1
    if (sys.platform, os.uname().machine) != ('linux', 'x86_64'):
        print('::error::this check runs on Linux x86_64 only')
        return 1
    copy = ROOT / SAMPLE['copy']
    if digest(copy) != SAMPLE['sha256'] or copy.stat().st_size != SAMPLE['bytes']:
        print(f'::error::{SAMPLE["copy"]} is not the fixed file\'s bytes')
        return 1
    return 0 if Check(args.product.resolve(), args.reviewed, args.lab, args.ci_run, args.out).run() else 1


if __name__ == '__main__':
    # Any error by its class only: an exception's text, or a traceback, may
    # name a path or a command line.
    threading.excepthook = lambda hook: print(f'error in a thread: {error_kind(hook.exc_value)}', flush=True)
    try:
        code = main()
    except SystemExit:
        raise
    except BaseException as error:
        print(f'error: {error_kind(error)}', flush=True)
        code = 2
    sys.exit(code)
