"""YN-296's one Linux check of widget transforms (tools/widget-linux-check.py),
in the parts that need no Core: the one line it opens in an isolated copy,
how it reads /proc (sockets, limits, stat), the launch recipe it expects,
its watchdog's allowance of reads and runners, the report it writes and
what it uploads, and how each failure is reported: by its step, kind and
class, never by the text it carried. Synthetic /proc text and test strings
only: no build, Core, runner, network or public sample."""
import contextlib
import hashlib
import importlib.util
import io
import ipaddress
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
sys.path.insert(0, str(TOOLS))


def load():
    spec = importlib.util.spec_from_file_location('widget_linux_check', TOOLS / 'widget-linux-check.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check = load()
# Put in every failure's output, error text, command line and path: none of it may be shown.
CANARY = 'CANARY-7f3a'
LINUX_X86_64 = sys.platform == 'linux' and os.uname().machine == 'x86_64'


def hex4(ip):
    """An IPv4 address as /proc/net/tcp prints it."""
    return ipaddress.IPv4Address(ip).packed[::-1].hex().upper()


def tcp(local, lport, remote, rport, state='01', inode=7):
    return ['0:', f'{hex4(local)}:{lport:04X}', f'{hex4(remote)}:{rport:04X}', state, '0:0', '0:0', '0', '1000', '0', str(inode)]


def udp(remote, rport, inode=8):
    return ['0:', f'{hex4("10.1.0.4")}:9999', f'{hex4(remote)}:{rport:04X}', '07', '0:0', '0:0', '0', '1000', '0', str(inode)]


def limits_text(rows):
    """/proc/<pid>/limits as the kernel prints it (fs/proc/base.c: %-25s %-20s %-20s %-10s)."""
    lines = [f'{"Limit":<25} {"Soft Limit":<20} {"Hard Limit":<20} {"Units":<10}']
    lines += [f'{name:<25} {soft:<20} {hard:<20} {units:<10}' for name, soft, hard, units in rows]
    return '\n'.join(lines) + '\n'


LIMITS = limits_text([
    ('Max cpu time', '3', '4', 'seconds'), ('Max file size', '0', '0', 'bytes'),
    ('Max data size', 'unlimited', 'unlimited', 'bytes'), ('Max stack size', '8388608', 'unlimited', 'bytes'),
    ('Max core file size', '0', '0', 'bytes'), ('Max resident set', 'unlimited', 'unlimited', 'bytes'),
    ('Max processes', '0', '0', 'processes'), ('Max open files', '8', '8', 'files'),
    ('Max locked memory', '8388608', '8388608', 'bytes'), ('Max address space', '536870912', '536870912', 'bytes')])
CORE_LIMITS = {'as': ['unlimited', 'unlimited'], 'cpu': ['unlimited', 'unlimited'], 'nofile': ['65536', '65536'],
               'fsize': ['unlimited', 'unlimited'], 'core': ['0', 'unlimited'], 'nproc': ['63432', '63432']}


def good_recipe():
    return {'NoNewPrivs': '1', 'SigIgn': '0000000000000000', 'SigBlk': '0000000000000000', 'oomScoreAdj': '1000',
            'nice': 10, 'environ': [], 'cwd': 'root', 'fds': {'0': 'pipe', '1': 'pipe', '2': 'null'}, 'ttyNr': 0,
            'ownGroup': True, 'session': 4100, 'limits': check.limits_of(LIMITS), 'Seccomp': '2',
            'cgroup': {'v2': True, 'memoryMax': 'max'}}


def new_check(tmp, product=None):
    with patch.dict(os.environ, {'RUNNER_TEMP': tmp}):
        return check.Check(product or Path(tmp), 'a' * 40, 'b' * 40, '1', Path(tmp) / 'out')


def closed_runner_rs():
    """The repository's runner.rs as the check takes a reviewed commit: transforms
    closed. The repository opens Linux x86_64 (PR 2-5), so it is that file
    with its one open line closed."""
    source = (ROOT / check.RUNNER_RS).read_text()
    assert source.count(check.OPEN) == 1 and check.CLOSED not in source
    return source.replace(check.OPEN, check.CLOSED, 1)


class OneLine(unittest.TestCase):
    def test_only_the_closed_line_is_opened_once(self):
        text = f'// before\n{check.CLOSED}\n// after\n'
        self.assertEqual(check.open_in_this_run(text), f'// before\n{check.OPEN}\n// after\n')
        for bad in ['// nothing\n', text + check.CLOSED + '\n', check.open_in_this_run(text), text + check.OPEN + '\n']:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    check.open_in_this_run(bad)

    def test_the_repository_opens_the_very_line_the_check_opened_and_only_linux_x86_64(self):
        # PR 2-5: the repository's runner.rs is the closed one the check ran
        # on, with the line it opened in its copy, and nothing more.
        source = (ROOT / check.RUNNER_RS).read_text()
        self.assertEqual((source.count(check.OPEN), source.count(check.CLOSED)), (1, 0))
        closed = closed_runner_rs()
        self.assertEqual(check.open_in_this_run(closed), source)
        self.assertEqual([line for line in source.splitlines() if line not in closed.splitlines()], [check.OPEN])
        self.assertIn('("linux", "x86_64")', check.OPEN)


class Checkouts(unittest.TestCase):
    """The reviewed checkout stays closed; the isolated copy's commit differs from it by the one line only."""

    def setUp(self):
        self.closed = closed_runner_rs()
        self.opened = check.open_in_this_run(self.closed)

    def test_the_reviewed_checkout(self):
        self.assertEqual(check.closed_problems('a' * 40, 'a' * 40, False, self.closed), [])
        self.assertEqual(len(check.closed_problems('b' * 40, 'a' * 40, False, self.closed)), 1)
        self.assertEqual(len(check.closed_problems('a' * 40, 'a' * 40, True, self.closed)), 1)
        self.assertEqual(len(check.closed_problems('a' * 40, 'a' * 40, False, self.opened)), 1)

    def test_the_copy_s_one_difference(self):
        good = ('a' * 40, 'a' * 40, [check.RUNNER_RS], False, self.closed, self.opened)
        self.assertEqual(check.difference_problems(*good), [])
        for label, at, value in [('on another commit', 1, 'b' * 40), ('another file too', 2, [check.RUNNER_RS, 'Cargo.toml']),
                                 ('no change', 2, []), ('a dirty copy', 3, True), ('another line too', 5, self.opened + '// x\n'),
                                 ('not opened', 5, self.closed), ('from an open one', 4, self.opened)]:
            with self.subTest(label):
                case = list(good)
                case[at] = value
                self.assertEqual(len(check.difference_problems(*case)), 1, check.difference_problems(*case))


class CheckoutCommands(unittest.TestCase):
    """`closed` and `only-difference` as the workflow runs them: in a reviewed checkout and its Git worktree copy."""

    def git(self, cwd, *args):
        return subprocess.run(['git', '-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', *args],
                              cwd=cwd, env=self.env, capture_output=True, text=True, check=True).stdout.strip()

    def tool(self, cwd, *args):
        return subprocess.run([sys.executable, '-I', 'tools/widget-linux-check.py', *args], cwd=cwd, env=self.env,
                              capture_output=True, text=True)

    def test_the_reviewed_checkout_stays_closed_and_the_copy_differs_by_the_one_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.env = {'PATH': os.environ['PATH'], 'HOME': tmp, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull}
            reviewed_dir, copy = Path(tmp) / 'checkout', Path(tmp) / 'bprime'
            for name in ('tools/widget-linux-check.py', 'tools/release_common.py', check.RUNNER_RS):
                (reviewed_dir / name).parent.mkdir(parents=True, exist_ok=True)
                (reviewed_dir / name).write_bytes((ROOT / name).read_bytes())
            # A reviewed commit as the check takes one: transforms closed.
            (reviewed_dir / check.RUNNER_RS).write_text(closed_runner_rs())
            self.git(reviewed_dir, 'init', '-q')
            self.git(reviewed_dir, 'add', '.')
            self.git(reviewed_dir, 'commit', '-qm', 'reviewed')
            reviewed = self.git(reviewed_dir, 'rev-parse', 'HEAD')
            self.assertEqual(self.tool(reviewed_dir, 'closed', '--reviewed', reviewed).returncode, 0)
            self.git(reviewed_dir, 'worktree', 'add', '--quiet', '--detach', str(copy), reviewed)
            self.assertEqual(self.tool(copy, 'open-in-this-run').returncode, 0)
            self.git(copy, 'commit', '-qm', 'open', '--', check.RUNNER_RS)
            done = self.tool(copy, 'only-difference', '--reviewed', reviewed)
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            self.assertEqual(self.tool(reviewed_dir, 'closed', '--reviewed', reviewed).returncode, 0)
            # Refused: the copy's own commit is not closed, and a second change is not the one line.
            self.assertEqual(self.tool(copy, 'closed', '--reviewed', reviewed).returncode, 1)
            (copy / 'tools/release_common.py').write_text((copy / 'tools/release_common.py').read_text() + '# more\n')
            self.git(copy, 'commit', '-qam', 'more')
            done = self.tool(copy, 'only-difference', '--reviewed', reviewed)
            self.assertEqual(done.returncode, 1)
            self.assertIn('not on the reviewed', done.stdout)
            self.assertIn('not core/src/widgets/runner.rs only', done.stdout)
            self.assertEqual(self.tool(copy, 'only-difference', '--reviewed', 'HEAD').returncode, 1)


class Host(unittest.TestCase):
    def test_what_the_report_names_of_the_runner(self):
        self.assertEqual(check.os_release_of('NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="x"\n'),
                         {'ID': 'ubuntu', 'VERSION_ID': '24.04'})
        self.assertEqual(check.mem_total_kib('MemTotal:       16365432 kB\nMemFree: 1 kB\n'), 16365432)
        self.assertIsNone(check.mem_total_kib(''))
        self.assertEqual(sorted(check.host_facts()), ['cgroup2', 'cpus', 'image', 'kernel', 'machine', 'memTotalKiB', 'os'])


class Sample(unittest.TestCase):
    def test_the_one_public_file_at_a_fixed_commit_is_this_checkout_s_copy(self):
        copy = ROOT / check.SAMPLE['copy']
        self.assertEqual((hashlib.sha256(copy.read_bytes()).hexdigest(), copy.stat().st_size),
                         (check.SAMPLE['sha256'], check.SAMPLE['bytes']))
        self.assertRegex(check.SAMPLE['url'], r'\Ahttps://raw\.githubusercontent\.com/YuzukiS/Yuzuno/[0-9a-f]{40}/'
                         + check.SAMPLE['copy'] + r'\Z')

    def test_two_widgets_read_only_that_file_and_their_codes_are_the_live_rounds(self):
        self.assertEqual(check.READS, 2)
        self.assertEqual(sorted(check.WIDGETS), ['S2', 'W1'])
        for spec in check.WIDGETS.values():
            self.assertEqual(spec['source'], {'type': 'http', 'url': check.SAMPLE['url'], 'headers': {}})
            self.assertNotIn('secretHeaders', spec['source'])
            self.assertNotIn('before', spec)
        self.assertEqual(check.digest_text(check.W1_CODE), 'ec0b34cb703c75f6f85fff2efa79b804be46fa0bd3f959d788f20d36c44410bb')
        self.assertEqual(check.digest_text(check.S2_CODE), '8b9ad466f5aa0e651f714163361083a2d99d8d2e407a2db6a27d44eeb06bfdd8')


class Sockets(unittest.TestCase):
    def classify(self, table, fields, by_core=True):
        return check.classify(table, fields, port=40000, nameservers={ipaddress.ip_address('127.0.0.53')}, by_core=by_core)

    def kind(self, *args, **kwargs):
        return self.classify(*args, **kwargs)[0]

    def test_what_core_may_hold(self):
        self.assertEqual(self.kind('tcp', tcp('127.0.0.1', 40000, '0.0.0.0', 0, '0A')), 'listen')
        self.assertEqual(self.kind('tcp', tcp('127.0.0.1', 40000, '127.0.0.1', 51000)), 'loopback')
        self.assertEqual(self.kind('tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 443)), 'fetch')
        self.assertEqual(self.kind('tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 443, '02')), 'fetch')
        self.assertEqual(self.kind('udp', udp('185.199.110.133', 0)), 'address-sort')
        self.assertEqual(self.kind('udp', udp('127.0.0.53', 53)), 'dns')
        self.assertEqual(self.kind('tcp', tcp('127.0.0.1', 51000, '127.0.0.53', 53)), 'dns-tcp')
        self.assertEqual(self.kind('udp', udp('0.0.0.0', 0)), 'unconnected-udp')
        self.assertEqual(self.kind('unix', ['0', '2', '0', '0', '1', '03', '99', '/x/control.sock']), 'unix')
        self.assertEqual(self.kind('netlink', ['0', '0', '1', '0', '0', '0', '0', '0', '0', '5']), 'netlink')

    def test_anything_else_is_a_violation_with_a_fixed_reason(self):
        for label, table, fields, by_core, why in [
                ('a read held by another process too', 'tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 443), False, 'fetch-not-by-core-only'),
                ('another address on 443', 'tcp', tcp('10.1.0.4', 51000, '140.82.112.3', 443), True, 'tcp-outside-allowed'),
                ('the allowed address on another port', 'tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 80), True, 'tcp-outside-allowed'),
                ('a listener beyond loopback', 'tcp', tcp('0.0.0.0', 40001, '0.0.0.0', 0, '0A'), True, 'listen-beyond-loopback'),
                ('another loopback port', 'tcp', tcp('127.0.0.1', 51000, '127.0.0.1', 8080), True, 'loopback-other-port'),
                ('QUIC', 'udp', udp('185.199.110.133', 443), True, 'udp-outside-allowed'),
                ('another resolver', 'udp', udp('8.8.8.8', 53), True, 'udp-outside-allowed'),
                ('a raw socket', 'raw', ['0:'] * 10, True, 'other-socket-table')]:
            with self.subTest(label):
                kind, detail, _, _ = self.classify(table, fields, by_core)
                self.assertEqual((kind, detail['why']), ('violation', why))

    def test_a_non_public_remote_is_named_by_its_port_only(self):
        _, detail, _, _ = self.classify('tcp', tcp('10.1.0.4', 51000, '10.9.8.7', 8443))
        self.assertEqual(detail, {'why': 'tcp-outside-allowed', 'nonPublic': True, 'port': 8443})


class Proc(unittest.TestCase):
    def test_limits_and_stat(self):
        limits = check.limits_of(LIMITS)
        self.assertEqual((limits['as'], limits['cpu'], limits['nofile']), (['536870912', '536870912'], ['3', '4'], ['8', '8']))
        self.assertTrue(all(check.TOKEN.match(key) for key in limits))
        text = '4321 (yuzuno (widget) r) S 4100 4321 4100 0 -1 4194560 1 0 0 0 0 0 0 0 30 10 1 0 777 0 0'
        self.assertEqual(check.stat_of(text), {'state': 'S', 'ppid': 4100, 'pgrp': 4321, 'session': 4100, 'ttyNr': 0,
                                               'nice': 10, 'threads': 1, 'starttime': 777})

    def test_resolv_conf_gives_only_nameservers_and_the_domains_to_scrub(self):
        text = 'nameserver 127.0.0.53\noptions edns0 trust-ad\nsearch abc.internal.example.test\n'
        self.assertEqual(check.nameservers_of(text), {ipaddress.ip_address('127.0.0.53')})
        self.assertEqual(check.search_domains_of(text), ['abc.internal.example.test'])

    def test_no_path_of_a_process_is_kept(self):
        self.assertEqual(check.cgroup_of('0::/nowhere/at/all.service\n'), {'v2': True, 'memoryMax': None})
        self.assertEqual(check.cgroup_of(''), {'v2': False, 'memoryMax': None})
        self.assertEqual([check.fd_kind(t) for t in ('pipe:[12]', 'socket:[13]', '/dev/null', '/home/u/x')],
                         ['pipe', 'socket', 'null', 'other'])
        self.assertEqual((check.uid_of({'Uid': '1001\t1001\t1001\t1001'}), check.uid_of({})), (1001, None))
        self.assertEqual((check.kib_of('12345 kB'), check.kib_of(None)), (12345, None))


class Recipe(unittest.TestCase):
    def test_targets_under_core_s_own_hard_limits(self):
        self.assertEqual(check.expected_limits(2000, 64, CORE_LIMITS), {
            'as': ['536870912', '536870912'], 'cpu': ['3', '4'], 'nofile': ['8', '8'],
            'fsize': ['0', '0'], 'core': ['0', '0'], 'nproc': ['0', '0']})
        self.assertEqual(check.expected_limits(500, 256, CORE_LIMITS)['as'], [str(2 << 30)] * 2)

    def test_a_lower_hard_limit_of_core_s_is_the_runner_s(self):
        lower = dict(CORE_LIMITS, cpu=['2', '2'], nofile=['4', '4'], **{'as': [str(3 << 30), str(3 << 30)]})
        found = check.expected_limits(2000, 512, lower)
        self.assertEqual((found['cpu'], found['as'], found['nofile']), (['2', '2'], [str(3 << 30)] * 2, ['4', '4']))

    def test_only_what_the_recipe_sets_counts(self):
        limits = check.expected_limits(2000, 64, CORE_LIMITS)
        stat = {'session': 4100}
        self.assertEqual(check.recipe_problems(good_recipe(), limits, stat), [])
        # Recorded, never counted: Seccomp and the cgroup.
        self.assertEqual(check.recipe_problems(dict(good_recipe(), Seccomp='0', cgroup={}), limits, stat), [])
        for key, value in [('NoNewPrivs', '0'), ('SigIgn', '0000000000001000'), ('SigBlk', '0000000000010000'),
                           ('oomScoreAdj', '0'), ('nice', 0), ('environ', ['HOME']), ('cwd', 'other'),
                           ('fds', {'0': 'pipe', '1': 'pipe', '2': 'null', '3': 'socket'}), ('ttyNr', 34816),
                           ('ownGroup', False), ('session', 1)]:
            with self.subTest(key):
                self.assertEqual(check.recipe_problems(dict(good_recipe(), **{key: value}), limits, stat), [key])
        wider = good_recipe()
        wider['limits'] = dict(wider['limits'], nofile=['1024', '1024'])
        self.assertEqual(check.recipe_problems(wider, limits, stat), ['limit-nofile'])


class Watchdog(unittest.TestCase):
    """The allowance: a read only once its step allows it, at most READS,
    and a runner only with its read."""

    def setUp(self):
        quiet = patch.object(check, 'print', create=True)
        quiet.start()
        self.addCleanup(quiet.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.check = new_check(self.tmp.name)
        self.check.core = {'pid': 4100, 'starttime': 1, 'exe': '/x/bin/yuzuno-workspace', 'session': 4100}
        self.check.processes[4100] = {'exes': ['/x/bin/yuzuno-workspace']}
        self.check.kill_identified = lambda *args, **kwargs: 'not-killed-in-a-test'
        self.table = {}
        self.check.net_tables = lambda pid: self.table

    def see(self, inode, fields, now=1.0):
        self.table[inode] = ('tcp', fields)
        self.check.track_sockets({inode: {4100}}, self.check.started + now)
        self.check.watchdog(self.check.started + now)

    def reason(self):
        return self.check.tripped[0]['reason']

    def test_no_read_before_its_step(self):
        self.see(11, tcp('10.1.0.4', 51000, '185.199.110.133', 443, '02'))
        self.assertEqual(self.reason(), 'read-beyond-allowance')

    def test_two_reads_each_in_its_step_and_no_third(self):
        self.check.allowed = {'reads': 1, 'runners': 1}
        self.see(11, tcp('10.1.0.4', 51000, '185.199.110.133', 443))
        self.assertEqual(self.check.tripped, [])
        self.check.allowed = {'reads': 2, 'runners': 2}
        self.see(12, tcp('10.1.0.4', 51001, '185.199.110.133', 443))
        self.assertEqual((self.check.tripped, self.check.established()), ([], 2))
        self.see(13, tcp('10.1.0.4', 51002, '185.199.110.133', 443, '02'))
        self.assertEqual(self.reason(), 'read-beyond-allowance')

    def test_a_second_connection_in_one_read(self):
        self.check.allowed = {'reads': 1, 'runners': 1}
        self.see(11, tcp('10.1.0.4', 51000, '185.199.110.133', 443))
        self.see(12, tcp('10.1.0.4', 51001, '185.199.111.133', 443, '02'))
        self.assertEqual(self.reason(), 'read-beyond-allowance')

    def test_a_connection_outside_the_allowed_set(self):
        self.check.allowed = {'reads': 1, 'runners': 1}
        self.see(11, tcp('10.1.0.4', 51000, '140.82.112.3', 443))
        self.assertEqual((self.reason(), self.check.tripped[0]['remote']), ('tcp-outside-allowed', '140.82.112.3:443'))

    def test_a_socket_in_no_table_for_over_a_second(self):
        self.check.track_sockets({21: {4100}}, self.check.started + 1.0)
        self.assertEqual(self.check.tripped, [])
        self.check.track_sockets({21: {4100}}, self.check.started + 2.5)
        self.assertEqual(self.reason(), 'socket-in-no-table')

    def test_no_runner_but_with_its_read_and_nothing_else_from_core(self):
        stat = '{pid} (x) S 4100 {pid} 4100 0 -1 0 0 0 0 0 0 0 0 0 30 10 1 0 9 0 0'
        self.check.runner_exe = Path('/x/bin/yuzuno-widget-run')
        texts = {(4200, 'stat'): stat.format(pid=4200), (4200, 'status'): 'VmHWM:\t  4000 kB\n',
                 (4201, 'stat'): stat.format(pid=4201)}
        exes = {4200: '/x/bin/yuzuno-widget-run', 4201: '/usr/bin/curl'}

        def proc_text(pid, name):
            if (pid, name) not in texts:
                raise FileNotFoundError(f'/proc/{pid}/{name}')
            return texts[(pid, name)]
        with patch.object(check, 'proc_text', proc_text), \
                patch.object(check.os, 'readlink', lambda path: exes[int(path.split('/')[2])]):
            self.check.look(4200, self.check.started + 1)
            self.assertEqual(self.reason(), 'runners-beyond-allowance')
            self.check.tripped.clear()
            self.check.look(4201, self.check.started + 1)
            self.assertEqual((self.reason(), self.check.tripped[0]['exe']), ('child-not-runner', 'other'))


class Safe(unittest.TestCase):
    def test_only_tokens_and_the_fixed_texts_are_shown(self):
        value = {'ok': ['code_not_confirmed', '185.199.110.133:443', 'a' * 64, 3, 2.5, None, True, check.SCOPE],
                 'bad': ['/home/someone/x', 'two words', f'{CANARY}\nmore', '', 'x' * 81, b'bytes'],
                 'a key with spaces': 1}
        shown, hidden = check.sanitize(value)
        self.assertEqual(shown['ok'], value['ok'])
        self.assertEqual(shown['bad'], [check.HIDDEN] * 6)
        self.assertEqual((list(shown)[2], hidden), ('key-2', 7))
        self.assertEqual(check.sanitize(shown)[1], 0)
        self.assertEqual(check.error_kind(subprocess.TimeoutExpired([CANARY], 1)), 'TimeoutExpired')


class Outputs(unittest.TestCase):
    def setUp(self):
        quiet = patch.object(check, 'print', create=True)
        quiet.start()
        self.addCleanup(quiet.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.check = new_check(self.tmp.name)

    def test_the_scrubber_names_no_folder_host_or_domain(self):
        scrubber = check.Scrubber(Path('/runner/_temp/wc-abc'), 'runnervm-x1y2.example.test', ['abc.internal.example.test'])
        value = {'/runner/_temp/wc-abc/m': ['on runnervm-x1y2', 'runnervm-x1y2.example.test', 'q.abc.internal.example.test', 3]}
        self.assertEqual(scrubber.value(value), {'$T/m': ['on <host>', '<host>', 'q.<domain>', 3]})

    def test_a_check_stopped_before_its_steps_still_reports_only_the_allowlist(self):
        (self.check.root / 'core-1.log').write_text('a log is never an output')
        self.assertFalse(self.check.report({'kind': 'error', 'error': 'RuntimeError', 'step': 'setup'}))
        out = self.check.out
        self.assertEqual(check.outputs_problems(out), [])
        report = json.loads((out / 'report.json').read_text())
        self.assertEqual((list(report), report['stopped'], report['passed']),
                         (check.REPORT_KEYS, {'kind': 'error', 'error': 'RuntimeError', 'step': 'setup'}, 0))
        self.assertNotIn(str(self.check.root), (out / 'report.json').read_text())

    def test_only_allowlisted_fields_of_what_the_check_read(self):
        root = str(self.check.root)
        self.check.core_exe = Path(root + '/m/releases/x/bin/yuzuno-workspace')
        self.check.notes['read-1'] = {
            'widget': 'W1', 'seconds': 1.6, 'coreRssKiB': [1, 2], 'outputMatches': True,
            'answer': {'ok': True, 'output': {'metrics': [{'label': 'name', 'value': CANARY}]}, 'trialId': 't-1', 'more': CANARY},
            'runners': [{'step': 'read-1', 'ppid': 4100, 'hwmKiB': 9, 'samples': 3, 'exe': root + '/m/r', 'recipe': {'cwd': 'root'}}]}
        self.check.sockets[11] = {'step': 'read-1', 'first': 1.0, 'kind': 'fetch', 'states': ['ESTABLISHED'],
                                  'remote': '185.199.110.133:443', 'up': 1.1, 'upStep': 'read-1', 'unlistedSince': 3.0}
        self.check.processes[4100] = {'exes': [str(self.check.core_exe)], 'ppid': 1}
        self.check.report({'kind': 'check-failed', 'check': 'read-1-recipe', 'step': 'read-1'})
        text = (self.check.out / 'report.json').read_text()
        report = json.loads(text)
        self.assertEqual(report['reads']['each']['1']['answer'], {'ok': True, 'error': None, 'trialId': True})
        self.assertTrue(report['reads']['each']['1']['outputMatches'])
        self.assertNotIn('recipe', report['reads']['each']['1']['runners'][0])
        self.assertEqual(list(report['connections'][0]), ['step', 'first', 'states', 'remote', 'up', 'upStep', 'beyondAllowed'])
        self.assertEqual(report['processes'], {'seen': 1, 'kinds': ['core']})
        self.assertEqual(report['hidden'], 0)
        for absent in (CANARY, 't-1', 'unlistedSince', root):
            self.assertNotIn(absent, text)

    def test_the_outputs_are_the_report_and_its_digest_only(self):
        self.check.report({'kind': 'error', 'error': 'X', 'step': 'setup'})
        out = self.check.out

        def put(report):
            (out / 'report.json').write_text(json.dumps(report))
            (out / 'SHA256SUMS').write_text(f'{check.digest(out / "report.json")}  report.json\n')
        self.assertEqual(sorted(p.name for p in out.iterdir()), ['SHA256SUMS', 'report.json'])
        (out / 'report.json').write_text(json.dumps(dict.fromkeys(check.REPORT_KEYS)) + ' ')
        self.assertEqual(check.outputs_problems(out), ['report.json differs from SHA256SUMS'])
        put(dict.fromkeys(check.REPORT_KEYS))
        self.assertEqual(check.outputs_problems(out), [])
        (out / 'core.log').write_text('x')
        self.assertIn('the outputs are not exactly', check.outputs_problems(out)[0])
        (out / 'core.log').unlink()
        put({'check': 1, 'environment': {}})
        self.assertIn('allowlisted fields', check.outputs_problems(out)[0])
        put(dict(dict.fromkeys(check.REPORT_KEYS), checks=[{'actual': f'/home/someone/{CANARY}'}]))
        self.assertEqual(check.outputs_problems(out), ['report.json has 1 values or keys not of a safe form'])
        (out / 'report.json').unlink()
        (out / 'report.json').symlink_to(out / 'SHA256SUMS')
        self.assertIn('report.json is not a regular file', check.outputs_problems(out))
        self.assertIn('the outputs are not exactly', check.outputs_problems(Path('/nonexistent-folder-of-this-test'))[0])


class Failures(unittest.TestCase):
    """Packaging, sampling and the end failing, with test text in their output,
    error text, command line and paths: the console and the report show which
    step failed and how, and none of that text."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.product = Path(self.tmp.name) / f'{CANARY}-product'
        self.product.mkdir()
        self.check = new_check(self.tmp.name, self.product)

    def outcome(self):
        console = io.StringIO()
        with contextlib.redirect_stdout(console), contextlib.redirect_stderr(console):
            ok = self.check.run()
        self.assertFalse(ok)
        self.assertEqual(check.outputs_problems(self.check.out), [])
        text = (self.check.out / 'report.json').read_text()
        for shown in (console.getvalue(), text):
            self.assertNotIn(CANARY, shown)
            self.assertNotIn(self.tmp.name, shown)
        return json.loads(text), console.getvalue()

    def build(self, path):
        if path.name != 'build.json':
            raise AssertionError(path.name)
        return {'platform': 'linux-x86_64', 'source': 'b' * 40, 'files': {}}

    def test_package_release_failing_with_output(self):
        failed = subprocess.CompletedProcess(['x'], 3, stdout=f'{CANARY} out {self.product}', stderr=f'{CANARY} err')
        with patch.object(check, 'read', self.build), patch.object(check, 'extract', lambda *a: None), \
                patch.object(check, 'verify_tree', lambda *a: None), patch.object(check.subprocess, 'run', lambda *a, **k: failed):
            report, console = self.outcome()
        self.assertEqual(report['stopped'], {'exit': 3, 'kind': 'package-failed', 'step': 'package'})
        self.assertIn('stopped: exit=3 kind=package-failed step=package', console)
        self.assertIn('ok [package] build-json', console)

    def test_an_error_s_text(self):
        def broken(path):
            raise RuntimeError(f'{CANARY} at {path}')
        with patch.object(check, 'read', broken):
            report, console = self.outcome()
        self.assertEqual(report['stopped'], {'kind': 'error', 'error': 'RuntimeError', 'step': 'package'})
        self.assertIn('stopped: kind=error error=RuntimeError step=package', console)

    def test_a_timeout_s_command_line(self):
        def packaged(self):
            self.step, self.release, self.bundle, self.manifest_sha = 'package', 'yn296-check-bbbbbbbbbbbb', self.root / 'b', '0' * 64

        def timeout(*args, **kwargs):
            raise subprocess.TimeoutExpired([f'/home/{CANARY}/helper', '--token', CANARY], 240, output=CANARY, stderr=CANARY)
        with patch.object(check.Check, 'package', packaged), patch.object(check.subprocess, 'run', timeout):
            report, console = self.outcome()
        self.assertEqual(report['stopped'], {'kind': 'error', 'error': 'TimeoutExpired', 'step': 'register'})

    def test_the_sampler_failing(self):
        def broken(self):
            raise ValueError(f'{CANARY} in /proc/1/{CANARY}')

        def waiting(self):
            self.step = 'package'
            self.until(lambda: False, 10, 'package-wait')
        with patch.object(check.Check, 'sample_locked', broken), patch.object(check.Check, 'package', waiting):
            report, console = self.outcome()
        self.assertEqual(report['stopped'], {'kind': 'watchdog', 'reason': 'sampler-failed', 'step': 'package'})
        self.assertEqual((report['tripped'][0]['reason'], report['tripped'][0]['error']), ('sampler-failed', 'ValueError'))
        self.assertRegex(console, r"watchdog \[(setup|package)\] sampler-failed")

    def test_the_end_failing(self):
        core = subprocess.Popen(['sleep', '30'])
        self.addCleanup(core.wait)
        self.addCleanup(core.kill)

        def started(self):
            self.step = 'package'
            self.core, self.workspace, self.managed = self.identify(core.pid), 'w-1', self.root / 'm'
            raise RuntimeError(CANARY)

        def stop(self, command, workspace):
            raise subprocess.TimeoutExpired([f'/home/{CANARY}/updates/start', command, '--workspace-id', CANARY], 180, output=CANARY)
        with patch.object(check.Check, 'package', started), patch.object(check.Check, 'entry', stop), \
                patch.object(check, 'STOP_SECONDS', 0.2):
            report, console = self.outcome()
        self.assertEqual(report['stopped'], {'kind': 'error', 'error': 'RuntimeError', 'step': 'package'})
        self.assertEqual(report['leftAfterStop'], {'stop': {'error': 'TimeoutExpired'}, 'core': 'killed'})
        self.assertEqual(core.wait(5), -9)

    @unittest.skipUnless(LINUX_X86_64, 'the check runs on Linux x86_64 only')
    def test_the_command_line(self):
        env = {'PATH': os.environ['PATH'], 'HOME': self.tmp.name, 'RUNNER_TEMP': self.tmp.name}
        out = Path(self.tmp.name) / 'cli-out'
        args = ['check', str(self.product), '--reviewed', 'a' * 40, '--lab', 'b' * 40, '--ci-run', '1', '--out', str(out)]
        done = subprocess.run([sys.executable, '-I', str(TOOLS / 'widget-linux-check.py'), *args],
                              env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        report = json.loads((out / 'report.json').read_text())
        self.assertEqual(report['stopped'], {'kind': 'error', 'error': 'FileNotFoundError', 'step': 'package'})
        self.assertEqual(check.outputs_problems(out), [])
        # An error before the check starts: by its class only, no traceback.
        broken = dict(env, RUNNER_TEMP=str(Path(self.tmp.name) / CANARY / 'missing'))
        refused = subprocess.run([sys.executable, '-I', str(TOOLS / 'widget-linux-check.py'), *args[:-1], str(out) + '-2'],
                                 env=broken, capture_output=True, text=True, timeout=60)
        self.assertEqual((refused.returncode, refused.stdout.strip(), refused.stderr), (2, 'error: FileNotFoundError', ''))
        for shown in (done.stdout + done.stderr, refused.stdout + refused.stderr, (out / 'report.json').read_text()):
            self.assertNotIn(CANARY, shown)
            self.assertNotIn(self.tmp.name, shown)


if __name__ == '__main__':
    unittest.main()
