"""YN-296's one Linux check of widget transforms (tools/widget-linux-check.py),
in the parts that need no Core: the one line it opens in its run's checkout,
how it reads /proc (sockets, limits, stat), the launch recipe it expects,
its watchdog's allowance of reads and runners, what it scrubs from its
outputs and what it uploads. Synthetic /proc text only: no build, Core,
runner or network."""
import hashlib
import importlib.util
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
CORE_LIMITS = {'Max address space': ['unlimited', 'unlimited'], 'Max cpu time': ['unlimited', 'unlimited'],
               'Max open files': ['65536', '65536'], 'Max file size': ['unlimited', 'unlimited'],
               'Max core file size': ['0', 'unlimited'], 'Max processes': ['63432', '63432']}


def good_recipe():
    return {'NoNewPrivs': '1', 'SigIgn': '0000000000000000', 'SigBlk': '0000000000000000', 'oomScoreAdj': '1000',
            'nice': 10, 'environ': [], 'cwd': '/', 'fds': {'0': 'pipe', '1': 'pipe', '2': '/dev/null'}, 'ttyNr': 0,
            'ownGroup': True, 'session': 4100, 'limits': check.limits_of(LIMITS), 'Seccomp': '2',
            'cgroup': {'path': '/system.slice/x.service', 'memoryMax': 'max'}}


class OneLine(unittest.TestCase):
    def test_only_the_closed_line_is_opened_once(self):
        text = f'// before\n{check.CLOSED}\n// after\n'
        self.assertEqual(check.open_in_this_run(text), f'// before\n{check.OPEN}\n// after\n')
        for bad in ['// nothing\n', text + check.CLOSED + '\n', check.open_in_this_run(text), text + check.OPEN + '\n']:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    check.open_in_this_run(bad)

    def test_the_repository_is_closed_and_the_line_opens_only_linux_x86_64(self):
        source = (ROOT / check.RUNNER_RS).read_text()
        self.assertEqual(source.count(check.CLOSED), 1)
        opened = check.open_in_this_run(source)
        self.assertEqual([line for line in opened.splitlines() if line not in source.splitlines()], [check.OPEN])
        self.assertIn('("linux", "x86_64")', check.OPEN)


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
    def kind(self, table, fields, by_core=True):
        return check.classify(table, fields, port=40000, nameservers={ipaddress.ip_address('127.0.0.53')}, by_core=by_core)[0]

    def test_what_core_may_hold(self):
        self.assertEqual(self.kind('tcp', tcp('127.0.0.1', 40000, '0.0.0.0', 0, '0A')), 'listen')
        self.assertEqual(self.kind('tcp', tcp('127.0.0.1', 40000, '127.0.0.1', 51000)), 'loopback')
        self.assertEqual(self.kind('tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 443)), 'fetch')
        self.assertEqual(self.kind('tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 443, '02')), 'fetch')
        self.assertEqual(self.kind('udp', udp('185.199.110.133', 0)), 'address sort')
        self.assertEqual(self.kind('udp', udp('127.0.0.53', 53)), 'dns')
        self.assertEqual(self.kind('tcp', tcp('127.0.0.1', 51000, '127.0.0.53', 53)), 'dns tcp')
        self.assertEqual(self.kind('udp', udp('0.0.0.0', 0)), 'unconnected udp')
        self.assertEqual(self.kind('unix', ['0', '2', '0', '0', '1', '03', '99', '/x/control.sock']), 'unix')
        self.assertEqual(self.kind('netlink', ['0', '0', '1', '0', '0', '0', '0', '0', '0', '5']), 'netlink')

    def test_anything_else_is_a_violation(self):
        for label, table, fields, by_core in [
                ('a read held by another process too', 'tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 443), False),
                ('another address on 443', 'tcp', tcp('10.1.0.4', 51000, '140.82.112.3', 443), True),
                ('the allowed address on another port', 'tcp', tcp('10.1.0.4', 51000, '185.199.110.133', 80), True),
                ('a listener beyond loopback', 'tcp', tcp('0.0.0.0', 40001, '0.0.0.0', 0, '0A'), True),
                ('another loopback port', 'tcp', tcp('127.0.0.1', 51000, '127.0.0.1', 8080), True),
                ('QUIC', 'udp', udp('185.199.110.133', 443), True),
                ('another resolver', 'udp', udp('8.8.8.8', 53), True),
                ('a raw socket', 'raw', ['0:'] * 10, True)]:
            with self.subTest(label):
                self.assertEqual(self.kind(table, fields, by_core), 'violation')


class Proc(unittest.TestCase):
    def test_limits_and_stat(self):
        self.assertEqual(check.limits_of(LIMITS)['Max address space'], ['536870912', '536870912'])
        self.assertEqual(check.limits_of(LIMITS)['Max cpu time'], ['3', '4'])
        text = '4321 (yuzuno (widget) r) S 4100 4321 4100 0 -1 4194560 1 0 0 0 0 0 0 0 30 10 1 0 777 0 0'
        self.assertEqual(check.stat_of(text), {'state': 'S', 'ppid': 4100, 'pgrp': 4321, 'session': 4100, 'ttyNr': 0,
                                               'nice': 10, 'threads': 1, 'starttime': 777})

    def test_resolv_conf_gives_only_nameservers_and_the_domains_to_scrub(self):
        text = 'nameserver 127.0.0.53\noptions edns0 trust-ad\nsearch abc.internal.example.test\n'
        self.assertEqual(check.nameservers_of(text), {ipaddress.ip_address('127.0.0.53')})
        self.assertEqual(check.search_domains_of(text), ['abc.internal.example.test'])

    def test_cgroup_path(self):
        self.assertEqual(check.cgroup_of('0::/nowhere/at/all.service\n')['path'], '/nowhere/at/all.service')
        self.assertEqual(check.cgroup_of('0::/nowhere/at/all.service\n')['memoryMax'], None)


class Recipe(unittest.TestCase):
    def test_targets_under_core_s_own_hard_limits(self):
        self.assertEqual(check.expected_limits(2000, 64, CORE_LIMITS), {
            'Max address space': ['536870912', '536870912'], 'Max cpu time': ['3', '4'], 'Max open files': ['8', '8'],
            'Max file size': ['0', '0'], 'Max core file size': ['0', '0'], 'Max processes': ['0', '0']})
        self.assertEqual(check.expected_limits(500, 256, CORE_LIMITS)['Max address space'], [str(2 << 30)] * 2)

    def test_a_lower_hard_limit_of_core_s_is_the_runner_s(self):
        lower = dict(CORE_LIMITS, **{'Max cpu time': ['2', '2'], 'Max address space': [str(3 << 30), str(3 << 30)],
                                     'Max open files': ['4', '4']})
        found = check.expected_limits(2000, 512, lower)
        self.assertEqual((found['Max cpu time'], found['Max address space'], found['Max open files']),
                         (['2', '2'], [str(3 << 30)] * 2, ['4', '4']))

    def test_only_what_the_recipe_sets_counts(self):
        limits = check.expected_limits(2000, 64, CORE_LIMITS)
        stat = {'session': 4100}
        self.assertEqual(check.recipe_problems(good_recipe(), limits, stat), [])
        # Recorded, never counted: Seccomp and the cgroup.
        self.assertEqual(check.recipe_problems(dict(good_recipe(), Seccomp='0', cgroup={}), limits, stat), [])
        for key, value in [('NoNewPrivs', '0'), ('SigIgn', '0000000000001000'), ('SigBlk', '0000000000010000'),
                           ('oomScoreAdj', '0'), ('nice', 0), ('environ', ['HOME']), ('cwd', '/home'),
                           ('fds', {'0': 'pipe', '1': 'pipe', '2': '/dev/null', '3': 'socket'}), ('ttyNr', 34816),
                           ('ownGroup', False), ('session', 1)]:
            with self.subTest(key):
                self.assertEqual(len(check.recipe_problems(dict(good_recipe(), **{key: value}), limits, stat)), 1)
        wider = good_recipe()
        wider['limits'] = dict(wider['limits'], **{'Max open files': ['1024', '1024']})
        self.assertEqual(check.recipe_problems(wider, limits, stat), ["Max open files is ['1024', '1024'], not ['8', '8']"])


class Watchdog(unittest.TestCase):
    """The allowance: a read only once its step allows it, at most READS,
    and a runner only with its read."""

    def setUp(self):
        quiet = patch.object(check, 'print', create=True)
        quiet.start()
        self.addCleanup(quiet.stop)
        self.tmp = tempfile.TemporaryDirectory()
        with patch.dict(os.environ, {'RUNNER_TEMP': self.tmp.name}):
            self.check = check.Check(Path(self.tmp.name), 'a' * 40, 'b' * 40, '1', Path(self.tmp.name) / 'out')
        self.check.core = {'pid': 4100, 'starttime': 1, 'exe': '/x/bin/yuzuno-workspace', 'session': 4100}
        self.check.processes[4100] = {'exes': ['/x/bin/yuzuno-workspace']}
        self.check.kill_identified = lambda *args, **kwargs: 'not killed in a test'
        self.table = {}
        self.check.net_tables = lambda pid: self.table

    def tearDown(self):
        self.tmp.cleanup()

    def see(self, inode, fields, now=1.0):
        self.table[inode] = ('tcp', fields)
        self.check.track_sockets({inode: {4100}}, self.check.started + now)
        self.check.watchdog(self.check.started + now)

    def test_no_read_before_its_step(self):
        self.see(11, tcp('10.1.0.4', 51000, '185.199.110.133', 443, '02'))
        self.assertIn('beyond the reads allowed', self.check.tripped[0]['reason'])

    def test_two_reads_each_in_its_step_and_no_third(self):
        self.check.allowed = {'reads': 1, 'runners': 1}
        self.see(11, tcp('10.1.0.4', 51000, '185.199.110.133', 443))
        self.assertEqual(self.check.tripped, [])
        self.check.allowed = {'reads': 2, 'runners': 2}
        self.see(12, tcp('10.1.0.4', 51001, '185.199.110.133', 443))
        self.assertEqual((self.check.tripped, self.check.established()), ([], 2))
        self.see(13, tcp('10.1.0.4', 51002, '185.199.110.133', 443, '02'))
        self.assertIn('beyond the reads allowed', self.check.tripped[0]['reason'])

    def test_a_second_connection_in_one_read(self):
        self.check.allowed = {'reads': 1, 'runners': 1}
        self.see(11, tcp('10.1.0.4', 51000, '185.199.110.133', 443))
        self.see(12, tcp('10.1.0.4', 51001, '185.199.111.133', 443, '02'))
        self.assertIn('beyond the reads allowed', self.check.tripped[0]['reason'])

    def test_a_connection_outside_the_allowed_set(self):
        self.check.allowed = {'reads': 1, 'runners': 1}
        self.see(11, tcp('10.1.0.4', 51000, '140.82.112.3', 443))
        self.assertEqual(self.check.tripped[0]['reason'], 'a TCP connection outside the allowed set')

    def test_a_socket_in_no_table_for_over_a_second(self):
        self.check.track_sockets({21: {4100}}, self.check.started + 1.0)
        self.assertEqual(self.check.tripped, [])
        self.check.track_sockets({21: {4100}}, self.check.started + 2.5)
        self.assertIn('none of its namespace', self.check.tripped[0]['reason'])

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
            self.assertIn('more runners than the steps allow', self.check.tripped[0]['reason'])
            self.check.tripped.clear()
            self.check.look(4201, self.check.started + 1)
            self.assertIn('runs something other than the runner', self.check.tripped[0]['reason'])


class Checkouts(unittest.TestCase):
    """The reviewed checkout stays closed; the isolated copy's commit differs from it by the one line only."""

    def setUp(self):
        self.closed = (ROOT / check.RUNNER_RS).read_text()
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


class Host(unittest.TestCase):
    def test_what_the_report_names_of_the_runner(self):
        self.assertEqual(check.os_release_of('NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="x"\n'),
                         {'ID': 'ubuntu', 'VERSION_ID': '24.04'})
        self.assertEqual(check.mem_total_kib('MemTotal:       16365432 kB\nMemFree: 1 kB\n'), 16365432)
        self.assertIsNone(check.mem_total_kib(''))
        self.assertEqual(sorted(check.host_facts()), ['cgroup2', 'cpus', 'image', 'kernel', 'machine', 'memTotalKiB', 'os'])


class Outputs(unittest.TestCase):
    def setUp(self):
        quiet = patch.object(check, 'print', create=True)
        quiet.start()
        self.addCleanup(quiet.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        with patch.dict(os.environ, {'RUNNER_TEMP': self.tmp.name}):
            self.check = check.Check(Path(self.tmp.name), 'a' * 40, 'b' * 40, '1', Path(self.tmp.name) / 'out')

    def test_the_scrubber_names_no_folder_host_or_domain(self):
        scrubber = check.Scrubber(Path('/runner/_temp/wc-abc'), 'runnervm-x1y2.example.test', ['abc.internal.example.test'])
        value = {'/runner/_temp/wc-abc/m': ['on runnervm-x1y2', 'runnervm-x1y2.example.test', 'q.abc.internal.example.test', 3]}
        self.assertEqual(scrubber.value(value), {'$T/m': ['on <host>', '<host>', 'q.<domain>', 3]})

    def test_a_check_stopped_before_its_steps_still_reports_only_the_allowlist(self):
        (self.check.root / 'core-1.log').write_text('a log is never an output')
        self.assertFalse(self.check.report('Stopped: refused before any step'))
        out = self.check.out
        self.assertEqual(check.outputs_problems(out), [])
        report = json.loads((out / 'report.json').read_text())
        self.assertEqual((list(report), report['stopped'], report['passed']), (check.REPORT_KEYS, 'Stopped: refused before any step', 0))
        self.assertNotIn(str(self.check.root), (out / 'report.json').read_text())

    def test_only_allowlisted_fields_of_what_the_check_read(self):
        root = str(self.check.root)
        self.check.notes['read 1'] = {
            'widget': 'W1', 'seconds': 1.6, 'coreRssKiB': [1, 2],
            'answer': {'ok': True, 'output': {'metrics': []}, 'trialId': 't-1', 'more': 'not allowlisted'},
            'runners': [{'step': 'read 1', 'ppid': 4100, 'hwmKiB': 9, 'samples': 3, 'exe': root + '/m/r', 'recipe': {'cwd': '/'}}]}
        self.check.sockets[11] = {'step': 'read 1', 'first': 1.0, 'kind': 'fetch', 'states': ['ESTABLISHED'],
                                  'remote': '185.199.110.133:443', 'up': 1.1, 'upStep': 'read 1', 'unlistedSince': 3.0}
        self.check.processes[4100] = {'exes': [root + '/m/releases/x/bin/yuzuno-workspace'], 'ppid': 1}
        self.check.report('Stopped: after read 1')
        text = (self.check.out / 'report.json').read_text()
        report = json.loads(text)
        self.assertEqual(report['reads']['each']['1']['answer'], {'ok': True, 'error': None, 'output': {'metrics': []}, 'trialId': True})
        self.assertNotIn('recipe', report['reads']['each']['1']['runners'][0])
        self.assertEqual(list(report['connections'][0]), ['step', 'first', 'states', 'remote', 'up', 'upStep', 'beyondAllowed'])
        self.assertEqual(report['processes'], {'seen': 1, 'executables': ['$T/m/releases/x/bin/yuzuno-workspace']})
        for absent in ('not allowlisted', 't-1', 'unlistedSince', root):
            self.assertNotIn(absent, text)

    def test_the_outputs_are_the_report_and_its_digest_only(self):
        self.check.report('Stopped: x')
        out = self.check.out
        self.assertEqual(sorted(p.name for p in out.iterdir()), ['SHA256SUMS', 'report.json'])
        (out / 'report.json').write_text(json.dumps(dict.fromkeys(check.REPORT_KEYS)) + ' ')
        self.assertEqual(check.outputs_problems(out), ['report.json differs from SHA256SUMS'])
        (out / 'SHA256SUMS').write_text(f'{check.digest(out / "report.json")}  report.json\n')
        self.assertEqual(check.outputs_problems(out), [])
        (out / 'core.log').write_text('x')
        self.assertIn('the outputs are', check.outputs_problems(out)[0])
        (out / 'core.log').unlink()
        (out / 'report.json').write_text(json.dumps({'check': 1, 'environment': {}}))
        (out / 'SHA256SUMS').write_text(f'{check.digest(out / "report.json")}  report.json\n')
        self.assertIn('not the allowlist', check.outputs_problems(out)[0])
        (out / 'report.json').unlink()
        (out / 'report.json').symlink_to(out / 'SHA256SUMS')
        self.assertIn('report.json is not a regular file', check.outputs_problems(out))
        self.assertIn('the outputs are', check.outputs_problems(Path('/nonexistent-folder-of-this-test'))[0])


if __name__ == '__main__':
    unittest.main()
