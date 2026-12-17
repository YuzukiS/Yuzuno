// A Bash or Monitor call that only waits for one of this Agent's own
// unfinished Jobs is refused before it starts (YN-285, R-103): Core mails the
// Agent that Job's outcome, so a shell waiting for it would be a second waiter
// whose end wakes Claude again. Core sends the list (`job_waits`,
// core/src/claude_job_waits.rs): each Job's ID, its run's ID and the files it
// declared, joined to its cwd, where this machine's shell finds them by that
// path. A Job leaves the list when it ends.
//
// A call is refused only when it waits for such a Job and does nothing else:
// a while or until loop that sleeps and names one of its IDs or files (a for
// loop: in its body), a follow (`tail -f`), a file watch or `watch` on one, or
// a `sleep` whose next step names one (`sleep 600; cat out.json`). What comes
// after the wait, such as reading and summarizing the result, is part of it.
// A call that does other work before its wait or inside its loop, or beside a
// wait it puts in the background (`&`), runs as before (`sleep 1; npm test;
// cat out.json`), and so does one that cannot be read with certainty (an
// unclosed quote, loop or group).
//
// Quoted text is one word, a path with spaces included; it is read as
// commands only where a shell runs it as a script (`bash -c '…'`, `watch
// '…'`), never as another command's argument (`printf "sleep later"`). The text
// of a here-document is not read, nor is the description: Claude writes it.
// Without a list (an older Core, a runtime not yet told, a reconnect) nothing
// is refused, nor is a wait for anything else (a service, a build, a
// subprocess, another Agent's Job), nor a read without a wait.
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
const STARTERS = new Set(['if', 'then', 'else', 'elif', '!', '{']);
/** Shells whose operand after `-c` is a script, read as the commands it runs. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh']);
/** Commands that do no work of their own beside a wait: moving, printing, testing, setting. */
const HELPERS = new Set(['sleep', 'cd', 'pushd', 'popd', 'true', 'false', ':', 'echo', 'printf', 'date', 'test', '[', '[[',
  'export', 'local', 'declare', 'readonly', 'set', 'unset', 'source', '.', 'break', 'continue', 'exit', 'return']);
/** Commands whose operands may set a variable. */
const DECLARES = new Set(['export', 'local', 'declare', 'readonly']);
/** Operators after which the next step starts: in sequence, or beside it (`&`). */
const SEQUENCE = new Set([';', '&&', '||', '&', '\n']);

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

/**
 * Words and operators, or null where the command cannot be read with
 * certainty (an unclosed quote or substitution). Quotes make one word of what
 * they hold. A substitution (`$(…)`, `` `…` ``, `<(…)`) is its own commands
 * between the operators `$(` and `)`; every redirection is the operator `>`
 * before its target; a here-document's text is skipped.
 */
function lex(command) {
  const tokens = [];
  const heredocs = [];
  const n = command.length;
  let i = 0;
  // After a line that started here-documents, their text up to each delimiter.
  const skipHeredocs = () => {
    for (const { delimiter, tabs } of heredocs.splice(0)) {
      while (i < n) {
        let end = command.indexOf('\n', i);
        if (end < 0) end = n;
        const line = command.slice(i, end);
        i = Math.min(end + 1, n);
        if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
      }
    }
  };
  // `<<EOF`, `<<-'EOF'`: its delimiter, for skipHeredocs.
  const heredoc = () => {
    i += 2;
    const tabs = command[i] === '-';
    if (tabs) i++;
    while (command[i] === ' ' || command[i] === '\t') i++;
    let delimiter = '';
    while (i < n && !/[\s;&|<>()]/.test(command[i])) {
      const c = command[i];
      if (c === "'" || c === '"') {
        const end = command.indexOf(c, i + 1);
        if (end < 0) return false;
        delimiter += command.slice(i + 1, end);
        i = end + 1;
      } else if (c === '\\') {
        delimiter += command[i + 1] ?? '';
        i += 2;
      } else {
        delimiter += c;
        i++;
      }
    }
    if (!delimiter) return false;
    heredocs.push({ delimiter, tabs });
    return true;
  };
  // Up to `close` (`)` or a backquote), or to the end when it is null.
  const scan = close => {
    let word = '';
    let depth = 0;
    const flush = () => {
      if (word) tokens.push({ word });
      word = '';
    };
    const substitution = (skip, end) => {
      flush();
      tokens.push({ op: '$(' });
      i += skip;
      if (!scan(end)) return false;
      tokens.push({ op: ')' });
      return true;
    };
    // `${…}` and `$((…))` stay in the word as they are, for expand to read.
    const keep = () => {
      if (command[i + 1] === '{') {
        const end = command.indexOf('}', i);
        if (end < 0) return false;
        word += command.slice(i, end + 1);
        i = end + 1;
        return true;
      }
      let level = 0;
      for (let j = i + 1; j < n; j++) {
        if (command[j] === '(') level++;
        else if (command[j] === ')' && --level === 0) {
          word += command.slice(i, j + 1);
          i = j + 1;
          return true;
        }
      }
      return false;
    };
    const double = () => {
      i++;
      while (i < n) {
        const c = command[i];
        if (c === '"') {
          i++;
          return true;
        }
        if (c === '\\' && i + 1 < n && '$`"\\\n'.includes(command[i + 1])) {
          if (command[i + 1] !== '\n') word += command[i + 1];
          i += 2;
        } else if (c === '$' && (command[i + 1] === '{' || (command[i + 1] === '(' && command[i + 2] === '('))) {
          if (!keep()) return false;
        } else if (c === '$' && command[i + 1] === '(') {
          if (!substitution(2, ')')) return false;
        } else if (c === '`') {
          if (!substitution(1, '`')) return false;
        } else {
          word += c;
          i++;
        }
      }
      return false;
    };
    while (i < n) {
      const c = command[i];
      const next = command[i + 1];
      if ((close === '`' && c === '`') || (close === ')' && c === ')' && depth === 0)) {
        flush();
        i++;
        return true;
      }
      if (c === '\\') {
        if (next !== undefined && next !== '\n') word += next;
        i += 2;
      } else if (c === "'") {
        const end = command.indexOf("'", i + 1);
        if (end < 0) return false;
        word += command.slice(i + 1, end);
        i = end + 1;
      } else if (c === '$' && next === "'") {
        let j = i + 2;
        while (j < n && command[j] !== "'") j += command[j] === '\\' ? 2 : 1;
        if (j >= n) return false;
        word += command.slice(i + 2, j);
        i = j + 1;
      } else if (c === '"') {
        if (!double()) return false;
      } else if (c === '$' && (next === '{' || (next === '(' && command[i + 2] === '('))) {
        if (!keep()) return false;
      } else if ((c === '$' || c === '<' || c === '>') && next === '(') {
        if (!substitution(2, ')')) return false;
      } else if (c === '`') {
        if (!substitution(1, '`')) return false;
      } else if (c === '#' && !word) {
        while (i < n && command[i] !== '\n') i++;
      } else if (c === '\n') {
        flush();
        tokens.push({ op: '\n' });
        i++;
        skipHeredocs();
      } else if (c === '<' && next === '<' && command[i + 2] !== '<') {
        flush();
        if (!heredoc()) return false;
      } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
        // `>`, `>>`, `2>&1`, `&>`, `<<<`: the target is the next word.
        flush();
        tokens.push({ op: '>' });
        i++;
        while (i < n && '<>&|'.includes(command[i])) i++;
      } else if (c === '&' || c === '|' || c === ';') {
        flush();
        if (next === c) {
          tokens.push({ op: c === ';' ? ';' : c + c });
          i += 2;
        } else {
          tokens.push({ op: c });
          i += c === '|' && next === '&' ? 2 : 1;
        }
      } else if (c === '(' || c === ')') {
        flush();
        if (close === ')') depth += c === '(' ? 1 : -1;
        tokens.push({ op: c });
        i++;
      } else if (/\s/.test(c)) {
        flush();
        i++;
      } else {
        word += c;
        i++;
      }
    }
    flush();
    return close === null;
  };
  return scan(null) ? tokens : null;
}

/**
 * The simple commands, loops and steps of a command line, each word with what
 * it resolves to, or null where it cannot be read with certainty. A step is
 * what runs between `;`, `&&`, `||`, `&` or a line's end; `ends` has the
 * operator that ended each.
 */
function parse(command, cwd, home) {
  let tokens = lex(command);
  if (!tokens) return null;
  const vars = new Map([['HOME', home]]);
  let dir = cwd;
  const commands = [];
  const loops = [];
  const open = [];
  const words = [];
  const frames = [];
  const ends = [];
  let step = 0;
  let stepUsed = false;
  let depth = 0;
  let current = null;
  let expect = true;
  let wrapped = false;
  let redirect = false;
  let script = false;
  const expand = value => {
    const expanded = value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (match, braced, bare) => {
      const name = braced ?? bare;
      if (name === 'PWD') return dir ?? match;
      return vars.get(name) ?? match;
    });
    return expanded.startsWith('~/') || expanded === '~' ? join(home, expanded.slice(1)) : expanded;
  };
  // A for loop's header names words, not what it waits for: only its body counts.
  const inside = () => open.filter(loop => loop.counts);
  const add = (word, owner) => {
    const entry = { index: words.length, raw: word, value: expand(word), dir, owner, step, loops: inside() };
    words.push(entry);
    owner?.words.push(entry);
    stepUsed = true;
    return entry;
  };
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    if (token.op) {
      const { op } = token;
      if (op === '>') {
        redirect = true;
        continue;
      }
      if (op === '$(' || op === '(') {
        frames.push({ op, current, dir });
        if (op === '$(') depth++;
      } else if (op === ')' && frames.length) {
        const frame = frames.pop();
        // A subshell's `cd` stays in it.
        dir = frame.dir;
        if (frame.op === '$(') depth--;
        // Back in the command a substitution is a word of; after a group, its redirections.
        current = frame.op === '$(' ? frame.current : null;
        expect = false;
        wrapped = false;
        redirect = false;
        script = false;
        continue;
      } else if (SEQUENCE.has(op) && depth === 0 && stepUsed) {
        ends[step] = op;
        step++;
        stepUsed = false;
      }
      current = null;
      expect = true;
      wrapped = false;
      redirect = false;
      script = false;
      continue;
    }
    const { word } = token;
    if (redirect) {
      redirect = false;
      add(word, current);
      continue;
    }
    if (!expect) {
      if (script && !/^[-+]/.test(word)) {
        // A shell's script: its own commands, as a group of them.
        script = false;
        const inner = lex(word);
        if (!inner) return null;
        current.script = true;
        tokens = [...tokens.slice(0, t + 1), { op: '(' }, ...inner, { op: ')' }, ...tokens.slice(t + 1)];
        continue;
      }
      if (current?.name === 'watch' && /\s/.test(word)) {
        // `watch '…'` runs its quoted command through a shell.
        const inner = lex(word);
        if (!inner) return null;
        for (const part of inner) if (part.word) add(part.word, current);
        continue;
      }
      const entry = add(word, current);
      if (SHELLS.has(current?.name) && /^-[A-Za-z]*c[A-Za-z]*$/.test(word)) script = true;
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
      const loop = { start: words.length, end: Infinity, endStep: null, delay: false, counts: word === 'while' || word === 'until' };
      loops.push(loop);
      open.push(loop);
      stepUsed = true;
      if (!loop.counts) {
        current = { name: word, words: [] };
        expect = false;
      }
      continue;
    }
    if (word === 'do') {
      const loop = open.findLast(each => !each.counts);
      if (loop) loop.counts = true;
      continue;
    }
    if (word === 'done') {
      const loop = open.pop();
      if (loop) {
        loop.end = words.length;
        loop.endStep = step;
      }
      stepUsed = true;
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
    current = { name: basename(word), words: [], step, depth, loops: inside() };
    commands.push(current);
    expect = false;
    wrapped = false;
    const entry = add(word, null);
    entry.command = current;
    current.start = entry.index;
    if (DELAYS.has(current.name)) for (const loop of open) loop.delay = true;
    if (current.name === 'cd' || current.name === 'pushd') {
      // `cd` alone goes home; its operand, once read, is the folder after it.
      current.from = dir;
      dir = home;
    }
  }
  // An unclosed loop or group: the shell would not run it as read here.
  if (open.length || frames.length) return null;
  return { words, commands, loops, ends };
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
  let parsed;
  try {
    parsed = parse(command, isAbsolute(cwd ?? '') ? cwd : null, home);
  } catch {
    // Too deeply nested to read: nothing is refused.
    return [];
  }
  if (!parsed) return [];
  const { words, commands, loops, ends } = parsed;
  const cache = new Map();
  const names = entry => {
    if (!cache.has(entry)) cache.set(entry, named(entry, list));
    return cache.get(entry);
  };
  const stepEnd = new Map();
  for (const entry of words) stepEnd.set(entry.step, entry.index + 1);
  const stepNames = new Map();
  // The Jobs a step names: by any word of it, its substitutions' included.
  const stepJobs = step => {
    if (!stepNames.has(step)) {
      stepNames.set(step, new Set(words.filter(entry => entry.step === step).flatMap(entry => [...names(entry)])));
    }
    return stepNames.get(step);
  };
  const waits = [];
  const waiters = new Set();
  // A wait ends where its last word is; `start` is its first command's word.
  const wait = (start, end, step, jobs, by) => {
    if (!jobs.size) return;
    waits.push({ start, end: end ?? start + 1, background: ends[step] === '&', jobs });
    if (by) waiters.add(by);
  };
  // A loop that sleeps or blocks and names one inside it.
  for (const loop of loops) {
    if (!loop.delay) continue;
    wait(loop.start, loop.end, loop.endStep, new Set(words.filter(entry => entry.loops.includes(loop)).flatMap(entry => [...names(entry)])));
  }
  for (const command of commands) {
    const end = stepEnd.get(command.step);
    if (command.name === 'tail' && follows(command)) wait(command.start, end, command.step, new Set(command.words.flatMap(entry => [...names(entry)])), command);
    if (WATCHERS.has(command.name)) wait(command.start, end, command.step, new Set(command.words.flatMap(entry => [...named(entry, list, true)])), command);
    if (command.name === 'watch') wait(command.start, end, command.step, new Set(command.words.flatMap(entry => [...names(entry)])), command);
    // A sleep outside any loop whose next step names one: `sleep 600; cat out.json`.
    // Behind `&` it holds nothing up; with other work next, it waits for no Job.
    if (command.name === 'sleep' && !command.loops.length && command.depth === 0 && ends[command.step] && ends[command.step] !== '&') {
      const next = command.step + 1;
      wait(command.start, stepEnd.get(next), next, stepJobs(next));
    }
  }
  if (!waits.length) return [];
  // The call's own work: a command outside any substitution that is no
  // helper, no wait and no shell running a script, in a step that names none
  // of these Jobs.
  const work = commands.filter(command => command.depth === 0 && !command.script && !HELPERS.has(command.name)
    && !waiters.has(command) && !stepJobs(command.step).size);
  const waited = new Set();
  for (const { end, background, jobs } of waits) {
    // Work before the wait or inside it, or any beside a wait in the background:
    // the call is more than a wait.
    if (work.some(command => command.start < end || background)) continue;
    for (const job of jobs) waited.add(job);
  }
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
