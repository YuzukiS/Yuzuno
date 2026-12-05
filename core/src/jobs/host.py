#!/usr/bin/env python3
"""One accepted local attempt. systemd owns process groups; Core owns the queue.

The supervisor is a separate, bounded service, outside the job's OOM boundary.
It records OS evidence before releasing transient units. Never retries a command.
"""
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import signal
import selectors
import shutil
import stat
import struct
import subprocess
import sys
import time
import tempfile

PROPERTIES = ('LoadState,Description,ActiveState,SubState,Result,InvocationID,MainPID,'
              'ExecMainCode,ExecMainStatus,ExecMainStartTimestampMonotonic,'
              'ExecMainExitTimestampMonotonic,ControlGroup,FreezerState,MemoryCurrent,'
              'MemoryPeak,CPUUsageNSec,MemoryMax,MemorySwapMax,TasksMax')
SEGMENT = 1024 * 1024
# TasksMax counts threads as well as processes. Keep a finite per-job bound
# with room for Chromium's renderer/utility threads under the existing budgets.
TASKS_MAX = 512
# A service's automatic retry (T-14) shares its run's absolute end time
# (deadlineAtUnix). With less than this left it is not started at all: the end
# would stop it within seconds.
MIN_REMAINING_SECONDS = 60
# Outcomes classify() confirms from the unit itself; the only ones an end-time
# marker may explain.
ENDED_BY_UNIT = ('succeeded', 'failed', 'cancelled', 'rejected')
# The cgroup v2 controllers a Job's limits are held by (MemoryMax and
# MemorySwapMax, CPUQuota and CPUWeight, TasksMax).
REQUIRED_CONTROLLERS = ('cpu', 'memory', 'pids')
# Declared artifacts: larger files are identified by size and modification
# time only; JSON is parsed whole only up to its own, smaller bound.
HASH_LIMIT = 1024 * 1024 * 1024
JSON_LIMIT = 16 * 1024 * 1024
# What a command reports through its attempt's own files.
USAGE_LIMIT = 1024 * 1024
PROGRESS_LIMIT = 64 * 1024
# Stop at a checkpoint (T-109): a standalone Job that declared `checkpoint`
# writes it under <cwd>/.yuzuno-checkpoints/<attempt>/, created fresh for the
# attempt, and lists it last in manifest.json.
CHECKPOINTS = '.yuzuno-checkpoints'
CHECKPOINT_SIGNALS = {'SIGTERM': signal.SIGTERM, 'SIGINT': signal.SIGINT, 'SIGUSR1': signal.SIGUSR1}
MANIFEST_LIMIT = 1024 * 1024
# Files one checkpoint may list: each is hashed, and listed in the Job's record.
CHECKPOINT_FILES = 1000
# Written when the command of an attempt with a checkpoint has exited.
CHECKPOINT_EXIT = 'checkpoint-exit.json'
# A command that exits and leaves processes in its worker's cgroup (YN-6 S4),
# as the SSH and Windows runners treat it: its output is read for at most this
# long after it exited, and whatever is still in the cgroup this long after the
# worker exited is recorded (LEFTOVER) and stopped, so the attempt ends and its
# reservation is released. The wrapper writes WORKER_EXIT as its last act.
LEFTOVER_GRACE = 5
LEFTOVER = 'leftover.json'
WORKER_EXIT = 'worker-exit.json'
# The processes a leftover record names, at most (by pid and name only).
LEFTOVER_NAMES = 20

def command(args, timeout=8, check=True):
    # All manager commands have small output; never capture the job's stdout.
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            timeout=timeout, text=True)
    if check and result.returncode:
        raise RuntimeError(result.stderr.strip()[:1000] or 'Command failed')
    return result

def boot_id():
    return Path('/proc/sys/kernel/random/boot_id').read_text().strip()

def atomic(path, data):
    path = Path(path)
    fd, name = tempfile.mkstemp(prefix=path.name + '.', suffix='.new', dir=path.parent)
    tmp = Path(name)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)
    fd = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def read(path):
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        return None

def show(unit):
    result = command(['systemctl', '--user', 'show', unit,
                      '--property=' + PROPERTIES], check=False)
    if result.returncode:
        raise RuntimeError('Cannot query systemd: ' + result.stderr[:500])
    return dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)

def pids_snapshot(group):
    """Read native counters, never infer a limit hit from stderr or a peak."""
    values = {}
    for name in ('max', 'current', 'peak', 'events'):
        try:
            raw = (group / ('pids.' + name)).read_text().strip()
            if name == 'events':
                values[name] = {k: int(v) for k, v in (line.split() for line in raw.splitlines())}
            else:
                values[name] = int(raw) if raw != 'max' else raw
        except (OSError, ValueError):
            # Older kernels may lack peak; a removed/unreadable group is not zero.
            pass
    return values or None

def pids_evidence(spec, folder, state, previous=None):
    proof = read(folder / 'started.json')
    if (not proof or proof.get('attempt') != spec['attempt']
            or proof.get('bootId') != boot_id()
            or proof.get('invocationId') != state.get('InvocationID')):
        return previous
    finished = read(folder / 'finished-pids.json')
    if finished and all(finished.get(k) == proof.get(k) for k in
                        ('jobId', 'attempt', 'bootId', 'invocationId', 'controlGroup')):
        if finished.get('pids'):
            return {'before': proof.get('pids'), 'after': finished['pids'], 'source': 'worker-exit'}
    if state.get('ControlGroup') == proof.get('controlGroup'):
        sample = pids_snapshot(Path('/sys/fs/cgroup') / proof['controlGroup'].lstrip('/'))
        if sample:
            return {'before': proof.get('pids'), 'after': sample, 'source': 'collector-sample'}
    return previous

def terminal_reason(spec, folder, status, state, pids):
    reason = command_reason(spec, folder, status, state, pids)
    leftover = own_leftover(spec, folder)
    if not leftover:
        return reason
    names = ', '.join(p.get('comm') or str(p.get('pid')) for p in leftover.get('processes') or [])
    return (f"{reason or status}; {leftover.get('count')} process(es) still in its cgroup {leftover.get('graceSeconds')} s "
            f"after it exited were stopped" + (f" ({names})" if names else ''))

def command_reason(spec, folder, status, state, pids):
    changed = read(folder / 'input-changed.json')
    reason = (changed or {}).get('reason') or state.get('Result')
    record = unlaunched(spec, folder)
    if status == 'rejected' and not changed and record:
        return (f"Not started: the Job's wrapper stopped at its {record.get('stage')} step, before creating the command: "
                f"{record.get('reason')}. No process of the command was created and the reservation is released; "
                'submit again with a new requestId once the cause is fixed')
    if status == 'cancelled' and (read(folder / 'checkpoint.json') or {}).get('ok') is True:
        return "Stopped at the user's request at a verified checkpoint; only the user resumes it"
    if status == 'failed' and state.get('Result') == 'success' and spec.get('artifacts'):
        return artifacts_reason(spec, folder) or reason
    # A successful command may recover from a rejected clone. Cancellation,
    # OOM and timeouts retain their own outcome even if the limit was also hit.
    if (status != 'failed' or read(folder / 'cancel.json')
            or state.get('Result') not in ('exit-code', 'signal', 'core-dump')):
        return reason
    before = ((pids or {}).get('before') or {}).get('events') or {}
    after = ((pids or {}).get('after') or {}).get('events') or {}
    start, end = before.get('max'), after.get('max')
    if isinstance(start, int) and isinstance(end, int) and end > start:
        limit = ((pids or {}).get('after') or {}).get('max')
        bound = f' ({limit} tasks)' if isinstance(limit, int) else ''
        return f'Process/thread limit reached{bound}; pids.events max increased by {end - start} while the command failed'
    return reason

def group_empty(group):
    if not group:
        return True
    path = Path('/sys/fs/cgroup') / group.lstrip('/') / 'cgroup.events'
    try:
        return 'populated 0' in path.read_text().splitlines()
    except FileNotFoundError:
        return True

def unit_empty(state):
    return state.get('MainPID') in ('0', None) and state.get('ActiveState') in ('inactive', 'failed') and group_empty(state.get('ControlGroup'))

# How a refused snapshot reaches Core (T-29): one line on stderr, this prefix
# and a JSON object, read by host.rs instead of a traceback naming this file.
INPUT_GUARD_LINE = 'yuzuno-input-guard '

# >>> guard rules (source: core/src/jobs/guard_rules.py; generated by scripts/sync_guard_rules.py) >>>
# The input guard's rules, without I/O (YN-207): the bounds, the one refusal,
# which Git and file facts count as a change, the order a change is named in,
# the words of a refusal, the decision before a command may start, and what a
# finished attempt reports. Each end reads its own facts; nothing here opens a
# file, runs a command, talks to a process manager or writes a Job's state.
INPUT_FILE_LIMIT = 2 * 1024 * 1024
INPUT_TOTAL_LIMIT = 16 * 1024 * 1024
INPUT_COUNT_LIMIT = 128
GIT_STATUS_LIMIT = 64 * 1024


class InputGuard(RuntimeError):
    """The input guard refuses these inputs. A RuntimeError, so the wrapper's
    check before the command starts fails exactly as it always did. `detail`
    is what a local refusal reports to Core (host.rs); the other end keeps the
    same words and does not read it."""

    def __init__(self, problem, **detail):
        RuntimeError.__init__(self, problem)
        self.detail = dict({'problem': problem}, **detail)


def guard_scope(paths, cwd, root):
    """The paths guardPaths names (T-50), as the caller gave them and relative
    to the Git root ('' for the root itself). Taken as Git tracks them: joined
    to cwd and normalised, never through a link. One outside the work tree is
    refused."""
    scope = []
    for given in paths:
        full = Path(os.path.normpath(os.path.join(str(cwd), given)))
        try:
            inside = full.relative_to(root).as_posix()
        except ValueError:
            raise InputGuard('guardPaths must be inside the Git work tree of cwd (%s): %s is not' % (root, given),
                             limit='guardPath', path=given)
        if '\n' in inside:
            raise InputGuard('guardPaths cannot contain a line break: %r' % (given,), limit='guardPath', path=given)
        scope.append((given, '' if inside == '.' else inside))
    return scope


def guarded(name, scope):
    """A path relative to the Git root is under one of the guarded paths."""
    return any(not part or name == part or name.startswith(part + '/') for _, part in scope)


def guard_objects_from(scope, answers):
    """guard_objects' rule: one `git cat-file --batch-check` answer per guarded
    path, in order: that object's id and type, or neither where the frozen
    commit has nothing there."""
    objects = []
    for (given, _), answer in zip(scope, answers):
        found = answer.split(' ')
        known = len(found) == 3 and found[1] in ('blob', 'tree', 'commit')
        objects.append({'path': given, 'object': found[0] if known else None, 'type': found[1] if known else None})
    return objects


def git_compared(git):
    """What the check before the start compares. With guardPaths (T-50) the
    HEAD commit itself is left out: a commit that leaves the guarded paths
    alone does not stop the command; their content at HEAD, and the status
    digest, still count."""
    if isinstance(git, dict) and 'guardPaths' in git:
        return dict((key, value) for key, value in git.items() if key != 'head')
    return git


def git_changes(frozen, now):
    """What differs in the Git facts: the committed content of each guarded
    path (T-50), else the commit itself. The status digest is not a change of
    content: staging alone leaves every file as it was."""
    before = frozen if isinstance(frozen, dict) else {}
    after = now if isinstance(now, dict) else {}
    if 'guardPaths' in before:
        found = dict((g['path'], (g['object'], g['type'])) for g in after.get('guardPaths') or [])
        return ['the committed content of guarded path %s' % g['path'] for g in before['guardPaths']
                if found.get(g['path']) != (g['object'], g['type'])]
    return ['the Git commit'] if before.get('head') != after.get('head') else []


def file_changes(frozen, now):
    """Each named file whose recorded digest differs, by path, sorted: a file
    that is missing both times is named by neither, and a missing digest is
    only equal to another missing one."""
    before = dict((f['path'], f.get('sha256')) for f in frozen or [])
    after = dict((f['path'], f.get('sha256')) for f in now or [])
    return [path for path in sorted(set(before) | set(after)) if before.get(path) != after.get(path)]


def shown_list(changed):
    return ', '.join(changed[:5]) + (' and %d more' % (len(changed) - 5) if len(changed) > 5 else '')


def check_start(differs, frozen_git, now_git, changed_files, changed_tracked=(), resume_changed=False, hint=''):
    """None when the command may start, else why not, naming the facts in the
    order both ends have always named them: the Git commit (or the guarded
    paths' content), each changed file, each tracked file guardGit added, then
    the checkpoint a resume would use. A fact no item can name (staging
    alone, or a snapshot entry added later) still gets the fallback sentence.

    `differs` is the caller's own verdict over all its frozen facts, as it
    was before this rule was shared: host.py compares every key of the
    snapshot, so cwd, scope and any key added later still stop a start;
    remote_job.py asks whether a frozen input changed or the compared Git
    state does. The facts after it only choose the words, so an item named
    for explanation can never become a new reason to refuse."""
    if not differs:
        return None
    items = git_changes(frozen_git, now_git) + list(changed_files) + list(changed_tracked)
    if resume_changed:
        items.append('the checkpoint it resumes from')
    return 'Guarded inputs changed while queued (%s); command was not started.%s' % (
        shown_list(items) or 'the list of changed tracked files', hint)


def exit_changes(frozen_git, now_git, changed_inputs, changed_tracked, own):
    """The changes a finished attempt reports, in the order both ends have
    always named them: the Git commit (or each guarded path's committed
    content), then each frozen input whose content differs, then each tracked
    file that was not an input. `changed_inputs` and `changed_tracked` are
    (normalised path, the name to show) pairs; `own` is the normalised set of
    paths this attempt declared it writes (its artifacts and outputs). Only
    the file items leave out what the command wrote: the Git facts are
    compared whole, so a commit is still named."""
    changes = git_changes(frozen_git, now_git)
    changes += [shown for path, shown in changed_inputs if path not in own]
    changes += [shown for path, shown in changed_tracked if path not in own]
    return changes


def exit_reason(changes):
    """The words both ends report a work tree that changed while the command
    ran: what the two observations show, never who changed it or whether the
    result still stands."""
    return ('The guarded work tree changed while the command ran (%s), by the command or by someone else: '
            'its results may not match the code it was submitted with.' % shown_list(changes))
# <<< guard rules <<<

def guard_objects(root, head, scope):
    """Each guarded path's Git object at the frozen commit, read in one call:
    a tree for a directory (every tracked file below it), a blob for a file,
    None where that commit has nothing there."""
    lines = ''.join(f'{head}:{part}\n' for _, part in scope).encode()
    try:
        result = subprocess.run(['git', '-C', str(root), 'cat-file', '--batch-check'], input=lines,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8,
                                env={**os.environ, 'GIT_OPTIONAL_LOCKS': '0'})
    except subprocess.TimeoutExpired:
        raise InputGuard('Git could not read the guarded paths within eight seconds', limit='gitTime')
    answers = result.stdout.decode('utf-8', 'surrogateescape').splitlines()
    if result.returncode or len(answers) != len(scope):
        raise InputGuard('Git could not read the guarded paths at HEAD')
    return guard_objects_from(scope, answers)

def compared(value):
    """What the check before the start compares of a whole snapshot: with
    guardPaths (T-50) the HEAD commit itself is left out, so a commit that
    leaves the guarded paths alone does not stop the command."""
    git = value.get('git')
    if not (isinstance(git, dict) and 'guardPaths' in git):
        return value
    return {**value, 'git': git_compared(git)}

def changed_inputs(frozen, current):
    """What differs between two snapshots, by name: the Git commit (or a
    guarded path's committed content) and each file whose content differs."""
    changed = git_changes(frozen.get('git') or {}, current.get('git') or {})
    changed += file_changes(frozen.get('files', []), current.get('files', []))
    return changed

def guard_reason(spec, current):
    """Why this start is refused, by name; None when it is not. Every key of
    the frozen snapshot decides, as it always did -- cwd, scope and any key
    added later included -- and the shared rule only chooses the words."""
    frozen = spec['snapshot']
    hint = (" If an earlier stage writes a tracked file, declare it as that stage's artifact."
            if spec.get('run') else '')
    return check_start(compared(current) != compared(frozen), frozen.get('git'), current.get('git'),
                       file_changes(frozen.get('files'), current.get('files')),
                       resume_changed=frozen.get('resumeFrom') != current.get('resumeFrom'), hint=hint)

def snapshot(spec):
    try:
        cwd = Path(spec['cwd']).resolve(strict=True)
    except FileNotFoundError:
        # In the words a machine's own helper refuses it with (remote_job.py),
        # not as the helper's traceback.
        raise InputGuard('The working directory %r does not exist on this machine' % spec['cwd'], limit='cwd') from None
    except OSError as error:
        raise InputGuard('The working directory %r cannot be read on this machine: %s'
                         % (spec['cwd'], error.strerror or error), limit='cwd') from None
    if not cwd.is_dir():
        raise InputGuard('cwd must be a directory')
    files = set(spec.get('inputs', []))
    # The changed tracked files guardGit adds, which count like any input.
    tracked = set()
    # A run's stage leaves out the artifacts its earlier stages declare: they
    # are verified by digest before it starts, and writing them is expected.
    excluded = {str(Path(p).parent.resolve() / Path(p).name) for p in spec.get('guardExclude') or []}
    git = None
    if spec.get('guardGit', True):
        result = command(['git', '-C', str(cwd), 'rev-parse', '--show-toplevel'], check=False)
        if result.returncode and spec.get('guardPaths'):
            raise InputGuard('guardPaths need cwd inside a Git work tree: guardGit found none there', limit='guardPath')
        if not result.returncode:
            root = Path(result.stdout.strip()).resolve()
            head = command(['git', '-C', str(root), 'rev-parse', 'HEAD']).stdout.strip()
            # Only the guarded paths, when the submission names them (T-50).
            scope = guard_scope(spec.get('guardPaths') or [], cwd, root) if spec.get('guardPaths') else None
            # No datasets, ignored artifacts, or untracked tree walks.
            args = ['git', '-c', 'core.fsmonitor=false', '-C', str(root), 'status',
                    '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=all']
            if scope is not None and all(part for _, part in scope):
                args += ['--', *(f':(literal){part}' for _, part in scope)]
            with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  env={**os.environ, 'GIT_OPTIONAL_LOCKS': '0'}) as process:
                status = bytearray()
                complete = False
                try:
                    with selectors.DefaultSelector() as poll:
                        poll.register(process.stdout, selectors.EVENT_READ)
                        deadline = time.monotonic() + 8
                        while len(status) <= GIT_STATUS_LIMIT:
                            left = deadline - time.monotonic()
                            if left <= 0 or not poll.select(left):
                                raise InputGuard('Git input guard exceeded its eight-second limit; use explicit inputs and guardGit=false',
                                                 limit='gitTime')
                            chunk = os.read(process.stdout.fileno(), min(8192, GIT_STATUS_LIMIT + 1 - len(status)))
                            if not chunk:
                                complete = True
                                break
                            status.extend(chunk)
                finally:
                    if not complete and process.poll() is None:
                        process.kill()
                    try:
                        process.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                        raise
                if complete and process.returncode:
                    raise InputGuard("Git status could not verify the input guard")
            status = bytes(status)
            if len(status) > GIT_STATUS_LIMIT:
                raise InputGuard('Git change list exceeds 64 KiB; use explicit inputs and guardGit=false', limit='gitStatus')
            paths = []
            kept = []
            entries = iter(status.split(b'\0'))
            for entry in entries:
                if not entry:
                    continue
                record = [entry]
                moved = b'R' in entry[:2] or b'C' in entry[:2]
                if moved:
                    record.append(next(entries, b''))
                name = os.fsdecode(entry[3:])
                # Outside every guarded path: not frozen. A rename or copy
                # counts when either side is under one.
                if scope is not None and not (guarded(name, scope)
                                              or moved and guarded(os.fsdecode(record[1]), scope)):
                    continue
                # A rename or copy changes its source too: never left out.
                if not moved and str(root / name) in excluded:
                    continue
                paths.append(name)
                kept.append(b'\0'.join(record))
            tracked = {str(root / p) for p in paths}
            files.update(tracked)
            # Without exclusions the digest is the one every earlier job recorded.
            listed = b'\0'.join(kept) if excluded or scope is not None else status
            git = {'root': str(root), 'head': head, 'statusSha256': hashlib.sha256(listed).hexdigest()}
            if scope is not None:
                git['guardPaths'] = guard_objects(root, head, scope)
    if len(files) > INPUT_COUNT_LIMIT:
        counted = len(tracked & files)
        why = f' ({counted} of them changed tracked Git files, guarded because guardGit is true)' if counted else ''
        raise InputGuard(f'At most {INPUT_COUNT_LIMIT} guarded input files are supported; these are {len(files)}{why}',
                         limit='count', count=len(files), limitCount=INPUT_COUNT_LIMIT, changedTrackedFiles=counted)
    total = 0
    tracked_bytes = 0
    hashes = []
    for name in sorted(files):
        path = Path(name)
        if not path.is_absolute():
            path = cwd / path
        # Named as the caller knows it: relative to cwd when inside it.
        try:
            shown = str(path.relative_to(cwd))
        except ValueError:
            shown = str(path)
        from_git = name in tracked
        if not path.exists():
            hashes.append({'path': str(path), 'sha256': None})
            continue
        if not path.is_file():
            raise InputGuard('Guarded inputs must be files: ' + shown, limit='notFile', path=shown, changedTrackedFile=from_git)
        size = path.stat().st_size
        total += size
        tracked_bytes += size if from_git else 0
        if size > INPUT_FILE_LIMIT or total > INPUT_TOTAL_LIMIT:
            each = size > INPUT_FILE_LIMIT
            what = (f'{shown} is {size} bytes, over the 2 MiB per-file limit' if each else
                    f'guarded inputs reach {total} bytes with {shown}, over the 16 MiB total limit')
            if from_git:
                why = ' It is a changed tracked Git file, guarded because guardGit is true: commit it, or submit with guardGit=false and list the inputs the command reads.'
            elif tracked_bytes:
                why = f' Changed tracked Git files, guarded because guardGit is true, are {tracked_bytes} bytes of that.'
            else:
                why = ''
            raise InputGuard(f'{what}: guarded inputs are at most 2 MiB each and 16 MiB together, and large data is not snapshotted.{why}',
                             limit='file' if each else 'total', limitBytes=INPUT_FILE_LIMIT if each else INPUT_TOTAL_LIMIT,
                             path=shown, bytes=size, totalBytes=total, changedTrackedFile=from_git,
                             changedTrackedBytes=tracked_bytes)
        with path.open('rb') as f:
            value = f.read(INPUT_FILE_LIMIT + 1)
        if len(value) > INPUT_FILE_LIMIT:
            raise InputGuard('Guarded input grew beyond the size limit: ' + shown, limit='file', limitBytes=INPUT_FILE_LIMIT,
                             path=shown, changedTrackedFile=from_git)
        hashes.append({'path': str(path), 'sha256': hashlib.sha256(value).hexdigest()})
    value = {'cwd': str(cwd), 'git': git, 'files': hashes,
             'scope': 'Frozen argv/env/resources; optional Git HEAD and changed tracked files plus explicit small inputs. Untracked/ignored data, submodule contents and changes after launch are not frozen.'}
    if git and 'guardPaths' in git:
        value['scope'] = ('Frozen argv/env/resources; with guardPaths, only the tracked content under those paths at HEAD and its '
                          'changed tracked files, plus explicit small inputs. The rest of the checkout, the HEAD commit itself, '
                          'untracked/ignored data, submodule contents and changes after launch are not frozen.')
    source = spec.get('checkpointFrom')
    if source:
        # A resumed attempt (T-109). A wrapper from before checkpoints computes
        # no such entry, so it finds the snapshot changed and rejects the
        # attempt before the command starts, instead of running it from scratch.
        value['resumeFrom'] = {key: source.get(key) for key in ('jobId', 'attempt', 'manifestSha256')}
    return value

def check_artifact(cwd, artifact):
    """A declared artifact as it is now: its digest, or why it is not acceptable.

    Structure only (a complete regular file inside cwd, its size, whole JSON or
    JSON lines). Whether its content is scientifically valid is the project's.
    """
    fmt = artifact.get('format') or 'bytes'
    minimum = artifact.get('minBytes', 1)
    entry = {'path': artifact['path'], 'format': fmt, 'minBytes': minimum, 'ok': False}
    try:
        base = Path(cwd).resolve(strict=True)
        path = (base / artifact['path']).resolve(strict=True)
        if path != base and base not in path.parents:
            entry['problem'] = 'resolves outside the working directory'
            return entry
        before = path.stat()
        if not stat.S_ISREG(before.st_mode):
            entry['problem'] = 'not a regular file'
            return entry
        entry.update({'absolutePath': str(path), 'bytes': before.st_size, 'mtimeNs': before.st_mtime_ns})
        if before.st_size < minimum:
            entry['problem'] = f'{before.st_size} bytes, fewer than the required {minimum}'
            return entry
        if before.st_size > HASH_LIMIT:
            entry['sha256'] = None
            entry['hash'] = 'Not hashed: larger than 1 GiB; identified by size and modification time'
            if fmt != 'bytes':
                entry['problem'] = f'larger than 1 GiB, too large to check as {fmt}; declare it as bytes'
                return entry
        else:
            digest = hashlib.sha256()
            whole = bytearray() if fmt == 'json' and before.st_size <= JSON_LIMIT else None
            pending = b''
            lines = 0
            with path.open('rb') as f:
                while True:
                    chunk = f.read(1024 * 1024)
                    if not chunk:
                        break
                    digest.update(chunk)
                    if whole is not None:
                        whole.extend(chunk)
                    if fmt == 'jsonl':
                        parts = (pending + chunk).split(b'\n')
                        pending = parts.pop()
                        if len(pending) > JSON_LIMIT:
                            entry['problem'] = 'a line longer than 16 MiB'
                            return entry
                        for line in parts:
                            if line.strip():
                                json.loads(line)
                                lines += 1
            entry['sha256'] = digest.hexdigest()
            if fmt == 'json':
                if whole is None:
                    entry['problem'] = 'larger than 16 MiB, too large to check as JSON'
                    return entry
                json.loads(bytes(whole))
            if fmt == 'jsonl':
                if pending:
                    entry['problem'] = 'the last line is not terminated: the file may be partly written'
                    return entry
                entry['lines'] = lines
        after = path.stat()
        if (after.st_size, after.st_mtime_ns) != (before.st_size, before.st_mtime_ns):
            entry['problem'] = 'changed while it was being checked'
            return entry
    except FileNotFoundError:
        entry['problem'] = 'missing'
        return entry
    except (ValueError, UnicodeDecodeError, RecursionError) as error:
        entry['problem'] = f'not complete {"JSON" if fmt == "json" else "JSON lines"}: {str(error)[:200]}'
        return entry
    except OSError as error:
        entry['problem'] = f'cannot be read: {error.strerror or error}'
        return entry
    entry['ok'] = True
    return entry

GUARD_EXIT = 'guard-exit.json'

def exit_guard(spec):
    """The Git guard checked again once the command exited (YN-194): the
    same snapshot as before the start, compared by commit (or guarded paths)
    and by each file's content. What the command declared it writes (its
    artifacts and outputs) is left out of the file items, and so is the
    coarse list of changed files, which those writes alter; the Git commit or
    the guarded paths' content is still compared. None without guardGit or
    Git state, and a work tree that cannot be read again is neither unchanged
    nor changed."""
    frozen = spec.get('snapshot') or {}
    if not (spec.get('guardGit') and isinstance(frozen.get('git'), dict)):
        return None
    record = {'attempt': spec['attempt'], 'checkedAt': time.time()}
    try:
        current = snapshot(spec)
    except Exception as error:
        return {**record, 'unchanged': None, 'problem': f'the work tree could not be read again: {error}'[:300]}
    def real(path):
        # Named as snapshot() names its files, through the resolved folder, so
        # a cwd reached through a symlink still matches (as guardExclude is).
        path = Path(path)
        return str(path.parent.resolve() / path.name)
    cwd = Path(spec['cwd']).resolve()
    own = {real(cwd / (item['path'] if isinstance(item, dict) else item))
           for item in (spec.get('artifacts') or []) + (spec.get('outputs') or [])}
    named = [(real(path), path) for path in file_changes(frozen.get('files', []), current.get('files', []))]
    changed = exit_changes(frozen.get('git') or {}, current.get('git') or {}, named, [], own)
    if not changed:
        return {**record, 'unchanged': True}
    return {**record, 'unchanged': False, 'changed': changed[:20], 'reason': exit_reason(changed)}

def same_artifact(recorded, now):
    """The artifact a stage succeeded with is still the one on disk."""
    if not now.get('ok') or now.get('bytes') != recorded.get('bytes'):
        return False
    if recorded.get('sha256'):
        return now.get('sha256') == recorded['sha256']
    return now.get('mtimeNs') == recorded.get('mtimeNs')

def upstream_problem(spec):
    """Why the artifacts this stage depends on are no longer what their stages
    produced: those of every earlier stage it depends on, directly or not,
    when its run recorded them, else those of its direct upstream."""
    for upstream in spec.get('guardChecks') or spec.get('upstream') or []:
        for recorded in upstream.get('artifacts') or []:
            now = check_artifact(upstream['cwd'], recorded)
            if not same_artifact(recorded, now):
                detail = now.get('problem') or 'its content changed'
                return (f"Upstream stage {upstream['stage']} artifact {recorded['path']} is no longer "
                        f"the one it succeeded with ({detail}); command was not started")
    return None

def checked_artifacts(spec, folder):
    """This attempt's artifact verification record, or None if absent or unreadable."""
    try:
        checked = read(folder / 'artifacts.json')
        if (isinstance(checked, dict) and checked.get('attempt') == spec['attempt']
                and isinstance(checked.get('artifacts'), list)
                and all(isinstance(a, dict) for a in checked['artifacts'])):
            return checked['artifacts']
    except (ValueError, OSError, RecursionError):
        pass
    return None

def artifacts_reason(spec, folder):
    """Exit 0 with declared artifacts that did not verify, or None."""
    checked = checked_artifacts(spec, folder)
    if checked is None:
        return 'Exit 0, but artifact verification did not complete'
    problems = [f"{a.get('path')}: {a.get('problem', 'not verified')}" for a in checked if a.get('ok') is not True]
    if problems or len(checked) != len(spec['artifacts']):
        return 'Exit 0, but declared artifacts failed verification: ' + '; '.join(problems)[:1000]
    return None

def read_report(path, limit):
    """At most limit + 1 bytes of a file the command reports through, its
    modification time, and why it cannot be used. The command controls these
    paths: never follow a link, block on a pipe or read anything but a file."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None, None, None
    except OSError as error:
        return None, None, f'cannot be read: {error.strerror or error}'
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return None, info.st_mtime, 'not a regular file'
        raw = bytearray()
        while len(raw) <= limit:
            chunk = os.read(fd, limit + 1 - len(raw))
            if not chunk:
                break
            raw.extend(chunk)
        return bytes(raw), info.st_mtime, None
    except OSError as error:
        return None, None, f'cannot be read: {error.strerror or error}'
    finally:
        os.close(fd)

def finite_json(raw):
    """JSON as Core can store and read it: no NaN, Infinity or numbers out of range."""
    def number(value):
        if isinstance(value, float) and not math.isfinite(value) or isinstance(value, int) and abs(value) >= 2 ** 63:
            raise ValueError('a number out of range')
        return value

    def constant(name):
        raise ValueError(f'{name} is not a finite number')
    return json.loads(raw, parse_constant=constant, parse_float=lambda text: number(float(text)),
                      parse_int=lambda text: number(int(text)))

def usage_summary(folder):
    """Recorded consumption/cost of one attempt. Unknown stays unknown."""
    raw, _, problem = read_report(folder / 'usage.jsonl', USAGE_LIMIT)
    if raw is None and problem is None:
        return None
    if problem:
        return {'entries': 0, 'knownUsd': 0, 'unknownEntries': 0, 'invalidLines': 1, 'incompleteLines': 0,
                'truncated': False, 'sources': [], 'complete': False, 'problem': problem}
    truncated = len(raw) > USAGE_LIMIT
    lines = raw[:USAGE_LIMIT].split(b'\n')
    tail = lines.pop()
    known, entries, unknown, invalid, sources = 0.0, 0, 0, 0, []
    for line in lines:
        if not line.strip():
            continue
        try:
            value = finite_json(line)
        except (ValueError, RecursionError):
            invalid += 1
            continue
        if not isinstance(value, dict):
            invalid += 1
            continue
        entries += 1
        usd = value.get('usd')
        if usd is None:
            unknown += 1
        # No single call costs a billion dollars; such a value is a broken line.
        elif isinstance(usd, (int, float)) and not isinstance(usd, bool) and 0 <= usd <= 1e9:
            known += usd
        else:
            invalid += 1
        source = value.get('source')
        if isinstance(source, str) and source.strip() and source[:200] not in sources and len(sources) < 10:
            sources.append(source[:200])
    incomplete = 1 if tail.strip() and not truncated else 0
    return {'entries': entries, 'knownUsd': round(known, 6), 'unknownEntries': unknown,
            'invalidLines': invalid, 'incompleteLines': incomplete, 'truncated': truncated,
            'sources': sources,
            'complete': not (unknown or invalid or incomplete or truncated)}

def progress(folder):
    """The command's last structured progress, not interpreted."""
    raw, at, problem = read_report(folder / 'progress.json', PROGRESS_LIMIT)
    if raw is None and problem is None:
        return None
    if problem:
        return {'problem': problem, 'updatedAtUnix': at}
    if len(raw) > PROGRESS_LIMIT:
        return {'problem': 'larger than 64 KiB', 'updatedAtUnix': at}
    try:
        return {'value': finite_json(raw), 'updatedAtUnix': at}
    except (ValueError, RecursionError):
        return {'problem': 'not complete JSON of finite numbers', 'updatedAtUnix': at}

# A Job's CPU (T-64, cpu.rs): Core grants it within the range asked for, as
# the worker's CPUQuota; its CPUWeight follows the minimum, so that 2000 mCPU
# is systemd's default of 100. Core writes the grant now to CPU_FILE before the
# launch and after each raise.
CPU_FILE = 'cpu-millis'

def cpu_granted(spec):
    """The CPU this attempt starts with, in millicores: Core's grant, or
    (a spec from before T-64) its request."""
    return spec.get('cpuGrantedAtStart') or (spec.get('resources') or {}).get('cpuMillis')

def cpu_weight(spec):
    return max(1, min(10000, spec['resources']['cpuMillis'] // 20))

def attempt_env(spec, folder):
    """Where this attempt reports, and who it is. Core's values win."""
    env = {'YUZUNO_JOB_ID': spec['id'], 'YUZUNO_JOB_ATTEMPT': spec['attempt'],
           'YUZUNO_JOB_USAGE_FILE': str(folder / 'usage.jsonl'),
           'YUZUNO_JOB_PROGRESS_FILE': str(folder / 'progress.json')}
    # Its CPU grant at the start, and the file holding it now.
    granted = cpu_granted(spec)
    if granted:
        env.update({'YUZUNO_JOB_CPU_MILLIS': str(granted), 'YUZUNO_JOB_CPU_FILE': str(folder / CPU_FILE)})
    run = spec.get('run')
    if run:
        env.update({'YUZUNO_RUN_ID': run['id'], 'YUZUNO_RUN_STAGE': run['stage'],
                    'YUZUNO_RUN_ATTEMPT': str(run['attempt'])})
    # The GPUs admission reserved for this attempt, and only those.
    devices = [d['uuid'] for d in spec.get('gpuReservation') or [] if d.get('uuid')]
    if devices:
        env['CUDA_VISIBLE_DEVICES'] = ','.join(devices)
        env['YUZUNO_JOB_GPUS'] = ','.join(devices)
    if spec.get('checkpoint'):
        # Where this attempt saves, and the file its stop request appears in.
        env['YUZUNO_CHECKPOINT_DIR'] = str(checkpoint_dir(spec))
        env['YUZUNO_CHECKPOINT_REQUEST'] = str(folder / 'checkpoint-stop.json')
    source = spec.get('checkpointFrom')
    if source:
        env['YUZUNO_RESUME_FROM'] = str(Path(source['dir']) / 'manifest.json')
    return env

# A short TMPDIR of its own on disk for each attempt (YN-194), under Core's
# data folder like an OpenCode executor's (core/src/executor_temp.rs): /tmp is
# a tmpfs whose pages count in the Job's memory, and the Job's own folder is
# too long for a Unix socket. Only when its env names none of these.
TMP_NAMES = ('TMPDIR', 'TMP', 'TEMP')
# sun_path (108 on Linux) less its NUL and 40 bytes for what a tool makes
# under it, as executor_temp.rs LINUX_LIMIT: a longer path is not given.
TMPDIR_LIMIT = 108 - 1 - 40
TMPDIR_RECORD = 'tmpdir.json'

def tmpdir_root(folder):
    """<Core data>/t for an attempt folder <Core data>/jobs/<id>; None for a
    folder laid out otherwise."""
    folder = Path(folder)
    return folder.parent.parent / 't' if folder.parent.name == 'jobs' else None

def make_tmpdir(spec, folder):
    """This attempt's own TMPDIR, made and recorded now: <Core data>/t/j and
    the start of its attempt ID (longer on a clash). None when its env names
    one, the path would not fit a socket, or it cannot be made: then the
    command starts as before, without one."""
    if any(name in spec['env'] for name in TMP_NAMES):
        return None
    root = tmpdir_root(folder)
    if root is None:
        return None
    for size in (8, 12, None):
        path = root / ('j' + (spec['attempt'][:size] if size else spec['attempt']))
        if len(os.fsencode(str(path))) > TMPDIR_LIMIT:
            return None
        try:
            root.mkdir(mode=0o700, exist_ok=True)
            path.mkdir(mode=0o700)
        except FileExistsError:
            continue
        except OSError:
            return None
        try:
            atomic(folder / TMPDIR_RECORD, {'attempt': spec['attempt'], 'path': str(path)})
        except OSError:
            path.rmdir()
            return None
        return path
    return None

def remove_tmpdir(spec, folder):
    """Remove this attempt's TMPDIR once its outcome is final, and say how
    that went; None when it had none. Only the folder make_tmpdir made is
    removed: directly under this data folder's t and named j…. One that
    cannot be removed is left where it is and said. A record that cannot be
    read is said too, and nothing is inferred from it or removed."""
    try:
        record = read(folder / TMPDIR_RECORD)
    except (OSError, ValueError) as error:
        return {'removed': False, 'problem': f'its temporary folder record could not be read: {error}'[:300]}
    if not (isinstance(record, dict) and record.get('attempt') == spec['attempt'] and isinstance(record.get('path'), str)):
        return None
    path = Path(record['path'])
    if path.parent != tmpdir_root(folder) or not path.name.startswith('j'):
        return {'path': str(path), 'removed': False, 'problem': "not this attempt's own temporary folder"}
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        pass
    except OSError as error:
        return {'path': str(path), 'removed': False, 'problem': str(error)[:300]}
    return {'path': str(path), 'removed': True}

def checkpoint_dir(spec):
    return Path(spec['cwd']) / CHECKPOINTS / spec['attempt']

class Forwarder:
    """The wrapper's side of a stop at a checkpoint. Core writes the request,
    then signals this process (the unit's main one). Only the declared signal
    goes, once, only to this wrapper's own child, and never once the child
    has exited: `wait` marks it exited before reaping it, so its PID is still
    that child's (a zombie) whenever a signal could be sent."""
    def __init__(self, spec, folder):
        self.folder = folder
        self.signal = CHECKPOINT_SIGNALS[spec['checkpoint'].get('signal') or 'SIGTERM']
        self.child = None
        self.exited = False
        self.sent = False

    def __call__(self, *_):
        if self.child is None or self.exited or self.sent or not (self.folder / 'checkpoint-stop.json').exists():
            return
        self.sent = True
        outcome = {'signal': self.signal.name, 'pid': self.child.pid, 'at': time.time()}
        try:
            os.kill(self.child.pid, self.signal)
        except ProcessLookupError:
            outcome['problem'] = 'the command had already exited'
        atomic(self.folder / 'checkpoint-forward.json', outcome)

    def started(self, child):
        # A request that came before the command started is sent now.
        self.child = child
        self()

    def wait(self, child):
        os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
        self.exited = True
        return child.wait()

def checkpoint_files(base, manifest):
    """The files a manifest lists, each a regular file inside `base` reached
    without a link, with Core's own full digest; or why not."""
    listed = manifest.get('files')
    if not isinstance(listed, list) or not listed:
        return None, 'the manifest lists no files'
    if len(listed) > CHECKPOINT_FILES:
        return None, f'the manifest lists more than {CHECKPOINT_FILES} files'
    root = base.resolve(strict=True)
    files = []
    for entry in listed:
        name = entry.get('path') if isinstance(entry, dict) else None
        if (not isinstance(name, str) or not name or name.startswith('/') or '..' in Path(name).parts
                or Path(name) == Path('manifest.json')):
            return None, f'the manifest lists an invalid path: {str(name)[:200]}'
        path = base / name
        try:
            before = path.lstat()
            if not stat.S_ISREG(before.st_mode):
                return None, f'{name} is not a regular file'
            if path.resolve(strict=True) != root / name:
                return None, f'{name} is reached through a link'
            digest = hashlib.sha256()
            with path.open('rb') as f:
                for chunk in iter(lambda: f.read(1024 * 1024), b''):
                    digest.update(chunk)
            after = path.lstat()
        except FileNotFoundError:
            return None, f'{name} is missing'
        except OSError as error:
            return None, f'{name} cannot be read: {error.strerror or error}'
        if (after.st_size, after.st_mtime_ns) != (before.st_size, before.st_mtime_ns):
            return None, f'{name} changed while it was being checked'
        sha = digest.hexdigest()
        if entry.get('sha256') not in (None, sha):
            return None, f'{name} does not match the digest the manifest records'
        files.append({'path': name, 'bytes': after.st_size, 'sha256': sha})
    return files, None

def verify_checkpoint(spec, folder, code):
    """After the command exited: whether this attempt left a checkpoint made
    for this stop request. None when no stop was requested."""
    request = read(folder / 'checkpoint-stop.json')
    if not request:
        return None
    declared = spec['checkpoint']
    base = checkpoint_dir(spec)
    outcome = {'ok': False, 'requestedAt': request.get('requestedAt'), 'nonce': request.get('nonce'),
               'dir': str(base), 'exitCode': code, 'forward': read(folder / 'checkpoint-forward.json')}
    def no(reason):
        outcome['reason'] = reason
        outcome['checkedAt'] = time.time()
        return outcome
    if code != declared['stoppedExitCode']:
        return no(f'the command exited {code}, not the declared stopped code {declared["stoppedExitCode"]}')
    manifest_path = base / 'manifest.json'
    try:
        info = manifest_path.lstat()
        if not stat.S_ISREG(info.st_mode):
            return no('manifest.json is not a regular file')
        if info.st_size > MANIFEST_LIMIT:
            return no('manifest.json is larger than 1 MiB')
        raw = manifest_path.read_bytes()
        manifest = json.loads(raw)
    except FileNotFoundError:
        return no('no manifest.json was written')
    except (ValueError, UnicodeDecodeError, RecursionError, OSError) as error:
        return no(f'manifest.json is not readable JSON: {str(error)[:200]}')
    if not isinstance(manifest, dict):
        return no('manifest.json is not a JSON object')
    if manifest.get('attempt') != spec['attempt']:
        return no('the manifest names another attempt')
    if manifest.get('nonce') != request.get('nonce'):
        return no('the manifest does not name this stop request')
    files, problem = checkpoint_files(base, manifest)
    if problem:
        return no(problem)
    outcome.update({'ok': True, 'reason': None, 'manifestSha256': hashlib.sha256(raw).hexdigest(),
                    'files': files, 'progress': manifest.get('progress'), 'checkedAt': time.time()})
    return outcome

def checkpoint_source_problem(source):
    """Before a resumed attempt starts: the checkpoint it resumes from is
    still exactly what was verified when its attempt stopped."""
    base = Path(source['dir'])
    try:
        raw = (base / 'manifest.json').read_bytes()
    except OSError:
        return f'the checkpoint it resumes from has no manifest at {base}'
    if hashlib.sha256(raw).hexdigest() != source['manifestSha256']:
        return 'the checkpoint manifest it resumes from has changed since it was verified'
    try:
        manifest = json.loads(raw)
    except ValueError:
        return 'the checkpoint manifest it resumes from is not JSON'
    files, problem = checkpoint_files(base, manifest)
    if problem:
        return f'the checkpoint it resumes from: {problem}'
    if [(f['path'], f['sha256']) for f in files] != [(f['path'], f['sha256']) for f in source['files']]:
        return 'a checkpoint file it resumes from has changed since it was verified'
    return None


def capabilities():
    version = command(['systemctl', '--version']).stdout.splitlines()[0]
    manager = command(['systemctl', '--user', 'show', '--property=ControlGroup']).stdout.strip().split('=', 1)[1]
    controllers = (Path('/sys/fs/cgroup') / manager.lstrip('/') / 'cgroup.controllers').read_text().split()
    if not set(REQUIRED_CONTROLLERS) <= set(controllers):
        raise RuntimeError('User manager requires cgroup v2 cpu, memory and pids controllers')
    return {'available': True, 'version': version, 'bootId': boot_id(),
            'controllers': controllers, 'python': sys.version.split()[0]}

def worker(spec, folder):
    """The unit's main process: this wrapper, not yet the command. A failure of
    the wrapper before the command was created is recorded with its stage
    (not-launched.json), so it is never read as the command's own exit. Once
    Popen has returned, the command may be running: nothing then says it was
    not started. The record names this unit's invocation and boot, so that,
    without a start receipt, it alone binds the unit's ending to this attempt
    (classify, YN-174)."""
    stage = {'at': 'prepare'}
    try:
        return launch(spec, folder, stage)
    except Exception as error:
        if stage['at'] != 'started':
            try:
                boot = boot_id()
            except OSError:
                boot = None
            try:
                group = Path('/proc/self/cgroup').read_text().strip().split('::', 1)[1]
            except (OSError, IndexError):
                group = None
            atomic(folder / 'not-launched.json', {'attempt': spec['attempt'], 'stage': stage['at'], 'at': time.time(),
                                                   'invocationId': os.environ.get('INVOCATION_ID'), 'bootId': boot,
                                                   'controlGroup': group, 'reason': f'{type(error).__name__}: {error}'[:500]})
        raise

def launch(spec, folder, stage):
    resource = spec['resources']
    relative = Path('/proc/self/cgroup').read_text().strip().split('::', 1)[1]
    group = Path('/sys/fs/cgroup') / relative.lstrip('/')
    # The controllers its limits need, as capabilities() requires of the user
    # manager: a slice above that no longer delegates one leaves this cgroup
    # without its files (YN-174, 2026-11-14).
    controllers = (group / 'cgroup.controllers').read_text().split()
    missing = [name for name in REQUIRED_CONTROLLERS if name not in controllers]
    if missing:
        raise RuntimeError(f"This Job's cgroup has no {', '.join(missing)} controller (it has: {' '.join(controllers) or 'none'}): "
                           'the slice above it no longer delegates it (cgroup.subtree_control), so its limits cannot be held')
    limits = {n: (group / n).read_text().strip()
              for n in ('memory.max', 'memory.swap.max', 'cpu.max', 'cpu.weight', 'pids.max')}
    quota, period = map(int, limits['cpu.max'].split())
    if (int(limits['memory.max']) != resource['memoryMiB'] * 1024 * 1024
            or int(limits['memory.swap.max']) != resource['swapMiB'] * 1024 * 1024
            or int(limits['pids.max']) != TASKS_MAX
            or abs(quota / period - cpu_granted(spec) / 1000) > .0001
            or int(limits['cpu.weight']) != cpu_weight(spec)):
        raise RuntimeError('Requested cgroup limits are not effective; command was not started')
    proof = {'jobId': spec['id'], 'attempt': spec['attempt'], 'bootId': boot_id(),
             'invocationId': os.environ.get('INVOCATION_ID'), 'controlGroup': relative,
             'pid': os.getpid(), 'limits': limits, 'pids': pids_snapshot(group), 'at': time.time()}
    # Core signals this process only once started.json exists, so the
    # handler is in place before the default action could end the wrapper.
    forward = Forwarder(spec, folder) if spec.get('checkpoint') else None
    if forward:
        signal.signal(signal.SIGUSR1, forward)
    atomic(folder / 'started.json', proof)
    if read(folder / 'cancel.json'):
        return 125
    stage['at'] = 'inputs'
    current = snapshot(spec)
    refused = guard_reason(spec, current)
    if refused:
        atomic(folder / 'input-changed.json', {'reason': refused})
        return 78
    if spec.get('guardPaths'):
        # What the guard checked at this start (T-50): HEAD may have moved
        # since submission, the guarded paths did not.
        atomic(folder / 'guard.json', {'attempt': spec['attempt'], 'checkedAt': time.time(),
                                       'guardPaths': current['git']['guardPaths'],
                                       'headAtSubmit': spec['snapshot']['git']['head'],
                                       'headAtStart': current['git']['head'], 'guardedUnchanged': True})
    changed = upstream_problem(spec)
    if changed:
        atomic(folder / 'input-changed.json', {'reason': changed})
        return 78
    source = spec.get('checkpointFrom')
    changed = source and checkpoint_source_problem(source)
    if changed:
        atomic(folder / 'input-changed.json', {'reason': changed})
        return 78
    stage['at'] = 'prepare'
    if forward:
        base = checkpoint_dir(spec)
        try:
            base.parent.mkdir(exist_ok=True)
            base.mkdir()
        except FileExistsError:
            atomic(folder / 'input-changed.json', {'reason': f'{base} already exists; each attempt saves into a new one'})
            return 78
        except OSError as error:
            atomic(folder / 'input-changed.json', {'reason': f'{base} cannot be created for checkpoints: {error.strerror or error}'})
            return 78
    # The shared end, again just before exec: activation and the checks above
    # count against it, so what supervise() saw may no longer remain.
    if run_time(spec) is None:
        atomic(folder / 'deadline.json', {'kind': 'notStarted', 'attempt': spec['attempt'], 'at': time.time(), 'deadlineAtUnix': spec['deadlineAtUnix']})
        atomic(folder / 'input-changed.json', {'reason': NOT_STARTED_NEAR_END})
        return 78
    # Clear ambient manager/Core credentials. The submission stores this exact
    # env; Core adds only this attempt's identity and report files.
    total = 0
    log = None
    try:
        tmp = make_tmpdir(spec, folder)
        env = {**spec['env'], **({name: str(tmp) for name in TMP_NAMES} if tmp else {}), **attempt_env(spec, folder)}
        stage['at'] = 'process'
        child = subprocess.Popen(spec['argv'], cwd=spec['cwd'], env=env,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        stage['at'] = 'started'
        # This attempt's own command, apart from the wrapper (T-14): only its
        # recorded exit is ever treated as the command's crash.
        command_record = {'attempt': spec['attempt'], 'pid': child.pid, 'startedAt': time.time()}
        atomic(folder / 'command.json', command_record)
        if forward:
            forward.started(child)
        # Read until the output ends, or for LEFTOVER_GRACE after the command
        # exited when a process it left holds the output open (YN-6 S4). The
        # exit is seen without reaping the command (WNOWAIT), so its PID stays
        # its own until it is waited for below.
        fd = child.stdout.fileno()
        exited = None
        held_open = False
        poll = selectors.DefaultSelector()
        poll.register(fd, selectors.EVENT_READ)
        while True:
            if exited is None and os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                exited = time.monotonic()
                if forward:
                    # From here no stop is forwarded to it.
                    forward.exited = True
            if exited is not None and time.monotonic() - exited >= LEFTOVER_GRACE:
                held_open = True
                break
            if not poll.select(0.2 if exited is None else max(0.05, LEFTOVER_GRACE - (time.monotonic() - exited))):
                continue
            chunk = os.read(fd, 16384)
            if not chunk:
                break
            while chunk:
                at = total % SEGMENT
                if at == 0:
                    if log:
                        log.flush()
                        os.fsync(log.fileno())
                        log.close()
                    slot = (total // SEGMENT) % 2
                    temp = folder / ('log-' + str(slot) + '.new')
                    with temp.open('wb') as f:
                        f.write(struct.pack('>Q', total))
                    temp.replace(folder / ('log-' + str(slot) + '.bin'))
                    log = (folder / ('log-' + str(slot) + '.bin')).open('ab', buffering=0)
                part, chunk = chunk[:SEGMENT - at], chunk[SEGMENT - at:]
                log.write(part)
                total += len(part)
        poll.close()
        if held_open:
            # Its writes now fail; the collector stops what is left.
            child.stdout.close()
        code = forward.wait(child) if forward else child.wait()
        atomic(folder / 'command.json', {**command_record, 'exitCode': code, 'endedAt': time.time(),
                                         **({'outputHeldOpen': True} if held_open else {})})
    finally:
        if log:
            os.fsync(log.fileno())
            log.close()
        # This worker is still in the cgroup, so fast failures retain counters
        # even if systemd removes the empty group before the collector polls.
        atomic(folder / 'finished-pids.json', {**proof, 'pids': pids_snapshot(group)})
    if forward:
        # The command has ended: from here a stop's grace period no longer
        # applies, and Core does not cancel the check below (checkpoint.rs).
        try:
            atomic(folder / CHECKPOINT_EXIT, {'attempt': spec['attempt'], 'exitCode': code, 'at': time.time()})
        except OSError:
            pass
        # Inside this attempt's limits and timeout, before the reservation can
        # be released; never fails the worker itself.
        try:
            checked = verify_checkpoint(spec, folder, code)
        except Exception as error:
            checked = {'ok': False, 'reason': f'the checkpoint could not be checked: {error}'[:300]}
        if checked is not None:
            atomic(folder / 'checkpoint.json', checked)
    if code == 0 and spec.get('artifacts'):
        # Inside this attempt's limits and timeout. Never fail the worker
        # itself here: a missing record is reported as an unverified artifact,
        # and the exit status stays the command's own.
        try:
            atomic(folder / 'artifacts.json', {'attempt': spec['attempt'], 'checkedAt': time.time(),
                                               'artifacts': [check_artifact(spec['cwd'], a) for a in spec['artifacts']]})
        except Exception:
            pass
    # The Git guard again, now that the command has exited (YN-194): inside
    # this attempt's limits and timeout, never failing the worker itself; a
    # change is said, the exit status stays the command's own.
    try:
        checked = exit_guard(spec)
        if checked is not None:
            atomic(folder / GUARD_EXIT, checked)
    except Exception:
        pass
    # Last: the collector looks for what the command left only after this.
    try:
        atomic(folder / WORKER_EXIT, {'attempt': spec['attempt'], 'exitCode': code, 'at': time.time()})
    except OSError:
        pass
    if code < 0:
        if forward:
            signal.signal(signal.SIGUSR1, signal.SIG_DFL)
        os.kill(os.getpid(), -code)
    return code

def reports(spec, folder):
    """What the attempt itself reported: verified artifacts, usage/cost, progress.

    Written by the command, so it can never keep an outcome from being
    recorded: anything Core could not read is replaced by the reason.
    """
    try:
        value = {'artifacts': checked_artifacts(spec, folder), 'cost': usage_summary(folder),
                 'progress': progress(folder)}
        if spec.get('checkpoint'):
            # The worker's own check; a stop that never got one stays None.
            value['checkpoint'] = read(folder / 'checkpoint.json')
        if spec.get('guardPaths'):
            # This attempt's start check of its guarded paths (T-50), if it got that far.
            guard = read(folder / 'guard.json')
            value['guard'] = guard if isinstance(guard, dict) and guard.get('attempt') == spec['attempt'] else None
        if spec.get('guardGit'):
            # Its check again at exit (YN-194), if the command got that far.
            at_exit = read(folder / GUARD_EXIT)
            value['guardAtExit'] = at_exit if isinstance(at_exit, dict) and at_exit.get('attempt') == spec['attempt'] else None
        json.dumps(value, allow_nan=False)
        return value
    except Exception as error:
        return {'artifacts': None, 'cost': None, 'progress': None,
                'reportProblem': f'The attempt\'s reports could not be read: {error}'[:300]}

def result(spec, folder, status, evidence, reason=None):
    # A service retry's end-time marker (T-14) is written before the stop or
    # refusal it explains, so it goes with whichever confirmed outcome is
    # recorded first: the collector's or Core's reconciliation's. Only this
    # attempt's marker, and never on an unknown or interrupted outcome: the
    # marker explains an ending, it does not make one.
    # The command's own start and exit (command.json) and a wrapper failure
    # before it (not-launched.json) go with it the same way.
    for key, name in (('deadline', 'deadline.json'), ('command', 'command.json'), ('notLaunched', 'not-launched.json')):
        record = read(folder / name) if status in ENDED_BY_UNIT else None
        if (record and record.get('attempt') == spec['attempt']
                and isinstance(evidence, dict) and not evidence.get(key)):
            evidence = {**evidence, key: record}
    value = {'jobId': spec['id'], 'attempt': spec['attempt'], 'bootId': boot_id(),
             'status': status, 'reason': reason, 'finishedAtUnix': time.time(),
             'started': read(folder / 'started.json'), 'evidence': evidence,
             **reports(spec, folder)}
    # Core reconciliation and the external collector can finish concurrently.
    with (folder / 'result.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = read(folder / 'result.json')
        if previous and previous['status'] != 'unknown':
            return previous
        # Once its outcome is final, nothing of it runs: its TMPDIR goes.
        if status != 'unknown':
            # Cleanup goes with the outcome; it never keeps one from being recorded.
            try:
                left = remove_tmpdir(spec, folder)
            except Exception as error:
                left = {'removed': False, 'problem': f'its temporary folder was not cleaned up: {error}'[:300]}
            if left:
                value['tmpdir'] = left
        atomic(folder / 'result.json', value)
        return value

def own_leftover(spec, folder):
    """This attempt's leftover record (YN-6 S4), or None."""
    record = read(folder / LEFTOVER)
    return record if isinstance(record, dict) and record.get('attempt') == spec['attempt'] else None

def ended_state(spec, folder, state):
    """The worker unit as its ending is read from: as the worker left it when
    the collector then stopped what it left (LEFTOVER), since the stop unloads
    a cleanly stopped unit (InvocationID and ExecMainCode read empty) or makes
    Result `timeout` when SIGKILL was needed (YN-6 S4 probe 1); else `state`."""
    leftover = own_leftover(spec, folder)
    return leftover['unitAtExit'] if leftover and isinstance(leftover.get('unitAtExit'), dict) else state

def unlaunched(spec, folder):
    """This attempt's wrapper record of a failure before its command was
    created (worker, not-launched.json), or None."""
    record = read(folder / 'not-launched.json')
    if isinstance(record, dict) and record.get('attempt') == spec['attempt'] and record.get('stage') != 'started':
        return record
    return None

def classify(spec, folder, state):
    """The attempt's ending, read from its worker unit, or None while it is not
    certain. The unit is bound to this attempt by the invocation its wrapper
    recorded: the start receipt (started.json), or, when the wrapper failed
    before writing that, its record of the failure (not-launched.json, YN-174).
    Without either, or with another invocation, nothing is concluded."""
    proof = read(folder / 'started.json')
    if proof and (proof['bootId'] != boot_id() or proof['attempt'] != spec['attempt']):
        return None
    record = unlaunched(spec, folder)
    if not proof and record and record.get('bootId') != boot_id():
        return None
    bound = proof or record
    state = ended_state(spec, folder, state)
    if not bound or not bound.get('invocationId') or state.get('InvocationID') != bound['invocationId']:
        return None
    # Nothing is left in the worker's cgroup: as its receipt names it, or, with
    # only the failure record, as both the wrapper and systemd named it.
    groups = [proof['controlGroup']] if proof else [record.get('controlGroup'), state.get('ControlGroup')]
    if state.get('MainPID') != '0' or not all(group_empty(group) for group in groups):
        return None
    if state.get('SubState') not in ('exited', 'failed', 'dead'):
        return None
    if read(folder / 'input-changed.json'):
        return 'rejected'
    if record:
        # The wrapper wrote it only while Popen had not returned: the command
        # was never created, and the ended, empty unit holds nothing of it.
        return 'rejected'
    if (read(folder / 'checkpoint.json') or {}).get('ok') is True:
        # Stopped at a verified checkpoint: an end the user asked for.
        return 'cancelled'
    if state.get('Result') == 'success' and state.get('ExecMainCode') == '1' and state.get('ExecMainStatus') == '0':
        # A clean exit is not success until every declared artifact verified.
        return 'failed' if spec.get('artifacts') and artifacts_reason(spec, folder) else 'succeeded'
    return 'failed'

def settled(spec, folder, outcome):
    # Persisting the outcome precedes collector exit. Keep its reservation too.
    if spec['bootId'] != boot_id():
        return outcome
    collector = show(spec['supervisorUnit'])
    worker = show(spec['unit'])
    launch = read(folder / 'launch.json') or {}
    proof = read(folder / 'started.json') or {}
    if (unit_empty(collector) and worker.get('MainPID') == '0'
            and group_empty(worker.get('ControlGroup'))
            and group_empty(launch.get('controlGroup'))
            and group_empty(proof.get('controlGroup'))):
        return outcome
    return {'status': 'settling', 'reason': 'Outcome saved; waiting for worker and collector groups to exit'}

# Pause and resume freeze or thaw the worker unit's whole cgroup through
# systemd. Memory, GPU memory and the Core reservation stay with the job;
# work already submitted to a GPU still finishes. The worker's RuntimeMaxSec
# keeps counting while frozen and cannot be extended on a running unit.
PAUSE_WAIT = 10

def controlled(operation):
    """Serialize pause, resume, limit, CPU raises and cancel of one attempt. The lock is
    held only while the operation runs, so one process can run several in turn."""
    def run(spec, folder, *args):
        with (folder / 'control.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            return operation(spec, folder, *args)
    run.__name__ = operation.__name__
    return run

def live_worker(spec, folder):
    """(systemd state, start proof) of this attempt's own worker invocation,
    or (None, why not). Only that invocation is ever frozen or thawed."""
    if spec['bootId'] != boot_id():
        return None, 'OS boot changed; the previous processes cannot continue'
    state = show(spec['unit'])
    if state.get('Description') != 'Yuzuno job ' + spec['attempt']:
        return None, 'The worker unit does not belong to this attempt; nothing was changed'
    proof = read(folder / 'started.json')
    if not proof or proof.get('attempt') != spec['attempt'] or proof.get('bootId') != boot_id():
        return None, 'The worker has not confirmed its start; nothing was changed'
    if (not state.get('InvocationID') or state['InvocationID'] != proof.get('invocationId')
            or state.get('ControlGroup') != proof.get('controlGroup')):
        return None, 'The worker invocation is not the one that started this attempt; nothing was changed'
    return state, proof

def freezer(proof):
    """The worker cgroup's own report. systemd's FreezerState can stay
    'frozen' after the unit has died, so only cgroup.events is evidence."""
    try:
        path = Path('/sys/fs/cgroup') / proof['controlGroup'].lstrip('/') / 'cgroup.events'
        values = dict(line.split() for line in path.read_text().splitlines())
    except (OSError, ValueError, KeyError, AttributeError):
        return None
    return {'populated': values.get('populated') == '1', 'frozen': values.get('frozen') == '1'}

def wait_freezer(proof, frozen, seconds=PAUSE_WAIT):
    deadline = time.monotonic() + seconds
    while True:
        now = freezer(proof)
        if now is None or now['frozen'] == frozen or time.monotonic() >= deadline:
            return now
        time.sleep(.02)

def pause_evidence(state, proof, now):
    return {'invocationId': proof['invocationId'], 'controlGroup': proof['controlGroup'],
            'freezer': now, 'freezerState': state.get('FreezerState'), 'at': time.time()}

@controlled
def pause(spec, folder):
    finished = read(folder / 'result.json')
    if finished and finished['status'] != 'unknown':
        return {'state': 'notPaused', 'reason': 'The job has already finished; nothing was paused'}
    if read(folder / 'cancel.json'):
        return {'state': 'notPaused', 'reason': 'Cancellation was requested; nothing was paused'}
    state, proof = live_worker(spec, folder)
    if state is None:
        return {'state': 'notPaused', 'reason': proof}
    if state.get('ActiveState') != 'active' or state.get('SubState') != 'running':
        return {'state': 'notPaused', 'reason': f"The job is not running ({state.get('ActiveState')}/{state.get('SubState')}); nothing was paused"}
    now = freezer(proof)
    if now and now['frozen']:
        return {'state': 'paused', 'reason': 'Already paused', 'evidence': pause_evidence(state, proof, now)}
    asked = command(['systemctl', '--user', 'freeze', spec['unit']], timeout=15, check=False)
    now = wait_freezer(proof, True)
    after, _ = live_worker(spec, folder)
    evidence = {**pause_evidence(after or state, proof, now), 'freezeReturnCode': asked.returncode,
                'freezeError': asked.stderr.strip()[:500]}
    if after is None or now is None:
        return {'state': 'unknown', 'reason': 'The worker changed or exited while it was being paused', 'evidence': evidence}
    if now['frozen']:
        atomic(folder / 'paused.json', {'attempt': spec['attempt'], **evidence})
        return {'state': 'paused', 'reason': 'Paused: every process in the job is frozen; memory and GPU memory are kept', 'evidence': evidence}
    if asked.returncode:
        return {'state': 'notPaused', 'reason': 'systemd did not freeze the job: ' + (asked.stderr.strip()[:300] or 'unknown error'), 'evidence': evidence}
    return {'state': 'pausing', 'reason': f'Freeze requested, but not every process had stopped after {PAUSE_WAIT} s (one may be inside a driver or kernel call)', 'evidence': evidence}

@controlled
def resume(spec, folder):
    state, proof = live_worker(spec, folder)
    if state is None:
        return {'state': 'notResumed', 'reason': proof}
    now = freezer(proof)
    if now is None:
        return {'state': 'notResumed', 'reason': 'The worker group no longer exists'}
    if not now['frozen'] and state.get('FreezerState') == 'running':
        return {'state': 'running', 'reason': 'Already running', 'evidence': pause_evidence(state, proof, now)}
    asked = command(['systemctl', '--user', 'thaw', spec['unit']], timeout=15, check=False)
    now = wait_freezer(proof, False)
    after, _ = live_worker(spec, folder)
    evidence = {**pause_evidence(after or state, proof, now), 'thawReturnCode': asked.returncode,
                'thawError': asked.stderr.strip()[:500]}
    if after is None or now is None:
        return {'state': 'unknown', 'reason': 'The worker changed or exited while it was being resumed', 'evidence': evidence}
    if not now['frozen']:
        atomic(folder / 'resumed.json', {'attempt': spec['attempt'], **evidence})
        return {'state': 'running', 'reason': 'Resumed: the same processes continue', 'evidence': evidence}
    if asked.returncode:
        return {'state': 'notResumed', 'reason': 'systemd did not thaw the job: ' + (asked.stderr.strip()[:300] or 'unknown error'), 'evidence': evidence}
    return {'state': 'resuming', 'reason': f'Thaw requested, but the job was still frozen after {PAUSE_WAIT} s', 'evidence': evidence}

# Lowering a running attempt's memory limit (T-38): only this attempt's own
# worker invocation, only down, and never to within LIMIT_HEADROOM of what
# its cgroup uses now. Swap stays as reserved. systemd applies the new
# MemoryMax to the cgroup at once (--runtime: until the unit ends); the
# cgroup's own memory.max, read back, is the evidence.
# A target equal to memory.max now is a lowering that already took effect:
# it is confirmed as it is (T-57).
LIMIT_HEADROOM = 256 * 1024 * 1024
MIB = 1024 * 1024

def cgroup_bytes(proof, name):
    """A cgroup v2 byte counter or limit of the worker, or None ('max' too)."""
    try:
        text = (Path('/sys/fs/cgroup') / proof['controlGroup'].lstrip('/') / name).read_text().strip()
        return None if text == 'max' else int(text)
    except (OSError, ValueError, KeyError, AttributeError):
        return None

@controlled
def limit(spec, folder, request):
    try:
        mib = int(request['memoryMiB'])
    except (KeyError, TypeError, ValueError):
        return {'state': 'notLimited', 'reason': 'No new memory limit was given; nothing was changed'}
    finished = read(folder / 'result.json')
    if finished and finished['status'] != 'unknown':
        return {'state': 'notLimited', 'reason': 'The job has already finished; nothing was changed'}
    if read(folder / 'cancel.json'):
        return {'state': 'notLimited', 'reason': 'Cancellation was requested; nothing was changed'}
    state, proof = live_worker(spec, folder)
    if state is None:
        return {'state': 'notLimited', 'reason': proof}
    if state.get('ActiveState') != 'active':
        return {'state': 'notLimited', 'reason': f"The job is not running ({state.get('ActiveState')}/{state.get('SubState')}); nothing was changed"}
    current, before = cgroup_bytes(proof, 'memory.current'), cgroup_bytes(proof, 'memory.max')
    evidence = {'invocationId': proof['invocationId'], 'controlGroup': proof['controlGroup'],
                'memoryCurrent': current, 'memoryMaxBefore': before, 'at': time.time()}
    if current is None or before is None:
        return {'state': 'notLimited', 'reason': "The worker cgroup's memory could not be read; nothing was changed", 'evidence': evidence}
    target = mib * MIB
    if target == before:
        # An earlier lowering to this value took effect, but its answer never
        # reached Core (T-57): the same value again confirms it, and nothing
        # is changed. Core only asks for a value below the Job's request.
        evidence = {**evidence, 'memoryMaxAfter': before}
        atomic(folder / 'limited.json', {'attempt': spec['attempt'], **evidence, 'confirmedByRetry': True})
        return {'state': 'limited', 'confirmedByRetry': True, 'evidence': evidence,
                'reason': f'The memory limit is already {mib} MiB: an earlier lowering took effect, and this retry confirms it; nothing was changed'}
    if target > before:
        return {'state': 'notLimited', 'reason': f'{mib} MiB is not below the current limit of {before // MIB} MiB; a limit is only lowered', 'evidence': evidence}
    if target < current + LIMIT_HEADROOM:
        least = -(-(current + LIMIT_HEADROOM) // MIB)
        return {'state': 'notLimited', 'reason': f'{mib} MiB is below what the job uses now plus 256 MiB ({least} MiB); nothing was changed', 'evidence': evidence}
    asked = command(['systemctl', '--user', 'set-property', '--runtime', spec['unit'], f'MemoryMax={mib}M'], timeout=15, check=False)
    after = cgroup_bytes(proof, 'memory.max')
    still, _ = live_worker(spec, folder)
    evidence = {**evidence, 'memoryMaxAfter': after, 'setPropertyReturnCode': asked.returncode,
                'setPropertyError': asked.stderr.strip()[:500]}
    if after == target:
        atomic(folder / 'limited.json', {'attempt': spec['attempt'], **evidence})
        return {'state': 'limited', 'reason': f'Memory limit lowered to {mib} MiB from {before // MIB} MiB; the worker cgroup reads it back', 'evidence': evidence}
    if still is None:
        return {'state': 'unknown', 'reason': 'The worker changed or exited while its limit was being lowered', 'evidence': evidence}
    if asked.returncode:
        return {'state': 'notLimited', 'reason': 'systemd did not lower the limit: ' + (asked.stderr.strip()[:300] or 'unknown error'), 'evidence': evidence}
    return {'state': 'unknown', 'reason': f'systemd accepted the change, but the worker cgroup reads {after} bytes', 'evidence': evidence}

# Raising a running attempt's CPU quota (T-64): only this attempt's own
# worker invocation, and only up. systemd applies the new CPUQuota to the
# cgroup at once (--runtime: until the unit ends); the cgroup's own cpu.max,
# read back, is the evidence. A target already in effect is a raise whose
# answer never reached Core: it is confirmed as it is.
def cgroup_cpu_millis(proof):
    """The worker cgroup's cpu.max in millicores, or None ('max' too)."""
    try:
        quota, period = (Path('/sys/fs/cgroup') / proof['controlGroup'].lstrip('/') / 'cpu.max').read_text().split()
        return None if quota == 'max' else round(int(quota) * 1000 / int(period))
    except (OSError, ValueError, KeyError, AttributeError):
        return None

@controlled
def raise_cpu(spec, folder, request):
    try:
        millis = int(request['cpuMillis'])
    except (KeyError, TypeError, ValueError):
        return {'state': 'notRaised', 'reason': 'No new CPU grant was given; nothing was changed'}
    finished = read(folder / 'result.json')
    if finished and finished['status'] != 'unknown':
        return {'state': 'notRaised', 'reason': 'The job has already finished; nothing was changed'}
    if read(folder / 'cancel.json'):
        return {'state': 'notRaised', 'reason': 'Cancellation was requested; nothing was changed'}
    state, proof = live_worker(spec, folder)
    if state is None:
        return {'state': 'notRaised', 'reason': proof}
    if state.get('ActiveState') != 'active':
        return {'state': 'notRaised', 'reason': f"The job is not running ({state.get('ActiveState')}/{state.get('SubState')}); nothing was changed"}
    before = cgroup_cpu_millis(proof)
    evidence = {'invocationId': proof['invocationId'], 'controlGroup': proof['controlGroup'],
                'cpuMillisBefore': before, 'at': time.time()}
    if before is None:
        return {'state': 'notRaised', 'reason': "The worker cgroup's cpu.max could not be read; nothing was changed", 'evidence': evidence}
    if millis == before:
        return {'state': 'raised', 'confirmedByRetry': True, 'evidence': {**evidence, 'cpuMillisAfter': before},
                'reason': f'The CPU quota is already {millis} mCPU: an earlier raise took effect; nothing was changed'}
    if millis < before:
        return {'state': 'notRaised', 'reason': f'{millis} mCPU is below the current {before} mCPU; a CPU grant is only raised', 'evidence': evidence}
    asked = command(['systemctl', '--user', 'set-property', '--runtime', spec['unit'], f'CPUQuota={millis / 10}%'], timeout=15, check=False)
    after = cgroup_cpu_millis(proof)
    still, _ = live_worker(spec, folder)
    evidence = {**evidence, 'cpuMillisAfter': after, 'setPropertyReturnCode': asked.returncode,
                'setPropertyError': asked.stderr.strip()[:500]}
    if after == millis:
        return {'state': 'raised', 'reason': f'CPU quota raised to {millis} mCPU from {before} mCPU; the worker cgroup reads it back', 'evidence': evidence}
    if still is None:
        return {'state': 'unknown', 'reason': 'The worker changed or exited while its CPU quota was being raised', 'evidence': evidence}
    if asked.returncode:
        return {'state': 'notRaised', 'reason': 'systemd did not raise the CPU quota: ' + (asked.stderr.strip()[:300] or 'unknown error'), 'evidence': evidence}
    return {'state': 'unknown', 'reason': f'systemd accepted the change, but the worker cgroup reads {after} mCPU', 'evidence': evidence}

def thaw_for_stop(spec, folder, proof, state):
    """systemd refuses to stop a frozen unit. Thaw this attempt's own worker
    first; its processes may run briefly while they handle termination."""
    if not proof or proof.get('invocationId') != state.get('InvocationID'):
        return None
    now = freezer(proof)
    if not (now and now['frozen']) and state.get('FreezerState') in (None, '', 'running'):
        return None
    asked = command(['systemctl', '--user', 'thaw', spec['unit']], timeout=15, check=False)
    return {'wasFrozen': True, 'thawReturnCode': asked.returncode, 'freezer': wait_freezer(proof, False, 3)}

@controlled
def checkpoint_stop(spec, folder):
    """The user's stop at a checkpoint. The request is written once (a repeat
    keeps the first); then the wrapper, this unit's main process, is asked to
    forward the declared signal to its command. A paused worker is thawed
    first. Nothing is released here: the attempt ends when its processes do."""
    if not spec.get('checkpoint'):
        return {'delivered': False, 'reason': 'This Job declared no checkpoint; nothing was changed'}
    finished = read(folder / 'result.json')
    if finished and finished['status'] != 'unknown':
        return {'delivered': False, 'reason': 'The job has already finished; nothing was changed'}
    if read(folder / 'cancel.json'):
        return {'delivered': False, 'reason': 'Cancellation was requested; nothing was changed'}
    request = read(folder / 'checkpoint-stop.json')
    if not request:
        request = {'attempt': spec['attempt'], 'nonce': os.urandom(16).hex(), 'requestedAt': time.time()}
        atomic(folder / 'checkpoint-stop.json', request)
    state, proof = live_worker(spec, folder)
    if state is None:
        # Before the command starts, the wrapper reads the request itself.
        return {'delivered': False, 'request': request, 'reason': proof}
    if state.get('MainPID') != str(proof.get('pid')):
        return {'delivered': False, 'request': request,
                'reason': "The unit's main process is not this attempt's wrapper; no signal was sent"}
    thawed = thaw_for_stop(spec, folder, proof, state)
    asked = command(['systemctl', '--user', 'kill', '--kill-whom=main', '--signal=SIGUSR1', spec['unit']],
                    timeout=15, check=False)
    return {'delivered': asked.returncode == 0, 'request': request, 'thawed': thawed,
            'reason': None if asked.returncode == 0 else 'systemd did not signal the wrapper: ' + (asked.stderr.strip()[:300] or 'unknown error')}

@controlled
def cancel(spec, folder):
    previous = read(folder / 'result.json')
    if previous and previous['status'] != 'unknown':
        return settled(spec, folder, previous)
    if spec['bootId'] != boot_id():
        return result(spec, folder, 'interrupted', {'expectedBootId': spec['bootId'], 'currentBootId': boot_id()}, 'OS boot changed; previous processes cannot continue')
    before = {key: show(spec[key]) for key in ('supervisorUnit', 'unit')}
    if any(s.get('LoadState') != 'not-found' and s.get('Description') != 'Yuzuno job ' + spec['attempt'] for s in before.values()):
        return result(spec, folder, 'unknown', before, 'Unit ownership does not match this attempt; no process was stopped')
    launch = read(folder / 'launch.json')
    if launch and before['supervisorUnit'].get('InvocationID') and launch.get('supervisorInvocation') != before['supervisorUnit']['InvocationID']:
        return result(spec, folder, 'unknown', before, 'Collector invocation changed; no process was stopped')
    proof = read(folder / 'started.json')
    if proof and proof.get('bootId') == boot_id():
        current = before['unit'].get('InvocationID')
        if current and current != proof.get('invocationId'):
            return result(spec, folder, 'unknown', before, 'Invocation identity changed; no process was stopped')
    # Stop the launcher first so it cannot create a worker after cancellation.
    command(['systemctl', '--user', 'stop', spec['supervisorUnit']], timeout=15, check=False)
    finished = read(folder / 'result.json')
    if finished and finished['status'] != 'unknown':
        return settled(spec, folder, finished)
    thawed = thaw_for_stop(spec, folder, proof, before['unit'])
    command(['systemctl', '--user', 'stop', spec['unit']], timeout=15, check=False)
    after = {key: show(spec[key]) for key in ('supervisorUnit', 'unit')}
    groups = [state.get('ControlGroup') for state in before.values()]
    if proof:
        groups.append(proof.get('controlGroup'))
    if all(unit_empty(v) for v in after.values()) and all(group_empty(g) for g in groups):
        return result(spec, folder, 'cancelled', {'before': before, 'after': after, 'groupsEmpty': groups, 'thawedToStop': thawed}, 'Cancellation confirmed: launcher and worker groups have exited. Earlier outcome may be unknown.')
    return result(spec, folder, 'unknown', {'before': before, 'after': after, 'thawedToStop': thawed}, 'Cancellation could not confirm empty process groups')

NOT_STARTED_NEAR_END = ('Not started: less than 60 s remain before the end time this service run shares '
                        'with its automatic retries; no process was created')

def run_time(spec, now=None):
    """The unit's run time, in whole seconds. Without deadlineAtUnix it is the
    Job's own timeout. With it, that timeout is cut to what remains before the
    shared end, or None when too little remains to start."""
    end = spec.get('deadlineAtUnix')
    if end is None:
        return spec['timeoutSeconds']
    remaining = end - (time.time() if now is None else now)
    if remaining < MIN_REMAINING_SECONDS:
        return None
    return max(1, min(spec['timeoutSeconds'], math.ceil(remaining)))

def past_end(spec, now=None):
    end = spec.get('deadlineAtUnix')
    return end is not None and (time.time() if now is None else now) >= end

def worker_exited(spec, folder):
    """Whether this attempt's wrapper wrote its last record (WORKER_EXIT)."""
    record = read(folder / WORKER_EXIT)
    return isinstance(record, dict) and record.get('attempt') == spec['attempt']

def cgroup_procs(group):
    """The PIDs in a cgroup now, or [] when it can't be read."""
    try:
        return [int(p) for p in (Path('/sys/fs/cgroup') / group.lstrip('/') / 'cgroup.procs').read_text().split()]
    except (OSError, ValueError):
        return []

def process_name(pid):
    """A process's name (comm), never its command line; None once it is gone."""
    try:
        return Path(f'/proc/{pid}/comm').read_text().strip()
    except OSError:
        return None

def stop_leftovers(spec, folder):
    """The worker exited LEFTOVER_GRACE ago and its cgroup still holds
    processes the command left (YN-6 S4). Record the unit as the worker left
    it and those processes (pid and name, never their command line), then stop
    the unit: KillMode=control-group sends SIGTERM to all, SIGKILL after
    TimeoutStopSec. Returns the unit's state after the stop, or None when it is
    not this attempt's exited worker with something left (nothing is done)."""
    state = show(spec['unit'])
    proof = read(folder / 'started.json') or {}
    group = state.get('ControlGroup')
    if (state.get('MainPID') != '0' or state.get('SubState') != 'exited' or group_empty(group)
            or not state.get('InvocationID') or state.get('InvocationID') != proof.get('invocationId')):
        return None
    pids = cgroup_procs(group)
    processes = [{'pid': pid, 'comm': process_name(pid)} for pid in pids[:LEFTOVER_NAMES]]
    atomic(folder / LEFTOVER, {'attempt': spec['attempt'], 'at': time.time(), 'graceSeconds': LEFTOVER_GRACE,
                               'count': len(pids), 'processes': processes, 'unitAtExit': state})
    command(['systemctl', '--user', 'stop', spec['unit']], timeout=15, check=False)
    return show(spec['unit'])

def leftover_evidence(spec, folder, state):
    """With a leftover record: it, and the unit as the stop left it."""
    leftover = own_leftover(spec, folder)
    return {'leftover': leftover, 'systemdAfterStop': state} if leftover else {}

def supervise(spec, folder):
    # Unique transient unit plus a durable start intent: no automatic process retry.
    if read(folder / 'launch.json'):
        raise RuntimeError('This attempt already has a launch intent; reconcile instead of launching again')
    atomic(folder / 'launch.json', {'attempt': spec['attempt'], 'bootId': boot_id(), 'at': time.time(),
                                  'supervisorInvocation': os.environ.get('INVOCATION_ID'),
                                  'controlGroup': Path('/proc/self/cgroup').read_text().strip().split('::', 1)[1]})
    if read(folder / 'cancel.json'):
        return result(spec, folder, 'cancelled', {'workerStarted': False}, 'Cancelled before worker launch')
    runtime = run_time(spec)
    if runtime is None:
        atomic(folder / 'deadline.json', {'kind': 'notStarted', 'attempt': spec['attempt'], 'at': time.time(), 'deadlineAtUnix': spec['deadlineAtUnix']})
        return result(spec, folder, 'rejected', {'workerStarted': False, 'deadline': read(folder / 'deadline.json')},
                      NOT_STARTED_NEAR_END)
    resource = spec['resources']
    args = ['systemd-run', '--user', '--quiet', '--unit=' + spec['unit'], '--service-type=exec',
            '-p', 'Description=Yuzuno job ' + spec['attempt'],
            '--expand-environment=no', '-p', 'RemainAfterExit=yes', '-p', 'Restart=no',
            '-p', 'KillMode=control-group', '-p', 'OOMPolicy=kill', '-p', 'TimeoutStopSec=3s',
            # A backstop only: the run's own end is enforced below, because
            # activation after this cut is not counted against it.
            '-p', 'RuntimeMaxSec=' + str(runtime) + 's',
            '-p', 'MemoryMax=' + str(resource['memoryMiB']) + 'M',
            '-p', 'MemorySwapMax=' + str(resource['swapMiB']) + 'M',
            '-p', 'CPUQuota=' + str(cpu_granted(spec) / 10) + '%', '-p', 'CPUWeight=' + str(cpu_weight(spec)),
            '-p', 'TasksMax=' + str(TASKS_MAX),
            '-p', 'StandardOutput=null', '-p', 'StandardError=null',
            '--', sys.executable, str(Path(__file__).resolve()), 'worker', str(folder / 'spec.json')]
    launch = command(args, check=False)
    launch_evidence = {'returnCode': launch.returncode, 'stderr': launch.stderr[:1000]}
    deadline = time.monotonic() + runtime + 20
    # systemd is asked about the worker once now, for its identity and cgroup
    # (and, if the launch failed, for the state an unknown outcome records),
    # and again only once that cgroup is empty, until its ending is classified
    # (T-59). Meanwhile each poll reads only the cgroup's own files: whether
    # anything still runs in it, and its pids counters.
    last = show(spec['unit'])
    pids = None
    asked, wait = None, 0
    # When the worker wrote its last record, while its cgroup still held
    # processes (YN-6 S4).
    exited = None
    while time.monotonic() < deadline:
        pids = pids_evidence(spec, folder, last, pids)
        populated = not launch.returncode and not group_empty(last.get('ControlGroup'))
        if populated and exited is None and worker_exited(spec, folder):
            exited = time.monotonic()
        if populated and exited is not None and time.monotonic() - exited >= LEFTOVER_GRACE and not own_leftover(spec, folder):
            last = stop_leftovers(spec, folder) or last
        if (launch.returncode or group_empty(last.get('ControlGroup'))) and (asked is None or time.monotonic() - asked >= wait):
            if asked is not None:
                wait = min(2, wait * 2 or .5)
            asked = time.monotonic()
            last = show(spec['unit']) if not launch.returncode else last
            pids = pids_evidence(spec, folder, last, pids)
            status = classify(spec, folder, last)
            if status:
                outcome = result(spec, folder, status, {'launch': launch_evidence, 'systemd': ended_state(spec, folder, last), 'pids': pids,
                                                        'deadline': read(folder / 'deadline.json'), **leftover_evidence(spec, folder, last)},
                                 terminal_reason(spec, folder, status, ended_state(spec, folder, last), pids))
                command(['systemctl', '--user', 'stop', spec['unit']], check=False)
                command(['systemctl', '--user', 'reset-failed', spec['unit']], check=False)
                return outcome
            if launch.returncode or (last.get('ActiveState') == 'failed' and not read(folder / 'started.json')):
                return result(spec, folder, 'unknown', {'launch': launch_evidence, 'systemd': last, 'pids': pids}, 'No verified worker start receipt; reconcile before retry')
        # The run's absolute end, checked every poll. It is recorded before the
        # signal, so the outcome reads as the end time whatever exit status
        # follows. The unit is signalled, not stopped: it stays loaded
        # (RemainAfterExit) so classify still sees how it ended. SIGKILL
        # follows after TimeoutStopSec's 3 s.
        if past_end(spec):
            stop = read(folder / 'deadline.json')
            if not stop:
                atomic(folder / 'deadline.json', {'kind': 'stop', 'attempt': spec['attempt'], 'at': time.time(), 'deadlineAtUnix': spec['deadlineAtUnix']})
                command(['systemctl', '--user', 'kill', '--kill-whom=all', '--signal=SIGTERM', spec['unit']], check=False)
            elif stop.get('kind') == 'stop' and not stop.get('killedAt') and time.time() - stop['at'] >= 3:
                atomic(folder / 'deadline.json', {**stop, 'killedAt': time.time()})
                command(['systemctl', '--user', 'kill', '--kill-whom=all', '--signal=SIGKILL', spec['unit']], check=False)
        time.sleep(.5)
    return result(spec, folder, 'unknown', {'launch': launch_evidence, 'systemd': last, 'pids': pids}, 'No conclusive terminal evidence before collector deadline')

def reconcile(spec, folder):
    previous = read(folder / 'result.json')
    if previous and previous['status'] != 'unknown':
        return settled(spec, folder, previous)
    if spec['bootId'] != boot_id():
        return result(spec, folder, 'interrupted', {'expectedBootId': spec['bootId'], 'currentBootId': boot_id()}, 'OS boot changed; the previous process cannot continue')
    state = show(spec['unit'])
    status = classify(spec, folder, state)
    if status:
        pids = pids_evidence(spec, folder, state)
        return settled(spec, folder, result(spec, folder, status, {'systemd': ended_state(spec, folder, state), 'pids': pids,
                                                                   **leftover_evidence(spec, folder, state)},
                                           terminal_reason(spec, folder, status, ended_state(spec, folder, state), pids)))
    proof = read(folder / 'started.json')
    # A frozen worker still reads active/running; its cgroup tells paused apart.
    paused = freezer(proof) if proof and proof.get('invocationId') == state.get('InvocationID') else None
    # Whether this attempt's command itself has been created yet (T-14): the
    # worker's own start receipt comes before its input checks and Popen.
    command = read(folder / 'command.json')
    command = command if command and command.get('attempt') == spec['attempt'] else None
    return {'status': 'unresolved', 'systemd': state, 'supervisor': show(spec['supervisorUnit']), 'started': proof,
            'freezer': paused, 'command': command}

def main():
    mode = sys.argv[1]
    if mode == 'capabilities':
        print(json.dumps(capabilities()))
        return
    if mode == 'snapshot':
        try:
            value = snapshot(json.load(sys.stdin))
        except InputGuard as refused:
            print(INPUT_GUARD_LINE + json.dumps(refused.detail), file=sys.stderr)
            sys.exit(3)
        print(json.dumps(value))
        return
    if mode == 'verify':
        request = json.load(sys.stdin)
        print(json.dumps([check_artifact(request['cwd'], a) for a in request['artifacts']]))
        return
    file = Path(sys.argv[2]).resolve()
    spec = read(file)
    folder = file.parent
    if mode == 'worker':
        sys.exit(worker(spec, folder))
    elif mode == 'supervise':
        supervise(spec, folder)
    elif mode == 'cancel':
        print(json.dumps(cancel(spec, folder)))
    elif mode == 'reconcile':
        print(json.dumps(reconcile(spec, folder)))
    elif mode == 'reports':
        print(json.dumps(reports(spec, folder)))
    elif mode == 'pause':
        print(json.dumps(pause(spec, folder)))
    elif mode == 'resume':
        print(json.dumps(resume(spec, folder)))
    elif mode == 'limit':
        print(json.dumps(limit(spec, folder, json.load(sys.stdin))))
    elif mode == 'cpu':
        print(json.dumps(raise_cpu(spec, folder, json.load(sys.stdin))))
    elif mode == 'checkpoint':
        print(json.dumps(checkpoint_stop(spec, folder)))
    else:
        raise RuntimeError('Unknown host operation')

if __name__ == '__main__':
    main()
