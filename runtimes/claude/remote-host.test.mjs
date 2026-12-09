import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.YUZUNO_HOST_POLL_MS = '50';
process.env.YUZUNO_HOST_EXIT_MS = '300';
process.env.YUZUNO_HOST_KILL_MS = '300';
const { RemoteHost, DENY_MESSAGE, busy, idle, numbered } = await import('./remote-host.mjs');

// A scripted bridge, run as a real child process: it accepts one start, a
// send opens a turn that asks for approval (or works for `ms` without one,
// or writes `stream` output frames `every` ms apart), and it records every
// command it gets. An allowed approval runs its tool once (`tool_ran`); an
// answer to one not waiting is refused, as bridge.mjs refuses it.
const FAKE_BRIDGE = `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
const log = process.env.FAKE_LOG;
let started = false, turn = null, pending = new Set(), asks = 0, asked = 0;
const out = v => process.stdout.write(JSON.stringify(v) + '\\n');
const ask = () => { const id = 'r' + (++asked); pending.add(id); out({ type: 'permission', turnId: 't1', requestId: id, toolName: 'Bash' }); };
const end = extra => setTimeout(() => { turn = null; out({ type: 'event', event: { type: 'result', ...extra } }); }, 30);
readline.createInterface({ input: process.stdin }).on('line', line => {
  const c = JSON.parse(line);
  appendFileSync(log, JSON.stringify(c) + '\\n');
  const reply = (result, error) => out({ type: 'response', id: c.id, ...(error ? { error } : { result }) });
  switch (c.op) {
    case 'start':
      if (started) return reply(null, 'already started');
      started = true; return reply({ started: true, sessionId: 'session-1' });
    case 'send':
      turn = 't1';
      reply({ accepted: true });
      // hidden: an approval the bridge counts but has not announced.
      if (c.hidden) pending.add('unannounced');
      else if (c.ask) { asks = c.ask === true ? 1 : c.ask; ask(); }
      else if (c.stream) {
        let n = 0;
        const tick = setInterval(() => {
          out({ type: 'event', turnId: 't1', event: { type: 'text', n: ++n, pad: c.pad ? 'x'.repeat(c.pad) : undefined } });
          if (n === c.stream) { clearInterval(tick); end({}); }
        }, c.every || 20);
      }
      else setTimeout(() => { turn = null; out({ type: 'event', event: { type: 'result' } }); }, c.ms || 0);
      return;
    case 'respond':
      if (!pending.has(c.requestId)) return reply(null, 'Permission request is stale or already answered');
      pending.delete(c.requestId);
      reply({ answered: true });
      if (c.decision === 'allow') out({ type: 'event', turnId: 't1', event: { type: 'tool_ran', requestId: c.requestId } });
      if (asked < asks) setTimeout(ask, 30); else end({ decision: c.decision });
      return;
    case 'interrupt':
      pending.clear();
      reply({ interrupted: true });
      end({ interrupted: true });
      return;
    // Ends the process on the spot, as a crash would: no exit frame of its
    // own unless \`said\`, as bridge.mjs sends one when its query ends.
    case 'crash':
      if (c.said) out({ type: 'exit', error: 'query failed' });
      return setTimeout(() => process.exit(c.code ?? 3), 20);
    case 'status':
      if (process.env.FAKE_STATUS === 'silent') return;
      return reply({ ready: started, sessionId: started ? (process.env.FAKE_SESSION || 'session-1') : null, turnId: turn, pendingCount: pending.size, configuring: false, interrupting: false });
    default: return reply({});
  }
});
// FAKE_STUBBORN: 1 ignores the end of stdin (SIGTERM still ends it), 2 also
// ignores SIGTERM.
if (process.env.FAKE_STUBBORN === '2') process.on('SIGTERM', () => {});
if (process.env.FAKE_STUBBORN) setInterval(() => {}, 1000);
else process.stdin.on('end', () => process.exit(0));
`;

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'yuzuno-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bridge = join(root, 'fake-bridge.mjs');
  writeFileSync(bridge, FAKE_BRIDGE);
  const commands = join(root, 'commands.jsonl');
  writeFileSync(commands, '');
  process.env.FAKE_LOG = commands;
  let exited;
  const stopped = new Promise(resolve => { exited = resolve; });
  const host = new RemoteHost({ root, bridge, exit: code => exited(code), ...options });
  t.after(() => host.shutdown('test over'));
  const received = () => readFileSync(commands, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const log = () => readFileSync(join(root, 'host.log'), 'utf8').trim().split('\n').map(JSON.parse);
  return { host, root, stopped, received, log };
}

/** A client on the host's socket: send commands, wait for frames. */
async function client(path) {
  const socket = net.connect(path);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const frames = [];
  let waiting = null;
  let buffer = '';
  socket.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      frames.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
      waiting?.();
    }
  });
  const closed = new Promise(resolve => socket.once('close', resolve));
  return {
    socket, frames, closed,
    send: command => socket.write(JSON.stringify(command) + '\n'),
    async next(match, ms = 3000) {
      const end = Date.now() + ms;
      for (;;) {
        const found = frames.find(match);
        if (found) return found;
        if (Date.now() > end) throw new Error(`no frame matched; got ${JSON.stringify(frames)}`);
        await new Promise(resolve => { waiting = resolve; setTimeout(resolve, 50); });
      }
    },
  };
}

test('busy() is true only while the bridge has work', () => {
  assert.equal(busy(null), false);
  assert.equal(busy({ turnId: null, pendingCount: 0 }), false);
  assert.equal(busy({ turnId: 't1', pendingCount: 0 }), true);
  assert.equal(busy({ turnId: null, pendingCount: 1 }), true);
  assert.equal(busy({ turnId: null, pendingCount: 0, interrupting: true }), true);
});

test('idle() is true only for a started bridge that said it has no work', () => {
  const quiet = { ready: true, turnId: null, pendingCount: 0, configuring: false, interrupting: false };
  assert.equal(idle(quiet), true);
  assert.equal(idle(null), false, 'no answer is not idle');
  for (const change of [{ ready: false }, { turnId: 't1' }, { pendingCount: 1 }, { configuring: true }, { interrupting: true }, { configuring: undefined }]) {
    assert.equal(idle({ ...quiet, ...change }), false, JSON.stringify(change));
  }
});

test('its own state is published before its socket accepts anyone, replacing what an earlier host left (T-156)', async t => {
  const { host, root } = setup(t);
  // An earlier host died mid-turn and left this behind.
  writeFileSync(join(root, 'state.json'), JSON.stringify({ pid: 1, attached: false, busy: true, turnId: 't-earlier' }));
  // The helper takes a socket that answers as this host being ready, then reads state.json.
  let listeningAtFirstState;
  const state = host.state.bind(host);
  host.state = extra => { listeningAtFirstState ??= !!host.server?.listening; state(extra); };
  await host.listen();
  assert.equal(listeningAtFirstState, false);
  const published = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'));
  assert.equal(published.pid, process.pid);
  assert.equal(published.busy, undefined);
});

test('started through a path with a symbolic link in it, the host still serves (YN-108)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-host-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'real', 'root'), { recursive: true, mode: 0o700 });
  copyFileSync(new URL('./remote-host.mjs', import.meta.url), join(dir, 'real', 'remote-host.mjs'));
  writeFileSync(join(dir, 'real', 'bridge.mjs'), 'process.stdin.resume();');
  symlinkSync('real', join(dir, 'link'));
  const child = spawn(process.execPath, [join(dir, 'link', 'remote-host.mjs'), 'serve', join(dir, 'link', 'root')], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise(resolve => child.once('exit', code => resolve(`exited ${code}`)));
  const listening = (async () => {
    for (let i = 0; i < 100; i++) {
      if (existsSync(join(dir, 'real', 'root', 'claude.sock'))) return 'listening';
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return 'no socket';
  })();
  assert.equal(await Promise.race([listening, exited]), 'listening');
});

test('a connection that sends nothing (a liveness check) neither attaches nor stops the host', async t => {
  const { host, log } = setup(t);
  await host.listen();
  const probe = await client(host.socketPath);
  probe.socket.destroy();
  await probe.closed;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(host.stopping, false);
  assert.equal(host.client, null);
  assert.ok(!log().some(entry => ['attached', 'detached', 'stopping'].includes(entry.event)));
  const real = await client(host.socketPath);
  real.send({ op: 'start', id: '1', cwd: '/tmp' });
  assert.ok((await real.next(f => f.id === '1')).result.started);
});

test("a client's commands reach the bridge and the bridge's frames come back", async t => {
  const { host } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'start', id: '1', cwd: '/tmp' });
  const response = await c.next(f => f.type === 'response' && f.id === '1');
  assert.deepEqual(response.result, { started: true, sessionId: 'session-1' });
  c.send({ op: 'send', id: '2', ms: 10 });
  await c.next(f => f.type === 'event');
  assert.equal(host.started, true);
  // The host's own status questions never reach the client.
  assert.ok(c.frames.every(f => !String(f.id ?? '').startsWith('host-')));
});

test('a client gone while an approval waits: the host denies it, never allows it, lets the turn end and stops', async t => {
  const { host, stopped, received, log } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'start', id: '1', cwd: '/tmp' });
  await c.next(f => f.id === '1');
  c.send({ op: 'send', id: '2', ask: true });
  await c.next(f => f.type === 'permission');
  c.socket.destroy();
  assert.equal(await stopped, 0);
  const answers = received().filter(command => command.op === 'respond');
  assert.deepEqual(answers.map(a => [a.requestId, a.decision, a.message]), [['r1', 'deny', DENY_MESSAGE]]);
  const events = log().map(entry => entry.event);
  assert.deepEqual(events.filter(e => ['detached', 'denied', 'stopping', 'bridgeClosed'].includes(e)), ['detached', 'denied', 'stopping', 'bridgeClosed']);
  assert.equal(log().find(entry => entry.event === 'stopping').reason, 'idle without a client');
  // The log holds lifecycle events, not protocol content.
  assert.ok(!readFileSync(join(host.root, 'host.log'), 'utf8').includes('session-1'));
});

test('an approval asked after the client left is denied too, never allowed; then the host stops (R1)', async t => {
  const { host, stopped, received, log } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'start', id: '1', cwd: '/tmp' });
  await c.next(f => f.id === '1');
  c.send({ op: 'send', id: '2', ask: 2 });
  await c.next(f => f.type === 'permission');
  c.socket.destroy();
  assert.equal(await stopped, 0);
  const answers = received().filter(command => command.op === 'respond');
  assert.deepEqual(answers.map(a => [a.requestId, a.decision]), [['r1', 'deny'], ['r2', 'deny']]);
  assert.deepEqual(log().filter(entry => entry.event === 'denied').map(entry => entry.requestId), ['r1', 'r2']);
});

test('an approval the bridge counts but never announced: the turn is interrupted, nothing is allowed, the host stops', async t => {
  const { host, stopped, received, log } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'start', id: '1', cwd: '/tmp' });
  await c.next(f => f.id === '1');
  c.send({ op: 'send', id: '2', hidden: true });
  await c.next(f => f.id === '2');
  c.socket.destroy();
  assert.equal(await stopped, 0);
  assert.equal(received().filter(command => command.op === 'interrupt').length, 1);
  assert.equal(received().filter(command => command.op === 'respond').length, 0);
  assert.ok(log().some(entry => entry.event === 'interrupting'));
});

test('a new client while the earlier turn still runs is refused; it may come back once that turn ends', async t => {
  const { host, stopped } = setup(t);
  await host.listen();
  const first = await client(host.socketPath);
  first.send({ op: 'start', id: '1', cwd: '/tmp' });
  await first.next(f => f.id === '1');
  first.send({ op: 'send', id: '2', ms: 600 });
  await first.next(f => f.id === '2');
  first.socket.destroy();
  await new Promise(resolve => setTimeout(resolve, 100));
  const second = await client(host.socketPath);
  second.send({ op: 'start', id: '1', cwd: '/tmp', sessionId: 'session-1' });
  const refusal = await second.next(f => f.type === 'disconnected');
  assert.equal(refusal.hostBusy, true);
  await second.closed;
  // With no client, the host stops once the turn has ended.
  assert.equal(await stopped, 0);
});

test('another client while the bridge is idle replaces the first, with a fresh bridge for its own start', async t => {
  const { host, received } = setup(t);
  await host.listen();
  const first = await client(host.socketPath);
  first.send({ op: 'start', id: '1', cwd: '/tmp' });
  await first.next(f => f.id === '1');
  const second = await client(host.socketPath);
  second.send({ op: 'start', id: '1', cwd: '/tmp', sessionId: 'session-1' });
  await first.closed;
  const response = await second.next(f => f.id === '1');
  assert.ok(response.result?.started, 'a fresh bridge accepted the second start');
  assert.equal(received().filter(command => command.op === 'start').length, 2);
});

test('host_stop on an idle host closes the bridge, waits for its exit and says so; the host exits once the client closes (T-184)', async t => {
  const { host, root, stopped, received, log } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'start', id: '1', cwd: '/tmp' });
  await c.next(f => f.id === '1');
  c.send({ op: 'host_stop', id: '2' });
  const answer = await c.next(f => f.id === '2');
  assert.deepEqual(answer.result, { stopped: true, exit: { code: 0, signal: null } });
  assert.equal(host.bridge, null);
  assert.ok(!received().some(command => command.op === 'host_stop'), 'the host answers it; the bridge never sees it');
  // Stopping: a reconnect waits rather than attach (remote_helper.py claude_ensure).
  assert.equal(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).stopping, true);
  const late = await client(host.socketPath);
  await late.closed;
  assert.equal(late.frames.length, 0, 'no new client is taken');
  c.send({ op: 'send', id: '3', ms: 10 });
  assert.match((await c.next(f => f.id === '3')).error, /stopping/);
  c.send({ op: 'host_stop', id: '4' });
  assert.deepEqual((await c.next(f => f.id === '4')).result, { stopped: null, reason: 'this Claude host is already stopping' }, 'not a refusal: a stop has begun');
  c.socket.end();
  assert.equal(await stopped, 0);
  const stopping = log().filter(entry => entry.event === 'stopping');
  assert.deepEqual(stopping.map(entry => entry.reason), ['disconnected by the user']);
  assert.equal(log().find(entry => entry.event === 'bridgeClosed').exited, true);
  assert.equal(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).stopped, true);
});

test('host_stop while a turn runs or an approval waits is refused and changes nothing (T-184)', async t => {
  const { host, received } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'start', id: '1', cwd: '/tmp' });
  await c.next(f => f.id === '1');
  c.send({ op: 'send', id: '2', ms: 400 });
  await c.next(f => f.id === '2');
  c.send({ op: 'host_stop', id: '3' });
  assert.deepEqual((await c.next(f => f.id === '3')).result, { stopped: false, reason: 'Claude on this machine is not idle' });
  await c.next(f => f.type === 'event');
  c.send({ op: 'send', id: '4', ask: true });
  await c.next(f => f.type === 'permission');
  c.send({ op: 'host_stop', id: '5' });
  assert.equal((await c.next(f => f.id === '5')).result.stopped, false);
  assert.equal(host.stopping, false);
  assert.ok(host.bridge, 'the bridge is kept');
  // The same client goes on as before.
  c.send({ op: 'respond', id: '6', requestId: 'r1', decision: 'allow' });
  await c.next(f => f.id === '6');
  assert.deepEqual(received().filter(command => command.op === 'respond').map(command => command.decision), ['allow']);
});

test('host_stop before the bridge has started, or when it does not answer its status, stops nothing and is not called a refusal (T-184)', async t => {
  // This bridge never answers a status question (it reads the variable as it starts).
  process.env.FAKE_STATUS = 'silent';
  t.after(() => { delete process.env.FAKE_STATUS; });
  const { host } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'host_stop', id: '1' });
  assert.deepEqual((await c.next(f => f.id === '1')).result, { stopped: null, reason: "Claude on this machine didn't answer whether it is idle" }, 'nothing started: no status to trust');
  c.send({ op: 'start', id: '2', cwd: '/tmp' });
  await c.next(f => f.id === '2');
  c.send({ op: 'host_stop', id: '3' });
  assert.deepEqual((await c.next(f => f.id === '3', 15000)).result, { stopped: null, reason: "Claude on this machine didn't answer whether it is idle" });
  assert.equal(host.stopping, false);
  assert.ok(host.bridge);
  delete process.env.FAKE_STATUS;
});

test('a bridge that only ends after SIGTERM, or not at all, is an unconfirmed stop, never stopped (T-184)', async t => {
  const forced = { stopped: null, reason: 'the Claude bridge on this machine only ended after SIGTERM, so its Claude CLI may not have stopped' };
  const never = { stopped: null, reason: "the Claude bridge on this machine didn't exit, even after SIGTERM" };
  for (const [stubborn, expected] of [['1', forced], ['2', never]]) {
    process.env.FAKE_STUBBORN = stubborn;
    t.after(() => { delete process.env.FAKE_STUBBORN; });
    const { host, stopped } = setup(t);
    await host.listen();
    const c = await client(host.socketPath);
    c.send({ op: 'start', id: '1', cwd: '/tmp' });
    await c.next(f => f.id === '1');
    const pid = host.bridge.pid;
    t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
    c.send({ op: 'host_stop', id: '2' });
    assert.deepEqual((await c.next(f => f.id === '2')).result, expected);
    c.socket.end();
    assert.equal(await stopped, 0);
    delete process.env.FAKE_STUBBORN;
  }
});

// Protocol 2 (YN-279): a client that says so comes back to the same bridge.

/** A protocol 2 client on a fresh host: attached, a fresh bridge started and
 * its session started. Returns the client and the bridge's id. */
async function resumable(host, id = 1) {
  const c = await client(host.socketPath);
  c.send({ op: 'host_attach', protocol: 2, id: String(id), sessionId: null });
  const attached = await c.next(f => f.id === String(id));
  assert.equal(attached.result.protocol, 2);
  assert.equal(attached.result.bridge, null, 'nothing runs yet');
  c.send({ op: 'host_fresh', id: String(id + 1) });
  const fresh = await c.next(f => f.id === String(id + 1));
  c.send({ op: 'start', id: String(id + 2), cwd: '/tmp' });
  await c.next(f => f.id === String(id + 2));
  return { c, bridgeId: fresh.result.bridgeId };
}

/** The highest frame number a client has read. */
const lastSeq = c => Math.max(0, ...c.frames.map(f => f.hostSeq ?? 0));

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('numbered() adds the frame number to a JSON object line, and leaves anything else as it is', () => {
  assert.equal(numbered('{"type":"event"}', { type: 'event' }, 7), '{"type":"event","hostSeq":7}');
  assert.equal(numbered('{}', {}, 1), '{}');
  assert.equal(numbered('[1]', [1], 1), '[1]');
  assert.equal(numbered('not json', null, 1), 'not json');
});

test('a protocol 2 client that drops mid-turn comes back to the same bridge and turn and reads every frame it missed, once and in order', async t => {
  const { host, received } = setup(t);
  await host.listen();
  const { c, bridgeId } = await resumable(host);
  c.send({ op: 'send', id: '4', stream: 8, every: 60 });
  await c.next(f => f.event?.n === 2);
  const after = lastSeq(c);
  c.socket.destroy();
  await c.closed;
  await until(() => host.frames.some(f => f.line.includes('"n":5')));
  assert.equal(host.holding, true, 'the turn is held, not ended or answered for');
  const back = await client(host.socketPath);
  back.send({ op: 'host_attach', protocol: 2, id: '10', sessionId: 'session-1', resume: { bridgeId, after } });
  const attached = (await back.next(f => f.id === '10')).result;
  assert.equal(attached.bridge.state, 'running');
  assert.equal(attached.bridge.id, bridgeId);
  assert.equal(attached.bridge.turnId, 't1');
  assert.equal(attached.replay.after, after);
  assert.ok(attached.nextId > 4, 'its next command ids stay above every id sent before');
  // Nothing is read before the client asks for it.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(back.frames.every(f => f.id === '10'));
  back.send({ op: 'host_replay', id: '11' });
  assert.equal((await back.next(f => f.id === '11')).result.reading, true);
  await back.next(f => f.event?.type === 'result');
  const texts = [...c.frames, ...back.frames].filter(f => f.event?.type === 'text').map(f => f.event.n);
  assert.deepEqual(texts, [1, 2, 3, 4, 5, 6, 7, 8], 'every output frame once, in order');
  const seqs = back.frames.filter(f => f.hostSeq).map(f => f.hostSeq);
  assert.deepEqual(seqs, seqs.map((_, i) => after + 1 + i), 'numbered on from where it stopped');
  assert.equal(received().filter(command => command.op === 'start').length, 1, 'the same bridge: no second start');
});

for (const decision of ['allow', 'deny']) {
  test(`an approval asked before the drop waits, neither allowed nor denied; back, the client's ${decision} reaches Claude once`, async t => {
    const { host, root, received } = setup(t);
    await host.listen();
    const { c, bridgeId } = await resumable(host);
    c.send({ op: 'send', id: '4', ask: true });
    await c.next(f => f.type === 'permission');
    const after = lastSeq(c);
    c.socket.destroy();
    await c.closed;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(!received().some(command => command.op === 'respond'), 'no one answered for the client');
    const state = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'));
    assert.equal(state.holding, true);
    assert.equal(state.protocol, 2);
    const back = await client(host.socketPath);
    back.send({ op: 'host_attach', protocol: 2, id: '10', sessionId: 'session-1', resume: { bridgeId, after } });
    const attached = (await back.next(f => f.id === '10')).result;
    assert.deepEqual(attached.pending, ['r1'], 'the same question still waits');
    back.send({ op: 'host_replay', id: '11' });
    assert.equal((await back.next(f => f.id === '11')).result.replayed, 0, 'it had read everything');
    back.send({ op: 'respond', id: '12', requestId: 'r1', decision });
    assert.deepEqual((await back.next(f => f.id === '12')).result, { answered: true });
    back.send({ op: 'respond', id: '13', requestId: 'r1', decision });
    assert.match((await back.next(f => f.id === '13')).error, /stale or already answered/);
    await back.next(f => f.event?.type === 'result');
    assert.deepEqual(received().filter(command => command.op === 'respond').map(command => command.decision), [decision, decision]);
    const ran = back.frames.filter(f => f.event?.type === 'tool_ran');
    assert.equal(ran.length, decision === 'allow' ? 1 : 0);
    assert.equal(host.pending.size, 0);
    assert.deepEqual([...host.answered], ['r1']);
  });
}

test('without the number of its last frame (its Core restarted), a returning client reads only the approvals still waiting', async t => {
  const { host, received } = setup(t);
  await host.listen();
  const { c } = await resumable(host);
  c.send({ op: 'send', id: '4', ask: true });
  const asked = await c.next(f => f.type === 'permission');
  c.socket.destroy();
  await c.closed;
  const back = await client(host.socketPath);
  back.send({ op: 'host_attach', protocol: 2, id: '1', sessionId: 'session-1' });
  const attached = (await back.next(f => f.id === '1')).result;
  assert.deepEqual(attached.replay, { gap: true });
  assert.ok(attached.nextId > 4);
  back.send({ op: 'host_replay', id: String(attached.nextId) });
  await back.next(f => f.id === String(attached.nextId));
  const permission = await back.next(f => f.type === 'permission');
  assert.equal(permission.requestId, 'r1');
  assert.equal(permission.hostSeq, asked.hostSeq, 'the same frame, asked once');
  assert.equal(back.frames.filter(f => f.type !== 'response').length, 1, 'nothing else from before');
  back.send({ op: 'respond', id: String(attached.nextId + 1), requestId: 'r1', decision: 'allow' });
  await back.next(f => f.event?.type === 'result');
  assert.deepEqual(received().filter(command => command.op === 'respond').map(command => command.decision), ['allow']);
});

test('a returning client naming another session is refused; the turn and its approval stay as they were', async t => {
  const { host, received } = setup(t);
  await host.listen();
  const { c, bridgeId } = await resumable(host);
  c.send({ op: 'send', id: '4', ask: true });
  await c.next(f => f.type === 'permission');
  c.socket.destroy();
  await c.closed;
  for (const [sessionId, reason] of [['another-session', 'Claude on this machine is running another session'],
    [null, 'Claude on this machine is working, and no session was named']]) {
    const wrong = await client(host.socketPath);
    wrong.send({ op: 'host_attach', protocol: 2, id: '1', sessionId, resume: { bridgeId, after: 0 } });
    const answer = (await wrong.next(f => f.id === '1')).result;
    assert.equal(answer.refused, reason);
    await wrong.closed;
  }
  assert.equal(host.client, null);
  assert.equal(host.holding, true);
  assert.deepEqual([...host.pending.keys()], ['r1']);
  assert.ok(!received().some(command => command.op === 'respond'));
  const right = await client(host.socketPath);
  right.send({ op: 'host_attach', protocol: 2, id: '1', sessionId: 'session-1', resume: { bridgeId, after: 0 } });
  assert.equal((await right.next(f => f.id === '1')).result.bridge.state, 'running');
});

test('a goodbye (host_detach) makes the host do what it does for protocol 1: the approval is denied, never allowed, and the host stops', async t => {
  const { host, stopped, received } = setup(t);
  await host.listen();
  const { c } = await resumable(host);
  c.send({ op: 'send', id: '4', ask: true });
  await c.next(f => f.type === 'permission');
  c.send({ op: 'host_detach', id: '5' });
  assert.deepEqual((await c.next(f => f.id === '5')).result, { detached: true });
  assert.ok(!received().some(command => command.op === 'host_detach'), 'the host answers it; the bridge never sees it');
  c.socket.destroy();
  assert.equal(await stopped, 0);
  const responds = received().filter(command => command.op === 'respond');
  assert.deepEqual(responds.map(command => [command.decision, command.message]), [['deny', DENY_MESSAGE]]);
});

test('a turn that ends while the client is away: the bridge is closed once idle, its frames kept; back, the client reads them and starts a fresh bridge', async t => {
  const { host, received, log } = setup(t);
  await host.listen();
  const { c, bridgeId } = await resumable(host);
  c.send({ op: 'send', id: '4', stream: 3, every: 40 });
  await c.next(f => f.event?.n === 1);
  const after = lastSeq(c);
  c.socket.destroy();
  await c.closed;
  await until(() => log().some(entry => entry.event === 'bridgeEnded'));
  assert.equal(host.bridge, null, 'its Claude is not kept running');
  assert.equal(host.stopping, false, 'the host waits for its client');
  const back = await client(host.socketPath);
  back.send({ op: 'host_attach', protocol: 2, id: '10', sessionId: 'session-1', resume: { bridgeId, after } });
  const attached = (await back.next(f => f.id === '10')).result;
  assert.deepEqual(attached.bridge, { id: bridgeId, state: 'ended' });
  back.send({ op: 'host_replay', id: '11' });
  assert.equal((await back.next(f => f.id === '11')).result.reading, false);
  await back.next(f => f.event?.type === 'result');
  assert.deepEqual(back.frames.filter(f => f.event?.type === 'text').map(f => f.event.n), [2, 3]);
  back.send({ op: 'send', id: '12', ms: 10 });
  assert.match((await back.next(f => f.id === '12')).error, /host_replay or host_fresh/, 'no bridge to send to before a fresh one');
  back.send({ op: 'host_fresh', id: '13' });
  const fresh = (await back.next(f => f.id === '13')).result;
  assert.notEqual(fresh.bridgeId, bridgeId);
  back.send({ op: 'start', id: '14', cwd: '/tmp', sessionId: 'session-1' });
  assert.ok((await back.next(f => f.id === '14')).result.started);
  assert.equal(received().filter(command => command.op === 'start').length, 2);
});

test('frames no longer kept are a gap, never a partial replay', async t => {
  const { host } = setup(t, { retainBytes: 2048 });
  await host.listen();
  const { c, bridgeId } = await resumable(host);
  c.send({ op: 'send', id: '4', stream: 40, every: 5, pad: 200 });
  await c.next(f => f.event?.n === 1);
  const after = lastSeq(c);
  c.socket.destroy();
  await c.closed;
  await until(() => host.frames.some(f => f.line.includes('"type":"result"')));
  const back = await client(host.socketPath);
  back.send({ op: 'host_attach', protocol: 2, id: '10', sessionId: 'session-1', resume: { bridgeId, after } });
  const attached = (await back.next(f => f.id === '10')).result;
  assert.deepEqual(attached.replay, { gap: true });
});

test('after the hold time with no client, the host does what it does for protocol 1', async t => {
  const { host, stopped, received, log } = setup(t, { holdMs: 300 });
  await host.listen();
  const { c } = await resumable(host);
  c.send({ op: 'send', id: '4', ask: true });
  await c.next(f => f.type === 'permission');
  c.socket.destroy();
  assert.equal(await stopped, 0);
  assert.ok(log().some(entry => entry.event === 'holdExpired'));
  assert.deepEqual(received().filter(command => command.op === 'respond').map(command => [command.decision, command.message]), [['deny', DENY_MESSAGE]]);
});

test('a returning client takes over from one still attached: only the newest reads and writes', async t => {
  const { host, received } = setup(t);
  await host.listen();
  const { c, bridgeId } = await resumable(host);
  c.send({ op: 'send', id: '4', ask: true });
  await c.next(f => f.type === 'permission');
  const back = await client(host.socketPath);
  back.send({ op: 'host_attach', protocol: 2, id: '10', sessionId: 'session-1', resume: { bridgeId, after: lastSeq(c) } });
  await back.next(f => f.id === '10');
  await c.closed;
  c.send({ op: 'respond', id: '5', requestId: 'r1', decision: 'allow' });
  back.send({ op: 'host_replay', id: '11' });
  await back.next(f => f.id === '11');
  back.send({ op: 'respond', id: '12', requestId: 'r1', decision: 'deny' });
  await back.next(f => f.event?.type === 'result');
  assert.deepEqual(received().filter(command => command.op === 'respond').map(command => command.decision), ['deny']);
});

test('a protocol 1 client finds a host holding for protocol 2 as before: refused while the turn runs', async t => {
  const { host } = setup(t);
  await host.listen();
  const { c } = await resumable(host);
  c.send({ op: 'send', id: '4', ask: true });
  await c.next(f => f.type === 'permission');
  c.socket.destroy();
  await c.closed;
  const old = await client(host.socketPath);
  old.send({ op: 'start', id: '1', cwd: '/tmp', sessionId: 'session-1' });
  assert.equal((await old.next(f => f.type === 'disconnected')).hostBusy, true);
  assert.deepEqual([...host.pending.keys()], ['r1'], 'still waiting, not denied');
});

for (const said of [false, true]) {
  test(`a bridge that ends mid-turn ${said ? 'with' : 'without'} its own exit frame: a protocol 2 client reads one exit, numbered, before its connection ends (YN-279)`, async t => {
    const { host, stopped } = setup(t);
    await host.listen();
    const { c } = await resumable(host);
    c.send({ op: 'send', id: '4', ask: true });
    await c.next(f => f.type === 'permission');
    const before = lastSeq(c);
    c.send({ op: 'crash', id: '5', said });
    await c.closed;
    const exits = c.frames.filter(f => f.type === 'exit');
    assert.equal(exits.length, 1, JSON.stringify(c.frames));
    assert.equal(exits[0].hostSeq, before + 1);
    assert.match(exits[0].error, said ? /query failed/ : /Claude ended on this machine without finishing \(exit code 3\)/);
    assert.equal(await stopped, 0, 'nothing is held: the host stops as before');
  });
}

test('a protocol 1 client of a bridge that crashes sees its connection end, as before', async t => {
  const { host } = setup(t);
  await host.listen();
  const c = await client(host.socketPath);
  c.send({ op: 'start', id: '1', cwd: '/tmp' });
  await c.next(f => f.id === '1');
  c.send({ op: 'crash', id: '2' });
  await c.closed;
  assert.ok(!c.frames.some(f => f.type === 'exit'));
});

test('a bridge that crashes while the client is away: back, the client reads its exit after the frames it missed', async t => {
  const { host, log } = setup(t);
  await host.listen();
  const { c, bridgeId } = await resumable(host);
  c.send({ op: 'send', id: '4', stream: 50, every: 40 });
  await c.next(f => f.event?.n === 1);
  const after = lastSeq(c);
  c.socket.destroy();
  await c.closed;
  await until(() => host.frames.some(f => f.line.includes('"n":2')));
  host.bridge.kill('SIGKILL');
  await until(() => log().some(entry => entry.event === 'bridgeEnded'));
  const back = await client(host.socketPath);
  back.send({ op: 'host_attach', protocol: 2, id: '10', sessionId: 'session-1', resume: { bridgeId, after } });
  assert.deepEqual((await back.next(f => f.id === '10')).result.bridge, { id: bridgeId, state: 'ended' });
  back.send({ op: 'host_replay', id: '11' });
  const exit = await back.next(f => f.type === 'exit');
  assert.match(exit.error, /signal SIGKILL/);
  assert.equal(exit.hostSeq, Math.max(...back.frames.filter(f => f.type !== 'exit').map(f => f.hostSeq ?? 0)) + 1, 'the last frame kept');
});
