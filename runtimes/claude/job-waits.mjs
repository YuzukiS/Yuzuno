// A Bash or Monitor call that only waits for one of this Agent's own
// unfinished Jobs is refused before it starts (YN-285, R-103): Core mails the
// Agent that Job's outcome, so a shell waiting for it would be a second waiter
// whose end wakes Claude again. Core sends the list (`job_waits`,
// core/src/claude_job_waits.rs): each Job's ID, its run's ID and the files it
// declared, joined to its cwd, where this machine's shell finds them by that
// path. A Job leaves the list when it ends.
//
// A call is refused only when a wait in its command names such a Job: a loop
// that sleeps and names one of its IDs or files, a follow (`tail -f`) or a
// file watch on one, or a `sleep` before a read of one. The description is
// never read: Claude writes it. Without a list (an older Core, a runtime not
// yet told, a reconnect) nothing is refused, nor is a wait for anything else
// (a service, a build, a subprocess, another Agent's Job), nor a read without
// a wait.
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Core sends at most these (claude_job_waits.rs MAX_JOBS, MAX_FILES).
const MAX_JOBS = 256;
const MAX_FILES = 64;
const UNFINISHED = new Set(['queued', 'waiting', 'starting', 'running', 'cancelling']);
// The shortest ID prefix that names a Job: the 8 characters Core itself
// shows a Job or run by (core/src/jobs/runs.rs, `&id[..8]`).
const MIN_ID_PREFIX = 8;
// A command longer than this is not read (Bash takes far shorter ones).
const MAX_COMMAND_CHARS = 64 * 1024;
// Jobs one refusal names; its reason stays within the bridge's deny budget.
const MAX_NAMED = 3;

/** Commands that hold a loop until something happens. */
const DELAYS = new Set(['sleep', 'inotifywait']);
/** Commands that wait for a file to change. */
const WATCHERS = new Set(['inotifywait', 'fswatch']);
/** Commands that run the command after their options. */
const WRAPPERS = new Set(['timeout', 'nice', 'ionice', 'stdbuf', 'env', 'nohup', 'exec', 'command', 'builtin', 'time', 'setsid']);
/** Words after which a command starts. */
const STARTERS = new Set(['if', 'then', 'else', 'elif', 'do', '!', '{', 'while', 'until']);
/** A quoted script's first word read as a command: `sh -c 'until …'`. */
const QUOTED_COMMANDS = new Set(['while', 'until', 'for', 'sleep', 'tail', 'inotifywait', 'fswatch', 'watch', 'timeout', 'cd']);
/** Commands whose operands may set a variable. */
const DECLARES = new Set(['export', 'local', 'declare', 'readonly']);
const OPERATORS = new Set([';', '&', '|', '(', ')', '<', '>', '\n', '`']);

/**
 * Core's list, checked: { version, jobs: [{ id, runId, stage, name, status,
 * files, parents }] }, files and their folders as named and as they resolve
 * on this machine.
 */
export function jobWaitsList(command) {
  const { version, jobs, coreRun = null } = command ?? {};
  if (!Number.isSafeInteger(version) || version < 1 || !Array.isArray(jobs) || jobs.length > MAX_JOBS
    || (coreRun !== null && !(typeof coreRun === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(coreRun)))) {
    throw new Error('Invalid Job wait list');
  }
  const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
  return {
    coreRun,
    version,
    jobs: jobs.map(job => {
      if (!job || typeof job !== 'object' || !UUID.test(job.id ?? '') || (job.runId !== undefined && !UUID.test(job.runId))
        || !UNFINISHED.has(job.status) || (job.name !== undefined && job.name !== null && typeof job.name !== 'string')
        || (job.stage !== undefined && job.stage !== null && !text(job.stage, 200))
        || !Array.isArray(job.files) || job.files.length > MAX_FILES
        || !job.files.every(file => text(file, 4096) && isAbsolute(file))
        || (job.files.length > 0 && !(text(job.cwd, 4096) && isAbsolute(job.cwd)))) {
        throw new Error('Invalid Job wait list');
      }
      const files = new Set(job.files.flatMap(file => variants(resolve(file))));
      // A file's own folder, but for the Job's cwd: watching the whole
      // working folder is no wait for this Job alone.
      const cwd = job.files.length ? new Set(variants(resolve(job.cwd))) : new Set();
      return { id: job.id.toLowerCase(), runId: job.runId?.toLowerCase(), stage: job.stage ?? null,
        name: (job.name ?? '').slice(0, 120), status: job.status, files,
        parents: new Set([...files].map(file => dirname(file)).filter(folder => !cwd.has(folder))) };
    }),
  };
}

/** A path as named and, where that differs, through the symbolic links of its existing part. */
function variants(path) {
  const real = realPath(path);
  return real === path ? [path] : [path, real];
}
function realPath(path) {
  const rest = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync(current), ...rest);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

/** Words and operators. Quotes are dropped: a quoted script reads as the commands it runs. */
function lex(command) {
  const tokens = [];
  let word = '';
  let quoted = false;
  const flush = () => {
    if (word) tokens.push({ word, quoted });
    word = '';
    quoted = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\') {
      if (command[i + 1] !== '\n') word += command[i + 1] ?? '';
      i++;
    } else if (c === '"' || c === "'") {
      // A quoted script's first word may start a command (QUOTED_COMMANDS).
      if (!word) quoted = true;
    } else if (c === '$' && command[i + 1] === '{') {
      const end = command.indexOf('}', i);
      const stop = end < 0 ? command.length : end + 1;
      word += command.slice(i, stop);
      i = stop - 1;
    } else if (c === '$' && command[i + 1] === '(') {
      flush();
      tokens.push({ op: '(' });
      i++;
    } else if (c === '#' && !word) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
    } else if (c === '\n' || OPERATORS.has(c)) {
      flush();
      tokens.push({ op: c });
    } else if (/\s/.test(c)) {
      flush();
    } else {
      word += c;
    }
  }
  flush();
  return tokens;
}

/** The simple commands and loops of a command line, each word with what it resolves to. */
function parse(command, cwd, home) {
  const vars = new Map([['HOME', home]]);
  let dir = cwd;
  const commands = [];
  const loops = [];
  const open = [];
  const words = [];
  let current = null;
  let expect = true;
  let wrapped = false;
  let redirect = false;
  const expand = value => {
    const expanded = value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (match, braced, bare) => {
      const name = braced ?? bare;
      if (name === 'PWD') return dir ?? match;
      return vars.get(name) ?? match;
    });
    return expanded.startsWith('~/') || expanded === '~' ? join(home, expanded.slice(1)) : expanded;
  };
  const add = (word, owner) => {
    const entry = { index: words.length, raw: word, value: expand(word), dir, owner, loops: [...open] };
    words.push(entry);
    owner?.words.push(entry);
    return entry;
  };
  for (const token of lex(command)) {
    if (token.op) {
      if (token.op === '<' || token.op === '>') {
        redirect = true;
        continue;
      }
      current = null;
      expect = true;
      wrapped = false;
      redirect = false;
      continue;
    }
    const { word } = token;
    if (redirect) {
      redirect = false;
      add(word, current);
      continue;
    }
    if (!expect && token.quoted && QUOTED_COMMANDS.has(word)) {
      current = null;
      expect = true;
      wrapped = false;
    }
    if (!expect) {
      const entry = add(word, current);
      if ((current?.name === 'cd' || current?.name === 'pushd') && current.words.length === 1) {
        entry.dir = current.from;
        dir = entry.value === '-' || !current.from ? null : resolve(current.from, entry.value);
      }
      const declared = DECLARES.has(current?.name) && /^([A-Za-z_]\w*)=(.*)$/.exec(word);
      if (declared) vars.set(declared[1], expand(declared[2]));
      continue;
    }
    const assignment = /^([A-Za-z_]\w*)=(.*)$/.exec(word);
    if (assignment) {
      vars.set(assignment[1], expand(assignment[2]));
      add(assignment[2], null);
      continue;
    }
    if (word === 'while' || word === 'until' || word === 'for' || word === 'select') {
      const loop = { start: words.length, end: Infinity, delay: false };
      loops.push(loop);
      open.push(loop);
      // A for loop's header names words, not a command.
      if (word === 'for' || word === 'select') {
        current = { name: word, words: [] };
        expect = false;
      }
      continue;
    }
    if (word === 'done') {
      const loop = open.pop();
      if (loop) loop.end = words.length;
      expect = false;
      current = null;
      continue;
    }
    if (STARTERS.has(word)) continue;
    if (word === 'fi' || word === 'esac' || word === '}') {
      expect = false;
      current = null;
      continue;
    }
    if (wrapped && (word.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(word))) {
      add(word, null);
      continue;
    }
    if (WRAPPERS.has(word)) {
      wrapped = true;
      continue;
    }
    current = { name: basename(word), words: [] };
    commands.push(current);
    expect = false;
    wrapped = false;
    const entry = add(word, null);
    entry.command = current;
    if (DELAYS.has(current.name)) for (const loop of open) loop.delay = true;
    if (current.name === 'cd' || current.name === 'pushd') {
      // `cd` alone goes home; its operand, once read, is the folder after it.
      current.from = dir;
      dir = home;
    }
  }
  return { words, commands, loops };
}

/** The Jobs `entry` names: by an ID or an ID's prefix, or by one of its files (`parents`: or that file's folder). */
function named(entry, list, parents = false) {
  const found = new Set();
  for (const match of entry.raw.toLowerCase().matchAll(/(?<![0-9a-f-])[0-9a-f][0-9a-f-]*(?![0-9a-f-])/g)) {
    const id = match[0].replace(/-+$/, '');
    if (id.length < MIN_ID_PREFIX || id.length > 36) continue;
    for (const job of list.jobs) {
      if (job.id.startsWith(id) || job.runId?.startsWith(id)) found.add(job);
    }
  }
  for (const path of paths(entry)) {
    for (const job of list.jobs) {
      if (job.files.has(path) || (parents && job.parents.has(path))) found.add(job);
    }
  }
  return found;
}

/** What a word names as a path, as named and through symbolic links, or nothing. */
function paths(entry) {
  let value = entry.value;
  // `--output=checks/out.json`
  if (value.startsWith('-')) {
    const equals = value.indexOf('=');
    if (equals < 0) return [];
    value = value.slice(equals + 1);
  }
  if (!value || /[$*?[\]]/.test(value)) return [];
  if (!isAbsolute(value) && !entry.dir) return [];
  return variants(resolve(entry.dir ?? '/', value));
}

/** A tail that follows its file: -f, -F, --follow or a cluster with either. */
function follows(command) {
  return command.words.some(entry => entry.raw === '-f' || entry.raw === '-F' || entry.raw.startsWith('--follow')
    || /^-[A-Za-z0-9]*[fF][A-Za-z0-9]*$/.test(entry.raw));
}

/** The Jobs this command waits for, by the rules in this file's header. */
export function waitedJobs(list, command, cwd, home) {
  if (!list?.jobs?.length || typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND_CHARS) return [];
  const { words, commands, loops } = parse(command, isAbsolute(cwd ?? '') ? cwd : null, home);
  const waited = new Set();
  const take = jobs => { for (const job of jobs) waited.add(job); };
  // A loop that sleeps or blocks and names one inside it.
  for (const loop of loops) {
    if (!loop.delay) continue;
    for (const entry of words) {
      if (entry.loops.includes(loop)) take(named(entry, list));
    }
  }
  for (const command of commands) {
    if (command.name === 'tail' && follows(command)) for (const entry of command.words) take(named(entry, list));
    if (WATCHERS.has(command.name)) for (const entry of command.words) take(named(entry, list, true));
    if (command.name === 'watch') for (const entry of command.words) take(named(entry, list));
  }
  // A sleep outside any loop, then a word naming one: `sleep 600; cat out.json`.
  const sleep = words.find(entry => entry.command?.name === 'sleep' && entry.loops.length === 0);
  if (sleep) for (const entry of words.slice(sleep.index + 1)) take(named(entry, list));
  return [...waited];
}

/** What the refusal tells Claude: the Jobs, that Core mails their outcome, and what to do instead. */
export function refusal(tool, jobs) {
  const shown = jobs.slice(0, MAX_NAMED).map(job => {
    const where = job.runId ? `, stage ${job.stage ?? '?'} of run ${job.runId.slice(0, 8)}` : '';
    return `Job ${job.id.slice(0, 8)}${job.name ? ` "${job.name}"` : ''} (${job.status}${where})`;
  });
  const more = jobs.length > MAX_NAMED ? ` and ${jobs.length - MAX_NAMED} more` : '';
  const runs = jobs.some(job => job.runId);
  const first = jobs[0];
  const read = first.runId ? `job_run_get(runId=${first.runId.slice(0, 8)})` : `job_get(jobId=${first.id.slice(0, 8)})`;
  return `Yuzuno refused this ${tool} call before it started, so nothing was started: it waits for ${shown.join(', ')}${more}, `
    + 'your own unfinished work that Core tracks. Core mails you its outcome when it ends: succeeded, failed or cancelled'
    + (runs ? ' (a run: when it succeeds, when a stage ends without success and without a retry, when a stage waits for your analysis decision, or when its cancellation completes)' : '')
    + '. The mail starts your next turn once this one ends; it never enters a running turn. '
    + `With no other independent work, end your turn now, and after the mail read ${read}. `
    + 'Hand steps that need its result to Core instead of waiting: stages with needs, waitForAnalysis or afterRuns (job_run_submit). '
    + 'A command that reads these files once, without a wait loop, sleep or follow, is not refused.';
}

/** The PreToolUse answer for Bash or Monitor: refused when it waits for a Job of the list, else nothing. */
export function jobWaitDecision(list, input, cwd, home) {
  const tool = input?.tool_name;
  if (tool !== 'Bash' && tool !== 'Monitor') return {};
  const jobs = waitedJobs(list, input?.tool_input?.command, typeof input?.cwd === 'string' ? input.cwd : cwd, home);
  if (!jobs.length) return {};
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: refusal(tool, jobs) } };
}
