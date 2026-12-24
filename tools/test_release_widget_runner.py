"""The Home widget transform runner in release packaging (YN-296 2-3): a new
package carries bin/yuzuno-widget-run, executable and with the digest its
build recorded, or is not made; a package without it stays what releases
before it were. Fixture files and stand-in runners only: no build, keys or
network, and no real runner or Core is started."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))
from release_common import inventory


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, TOOLS / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


packager = load('package_release', 'package-release.py')
builder = load('build_core_artifact', 'build-core-artifact.py')

RUNNER = 'bin/yuzuno-widget-run'
# What Core requires of any release (core/src/updates/package.rs, Bundle::verify).
CORE_REQUIRES = ['bin/yuzuno-workspace', 'bin/yuzuno-update-helper', 'web/index.html', 'runtimes/claude/bridge.mjs',
                 'runtimes/claude/package.json', 'runtimes/claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json']


class Fixture:
    """Inputs as tools/build-core-artifact.py lays them out, with fixture bytes."""

    def __init__(self, root):
        self.root = root
        bin_dir = root / 'inputs/bin'
        bin_dir.mkdir(parents=True)
        validator = root / 'inputs/result-validator'
        validator.mkdir()
        (validator / 'contract.json').write_text(json.dumps({'name': 'fixture'}) + '\n')
        body = b'// fixture validator\n'
        header = (f"// yuzuno-result-validator contract={packager.digest(validator / 'contract.json')} "
                  f"body={hashlib.sha256(body).hexdigest()}")
        (validator / 'validator.mjs').write_bytes(b'// Generated fixture\n' + header.encode() + b'\n' + body)
        (validator / 'THIRD_PARTY_NOTICES.txt').write_text('fixture validator notices')
        # A release Core carries its validator's SHA-256 (YN-22).
        (bin_dir / 'yuzuno-workspace').write_text(f"fixture Core {packager.digest(validator / 'validator.mjs')}")
        (bin_dir / 'yuzuno-update-helper').write_text('fixture helper')
        (bin_dir / 'yuzuno-widget-run').write_text('fixture runner, never started')
        for name in ('yuzuno-workspace', 'yuzuno-update-helper', 'yuzuno-widget-run'):
            (bin_dir / name).chmod(0o755)
        licenses = root / 'inputs/licenses'
        licenses.mkdir()
        for name in ['LICENSE', 'THIRD_PARTY_NOTICES-core.txt', 'rust-std-COPYRIGHT-library.html',
                     'THIRD_PARTY_NOTICES-claude-runtime.txt']:
            (licenses / name).write_text(f'fixture {name}')
        web = root / 'inputs/web'
        (web / 'licenses').mkdir(parents=True)
        (web / 'index.html').write_text('<html><head></head><body>Ready</body></html>')
        (web / 'licenses/THIRD_PARTY_NOTICES.txt').write_text('fixture web notices')
        claude = root / 'inputs/claude'
        (claude / 'node_modules/@anthropic-ai/claude-agent-sdk').mkdir(parents=True)
        (claude / 'node_modules/@anthropic-ai/claude-agent-sdk/package.json').write_text('{"version":"fixture"}')
        (claude / 'package.json').write_text('{}')
        (claude / 'bridge.mjs').write_text('// fixture')
        windows = root / 'inputs/windows-jobs'
        windows.mkdir()
        (windows / 'yuzuno-jobs-helper.exe').write_bytes(b'MZ fixture Windows helper')
        (windows / 'yuzuno-jobs-helper.exe').chmod(0o755)
        (windows / 'windows-helper.json').write_text(json.dumps({
            'format': 1, 'file': 'yuzuno-jobs-helper.exe', 'protocol': 1,
            'sha256': packager.digest(windows / 'yuzuno-jobs-helper.exe'),
            'bytes': (windows / 'yuzuno-jobs-helper.exe').stat().st_size}))
        (root / 'notes.txt').write_text('Fixture release, never published')
        self.build_json = root / 'build.json'
        self.record()

    def record(self, **changes):
        """build.json as the CI build writes it: platform and every input's inventory."""
        files = inventory(self.root / 'inputs')
        files.update(changes)
        self.build_json.write_text(json.dumps({'platform': 'linux-x86_64', 'files': files}))

    def args(self, out='bundle', **extra):
        inputs = self.root / 'inputs'
        return types.SimpleNamespace(**{
            'core': inputs / 'bin/yuzuno-workspace', 'helper': inputs / 'bin/yuzuno-update-helper',
            'runner': inputs / RUNNER, 'licenses': inputs / 'licenses', 'web': inputs / 'web',
            'claude': inputs / 'claude', 'result_validator': inputs / 'result-validator',
            'windows_helper': inputs / 'windows-jobs', 'build_json': self.build_json, 'out': self.root / out,
            'notes_file': self.root / 'notes.txt', 'release_id': 'fixture-A', 'version': 'fixture.1',
            'git_sha': 'a' * 40, **extra})


def assemble(args):
    with contextlib.redirect_stdout(io.StringIO()) as printed:
        packager.assemble(args)
    return json.loads(printed.getvalue())


class PackagedRunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fixture = Fixture(Path(self.tmp.name))

    def tearDown(self):
        for folder, _, _ in os.walk(self.tmp.name):
            os.chmod(folder, 0o700)
        self.tmp.cleanup()

    def refused(self, message, **extra):
        args = self.fixture.args(**extra)
        with self.assertRaisesRegex(ValueError, message):
            assemble(args)
        self.assertFalse(args.out.exists())
        self.assertEqual(list(self.fixture.root.glob('.release-*')), [])

    def test_a_new_package_lists_the_runner_with_its_digest_and_executable(self):
        receipt = assemble(self.fixture.args())
        bundle = self.fixture.root / 'bundle'
        manifest = json.loads((bundle / 'manifest.json').read_text())
        self.assertEqual(receipt['manifestSha256'], packager.digest(bundle / 'manifest.json'))
        source = self.fixture.root / 'inputs' / RUNNER
        self.assertEqual(manifest['files'][RUNNER], {'sha256': packager.digest(source), 'bytes': source.stat().st_size,
                                                     'executable': True})
        self.assertEqual(packager.digest(bundle / RUNNER), manifest['files'][RUNNER]['sha256'])
        self.assertEqual((bundle / RUNNER).stat().st_mode & 0o777, 0o555)
        self.assertEqual(json.loads(self.fixture.build_json.read_text())['files'][RUNNER], manifest['files'][RUNNER])

    def test_a_package_without_the_runner_is_refused(self):
        (self.fixture.root / 'inputs' / RUNNER).unlink()
        self.refused('missing or not a regular file')
        self.refused('A release carries bin/yuzuno-widget-run', runner=None)

    def test_a_runner_that_is_not_executable_is_refused(self):
        (self.fixture.root / 'inputs' / RUNNER).chmod(0o644)
        self.refused('not executable')

    def test_a_runner_that_is_a_link_or_a_folder_is_refused(self):
        source = self.fixture.root / 'inputs' / RUNNER
        target = self.fixture.root / 'elsewhere'
        source.rename(target)
        source.symlink_to(target)
        self.refused('missing or not a regular file')
        source.unlink()
        source.mkdir()
        self.refused('missing or not a regular file')

    def test_a_runner_other_than_the_builds_is_refused(self):
        source = self.fixture.root / 'inputs' / RUNNER
        source.write_text('fixture runner, rebuilt by hand')
        self.refused('not the one .*build.json records')
        # A build.json of inputs from before the runner records none.
        self.fixture.record()
        files = json.loads(self.fixture.build_json.read_text())['files']
        del files[RUNNER]
        self.fixture.build_json.write_text(json.dumps({'platform': 'linux-x86_64', 'files': files}))
        self.refused('not the one .*build.json records')
        # Nor one the build recorded as not executable.
        self.fixture.record(**{RUNNER: {**inventory(self.fixture.root / 'inputs')[RUNNER], 'executable': False}})
        self.refused('not the one .*build.json records')

    def test_a_lab_bundle_without_the_runner_is_what_older_releases_were(self):
        """Core does not require the runner (Bundle::verify), so a package
        without one, such as every release before YN-296 2-3, stays a valid
        previous or rollback release; only a caller of assemble() may make one."""
        (self.fixture.root / 'inputs' / RUNNER).unlink()
        assemble(self.fixture.args(without_runner=True))
        manifest = json.loads((self.fixture.root / 'bundle/manifest.json').read_text())
        self.assertNotIn(RUNNER, manifest['files'])
        self.assertFalse((self.fixture.root / 'bundle' / RUNNER).exists())
        for required in CORE_REQUIRES:
            self.assertIn(required, manifest['files'])
        files = inventory(self.fixture.root / 'bundle')
        files.pop('manifest.json')
        self.assertEqual(files, manifest['files'])

    def test_the_command_line_requires_the_runner_and_cannot_leave_it_out(self):
        script = TOOLS / 'package-release.py'
        shown = subprocess.run([sys.executable, script, '--help'], capture_output=True, text=True, check=True).stdout
        self.assertIn('--runner', shown)
        self.assertNotIn('without', shown)
        inputs = self.fixture.root / 'inputs'
        argv = [sys.executable, script, '--core', inputs / 'bin/yuzuno-workspace',
                '--helper', inputs / 'bin/yuzuno-update-helper', '--licenses', inputs / 'licenses',
                '--web', inputs / 'web', '--claude', inputs / 'claude', '--result-validator', inputs / 'result-validator',
                '--windows-helper', inputs / 'windows-jobs', '--build-json', self.fixture.build_json,
                '--out', self.fixture.root / 'cli', '--notes-file', self.fixture.root / 'notes.txt',
                '--release-id', 'fixture-B', '--version', 'fixture.2', '--git-sha', 'b' * 40]
        done = subprocess.run(list(map(str, argv)), capture_output=True, text=True)
        self.assertEqual(done.returncode, 2)
        self.assertIn('--runner', done.stderr)
        self.assertFalse((self.fixture.root / 'cli').exists())
        done = subprocess.run(list(map(str, argv + ['--runner', inputs / RUNNER])), capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn(RUNNER, json.loads((self.fixture.root / 'cli/manifest.json').read_text())['files'])


class BuiltRunnerTests(unittest.TestCase):
    """tools/build-core-artifact.py's check of the runner it built, with
    stand-ins that answer as told: the real runner is checked by a build."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def stand_in(self, body):
        path = self.root / 'yuzuno-widget-run'
        path.write_text(f'#!{sys.executable}\nimport json, sys\nrequest = json.load(sys.stdin)\n{body}\n')
        path.chmod(0o755)
        return path

    def test_the_build_makes_and_ships_the_runner(self):
        self.assertIn('yuzuno-widget-run', builder.BINARIES)
        self.assertEqual(builder.RUNNER, Path(RUNNER).name)
        self.assertEqual(builder.RUNNER_MAX_BYTES, 3_000_000)

    def test_the_runner_is_built_alone_with_its_assertions_kept(self):
        cargo = ['cargo', 'zigbuild', '--release', '-p', 'yuzuno-workspace']
        for inherited, runner_flags in [({'CFLAGS': ' -ffile-prefix-map=/a=/b ', 'PATH': '/usr/bin'},
                                         '-ffile-prefix-map=/a=/b -UNDEBUG'),
                                        ({'PATH': '/usr/bin'}, '-UNDEBUG')]:
            with self.subTest(inherited):
                env = dict(inherited)
                (core, core_env, core_names), (runner, runner_env, runner_names) = builder.release_builds(cargo, env)
                self.assertEqual(env, inherited)
                # Core and its helper first, with the build's own flags: no -UNDEBUG, no runner.
                self.assertEqual(core, [*cargo, '--bin', 'yuzuno-workspace', '--bin', 'yuzuno-update-helper'])
                self.assertEqual(core_env, inherited)
                self.assertNotIn('UNDEBUG', core_env.get('CFLAGS', ''))
                self.assertEqual(core_names, ('yuzuno-workspace', 'yuzuno-update-helper'))
                # Then the runner alone, its C flags the only change.
                self.assertEqual(runner, [*cargo, '--bin', 'yuzuno-widget-run'])
                self.assertEqual(runner_names, ('yuzuno-widget-run',))
                self.assertEqual(runner_env['CFLAGS'], runner_flags)
                self.assertEqual({k: v for k, v in runner_env.items() if k != 'CFLAGS'},
                                 {k: v for k, v in inherited.items() if k != 'CFLAGS'})
                self.assertEqual([*core_names, *runner_names], list(builder.BINARIES))

    def test_a_linux_runner_without_its_assertions_fails_the_build(self):
        kept = ('0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.2.5) __assert_fail\n'
                '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.35) hypot\n')
        with patch.object(builder, 'command', return_value=kept) as command:
            self.assertEqual(builder.check_runner_assertions(self.root / 'yuzuno-widget-run'), '__assert_fail')
        self.assertEqual(command.call_args.args[0][:2], ['objdump', '-T'])
        for symbols in ('0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.35) hypot\n',
                        '0000000000001000 g    DF .text\t0000000000000010  Base        __assert_fail_wrapper\n'):
            with self.subTest(symbols), patch.object(builder, 'command', return_value=symbols), \
                    self.assertRaisesRegex(ValueError, 'built without its assertions'):
                builder.check_runner_assertions(self.root / 'yuzuno-widget-run')

    def test_a_runner_that_speaks_its_protocol_passes(self):
        expected = builder.RUNNER_SMOKE[0][1]
        runner = self.stand_in(
            'if request["v"] != 1:\n'
            '    print(json.dumps({"v": 1, "ok": False, "error": "bad_request", "detail": "protocol"}))\n'
            'else:\n'
            f'    print(json.dumps({expected!r}))')
        self.assertEqual(builder.check_runner(runner), {'bytes': runner.stat().st_size, 'budget': 3_000_000, 'smoke': 2})

    def test_a_runner_that_answers_otherwise_fails_the_build(self):
        for name, body in [
                ('wrong output', 'print(json.dumps({"v": 1, "ok": True, "output": "{}"}))'),
                ('accepts another protocol', f'print(json.dumps({builder.RUNNER_SMOKE[0][1]!r}))'),
                ('no answer', 'pass'),
                ('not JSON', 'print("ready")'),
                ('exits 1', f'print(json.dumps({builder.RUNNER_SMOKE[0][1]!r})); sys.exit(1)')]:
            with self.subTest(name):
                with self.assertRaisesRegex(ValueError, 'yuzuno-widget-run answered'):
                    builder.check_runner(self.stand_in(body))

    def test_a_runner_over_its_budget_fails_the_build_before_it_runs(self):
        runner = self.stand_in('open(sys.argv[0] + ".ran", "w").close()')
        with runner.open('a') as handle:
            handle.write('#' * (builder.RUNNER_MAX_BYTES - runner.stat().st_size + 1))
        with self.assertRaisesRegex(ValueError, 'over its budget of 3000000'):
            builder.check_runner(runner)
        self.assertFalse(Path(str(runner) + '.ran').exists())


class PublicCPathsTests(unittest.TestCase):
    """QuickJS-NG's assertions keep __FILE__, the path cc compiled it from:
    the release build maps it as rustc's paths are, or check_public_paths
    refuses the runner."""

    def test_the_c_flags_map_the_build_paths_most_specific_last(self):
        env = builder.public_build_environment({
            'HOME': '/private/example home', 'CARGO_HOME': '/private/cache', 'CFLAGS': ' -O1 ',
        }, Path('/private/example home/project'), Path('/private/build'))
        self.assertEqual(shlex.split(env['CFLAGS']), [
            '-O1', '-ffile-prefix-map=/private/example home=/home/builder', '-ffile-prefix-map=/private/cache=/opt/cargo',
            '-ffile-prefix-map=/private/example home/project=/workspace/yuzuno',
            '-ffile-prefix-map=/private/build=/build/target'])
        self.assertEqual(env['CC_SHELL_ESCAPED_FLAGS'], '1')

    @unittest.skipUnless(shutil.which('cc'), 'requires a local C compiler')
    def test_an_assertion_in_c_keeps_no_build_machine_path(self):
        with tempfile.TemporaryDirectory(prefix='private-c-path-') as tmp:
            home = Path(tmp) / 'builder home'
            root, target = home / 'checkout', home / 'checkout/target'
            out = target / 'release/build/rquickjs-sys-0/out'
            out.mkdir(parents=True)
            source = out / 'quickjs.c'
            source.write_text('#include <assert.h>\n#include <stdio.h>\n'
                              'int main(int argc, char **argv) { assert(argc > 0); puts(__FILE__); return 0; }\n')
            env = builder.public_build_environment(dict(os.environ, HOME=str(home), CARGO_HOME=str(home / 'cargo')),
                                                   root, target)
            for mapped in (False, True):
                binary = home / ('mapped' if mapped else 'plain')
                flags = shlex.split(env['CFLAGS']) if mapped else []
                subprocess.run(['cc', '-O2', *flags, str(source), '-o', str(binary)], check=True, capture_output=True,
                               timeout=60)
                shown = subprocess.run([str(binary)], capture_output=True, text=True, check=True, timeout=60).stdout
                if mapped:
                    self.assertEqual(shown.strip(), '/build/target/release/build/rquickjs-sys-0/out/quickjs.c')
                    builder.check_public_paths(binary, [home])
                else:
                    with self.assertRaisesRegex(ValueError, 'Build-machine path remains'):
                        builder.check_public_paths(binary, [home])


if __name__ == '__main__':
    unittest.main()
