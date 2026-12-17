// YN-285 lab: a pass-through between Core and a Claude bridge. Core runs it
// as its bridge (YUZUNO_CLAUDE_BRIDGE); it starts the bridge named by
// YN285_BRIDGE_TARGET and passes every line both ways unchanged. It appends
// to YN285_BRIDGE_LOG which ops Core sent, in order, and how each job_waits
// was answered: op names, versions, Core runs and Job IDs only. A start
// carries the Workspace MCP token, so no command is ever logged whole.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const target = process.env.YN285_BRIDGE_TARGET;
const log = process.env.YN285_BRIDGE_LOG;
if (!target || !log) throw new Error('YN285_BRIDGE_TARGET and YN285_BRIDGE_LOG are required');
const child = spawn(process.execPath, [target, ...process.argv.slice(2)], { stdio: ['pipe', 'pipe', 'inherit'] });
const note = entry => appendFileSync(log, `${JSON.stringify({ at: Date.now(), bridge: child.pid, target, ...entry })}\n`);
const waits = new Set();

function lines(stream, each) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      each(line);
    }
  });
}

const parsed = line => { try { return JSON.parse(line); } catch { return null; } };

note({ started: true });
lines(process.stdin, line => {
  const command = parsed(line);
  if (command?.op === 'job_waits') {
    waits.add(String(command.id));
    note({ op: 'job_waits', id: command.id, coreRun: command.coreRun, version: command.version,
      jobs: Array.isArray(command.jobs) ? command.jobs.map(job => job?.id) : null });
  } else if (command) {
    note({ op: command.op, id: command.id, ...(command.op === 'send' ? { turnId: command.turnId } : {}) });
  }
  child.stdin.write(`${line}\n`);
});
lines(child.stdout, line => {
  const frame = parsed(line);
  if (frame?.type === 'response' && waits.has(String(frame.id))) {
    note({ answered: frame.id, result: frame.result, error: frame.error });
  }
  process.stdout.write(`${line}\n`);
});
process.stdin.on('end', () => child.stdin.end());
child.on('exit', (code, signal) => {
  note({ exited: code, signal });
  process.exit(code ?? 1);
});
for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => child.kill(name));
