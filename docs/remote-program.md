# The remote program behind Home's machine card

Home's machine card shows a row for each registered SSH machine: whether its
remote session is online, and its CPU, memory, data folder space and platform.
The card reads `GET /api/machine-live`; that read is also what asks Core to
open a session on each machine. Nothing else on Home connects to them.

This is S1 of the remote-machines design: a read-only status row. It is not
how Jobs, Claude, Codex or MCP reach a machine, and it starts no work there.
Since S2 the same session also helps remote Jobs: while a Job holds its slot
on the machine, it tells Core when that attempt's record files change, so
Core checks the attempt sooner (see [Remote Jobs](#remote-jobs)), and while a
Job there asks for a GPU it reads that machine's GPUs (see [GPUs](#gpus)).

## When it connects

- The machine card is expanded and the page is visible. Collapsing it, hiding
  the tab, or leaving Home stops the read at once: the page aborts its request
  and sends nothing more.
- Core counts the last read as interest and closes the session 60 seconds
  after it. The page does not send a separate stop.
- Each read is one request at a time: the next starts about 2 seconds after the
  previous answer ends. Core starts a session on a machine the first time it is
  asked about it and it may start one.
- A remote Job on the machine whose start was sent and that holds its slot
  also keeps a session there, with Home closed. Core starts one when it may
  (by the same rules as for Home, below), keeps it while such Jobs run there,
  and closes it 60 seconds after the last one ends, unless Home still reads.

There is no port, no daemon and no service left behind. The session is a child
of Core's SSH process: OpenSSH in batch mode with the machine's own
configuration and keys, with all forwarding disabled. Its only channel is
stdin/stdout, one JSON object per line. Nothing listens on the machine, and on
a normal exit nothing survives the connection except the program file below.
A filesystem call that does not return can leave the program blocked; see
Limits.

## The program file

- The program is uploaded only when `<data root>/remote/bin/<digest>.py` is
  missing or does not match its digest. An existing matching file is left in
  place; every connection verifies it before starting the program.
- `<digest>` is the SHA-256 of the file exactly as installed. The file is the
  fixed header `# yuzuno-remote protocol 1` plus the session source; on this
  Core it is 49,748 bytes (measured from the current source, not an estimate).
- The `remote/bin` directory is created `0700`, the file is written `0600`, and
  it is replaced atomically.
- Every connection hashes the file that is already there and reuses it only if
  it matches. A wrong or partial file is replaced. An old Core version's file
  stays where it is; nothing deletes it by itself.
- To remove a program file, delete that exact `<digest>.py` under the
  machine's data root. Removing files is a manual step: Core does not clean up
  old digests, and the automatic cleanup that was cancelled (#880) is not
  restored. Removing the file only means the next connection uploads it again.

The program runs as the machine's account, and writes nothing but that file.
It reports only public facts: the platform, its Python version, a hash of the
machine id, a hash of the account and data root, the readings shown on the
card, which of the Job attempts Core named changed, and, while a Job there
asks for a GPU, that machine's GPU readings. It never reports the hostname,
user, paths or credentials. The card still says the GPU is "not enabled".

## When a session ends

A session ends cleanly when the program says goodbye after its own cleanup,
standard output is read to its end, and OpenSSH exits with status 0. Only that
counts as clean. Core then waits for the next interest; the card stays online
as long as complete answers arrive, and shows offline when none has for 30
seconds.

## One session per account and data root

Before it runs the program, the boot step takes an exclusive lock on
`<data root>/remote/session.lock` (a private file of the account). The
program keeps that lock for as long as it runs; no child it starts inherits
it. A second session for the same account and data root is refused at once
while the first runs: as `session_running` when the first is an earlier
session of the same Core, which ends by itself within its 30-second silence
limit, and as `root_in_use` when it belongs to another Core. Both are
retried on the backoff below; the card names which one it is. For two Cores
to read one machine at the same time, give each its own data root.

A data root whose file system cannot lock at all runs the program without
the lock, as before; its hello says so, and its sessions follow the older,
stricter rules below.

## When a session is started again

These are retried by themselves, while the card is open or a remote Job is
held on the machine. The wait starts at 1 second, doubles, and stops at 60
seconds; the card shows why and when it retries:

- OpenSSH reporting that it could not connect or resolve the host
  (connection refused, timed out, no route, network unreachable, host down, or
  a DNS failure).
- The session lock held by another session (`session_running`,
  `root_in_use`).
- A lost connection to a program that said it held the lock (`link_lost`):
  OpenSSH losing the connection (a reset, a closed connection, its 30-second
  keep-alive limit), Core's own 30-second silence limit or a stalled write,
  or the program ending by itself when its input ended or Core went silent.
  For example a sleeping laptop, a network change or a restarted router. The
  lock makes sure the new session never runs beside the old one, so remote
  GPU readings resume without a manual check, and queued GPU Jobs there start
  once a reading at most 60 seconds old has arrived again.

Every other end stops that machine until someone acts:

- Authentication failure, a changed host key, a missing or too-old
  `python3`, an unsupported platform, an unsafe data root, a failed upload or
  start, or a protocol or version mismatch.
- A program that said in its goodbye that part of it was stuck (a disk read,
  a child): a new session could add another stuck process.
- An unrecognised end of a session that never said hello, or whose program
  could not take the lock: Core cannot confirm that program has exited, and
  starting another could run two. So is a machine still connecting that is
  closed (the card folded, the page hidden, or Core stopping).
- A session started again that reaches another machine or account
  (`host_changed`): its hello names another machine id hash or account key
  than the first session on that target and data root. Nothing it says is
  used, so no other machine's GPUs are read for this one.

To start a stopped machine again, open its page in Settings → Machines and
make a check succeed, or change its target or data root, or restart Core. A
later `/api/machine-live` read alone does not clear a stopped session, nor do
the remote Jobs that run there: they are checked every 10 seconds meanwhile.
Nor does an automatic check (`POST /api/machines/{id}/auto-check`, one a
page makes by itself): it reads and records the machine as the user's check
does, joining one already running of the machine as stored, but only the
user's check (`POST /api/machines/{id}/check`) starts a stopped machine
again.
A Job that was already running on the machine is not affected by any of
this: its supervisor runs without the session, and Core checks the same
attempt again when it can.

A change to a machine's `contained` or Codex setting does not restart its
session. Another machine with the same account and data root is marked as the
same machine on the card, but it never shares a session, and changing one does
not restart the other.

## Limits

- A data root on a file system that does not answer can leave the remote
  program stuck in the kernel until that read returns. The card shows what it
  has; the session cannot be interrupted from Core. A stuck program keeps the
  session lock, so later sessions are refused as `session_running` until it
  exits; the card keeps saying so. On a file system without locks, an earlier
  blocked process is neither cleaned up nor tracked after a manual check and
  a new connection, and no bound is promised on how many may remain.
- The macOS memory figure is an estimate (free, speculative and inactive
  pages), and differs from Linux's `MemAvailable`. The card marks it
  "estimated".
- This was tested on Linux and against a local OpenSSH server; it has not been
  run on a real macOS or Windows machine. The S1 Core side was tested on Linux.
- The GPU readings were tested only with a stand-in for `nvidia-smi`, never
  on a real remote NVIDIA machine.

## Remote Jobs

While remote Jobs hold their slots on the machine, Core names their attempts
(job and attempt ids, at most 64) to the session. Every 2 seconds the program
reads, without opening, following or writing anything, the metadata of each
attempt's fixed record files in `<data root>/jobs/<job>/<attempt>/` (`intent`,
`launching`, `started`, `limits`, `stopping`, `cancel`, `paused`, `resumed`,
`artifacts`, `result`, `fenced`, `supervisor`, each `.json`): whether it
exists, its inode, size and modification time. A folder on the way that is a
link is not read through. Every 2 seconds it then reports which attempts
changed since its last report; a report that is lost is repeated in the next.

Core then asks the Jobs helper about those attempts at once. The report never
says what an attempt's state is, and an attempt not named by Core is ignored
whatever a report says. A scan that does not return within 5 seconds is
reported as unanswered, and no second one starts while it hangs; a hung scan
makes the session's exit unclean, as a hung disk read does.

## GPUs

While a Job on the machine asks for a GPU, queued or holding its slot, Core
keeps the session open and asks it to read the machine's NVIDIA GPUs, the
same way Core reads its own host (one `nvidia-smi … -l 5` child, read as it
prints). The program then runs exactly one such child; it never starts
another while one runs, and it ends and reaps it when Core turns the
readings off (no GPU Job there any more), when the session closes, and on
any exit. Each complete reading (every device's UUID, name, memory and
utilization) goes to Core.

- The tool is the one on the account's PATH, else WSL's
  `/usr/lib/wsl/lib/nvidia-smi`; nothing is run to look for it. Without it
  the program says so. On a Mac nothing is looked for: a Mac has no NVIDIA
  GPU.
- A child that gives no complete reading for 16 seconds (three periods and a
  second) is ended: TERM, then KILL 3 seconds later. One that never gave a
  reading is not started again for 60 seconds; after one that did, it waits
  1 second, doubling up to 60.
- This is the one exception to Core's rule that only its own GPU sampler runs
  `nvidia-smi`, chosen by the user for remote GPU Jobs. Another Core or
  Workspace on the same account and data root is refused its session while
  this one holds the lock (above); one with another data root starts its own
  child.
  Under WSL, each new child leaks a little Windows driver memory until a
  reboot, as on Core's own host, which is why only one runs and only while
  needed.

## What it does not change

Jobs and Agents on a remote machine still use their own connection path: the
fixed helper, its own SSH command, and its own checks. Every action on a Job
and its every state still come from the helper; the session only makes Core
ask sooner. Whether either can run on a machine is decided by that path's
check, not by this card. A remote session that cannot start affects only its
row on Home and how often that machine's Jobs are checked.

The design and its known limits are kept with the Tasks that implement it
(YN-83 for S1; YN-188 for the remote Jobs part of S2).
