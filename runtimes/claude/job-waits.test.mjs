import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobWaitDecision, jobWaitsList, waitedJobs } from './job-waits.mjs';

// Synthetic IDs and folders only (YN-285 acceptance examples).
const JOB = '14a8f641-0b1c-4d2e-8f30-415263748596';
const STAGE = '696812c1-1111-4222-8333-944455556666';
const RUN = 'b4c91801-aaaa-4bbb-8ccc-dddddddddddd';
const OTHER = '3f00aa11-2222-4333-8444-555566667777';
const TOP = '9e9e9e9e-1212-4343-8565-878798980000';

function lab() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'yn285-')));
  const work = join(root, 'work');
  const other = join(root, 'other');
  for (const dir of [join(work, 'checks'), join(work, 'logs'), join(other, 'checks')]) mkdirSync(dir, { recursive: true });
  symlinkSync(work, join(root, 'link'));
  const list = jobWaitsList({ version: 1, jobs: [
    { id: JOB, name: 'train', status: 'running', cwd: work, files: [join(work, 'checks/out.json'), join(work, 'logs/train.log')] },
    { id: STAGE, runId: RUN, stage: 'g0', name: 'test_r52', status: 'queued', cwd: work, files: [join(work, 'checks/test_r52.json')] },
    { id: OTHER, name: 'elsewhere', status: 'running', cwd: other, files: [join(other, 'checks/out.json')] },
    { id: TOP, name: 'top', status: 'running', cwd: work, files: [join(work, 'top.json')] },
  ] });
  return { root, work, other, list, done: () => rmSync(root, { recursive: true, force: true }) };
}
const ids = jobs => jobs.map(job => job.id.slice(0, 8)).sort();
const decide = (list, command, cwd, tool = 'Bash', extra = {}) => jobWaitDecision(list,
  { hook_event_name: 'PreToolUse', tool_name: tool, cwd, tool_input: { command, description: 'anything', ...extra } }, cwd, '/home/someone');

test('a wait for an own unfinished Job, its run, file or log is refused before it starts, naming it', () => {
  const { work, list, done } = lab();
  try {
    const refused = [
      // G0's shape: wait for the result file, then summarize it.
      ['until [ -f checks/test_r52.json ]; do sleep 30; done; cat checks/test_r52.json', [STAGE]],
      ['while [ ! -s checks/out.json ]; do sleep 10; done && python3 summarize.py checks/out.json', [JOB]],
      ['tail -f logs/train.log', [JOB]],
      ['tail -n 50 -F logs/train.log', [JOB]],
      ['tail -fn100 logs/train.log | grep --line-buffered -E "loss|Error"', [JOB]],
      ['sleep 600 && cat checks/out.json', [JOB]],
      [`cd ${work} && until test -e checks/out.json; do sleep 5; done`, [JOB]],
      [`until curl -s 127.0.0.1:4379/api/jobs/${JOB.slice(0, 8)} | grep -q succeeded; do sleep 15; done`, [JOB]],
      [`while true; do grep -q succeeded <(yuzuno run ${RUN}) && break; sleep 20; done`, [STAGE]],
      [`tail -f /data/root/jobs/${JOB}/log-0.bin`, [JOB]],
      ["bash -c 'until [ -f checks/out.json ]; do sleep 30; done'", [JOB]],
      ['timeout 3600 sh -c "while ! test -f checks/out.json; do sleep 20; done"', [JOB]],
      ['OUT=checks/out.json; until [ -f "$OUT" ]; do sleep 5; done', [JOB]],
      ['export OUT=$PWD/checks/out.json\nwhile [ ! -f "${OUT}" ]\ndo\n  sleep 5\ndone', [JOB]],
      ['for i in $(seq 60); do [ -f checks/out.json ] && break; sleep 10; done', [JOB]],
      ['inotifywait -e close_write checks/', [JOB, STAGE]],
      [`until [ -f ${work}/checks/out.json ]; do sleep 1; done`, [JOB]],
      ['until [ -f ./checks/../checks/out.json ]; do sleep 1; done', [JOB]],
      ['watch -n 10 ls -l checks/out.json', [JOB]],
    ];
    for (const [command, expected] of refused) {
      assert.deepEqual(ids(waitedJobs(list, command, work, '/home/someone')), ids(expected.map(id => ({ id }))), command);
    }
    const decided = decide(list, refused[0][0], work, 'Bash', { run_in_background: true });
    assert.equal(decided.hookSpecificOutput.permissionDecision, 'deny');
    const reason = decided.hookSpecificOutput.permissionDecisionReason;
    for (const part of ['Job 696812c1 "test_r52" (queued, stage g0 of run b4c91801)', 'nothing was started', 'Core mails you',
      'never enters a running turn', 'end your turn now', 'job_run_get(runId=b4c91801)', 'afterRuns']) {
      assert.ok(reason.includes(part), `${part} in ${reason}`);
    }
    assert.ok(Buffer.byteLength(reason) < 2000, 'within the deny budget');
    const monitor = decide(list, 'tail -f logs/train.log | grep --line-buffered done', work, 'Monitor', { timeout_ms: 300000 });
    assert.match(monitor.hookSpecificOutput.permissionDecisionReason, /refused this Monitor call.*Job 14a8f641 "train" \(running\).*job_get\(jobId=14a8f641\)/s);
  } finally { done(); }
});

test('other waits, one-time reads and other folders, machines or Agents run as before', () => {
  const { root, work, other, list, done } = lab();
  try {
    const allowed = [
      'cat checks/out.json',
      'jq .loss checks/out.json && ls -l logs/',
      'tail -n 100 logs/train.log',
      'npm run dev',
      'sleep 5 && curl -sf localhost:8080/health',
      'until curl -sf localhost:8080/health; do sleep 1; done',
      'while read line; do echo "$line"; done < checks/out.json',
      './build.sh & pid=$!; wait $pid; cat checks/out.json',
      'while kill -0 $pid 2>/dev/null; do sleep 1; done; cat checks/out.json',
      'cargo test --locked --lib jobs:: && sleep 1',
      `git log ${JOB.slice(0, 8)}`,
      'until [ -f checks/unrelated.json ]; do sleep 5; done',
      // The whole working folder is no wait for one Job's file.
      'inotifywait -m -r .',
      // Another Agent's Job is never on this list; nor is a glob or an unknown variable.
      'until ls checks/*.json; do sleep 5; done',
      'until [ -f "$RESULT" ]; do sleep 5; done',
      // A Python wait is not read (a known gap, not a refusal).
      "python3 -c 'import os,time\nwhile not os.path.exists(\"checks/out.json\"): time.sleep(5)'",
    ];
    for (const command of allowed) {
      assert.deepEqual(waitedJobs(list, command, work, '/home/someone'), [], command);
      assert.deepEqual(decide(list, command, work), {}, command);
    }
    // The same relative path in another folder names that folder's Job only.
    assert.deepEqual(ids(waitedJobs(list, 'until [ -f checks/out.json ]; do sleep 5; done', other, '/')), ['3f00aa11']);
    assert.deepEqual(waitedJobs(list, 'until [ -f checks/out.json ]; do sleep 5; done', root, '/'), []);
    // A folder reached through a symbolic link is the same folder.
    assert.deepEqual(ids(waitedJobs(list, 'until [ -f checks/out.json ]; do sleep 5; done', join(root, 'link'), '/')), ['14a8f641']);
    // A file directly in the Job's folder is still named by itself.
    assert.deepEqual(ids(waitedJobs(list, 'until [ -f top.json ]; do sleep 5; done', work, '/')), ['9e9e9e9e']);
    // Neither a WebSocket Monitor, another tool, nor a command Claude did not give.
    assert.deepEqual(jobWaitDecision(list, { tool_name: 'Monitor', cwd: work, tool_input: { ws: { url: 'wss://example.test' }, description: 'x' } }, work, '/'), {});
    assert.deepEqual(jobWaitDecision(list, { tool_name: 'Read', cwd: work, tool_input: { file_path: join(work, 'checks/out.json') } }, work, '/'), {});
  } finally { done(); }
});

test('without a list, after a Job ends, or for a Job whose files are elsewhere, only what Core sent counts', () => {
  const { work, list, done } = lab();
  try {
    const command = 'until [ -f checks/out.json ]; do sleep 30; done';
    // No list yet (an older Core, a runtime not told yet): nothing is refused.
    assert.deepEqual(decide(null, command, work), {});
    // The Job ended: Core's next list leaves it out.
    const ended = jobWaitsList({ version: 2, jobs: [] });
    assert.deepEqual(decide(ended, command, work), {});
    // On another machine Core sends no files: its ID is still named, its files are not.
    const remote = jobWaitsList({ version: 3, jobs: [{ id: JOB, name: 'train', status: 'running', files: [] }] });
    assert.deepEqual(decide(remote, command, work), {});
    assert.equal(decide(remote, `until grep -q ok <(curl -s host/api/jobs/${JOB}); do sleep 9; done`, work).hookSpecificOutput.permissionDecision, 'deny');
    // The hook's cwd wins over the session's own; without one, the session's.
    assert.equal(jobWaitDecision(list, { tool_name: 'Bash', tool_input: { command } }, work, '/').hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(jobWaitDecision(list, { tool_name: 'Bash', cwd: '/', tool_input: { command } }, work, '/'), {});
    assert.equal(list.version, 1);
  } finally { done(); }
});

test('a list that is not Core\'s shape is refused whole', () => {
  const job = { id: JOB, name: 'x', status: 'running', cwd: '/w', files: ['/w/out.json'] };
  for (const bad of [
    { version: 0, jobs: [] }, { version: 1.5, jobs: [] }, { version: 1 }, { version: 1, jobs: [{ ...job, id: 'not-a-uuid' }] },
    { version: 1, jobs: [{ ...job, status: 'succeeded' }] }, { version: 1, jobs: [{ ...job, files: ['relative/out.json'] }] },
    { version: 1, jobs: [{ ...job, cwd: undefined }] }, { version: 1, jobs: [{ ...job, runId: 'x' }] },
    { version: 1, jobs: [{ ...job, files: Array(65).fill('/w/a') }] }, { version: 1, jobs: Array(257).fill(job) },
  ]) {
    assert.throws(() => jobWaitsList(bad), /Invalid Job wait list/, JSON.stringify(bad).slice(0, 80));
  }
});
