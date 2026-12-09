// The remote side of a Claude Agent on another machine (T-28). Core reaches
// this host through SSH; it keeps one bridge (bridge.mjs, unchanged) for one
// Agent running on this machine while SSH connections come and go:
//
// - One client at a time, on a private Unix socket. Its lines go to the
//   bridge's stdin and the bridge's lines come back, as if Core had spawned
//   the bridge itself.
// - Two kinds of client. A Core that knows protocol 2 (YN-279) says so with
//   its first line (`host_attach`); any other first line is a client of
//   protocol 1, served as before.
// - Every bridge frame is numbered (`hostSeq`, from 1 for each bridge, named
//   by its `bridgeId`) and the newest RETAIN_BYTES of them are kept, whether
//   a client reads them or not. A protocol 2 client gets them numbered.
// - When a protocol 2 client goes without saying goodbye (`host_detach`):
//   SSH dropped, or its Core stopped. The turn goes on here; an approval
//   waits, neither allowed nor denied; frames are kept. Once the bridge is
//   idle it is closed (Claude has saved the session) but its kept frames
//   stay. A client of the same session that comes back (`host_attach`) takes
//   the bridge over and reads what it missed after the last frame it has
//   (`host_replay`); without that number (its Core restarted) or once those
//   frames are no longer kept, it reads only the approvals still waiting.
//   After HOLD_MS with no client, the host does what it does for protocol 1.
// - A bridge that exits on its own without an `exit` frame (it crashed, or
//   was killed) gets one from the host, numbered and kept, so a protocol 2
//   client reads that Claude ended here rather than a dropped connection.
// - When a protocol 1 client goes, or a protocol 2 one after `host_detach`
//   (the user closed the Agent, or its start failed): a pending approval is
//   denied, never allowed, so the turn can end; then the host closes the
//   bridge and exits once it is idle. What the turn did is in Claude's own
//   saved session, which Core reads when it resumes that session.
// - A new protocol 1 client while the bridge still works is refused: two
//   queries must never write one native session. An idle bridge is replaced
//   by a fresh one so the new client starts (and resumes) a session of its
//   own. A protocol 2 client takes over a working bridge only when it names
//   the session that bridge runs; one naming another session is refused and
//   changes nothing.
// - The user's Disconnect (T-184): the client asks the host itself to stop
//   (`host_stop`). A host whose bridge says it is idle closes it and says
//   stopped only when it ended on its own, at once and cleanly, as when its
//   input ends; a bridge that needed SIGTERM may have left its Claude CLI
//   behind, so that stop is unconfirmed. Any doubt about idle refuses and
//   changes nothing. Closing SSH alone could not tell Core the bridge had
//   stopped.
//
// It reads no credentials (the installed Claude CLI owns them) and logs only
// lifecycle events, never protocol content.
//
// Usage: node remote-host.mjs serve <private runtime dir>
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { basename, dirname, join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const DENY_MESSAGE = 'Yuzuno lost its connection to this machine before anyone answered; not approved.';
/** The newest protocol this host serves (YN-279); Core reads it in state.json. */
export const PROTOCOL = 2;
const IDLE_POLL_MS = Number(process.env.YUZUNO_HOST_POLL_MS || 2000);
const FIRST_CLIENT_MS = Number(process.env.YUZUNO_HOST_FIRST_CLIENT_MS || 60_000);
const HOST_REPLY_MS = 10_000;
const BRIDGE_EXIT_MS = Number(process.env.YUZUNO_HOST_EXIT_MS || 8000);
// After SIGTERM, how long a bridge's exit is still awaited before it is
// reported as not seen.
const BRIDGE_KILL_MS = Number(process.env.YUZUNO_HOST_KILL_MS || 5000);
// After host_stop has answered, how long the client has to close.
const CLIENT_CLOSE_MS = 10_000;
const STDERR_TAIL = 16 * 1024;
// The newest frames kept for a client that comes back: as much as a Core
// update keeps of a local bridge's unread output (core/src/updates/
// handoff.rs RESIDUAL_LIMIT).
const RETAIN_BYTES = Number(process.env.YUZUNO_HOST_RETAIN_BYTES || 64 * 1024 * 1024);
// How long a protocol 2 client that left without a goodbye is waited for,
// its turn, approvals and frames held: as long as Core lets a Job run by
// default (job_submit timeoutSeconds, 86400 s). Then as for protocol 1.
const HOLD_MS = Number(process.env.YUZUNO_HOST_HOLD_MS || 24 * 60 * 60 * 1000);
// How many answered approvals are remembered, to tell a client that comes
// back which of its answers reached Claude.
const ANSWERED_KEPT = 256;

/** True while the bridge has work that a new query would collide with. */
export function busy(status) {
  return !!status && !!(status.turnId || status.pendingCount || status.configuring || status.interrupting);
}

/** True only when the bridge has said it is started and has no work: an
 * unanswered status is not idle (as Core's updates/lifecycle claude_idle). */
export function idle(status) {
  return !!status && status.ready === true && status.turnId === null && status.pendingCount === 0
    && status.configuring === false && status.interrupting === false;
}

/** The frame with its number, as a protocol 2 client reads it. A line that
 * is not a JSON object (the bridge writes none) goes as it is. */
export function numbered(line, message, seq) {
  return message && typeof message === 'object' && !Array.isArray(message) && line.endsWith('}') && Object.keys(message).length
    ? `${line.slice(0, -1)},"hostSeq":${seq}}`
    : line;
}

export class RemoteHost {
  constructor({ root, bridge, spawnBridge = defaultSpawn, now = () => new Date().toISOString(), exit = code => process.exit(code), runtime = null,
    holdMs = HOLD_MS, retainBytes = RETAIN_BYTES }) {
    this.holdMs = holdMs;
    this.retainBytes = retainBytes;
    this.root = root;
    this.bridgePath = bridge;
    this.spawnBridge = spawnBridge;
    this.now = now;
    this.exit = exit;
    // The installed runtime it runs from (its digest), told to a client.
    this.runtime = runtime;
    this.socketPath = join(root, 'claude.sock');
    this.bridge = null;
    this.client = null;
    // The client's protocol, and whether it said goodbye (`host_detach`).
    this.protocol = 1;
    this.goodbye = false;
    // A protocol 2 client reads nothing until `host_replay` or `host_fresh`.
    this.paused = false;
    this.started = false;
    // Approvals Claude waits for: requestId → the frame that asked, numbered.
    this.pending = new Map();
    // A client's respond on its way: its command id → requestId.
    this.responding = new Map();
    this.answered = new Set();
    this.replies = new Map();
    this.nextReply = 0;
    // The highest numeric command id any client sent.
    this.maxClientId = 0;
    this.stderrTail = '';
    this.stopping = false;
    this.detachedWork = null;
    // The bridge whose frames are kept, and those frames.
    this.bridgeId = null;
    this.seq = 0;
    this.frames = [];
    this.frameBytes = 0;
    // Its bridge closed or exited while a protocol 2 client was away.
    this.bridgeEnded = false;
    // Its bridge sent its own `exit` frame.
    this.exitSaid = false;
    this.holding = false;
    this.holdTimer = null;
  }

  log(event, data = {}) {
    try { appendFileSync(join(this.root, 'host.log'), JSON.stringify({ at: this.now(), event, ...data }) + '\n', { mode: 0o600 }); } catch {}
  }

  state(extra = {}) {
    const value = { pid: process.pid, protocol: PROTOCOL, attached: !!this.client, started: this.started, pendingCount: this.pending.size,
      stopping: this.stopping, holding: this.holding, updatedAt: this.now(), ...extra };
    try {
      const temporary = join(this.root, `state.${process.pid}.tmp`);
      writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
      renameSync(temporary, join(this.root, 'state.json'));
    } catch {}
  }

  async listen() {
    rmSync(this.socketPath, { force: true });
    // Before the socket accepts anyone: the helper takes a socket that answers
    // as this host being ready and then reads state.json, which must be this
    // host's own, not what an earlier one left (T-156).
    this.state();
    this.server = net.createServer(socket => this.connection(socket));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.socketPath, resolve); });
    chmodSync(this.socketPath, 0o600);
    this.log('listening', { pid: process.pid });
    this.firstClient = setTimeout(() => { if (!this.client && !this.started) this.shutdown('no client came'); }, FIRST_CLIENT_MS);
  }

  startBridge() {
    const child = this.spawnBridge(this.bridgePath);
    this.bridge = child;
    this.started = false;
    this.pending.clear();
    this.responding.clear();
    this.answered.clear();
    this.bridgeId = randomUUID();
    this.seq = 0;
    this.frames = [];
    this.frameBytes = 0;
    this.bridgeEnded = false;
    this.exitSaid = false;
    child.stderr?.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    readline.createInterface({ input: child.stdout }).on('line', line => this.fromBridge(child, line));
    child.on('exit', (code, signal) => {
      if (this.bridge !== child) return;
      this.log('bridgeExited', { code, signal });
      this.endFrame(code, signal);
      this.bridge = null;
      for (const [, reply] of this.replies) reply.reject(new Error('bridge exited'));
      this.replies.clear();
      try { writeFileSync(join(this.root, 'bridge.stderr'), this.stderrTail, { mode: 0o600 }); } catch {}
      // Away, a protocol 2 client may still read how it ended.
      if (!this.client && this.holding) {
        this.ended('bridge exited');
        return;
      }
      // Core sees the end of its connection the way it sees a local bridge end.
      this.client?.end();
      this.shutdown('bridge exited');
    });
    this.log('bridgeStarted', { pid: child.pid, bridgeId: this.bridgeId });
  }

  /** A bridge that exited without its own `exit` frame (it crashed, or was
   * killed): that end as one, numbered and kept like its own would be. A
   * protocol 2 client, attached now or back later, so reads that Claude
   * ended here, not a dropped connection whose turn goes on (YN-279). A
   * protocol 1 client sees its connection end, as before. */
  endFrame(code, signal) {
    if (this.exitSaid) return;
    const how = signal ? `signal ${signal}` : `exit code ${code}`;
    const message = { type: 'exit', error: `Claude ended on this machine without finishing (${how}).` };
    const seq = ++this.seq;
    const tagged = numbered(JSON.stringify(message), message, seq);
    this.retain(seq, tagged);
    if (this.client && !this.paused && this.protocol === 2) this.client.write(tagged + '\n');
  }

  /** Keeps a numbered frame, dropping the oldest past RETAIN_BYTES. */
  retain(seq, line) {
    this.frames.push({ seq, line });
    this.frameBytes += line.length + 1;
    while (this.frameBytes > this.retainBytes && this.frames.length > 1) {
      this.frameBytes -= this.frames.shift().line.length + 1;
    }
  }

  fromBridge(child, line) {
    if (child !== this.bridge) return;
    let message = null;
    try { message = JSON.parse(line); } catch {}
    if (message?.type === 'response' && typeof message.id === 'string' && message.id.startsWith('host-')) {
      const reply = this.replies.get(message.id);
      if (reply) {
        this.replies.delete(message.id);
        if (message.error) reply.reject(new Error(String(message.error?.message ?? message.error)));
        else reply.resolve(message.result);
      }
      return;
    }
    const seq = ++this.seq;
    const tagged = numbered(line, message, seq);
    this.retain(seq, tagged);
    if (message?.type === 'exit') this.exitSaid = true;
    if (message?.type === 'permission' && typeof message.requestId === 'string') {
      this.pending.set(message.requestId, tagged);
      // Asked while no one is attached and no one will be (R1): denied at
      // once, like those that were waiting when the client left.
      if (!this.client && this.started && !this.holding) this.denyPending();
    }
    if (message?.type === 'permission_cancelled' && typeof message.requestId === 'string') this.pending.delete(message.requestId);
    if (message?.type === 'response' && this.responding.has(message.id)) {
      const requestId = this.responding.get(message.id);
      this.responding.delete(message.id);
      const error = message.error ? String(message.error?.message ?? message.error) : null;
      // Answered, or no longer waiting at all; any other refusal leaves it
      // waiting for an answer that Claude takes.
      if (!error || /stale or already answered/.test(error)) this.pending.delete(requestId);
      if (!error) {
        this.answered.add(requestId);
        if (this.answered.size > ANSWERED_KEPT) this.answered.delete(this.answered.values().next().value);
      }
    }
    if (message?.type === 'response' && this.client && this.awaitingStart === message.id && !message.error) this.started = true;
    // Kept, numbered, in `frames`: a protocol 2 client that comes back reads it there.
    if (this.client && !this.paused) this.client.write((this.protocol === 2 ? tagged : line) + '\n');
  }

  request(command) {
    const child = this.bridge;
    if (!child) return Promise.reject(new Error('no bridge'));
    const id = `host-${++this.nextReply}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.replies.delete(id); reject(new Error('bridge did not answer')); }, HOST_REPLY_MS);
      this.replies.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      child.stdin.write(JSON.stringify({ ...command, id }) + '\n');
    });
  }

  async status() {
    if (!this.bridge || !this.started) return null;
    return this.request({ op: 'status' }).catch(() => null);
  }

  /** A connection is a client once it sends its first line; one that sends
   * nothing (the helper checking the socket is alive) changes nothing. Its
   * first line says its protocol. */
  connection(socket) {
    if (this.stopping) { socket.end(); return; }
    socket.on('error', () => {});
    const queued = [];
    let state = 'new';
    readline.createInterface({ input: socket }).on('line', line => {
      if (state === 'attached') return this.fromClient(socket, line);
      queued.push(line);
      if (state !== 'new') return;
      state = 'deciding';
      let first = null;
      try { first = JSON.parse(line); } catch {}
      const attached = first?.op === 'host_attach' && first?.protocol === PROTOCOL
        ? this.attachResumable(socket, first).then(taken => { if (taken) queued.shift(); return taken; })
        : this.attach(socket);
      attached.then(taken => {
        state = taken ? 'attached' : 'refused';
        if (taken) for (const pending of queued.splice(0)) this.fromClient(socket, pending);
      }, error => {
        state = 'refused';
        this.log('attachFailed', { error: String(error?.message || error).slice(0, 300) });
        socket.destroy();
      });
    });
  }

  /** A protocol 1 client, as before YN-279. */
  async attach(socket) {
    if (this.stopping) { socket.end(); return false; }
    clearTimeout(this.firstClient);
    const status = await this.status();
    if (busy(status)) {
      // The earlier turn is still running here; it must end first.
      this.log('refused', { reason: 'busy', turnId: status.turnId ?? null });
      socket.end(JSON.stringify({ type: 'disconnected', error: 'The previous Claude turn is still running on this machine; reconnect once it has ended.', hostBusy: true }) + '\n');
      return false;
    }
    this.replace();
    if (this.bridge && this.started) {
      // Idle but already started: a fresh bridge, so this client's own start
      // (with the session it resumes) is the only query.
      await this.closeBridge();
    }
    if (!this.bridge) this.startBridge();
    this.take(socket, 1);
    return true;
  }

  /**
   * A protocol 2 client's first line (YN-279): `host_attach` with the
   * session its Agent runs (`sessionId`) and, if its Core read this host
   * before, the last frame it has (`resume: {bridgeId, after}`). The answer
   * says what runs here; the client reads nothing more until it says how to
   * go on: `host_replay` takes the bridge over (or reads how an ended one
   * ended), `host_fresh` starts a fresh bridge for its own start.
   * A working bridge of another session, or one whose session it can't
   * tell, is never taken over: refused, and nothing changes.
   */
  async attachResumable(socket, command) {
    const answer = result => socket.write(JSON.stringify({ type: 'response', id: command.id, result }) + '\n');
    if (this.stopping) { socket.end(); return false; }
    clearTimeout(this.firstClient);
    this.noteId(command.id);
    const status = await this.status();
    if (this.stopping) { socket.end(); return false; }
    const working = busy(status) || (this.bridge && this.started && !status);
    const session = typeof command.sessionId === 'string' && command.sessionId ? command.sessionId : null;
    if (working && (!status || !session || status.sessionId !== session)) {
      const reason = !status ? "Claude on this machine didn't answer which session it runs"
        : !session ? 'Claude on this machine is working, and no session was named'
          : 'Claude on this machine is running another session';
      this.log('refused', { reason, protocol: PROTOCOL });
      answer({ protocol: PROTOCOL, refused: reason, busy: true });
      socket.end();
      return false;
    }
    const resume = command.resume && typeof command.resume === 'object' ? command.resume : null;
    const first = this.frames[0]?.seq ?? this.seq + 1;
    const exact = !!resume && resume.bridgeId === this.bridgeId && Number.isSafeInteger(resume.after)
      && resume.after >= first - 1 && resume.after <= this.seq;
    const running = !!(this.bridge && this.started && status && status.sessionId === session && session);
    let bridge = null;
    if (running) bridge = { id: this.bridgeId, state: 'running', sessionId: status.sessionId, turnId: status.turnId ?? null, status };
    else if (this.bridgeEnded && this.bridgeId) bridge = { id: this.bridgeId, state: 'ended' };
    this.replace();
    this.take(socket, PROTOCOL, true);
    this.plan = { exact, after: exact ? resume.after : null, bridge: bridge?.state ?? null };
    answer({
      protocol: PROTOCOL,
      runtime: this.runtime,
      bridge,
      replay: bridge ? (exact ? { after: resume.after, through: this.seq } : { gap: true }) : null,
      pending: running ? [...this.pending.keys()] : [],
      answered: [...this.answered],
      nextId: this.maxClientId + 1,
    });
    this.log('attachedResumable', { bridge: bridge?.state ?? null, exact });
    return true;
  }

  /** The client before this one, if any, is let go: it reads and sends
   * nothing more, and its going changes nothing. */
  replace() {
    if (!this.client) return;
    this.log('replaced');
    const previous = this.client;
    this.client = null;
    previous.destroy();
  }

  take(socket, protocol, paused = false) {
    this.client = socket;
    this.protocol = protocol;
    this.goodbye = false;
    this.paused = paused;
    this.holding = false;
    clearTimeout(this.holdTimer);
    this.log('attached', { protocol });
    this.state();
    socket.on('close', () => {
      if (this.client !== socket) return;
      this.client = null;
      this.log('detached', { started: this.started, pendingCount: this.pending.size, protocol: this.protocol, goodbye: this.goodbye });
      this.state();
      this.detachedWork = this.protocol === PROTOCOL && !this.goodbye ? this.hold() : this.whileDetached();
    });
    if (socket.destroyed) socket.emit('close');
  }

  noteId(id) {
    const number = Number(id);
    if (Number.isSafeInteger(number) && number > this.maxClientId) this.maxClientId = number;
  }

  fromClient(socket, line) {
    if (socket !== this.client) return;
    let command = null;
    try { command = JSON.parse(line); } catch {}
    this.noteId(command?.id);
    if (command?.op === 'host_stop') return void this.stopFor(socket, command.id);
    const answer = (result, error) => socket.write(JSON.stringify({ type: 'response', id: command.id, ...(error ? { error } : { result }) }) + '\n');
    if (this.protocol === PROTOCOL && command?.op === 'host_detach') {
      // A goodbye: when this client goes, the host does what it does for protocol 1.
      this.goodbye = true;
      this.log('goodbye');
      return void answer({ detached: true });
    }
    if (this.protocol === PROTOCOL && command?.op === 'host_replay') return void this.replay(answer);
    if (this.protocol === PROTOCOL && command?.op === 'host_fresh') return void this.fresh(answer);
    // Once a stop is asked for, nothing more reaches the bridge.
    if (this.stopAsked || this.stopping) {
      if (command?.id != null) answer(undefined, 'This Claude host is stopping.');
      return;
    }
    if (this.paused) {
      if (command?.id != null) answer(undefined, 'This Claude host waits for host_replay or host_fresh first.');
      return;
    }
    if (!this.bridge) return;
    if (command?.op === 'start') this.awaitingStart = command.id;
    if (command?.op === 'respond' && typeof command.requestId === 'string' && command.id != null) {
      this.responding.set(String(command.id), command.requestId);
    }
    this.bridge.stdin.write(line + '\n');
  }

  /** What the client missed, then frames as they come: after the frame it
   * named, or, without one it can be given from, only the approvals still
   * waiting. All are written before anything newer. A bridge that ended
   * while the client was away has nothing more to read: the client then
   * asks for a fresh one (`host_fresh`). */
  replay(answer) {
    if (!this.paused || !this.plan?.bridge) return answer(undefined, 'Nothing to replay.');
    const { exact, after, bridge } = this.plan;
    const frames = exact ? this.frames.filter(frame => frame.seq > after).map(frame => frame.line)
      : bridge === 'running' ? [...this.pending.values()] : [];
    const reading = bridge === 'running';
    answer({ replayed: frames.length, through: this.seq, reading });
    for (const line of frames) this.client.write(line + '\n');
    this.paused = !reading;
    this.plan = null;
    this.log('replayed', { frames: frames.length, exact });
  }

  /** A fresh bridge for the client's own start, as protocol 1 gets one; a
   * working bridge is never replaced. */
  async fresh(answer) {
    if (!this.paused) return answer(undefined, 'Already reading this bridge.');
    const status = await this.status();
    if (busy(status) || (this.bridge && this.started && !status)) return answer(undefined, 'Claude on this machine is still working.');
    if (this.bridge) await this.closeBridge();
    this.frames = [];
    this.frameBytes = 0;
    this.bridgeEnded = false;
    this.startBridge();
    this.paused = false;
    this.plan = null;
    answer({ fresh: true, bridgeId: this.bridgeId });
  }

  /**
   * The user's Disconnect (T-184), asked by the attached client. It goes on
   * only if the bridge itself says it is idle, and that answer is about the
   * same client and bridge; commands this client sends meanwhile are refused.
   * Then the host takes no more clients, closes the bridge, and answers
   * `stopped: true` only if it exited by itself within BRIDGE_EXIT_MS with
   * code 0. `stopped: false` means only that the bridge said it has work: no
   * stop began, and this client and bridge are as they were. Anything else
   * is `stopped: null`, with why: not known to have stopped, nor not to have.
   * It exits once the client has closed (or a while after).
   */
  async stopFor(socket, id) {
    const answer = result => { if (!socket.destroyed) socket.write(JSON.stringify({ type: 'response', id, result }) + '\n'); };
    if (this.stopAsked || this.stopping) return answer({ stopped: null, reason: 'this Claude host is already stopping' });
    this.stopAsked = true;
    const bridge = this.bridge;
    const status = await this.status();
    const doubt = socket !== this.client ? 'another connection took this Claude host over'
      : this.stopping ? 'this Claude host is already stopping'
      : !bridge || this.bridge !== bridge ? 'the Claude bridge on this machine changed while it was asked'
      : !status ? "Claude on this machine didn't answer whether it is idle" : null;
    const busyNow = !doubt && (!idle(status) || this.pending.size > 0);
    if (doubt || busyNow) {
      this.stopAsked = false;
      const reason = doubt || 'Claude on this machine is not idle';
      this.log('stopRefused', { reason });
      return answer({ stopped: doubt ? null : false, reason });
    }
    this.stopping = true;
    clearTimeout(this.firstClient);
    this.log('stopping', { reason: 'disconnected by the user' });
    this.state();
    const exit = await this.closeBridge();
    const unconfirmed = !exit ? "the Claude bridge on this machine didn't exit, even after SIGTERM"
      : exit.forced ? 'the Claude bridge on this machine only ended after SIGTERM, so its Claude CLI may not have stopped'
      : exit.code !== 0 || exit.signal !== null ? `the Claude bridge on this machine exited with ${exit.signal ?? `code ${exit.code}`}` : null;
    answer(unconfirmed ? { stopped: null, reason: unconfirmed } : { stopped: true, exit: { code: exit.code, signal: exit.signal } });
    const finish = () => { clearTimeout(timer); this.finish('disconnected by the user'); };
    const timer = setTimeout(finish, CLIENT_CLOSE_MS);
    if (socket.destroyed) finish();
    else socket.once('close', finish);
  }

  /** Denies every approval this host knows is waiting, never allows one. */
  async denyPending() {
    for (const requestId of [...this.pending.keys()]) {
      if (this.client || this.holding || this.denying?.has(requestId)) continue;
      (this.denying ??= new Set()).add(requestId);
      try {
        await this.request({ op: 'respond', requestId, decision: 'deny', message: DENY_MESSAGE });
        this.log('denied', { requestId });
      } catch (error) {
        this.log('denyFailed', { requestId, error: String(error?.message || error).slice(0, 200) });
      }
      this.pending.delete(requestId);
      this.denying.delete(requestId);
    }
  }

  /** No client, and none will come back: deny what waits for one (also what
   * is asked later), let the turn end, then stop. An approval the bridge
   * counts but never announced cannot be named to deny; the turn is then
   * interrupted, once. */
  async whileDetached() {
    if (!this.started) return this.shutdown('client left before a session started');
    let unnamed = 0;
    let interrupted = false;
    while (!this.client && !this.stopping) {
      await this.denyPending();
      if (this.client) return;
      const status = await this.status();
      this.state({ busy: busy(status), turnId: status?.turnId ?? null });
      if (!busy(status)) return this.shutdown('idle without a client');
      unnamed = status?.pendingCount && !this.pending.size ? unnamed + 1 : 0;
      if (unnamed >= 2 && !interrupted) {
        interrupted = true;
        this.log('interrupting', { reason: 'an approval no one can answer', pendingCount: status.pendingCount });
        await this.request({ op: 'interrupt' }).catch(error => this.log('interruptFailed', { error: String(error?.message || error).slice(0, 200) }));
      }
      await new Promise(resolve => setTimeout(resolve, IDLE_POLL_MS));
    }
  }

  /** A protocol 2 client went without a goodbye (YN-279): nothing is
   * answered for it. The turn goes on; once the bridge is idle it is closed,
   * its frames kept. After HOLD_MS, as for protocol 1. */
  async hold() {
    if (!this.started && !this.bridgeEnded) return this.shutdown('client left before a session started');
    this.holding = true;
    this.state({ busy: true });
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => {
      if (this.client || this.stopping) return;
      this.log('holdExpired');
      this.holding = false;
      this.detachedWork = this.whileDetached();
    }, this.holdMs);
    while (!this.client && !this.stopping && this.holding && this.bridge) {
      const status = await this.status();
      if (this.client || !this.holding) return;
      this.state({ busy: busy(status), turnId: status?.turnId ?? null });
      if (idle(status) && !this.pending.size) {
        this.log('closingIdle', { reason: 'idle without a client' });
        await this.closeBridge({ keep: true });
        this.ended('idle without a client');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, IDLE_POLL_MS));
    }
  }

  /** Its bridge is gone while a client is away: its frames stay for it. */
  ended(reason) {
    this.bridgeEnded = true;
    this.started = false;
    this.pending.clear();
    this.log('bridgeEnded', { reason, frames: this.frames.length });
    this.state({ busy: false });
  }

  /** Ends the bridge: its stdin first, SIGTERM if it hasn't exited after
   * BRIDGE_EXIT_MS. Returns how it exited (`forced` once SIGTERM was sent),
   * or null if no exit was seen. */
  async closeBridge({ keep = false } = {}) {
    const child = this.bridge;
    if (!child) return null;
    this.bridge = null;
    const exited = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve({ code: child.exitCode, signal: child.signalCode })
      : new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    const within = ms => Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(null), ms))]);
    child.stdin.end();
    let exit = await within(BRIDGE_EXIT_MS);
    if (!exit) {
      child.kill('SIGTERM');
      exit = await within(BRIDGE_KILL_MS);
      if (exit) exit = { ...exit, forced: true };
    }
    this.started = false;
    this.pending.clear();
    if (!keep) {
      this.frames = [];
      this.frameBytes = 0;
    }
    this.log('bridgeClosed', { exited: !!exit });
    return exit;
  }

  async shutdown(reason) {
    if (this.stopping) return;
    this.stopping = true;
    clearTimeout(this.firstClient);
    clearTimeout(this.holdTimer);
    this.log('stopping', { reason });
    await this.closeBridge();
    this.finish(reason);
  }

  finish(reason) {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.holdTimer);
    this.client?.destroy();
    this.client = null;
    this.server?.close();
    rmSync(this.socketPath, { force: true });
    this.state({ stopped: true, reason });
    this.exit(0);
  }
}

function defaultSpawn(bridge) {
  return spawn(process.execPath, [bridge], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
}

// Run as a program, not imported. Both paths resolved: Node gives the module
// its real path, while argv names it as started, which a symbolic link in
// the home folder or data root changes (macOS: /tmp is /private/tmp).
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [mode, root] = process.argv.slice(2);
  if (mode !== 'serve' || !root) {
    console.error('Usage: node remote-host.mjs serve <private runtime dir>');
    process.exit(2);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  // Installed under claude-runtime/<digest>/ (remote_helper.py claude_runtime_dir).
  const host = new RemoteHost({ root, bridge: join(here, 'bridge.mjs'), runtime: basename(here) });
  process.on('SIGTERM', () => host.shutdown('SIGTERM'));
  host.listen().catch(error => {
    host.log('listenFailed', { error: String(error?.message || error).slice(0, 300) });
    process.exit(1);
  });
}
