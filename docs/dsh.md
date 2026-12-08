# DeepSeek Harness (dsh) Agents

Core can run an Agent on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
(`dsh`), DeepSeek's own agent CLI, as a fourth harness beside Codex, Claude Code
and OpenCode. Core drives dsh through its Agent Client Protocol interface
(`dsh --profile acp`): JSON-RPC over the process's standard input and output,
which dsh documents for programs that control it. Each dsh Agent has a dsh
process and a folder of its own. dsh Agents run on the Core host only, with a
DeepSeek [routing key](executor-routing.md#routing-keys). The design is
YN-119 v1 (§3, §4); the code is `core/src/dsh.rs` (the process) and
`core/src/dsh_agent.rs` (the Agent).

## Installing dsh

Install dsh yourself on the Core host, as you install Codex or OpenCode:
`npm i -g @deepseek-ai/dsh@latest`. It needs Node.js 24.9 or newer. Core never
installs or updates it. Core starts the program named by `YUZUNO_DSH_BIN`,
else `dsh` on its `PATH`. A Core that the desktop app starts again keeps the
`YUZUNO_DSH_BIN` it last started with.

dsh is a developer preview, and every release so far is a pre-release. Core
reads `dsh --version` at each start and judges it by its version line
(`core/src/dsh.rs`):

| dsh | What Core does |
|---|---|
| Unreadable, or older than **0.2.2-rc.1** (`MIN`) | Refuses to start it, and says to update: `npm i -g @deepseek-ai/dsh@latest` |
| In line **0.2**, up to **0.2.2-rc.5** (`VERIFIED`) | Starts it |
| In line 0.2, newer than 0.2.2-rc.5 | Starts it, and notes that it is newer than the verified one |
| A newer line (0.3, 1.x) | Starts it only if every start check below passes, and notes that it is an unverified new line |

`/api/workspace` says whether this Core can start dsh, as
`dsh: {available, version, label}`. The web offers dsh only while `available`
is true. The Machines page (the Core host's check) and the desktop app's local
check show dsh's version where they show Codex's and Claude Code's. Reading
it (`dsh --version`) writes no file, not even under a new home. A daily
workflow, [`dsh-contract.yml`](../.github/workflows/dsh-contract.yml), checks
npm's `latest` and `next` dsh against what Core relies on.

## A dsh Agent

**Making one.** Choose **DeepSeek Harness** in the new Agent dialog, on this
Core host, with a DeepSeek routing key and a permission level. The API is
`POST /api/agents` with `harness: "dsh"`, `machineId: "local"`,
`runtimeProfile: {kind: "apiKey", keyId}` and `permissionLevel` (`ask`,
`auto` or `full`; Ask you first when none is given). A model and a reasoning
effort are optional. Without a DeepSeek key dsh doesn't start, and Core says
so: "dsh needs a DeepSeek key: Settings → Routing keys". dsh is never the
default harness for new Agents.

**Executors.** A dsh executor gets its key from a routing candidate
(`harness: "dsh"` with a DeepSeek `apiKey` credential), so a template must
follow routing to start one. A dispatch from a fixed dsh template that routing
gives no key is refused before any executor exists (`dsh_needs_key`). Routing
treats dsh as host-only, and a spend cap can't be judged for it, because dsh
reports no API spend ([Executor routing](executor-routing.md)).

**Its process and folder.** Each start runs `dsh --profile acp --patch
<overlay.yml>` in the Agent's working folder, in a process group of its own.
Core keeps `<data>/dsh/<agent>/` (mode 0700) for it:

- `home/` is dsh's `DSH_HOME` (0700). It holds dsh's sessions, and a separate
  home means your own `~/.dsh` credentials and settings never apply to it.
  Your `~/.agents` instructions and skills still do, as Claude Code's and
  Codex's user-level ones do.
- `overlay.yml` (0600) is Core's configuration patch, rewritten at each start.
- `node-start.mjs` (0600) is a file dsh's Node loads before dsh, rewritten at
  each start too (see below).
- `home/AGENTS.md` (0600) is rewritten at each start too (see Workspace MCP).

dsh gets Core's environment without its `DSH_*` and `DEEPSEEK_*` variables,
plus `DSH_HOME`, `DSH_PERMISSION_MODE`, `DSH_TELEMETRY_DISABLED=1`, an
`--import` of `node-start.mjs` after Core's own `NODE_OPTIONS`, and the
Agent's key as `DEEPSEEK_API_KEY`. The key goes to that process only, and
the commands dsh's tools run don't see it. dsh leaves credential-shaped
variables (`*KEY*`, `*PASSWORD*`, `*SECRET*`, `*TOKEN*`) out of their
environment, by name. That is dsh's own rule, and a lab probe saw a command
at Full access run without `DEEPSEEK_API_KEY` on 0.2.2-rc.5, 0.2.2-rc.3 and
0.2.2-rc.1.

`node-start.mjs` keeps dsh's start from stalling. The first time dsh writes
a session's log, it reads a Node diagnostic report to tell glibc from musl. A
whole report looks up the host name of every address an open socket uses,
and does that before it returns. dsh 0.2.2-rc.5 still has a connection to
DeepSeek open from fetching DeepSeek's model listing, so in a lab
`session/new` sat on those lookups for 6 to over 120 seconds, past Core's
30-second limit. The file leaves the network part out of dsh's reports, then
sets `NODE_OPTIONS` back to Core's own, or removes it. The commands dsh's
tools run start from dsh's environment as it is then, so they get Core's
`NODE_OPTIONS` and never load the file, whatever Node they use. A lab probe
checks both.

**What Core sets, and checks at every start.** The overlay writes each of
these as a literal, and Core reads it back:

- uploading dsh's session log to DeepSeek off (`session-log-deepseek`), and
  its plugin inventory off (`plugin-package-inventory-deepseek`);
- telemetry off (`session-telemetry-otel`);
- the provider (`deepseek-official`) and the default model (`deepseek-flash`);
- the sandbox (`sandbox-policy`) and approval policy (`approval`) of the
  Agent's level. When the working folder is a linked Git worktree, the main
  repository's `.git` is writable too, so that a commit works.

A start runs five checks, and any one that fails refuses the start, saying
which step and row: the version; `--dump-config` shows each row patched last
by Core's overlay with Core's values, and prints nothing on stderr; each key
Core writes is in dsh's own configuration schema; `initialize` speaks ACP 1,
with MCP over HTTP and sessions that resume and close; and the session offers
a model and a reasoning effort.

**Turns.** A message is one ACP prompt. Its Turn is recorded before it is
sent, and dsh's answer ends it: `end_turn` completes it, `cancelled`
interrupts it, an error fails it. dsh doesn't stream text: each step arrives
whole. Replies, reasoning, commands (`bash`), MCP calls and dsh's other tools
appear as Items, and the context dsh reports is shown. Something dsh says
while no prompt is open, after a background task ends, appears as a Turn of
its own, completed. A Turn's end is an unread result, as Claude Code's and
Codex's are.

**One prompt at a time.** ACP takes one prompt at a time. While a Turn runs, a
new message, or one added to that Turn, is refused and the draft is kept. Mail
reaches a dsh Agent only when it is idle, as a new Turn; urgent mail waits for
the Turn to end too, as it does for OpenCode.

**Interrupting.** An interrupt sends `session/cancel`. dsh's `cancelled` ends
the Turn. Without an answer within 10 seconds, the Turn's end is unknown and
Core stops that dsh. The next message or a reconnect starts a new dsh, which
resumes the same session. Nothing is sent again.

**Reconnecting, restarting, disconnecting, deleting.**
- A reconnect, or a new Core, starts a new dsh that resumes the Agent's
  session (`session/resume`) and sets its model and effort again. A Turn the
  earlier dsh never answered is unknown, never sent again.
- You can disconnect an idle dsh Agent: Core stops its dsh, and with it
  everything its tools started, which run in dsh's process group. Nothing
  starts it again until you reconnect.
- Closing stops dsh: a running Turn is interrupted first.
- Deleting the Agent removes `<data>/dsh/<agent>/`, the folder alone and
  never what a link there names.

## Permission levels and approvals

dsh keeps three of the four [permission levels](executor-routing.md#permission-levels-yn-56):

| Level | dsh | A request to go past the sandbox |
|---|---|---|
| Ask you first (`ask`) | `workspace-write` sandbox, approval `ask` | Shown to you as a card |
| Auto-approve (`auto`) | The same sandbox | Refused by Core, asking no one. dsh has no reviewer; its tool tells the model to stop and explain |
| Full access (`full`) | `danger-full-access`, approval `never` | None: nothing is sandboxed |
| Read only | Not kept | Routing passes over dsh for it (`levelNotKept`) |

Routing gives dsh no executor at Ask you first, nor one whose template names no
level (`askNotRouted`): OpenCode asks you there before each command, edit and
read outside its folder, and dsh asks only past its sandbox
([dsh as the Flash executor](executor-routing.md#dsh-as-the-flash-executor-yn-277)).
A dsh Agent you make at Ask you first works as this section says.

dsh's sandbox limits writing files only. Its network, its `web_fetch` tool
and MCP tools are open at every level, which is why it doesn't keep Read only.

**The card.** At Ask you first, a request to go past the sandbox is a card with
the command, the sandbox it asks for (`sandboxPermissions`), dsh's
justification and the folder. **Allow once** sends dsh's allow-once option,
**Decline** its reject-once. dsh offers no "allow for this session". The answer
goes once, only to the dsh that asked. An interrupt or a close answers an
open card `cancelled`. A card's Turn ending takes the card with it.

### Yuzuno's file fence (YN-277)

A dsh executor at Auto-approve starts with Yuzuno's file fence, in a temporary
directory of its own. Its own file tools are refused the reads Core refuses an
OpenCode executor's at that level
([Core answers an OpenCode executor at Auto-approve](executor-routing.md#core-answers-an-opencode-executor-at-auto-approve-yn-78)),
and read any other file, outside its folder included, as OpenCode's do there.
They write only where an OpenCode executor's write without asking: the
project and that temporary directory. No other dsh Agent has the fence or the
directory: one you make, at any level, and an executor at Ask you first or
Full access, from a fixed template, read and write as dsh does. Routing gives
dsh no executor at Ask you first.

What the fence refuses its file tools:

- reading a `.env` file (`*.env`, `*.env.*`; a `*.env.example` may be read),
  anywhere, the project's included;
- reading a protected location, the same list as OpenCode's, whether or not
  it exists;
- reading Core's data directory, except the executor's own dsh folder, its
  attached files and its temporary directory;
- a search (`grep`, `glob`) of a `.env` file, or of a folder that is or holds
  a protected location or Core's data directory, or of `/`. Every other
  search leaves `.env` files out;
- writing anywhere but the project (the Agent's folder and the Git folder of
  its worktree) and its own temporary directory: `/tmp`, Core's `$TMPDIR`
  and another executor's temporary directory included.

What it allows: reading and searching any other file, a file in a folder
outside the project included (a search there leaves its `.env` files out),
and writing the project and the executor's own temporary directory.

**Its temporary directory** is the one an OpenCode executor gets, from the
same place and with the same life
([its own temporary directory](executor-routing.md#core-answers-an-opencode-executor-at-auto-approve-yn-78)):
`<data>/t/<a prefix of its ID>`, 0700, recorded with its identity, reused by
each start of the same executor (a reconnect, a new Core) while it is still
that directory, and released, never deleted, with the executor. dsh gets it as
`TMPDIR`, `TMP` and `TEMP` and as a folder its sandbox may write
(`additionalWritableRoots`). When Core can't give one (its path too long for
the platform, Core's temporary root unusable, a record that no longer
matches), the start fails before dsh runs, so before any session or mail,
and names why. A routed executor is then rebuilt on its next candidate.

**What the shell may write.** The fence is in dsh's own Node, so it holds for
its file tools only. dsh's commands (`bash`, background jobs, `workflow`
programs) write where dsh's own sandbox lets them: the project, its Git folder
and the executor's temporary directory, and also

- on Linux with bubblewrap, a `/tmp` of their own that no other process sees;
- on Linux with Landlock, when bubblewrap can't run, and on macOS, the
  host's `/tmp`.

Anywhere else a command's write is denied, and Core refuses its request to go
past the sandbox at Auto-approve. Commands get `TMPDIR` as dsh does, so tools
that make temporary files make them in the executor's own directory.
OpenCode's commands run without a sandbox: OpenCode 2.2.5 asks only for a
command's directory changes.

Each read check looks at the path the tool names and at its real path, links
followed. A refused read fails only that tool call, with `EACCES`, the
operation refused (reading or searching) and the path. A refused write fails
with dsh's own `[sandbox: file access denied under workspace-write mode]` and
the path, before anything is written. The executor's `AGENTS.md` lists the
rules, the folders its file tools write and the protected locations. It tells
the model not to call a refused operation again or reach the same file
another way, and to tell its lead which operation and path were refused when
its work needs them.

**How.** dsh's sandbox limits writes only, so the fence is in dsh's own Node.
Each fenced start writes `node-fence.cjs` in the Agent's dsh
folder, and NODE_OPTIONS requires it before dsh runs. Node runs it in each of
dsh's worker threads too.

- The fence wraps the `fs` calls that read a path: `readFile`, `open` with read
  access, `createReadStream`, `readdir`, `opendir`, and the source of
  `copyFile`, `cp`, `link` and `rename`. `read`, `read_image`, `edit`,
  skills, attached files and dsh's own start all read through them.
- dsh's `grep` and `glob` run ripgrep through one function. A module hook
  gives dsh a fenced copy of it. Any other import of ripgrep's package is
  refused.
- dsh's file tools check each write against one list of writable folders
  (`writableRoots` of `@deepseek-ai/dsh-sandbox`): the project, its extra
  folders, `/tmp` and Node's temporary folder. The same module hook gives
  the file tools' sandbox (`@deepseek-ai/dsh-fs-sandbox`), and it alone, a
  list cut to the project and the executor's temporary directory. dsh's
  command sandbox keeps its own list, as described above.
- dsh loads the project's `.env` and its home's into its environment as it
  starts. With the fence those reads are refused too, so neither reaches dsh
  or the commands it runs. dsh says so on its stderr.

**Checked before any Turn.** As the fence takes over dsh's searches and its
file tools' list of writable folders, it marks each with a file of its own,
`ripgrep` and `writes`, in a folder Core makes new for each start
(`fence-ready/<start>/` beside the fence file, every earlier start's removed
first). Each of dsh's threads loads the fence and may write a mark at the
same moment as another; since no mark reads or rewrites another, none is
lost, and no mark of an earlier start counts. dsh 0.2.2-rc.5 loads both
before it answers `initialize`. Without both, start check 4 refuses the start
and says which is missing. A Node without module hooks fails the start the
same way. A refused start is a definite failure, so a routed executor is
rebuilt once on its next candidate, before the task's mail reaches it. The
checks Core runs before that (`--version`, the configuration and its schema)
run no tool and don't load the fence.

**What it is not.**
- It is no sandbox for reads, as OpenCode's answers are none. What dsh runs
  outside its own Node doesn't load the fence and can read whatever your
  account can: the commands of its `bash` and its background jobs, the
  programs of its `workflow` tool (a Node process of their own), and what
  they start. `cat .env` in the project reads it. A command OpenCode runs in
  the project reads anywhere too.
- A hard link to a protected file under another name is not recognized,
  as on OpenCode.
- Nothing is fenced for a dsh Agent other than an executor at Auto-approve.

Tests: `dsh_fence::tests` runs the fence in Node against synthetic files and
stand-ins of dsh's ripgrep and sandbox packages, in CI: the file tools'
sandbox gets the list without `/tmp`, Core's `$TMPDIR` or an extra folder the
fence leaves out, and any other importer gets dsh's own. There, 16 threads let
go at once, half importing each package, leave both marks, start after
start. With the stand-in dsh, `dsh_tests` refuses a start missing either
mark, never counting an earlier start's, and
`routing_policy::dsh_start_tests` routes an executor at Auto-approve: its
dsh starts fenced, with its own temporary directory, and one whose fence
missed dsh's searches is refused at its start and rebuilt on the next
candidate. `dsh_agent::tests` starts a dsh Agent that isn't an executor, at
Ask you first and at Auto-approve, without the fence or a temporary directory
of its own, and an executor at Auto-approve that Core can't give a temporary
directory, whose start fails before its dsh runs; given one, it starts with
it, and a reconnect after a disconnect resumes its session with the same one.
`routing_policy::start_tests` routes executors at Ask you first, and with no
level, past dsh to the next candidate. Two lab tests use a real dsh:
- `dsh_tests::real_dsh_with_the_read_fence_refuses_its_file_tools_what_an_opencode_executor_is_refused`
  has the stand-in model call each tool, on synthetic files: the protected
  ones are refused, and an ordinary file in a folder outside the project and
  the temporary areas (`YUZUNO_LAB_OUTSIDE_DIR`) reads and searches, while
  that folder's `.env` is refused and an edit there changes nothing. Its file
  tools write the project and its own temporary directory, and are denied
  Core's `$TMPDIR`, another executor's temporary directory and a folder dsh
  is given as writable that the fence leaves out, which shows the cut that
  drops `/tmp` is in place; the test never touches `/tmp`. Its shell writes
  its temporary directory and is denied Core's `$TMPDIR`.
- `routing_policy::dsh_e2e_tests` runs a real Flash Turn with the fence in
  place, then a disconnect and a reconnect with the same temporary directory,
  and a second Turn from the lead's mail that writes a file there.

## Workspace MCP

Each start names the Workspace MCP to dsh in `session/new` and
`session/resume`: an HTTP server at `http://127.0.0.1:<port>/mcp/<agent>`, with
the Agent's credential as an `Authorization: Bearer` header. The credential is
only in that request on dsh's standard input. It is not in dsh's arguments,
environment, overlay or `AGENTS.md`. On dsh 0.2.2-rc.5, 0.2.2-rc.3 and
0.2.2-rc.1, dsh kept it in no file of the Agent's folder, its compressed
session included (lab probe, `core/tests/dsh_probe.rs`).

With the Workspace MCP, `home/AGENTS.md` holds the session notice, and for a
Project's Agent the Brief check applies to, the Brief's rules: what Claude
Code gets in its system prompt and Codex in its developer instructions. The
Agent counts as connected to the Workspace once dsh has taken the session,
and a new message needs that. dsh has no Stop hook, so a Turn the Brief check
finds without an update gets one reminder Turn, as a Codex Turn does.

## Model, effort, images and files

- **Model and effort.** An Agent's model and reasoning effort (`off`, `low`,
  `high` or `max`) change between Turns only. A change is checked against what
  its dsh offers and set on its live session at once (`set_config_option`),
  then saved; each start sets them again. A model dsh doesn't offer is refused,
  with nothing saved. Once a session has an effort, dsh keeps one, so it can't
  go back to the provider's default.
- **Level.** A level is dsh's sandbox, fixed when dsh starts. Changing it
  starts a new dsh, which resumes the same session under it.
- **Models offered.** An Agent's models are those its dsh offers. Before it has
  a dsh, and for a new Agent (`GET /api/models?harness=dsh`), Core starts a dsh
  of its own in `<data>/dsh-catalog/`, with a placeholder key that no model is
  asked with. In place of DeepSeek's address, that dsh is given
  `http://127.0.0.1:0/v1`, where nothing can answer, so it offers dsh's built-in
  catalog without asking DeepSeek for its model listing. It reads the models
  offered, stops that dsh and removes its folder, also when the read runs out
  of time or is cancelled. That list is kept for 60 seconds; a read may take
  20. An Agent's own dsh asks DeepSeek with the Agent's key, and may offer
  other models than the built-in catalog. A model is kept and listed by its
  name (`deepseek-flash`, `deepseek-v4-pro`).
- **Images.** A message's images go to dsh after its text, each fitted as for
  OpenCode, but only to a dsh whose `initialize` says it takes images.
  Otherwise the message is refused before anything is recorded. dsh uploads an
  image to DeepSeek's Files API before the model request that names it.
- **Files.** A message's attached files go to a dsh Agent as to a Codex one:
  Core keeps a read-only copy of each in `<data>/input-files/<agent>/` and
  names its path in a notice after your words. Each also goes as an ACP
  `resource_link` (its name, its `file:` URI and its size), which dsh shows
  its model as `[resource_link name=… uri=…]` to open with its own tools. dsh
  neither reads nor uploads a file by itself, and it refuses embedded
  resources, so Core sends none (dsh-acp `content.ts`, the same from
  0.2.2-rc.1 to rc.5). Its sandbox lets its tools read anywhere but write only
  in the Agent's folder, Git's for a worktree, `/tmp` and the temporary folder
  it inherits (TMPDIR, else TMP or TEMP; an executor's at Auto-approve is its
  own, and its file tools don't write `/tmp`), so at Ask you first and
  Auto-approve the files are read-only to it. A dsh whose writable folders overlap Core's
  folder of its files (an Agent's folder above Core's data, or inside that
  folder) is refused them: the message isn't sent and the draft is kept. At
  Full access nothing is sandboxed, as for every harness; Core checks each
  file again before a message names it. Files from Home (a request, a
  follow-up, a reply) go to a dsh Agent too. A lab probe of a real dsh
  0.2.2-rc.5 at Ask you first (`core/tests/dsh_probe.rs`, a stand-in model)
  saw its `cat` and `read` return a file's words, while its bash could not
  append to the file, make it writable, create a file beside it or remove it,
  and its `write` tool was refused both beside it and over it.
  `web/tools/dsh-files-lab.mjs` checks the same with a file chosen in the
  conversation, in a browser.

## What a dsh Agent doesn't have

No rewind (dsh keeps no checkpoints Core could return to), no manual
`/compact` (dsh compacts its context by itself), no fork or session import,
no SSH machines, no sub-agent panel (only its parent's tool calls show), no
slash commands or skills picker, and no reading of spend or quota: Core
counts no spend of dsh, and shows only the context use dsh reports. From dsh
0.2.2-rc.5, its web search on a DeepSeek model is one more DeepSeek request
with the Agent's key, billed as model tokens rather than per search (dsh's
upgrade guide, `web-search-deepseek-model-default`); Core doesn't count that
either.

## Known limits

- `/api/workspace` waits for `dsh --version`, for at most 10 seconds, the first
  time each Core process answers it. Later answers use the reading of the last
  60 seconds, refreshed in the background.
- If setting the model on a live session succeeds and setting the effort then
  fails, the session runs the new model while the Agent still says the old one,
  until its next start or change.
- A level change is saved before the new dsh starts. If that start then fails,
  the request says so although the change was saved, and the Agent is left
  disconnected.
- Workspace backups don't copy `<data>/dsh/` (dsh's own homes and sessions),
  as they don't copy OpenCode's databases.
