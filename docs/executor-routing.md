# Executor routing

Executor routing will start each new executor with the first of an ordered
list of candidates whose conditions hold: a harness, a model, and an account
or API key. It is built in slices. This page describes what exists at this
version; a later slice adds to it.

| Slice | What it adds | State |
| --- | --- | --- |
| S1a | Routing keys: the key file, its write-only routes, reading a key through 1Password | Done |
| S1b | Accounts: claude-swap's accounts and how a binding to one resolves, its launcher, Codex homes | Done |
| S1c | Handing a key or account to one executor's harness process: Claude Code, OpenCode and Codex | Done |
| S2a | Readings: time windows and the daily API spend, read-only | Done |
| S3a | The policy: kept, checked and served; a template fixed against routing | Done |
| S2b | Readings: subscription quotas (claude-swap, Codex) | Done |
| S3b1 | Choosing a candidate: Core's evaluator, `evaluate` and `simulate` | Done |
| S3b2 | The choice at dispatch, waiting for a candidate, `route_json`, `choices` | Done |
| S3b3 | A real DeepSeek executor through routing: a lab check | Done |
| S4 | The Settings page (YN-49) | Done |
| YN-56 S1 | [Permission levels](#permission-levels-yn-56), and candidates whose harness doesn't keep one | Done |
| YN-56 S2 | A template's level at dispatch; templates that follow routing name no harness | Done |
| YN-56 S4 | Settings: a template's tool and level, and the Templates section's switch per template | Done |
| YN-56 S3 | OpenCode keeps each level, as rules of its own, checked at each start | Done |
| YN-66 | [A waiting executor's harness](#routing-at-dispatch-s3b2), given at its first start | Done |
| YN-138 PR 1 | [A queued executor whose candidate, account or key left](#routing-at-dispatch-s3b2) is routed again before it starts | Done |
| YN-138 PR 2 | [A started Claude executor whose account left its pool](#claude-swap-accounts) moves to another account of it and resumes its session | This version |
| YN-119 S3 | [DeepSeek Harness](dsh.md) (`dsh`) candidates: a DeepSeek key only, on this Core host, with dsh's own reasoning effort; the [levels](#permission-levels-yn-56) dsh keeps | This version |
| YN-244 | [Account allowances](#account-allowances-yn-244): every account's quota and each DeepSeek key's balance, for the status bar | This version |
| YN-291 | [The review order](#the-review-order-yn-291): code reviews choose their reviewer from routing's candidates, in an order of their own, with one takeover of a refused start | This version |

An executor starts with a routing key or account only when its runtime
profile names one. Routing sets it at the executor's dispatch, while the
routing policy is on ([Routing at dispatch](#routing-at-dispatch-s3b2)).

## Routing keys

A routing key is an API key an executor may later be started with: for
Anthropic (Claude Code), OpenAI (Codex) or DeepSeek (OpenCode and
[DeepSeek Harness](dsh.md)). A DeepSeek key is also used to read its
account's balance ([Account allowances](#account-allowances-yn-244)). Each key has an
id (1 to 48 of `a-z`, `0-9` and `-`) and chooses its source:

- **local**: you enter the value, and Core keeps it in the key file.
- **1password**: you enter an `op://vault/item/field` reference (or
  `op://vault/item/section/field`). Core keeps only the reference and reads the
  value through the 1Password CLI when it is needed, with a 1Password service
  account's token. The token is itself kept in the key file.

### The key file

The file is `secrets/routing-keys.json` in the Workspace folder.

- It is created with mode 0600 in a folder with mode 0700, and no moment
  passes with wider permissions, whatever the umask. Each change writes a new
  file beside it and renames it into place, so a reader sees the old file or
  the new one, whole.
- Core refuses to use it, and says why, when another user owns it, when its
  mode gives the group or others any access, when it is a link, or when the
  folder can be written by other users. `chmod 600` the file (or `chmod 700`
  the folder) and Core uses it again.
- **What it protects against:** the computer's other users. **It does not
  protect against programs that run as you**, and that includes the Agents'
  own shell tools: anything running as your user can read the file, exactly
  as it can read the Claude and Codex login files. A later slice says, for
  each harness, whether its tool processes also see a key in their
  environment.
- It is never copied: a Workspace backup leaves the `secrets` folder out with
  its reason, a restore cannot write into it, the update helper copies only
  the database, and the storage overview shows the folder by name only. A
  restored or moved Workspace starts without keys: enter them again.
- No journal row, task, Brief, log or error text holds a value. Errors name a
  key's id or the file, never a value.

### Writing keys

Keys and the token are written through these routes, from Yuzuno's page on
Core's own port or on the phone entry. The phone entry admits only the
Tailscale login it is configured with (see [Connect from a
phone](independent-core.md#connect-from-a-phone-tailscale-serve)), so any
device signed in to that account can write them; that is the user's choice of
2026-11-09 (YN-79). No Workspace tool an Agent can call reaches them, and a
request carrying any `Authorization` header (an Agent's credential) is
refused with 403, on either entry.

Settings → Accounts & keys writes them through these
routes: a key's value or the token is typed into a password field, sent once
and never shown again, and claude-swap's accounts are shown by number and
fingerprint only. The page draws a card per provider, its logins then its API
keys, and says which Workspace settings reference each (routing candidates,
the new Agent defaults and review). That is a setting naming it, not an
executor running with it; projects' own settings are left out.

| Route | What it does |
| --- | --- |
| `GET /api/routing/keys` | Each key's id, provider, source, `set` and `setAt`, and a 1Password key's reference; whether the token is set. Never a value. |
| `PUT /api/routing/keys/{id}` | `{"source":"local","provider":…,"value":…}` or `{"source":"1password","provider":…,"reference":…}`. Answers as a read does. |
| `DELETE /api/routing/keys/{id}` | Forgets the key. |
| `POST /api/routing/keys/{id}/check` | For a 1Password key: whether its reference names a field the token can read, without reading the value. |
| `GET /api/routing/1password` | Whether the token is set, and whether `op` is installed here, its version, and whether it has service accounts. |
| `PUT` / `DELETE /api/routing/1password/token` | Keeps or forgets the service account's token. |

Like the OpenCode login, these routes rely on Core's browser boundary: it
stops other computers and other web pages, and the phone entry serves them
only to the Tailscale login it was configured with. A program running as
you on this computer can reach Core's port as your browser does, and so
could write a key. It still cannot read one back through Core.

### Keys in 1Password

Core runs the 1Password CLI (`op`, or the program `YUZUNO_OP_BIN` names) with
an environment of its own: `PATH` and `HOME` from Core's, and the token as
`OP_SERVICE_ACCOUNT_TOKEN`. Nothing else of Core's environment reaches `op`
(in particular no `OP_CONNECT_*`, which would take precedence over the token),
and the token reaches nothing but `op`.

- **Version.** Service accounts need op 2.18.0 or later. Core reads
  `op --version` before each use. See
  [Use service accounts with 1Password CLI](https://www.1password.dev/service-accounts/use-with-1password-cli).
- **Reading a key**: `op read --no-newline <reference>`, once. The value is
  kept in memory for the one process it is handed to, and never written to
  disk. See [op read](https://www.1password.dev/cli/reference/commands/read).
- **Checking a reference**: `op read --no-newline "<reference>?attribute=type"`.
  It answers the field's type, never its value. See
  [secret reference syntax](https://www.1password.dev/cli/secret-reference-syntax).
- **Request limits.** A service account may make a limited number of reads an
  hour, and each `op read` costs three
  ([rate limits](https://www.1password.dev/service-accounts/rate-limits)).
- Give the service account access to only the vault that holds these keys.

When a key cannot be read, Core says why, in English and Chinese, and never
passes on what `op` printed. A routing candidate that uses the key then counts
as unavailable, and the next one is tried.

| Code | Reason |
| --- | --- |
| `tokenMissing` | The 1Password service account's token is not set / 1Password 服务账号的令牌没设置 |
| `referenceNotFound` | 1Password has no `op://…` / 1Password 里找不到 `op://…` |
| `unreachable` | 1Password is unreachable; the key cannot be fetched / 1Password 连不上，取不到 key (also a run longer than 30 s) |
| `tokenRejected` | 1Password refused the service account's token / 1Password 不接受服务账号的令牌 |
| `rateLimited` | The service account's request limit is reached; try again later / 服务账号的 1Password 请求次数到上限了，稍后再试 |
| `opMissing`, `opTooOld` | `op` is not installed here, or older than 2.18.0 |
| `failed` | Any other failure, with `op`'s exit code |

op documents no exit codes for these cases, so Core tells them apart by the
words of `op`'s message.

### With an older Core

An older Core has none of these routes and never reads the key file: it
leaves the `secrets` folder as it is, and a newer Core uses it again. A file
written by a later Core (a higher `version`) is not changed by this one.

An OpenCode executor's permission level (YN-56) is kept in its own table,
which a Core before core.29 doesn't read. Such a Core starts it with
OpenCode's own configuration: its default allows everything but reading a
`.env` file.

## Accounts

### claude-swap accounts

Several Claude subscription accounts are managed by
[claude-swap](https://github.com/realiti4/claude-swap) (`cswap`), as
[Claude account management](claude-swap.md) describes. Core reads its
accounts and never handles their logins: claude-swap keeps each account's
profile, refreshes its tokens and guards the default login.

- **The list.** Core runs `cswap list --json` (schema 1). The command is a
  setting: a name on `PATH` (`cswap`, the default) or an absolute path, set
  with `PUT /api/routing/cswap {"command": …}`. `GET /api/routing/accounts`
  answers each account's slot number, whether it is the host's current
  default login, its label (its alias, else `Account-<number>`, never its email) and its usage status;
  or why the list cannot be read (`cswapMissing`, `cswapError` with only the
  error's type, `cswapSchema`, `cswapTimeout` after 60 s, `cswapFailed`).
  No email is shown or kept.
- **Binding.** An executor will be bound to an account by its fingerprint: a
  hash of the account's email and organization. No email is kept, and slot
  numbers, which claude-swap lets move, are not relied on.
- **At each launch** the binding is resolved again from a fresh list:
  - the account that is the host's current default login starts on the plain
    host login, as a candidate with the host login does: claude-swap's
    `--require-session` refuses that account, and the host login is that same
    account;
  - any other listed account starts through
    `cswap run <slot> --require-session`;
  - an account no longer listed is gone, and the executor does not start
    on it. A refusal at launch (the account became the default login after
    the list was read) fails that start the same way.
- **An account that left its pool (YN-138).** While routing is on and the
  executor's route chose a pool candidate (on or off), an account taken out
  of that pool's `accounts`, or no longer in the list just read, is changed
  at that launch for another account of the pool: among the accounts the
  list has, each `quota` condition holding, by the pool's `pick`, as a
  dispatch picks one. That account
  becomes its runtime profile and its route's `account`, and its route's
  `accountChanged` keeps a line `{code, message, messageZh, from, to, at}`
  (the last 10). None to change to refuses the launch, saying so. The
  session resumes on the new account (its `claudeSessionId` is kept):
  claude-swap 1.0.0 shares chat history by default, so every account's
  `projects/` is a link to `~/.claude/projects` ([the auto memory
  folder](#claude-swap-accounts), below), and `--resume` finds the session
  under any of them. Routing off, or a candidate that is not a pool, never
  changes an account. Before its first start, routing gives an executor
  whose account left another candidate altogether ([Routing at
  dispatch](#routing-at-dispatch-s3b2)).
- **A connected executor on such an account moves once idle.** At each slot
  pass, while routing is on, a Claude executor of this Core host, connected
  and not disconnected by you, whose account left its pool, is moved when
  the readings, fresh and available, give another account of the pool:
  - only while nothing of it is under way: no Turn running, no request shown
    or approval waited for, no background task or sub-agent still able to
    report, and its status idle or error. A Turn under way is never cut
    short; the pass after it ends moves it (one runs every 5 seconds, and
    saving the policy wakes one);
  - its bridge is detached as an update detaches one (the bridge confirms it
    is idle, its events are drained, only that connection is closed), then
    started again, and that launch changes the account as above. It is idle
    after, its error cleared, and mail waiting for it is delivered. No Turn
    is started for it;
  - each move runs on its own, so the pass never waits for it and starts no
    second move of the same executor. It takes the executor's gate only if
    free: a gate another operation holds skips it for that pass, which writes
    nothing to the executor, and the next pass tries again. Its detach and
    restart run within the Workspace's start time limit ([the start time
    limit](executor-model.md#executors-at-once), as a start is). A start that
    fails, or a detach and restart the limit cuts off, is its failure, as a
    Reconnect's is: it is shown with why and left to you, never closed. No
    other account to move to leaves it connected as it is.

  One you disconnected moves at your Reconnect; one whose bridge already
  ended moves at its next start. Codex homes and API keys are not changed
  for a started executor: a Codex thread lives in its own home.
- **The launcher.** claude-swap 1.0.0's `run` has no quiet or JSON option and
  prints a notice to stdout before it execs Claude Code, while the Agent SDK
  reads Claude's JSON from that stdout. So a Claude executor on an account
  will start through `runtimes/claude/cswap-claude`. It runs
  `runtimes/claude/cswap-run.py` with claude-swap's own Python (the
  interpreter its `cswap` script names on its first line), which points
  Python's `sys.stdout` at stderr, writing through at once, leaves file
  descriptor 1 alone, and calls `cswap run <slot> --require-session -- …`.
  claude-swap then execs Claude, which writes to the original stdout.
- **The auto memory folder (YN-93).** claude-swap shares chat history by
  default, linking the profile's `projects/` to `~/.claude/projects`. Claude
  Code keeps auto memory in `<config dir>/projects/<project>/memory/`, checks
  a write at both the path asked for and the path it resolves to, and allows
  memory writes without asking only inside its memory folder as spelled.
  Through the link every memory write asked for permission. So, except at
  the read-only level, Core sets `YUZUNO_CSWAP_REAL_MEMORY=1` for the
  launcher, which, when claude-swap execs Claude, passes
  `--settings {"autoMemoryDirectory": "<the same folder's real path>"}`
  ([memory](https://code.claude.com/docs/en/memory): read from `--settings`
  like any settings scope). The folder name follows Claude Code 2.1.318: the
  repository's main checkout (or the folder outside a repository), each
  character but `a-z A-Z 0-9` as `-`. Nothing is added when the profile's
  `projects/` is not a link, when a settings file there already names
  `autoMemoryDirectory` or cannot be read, when Claude is already given
  `--settings`, for a name over 200 characters, a bare repository's
  worktree, a path not in Unicode NFC, or when `CLAUDE_CODE_PROJECT_DIR_NAME`,
  `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE` or `CLAUDE_CODE_REMOTE_MEMORY_DIR` is
  set: memory writes then ask as before. `additionalDirectories` does not
  help here: the real path is under `~/.claude`, a protected path, and Claude
  Code still asks.
- **Executors keep no auto memory (YN-192).** Every Claude Agent of a
  repository shares one auto memory folder, its lead's. So Core starts each
  executor's Claude bridge on this host with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
  whatever its profile: it neither loads that folder's `MEMORY.md` nor is
  told to write there, and keeps its task's facts on the task. That makes the
  real-path setting above moot for an executor. Measured with Claude Code
  2.1.318 against a stand-in API: a write the model makes into the folder by
  itself is still let through. A lead, your own Agents and an executor on
  another machine keep auto memory as before.
- This was written against claude-swap **1.0.0** and tested only with
  stand-ins: a stub `cswap` and a stub `claude_swap` package. Whether it works
  with a real claude-swap and two real accounts is a separate check, made with
  your own install.

### Codex homes

Each Codex account is a `CODEX_HOME` folder you name, signed in with
`codex login` there. `PUT /api/routing/codex-homes {"homes": [{id, label, home}]}`
replaces the list (at most 16). Each home must be an absolute folder that
exists, belongs to Core's user and no other user can write into, and is listed
once. The host's own login (`~/.codex`, or Core's `CODEX_HOME`) needs no entry, and `login`, the name routing gives it, is no home's id.
An executor bound to a home runs its app-server there, and Core reads its
history and its sub-agents there too.

These routes are on Core's own port and on the phone entry, like the routing
keys', and refuse any `Authorization` header: the cswap command is a program
Core runs.

## Starting an executor with a key or account

[An executor's account or key](executor-model.md#an-executors-account-or-key)
has the rules: where the profile lives, that each start reads it again, and
that a started Claude executor moves to another account of its pool only when its account left it. This is what each harness
gets, and what its tools can see. The key goes to that executor's process only:
Core's own environment never holds it, so no other Agent, Job, review run or
catalog read sees it.

| Harness | Profile | What its process gets | What its tool commands can see |
| --- | --- | --- | --- |
| Claude Code | API key (Anthropic) | `ANTHROPIC_API_KEY`, and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` | Not the key: with the scrub, Claude Code strips credentials from the environment of its Bash commands, hooks and stdio MCP servers ([env vars](https://code.claude.com/docs/en/env-vars)). On Linux the scrub also runs Bash commands in their own PID namespace. |
| Claude Code | claude-swap account | `YUZUNO_CSWAP_PYTHON` and `YUZUNO_CSWAP_ACCOUNT` for the launcher, which `cswap run` turns into that account's `CLAUDE_CONFIG_DIR` | The profile folder's path, as with any `CLAUDE_CONFIG_DIR`. Its login files are files, readable by anything running as you. |
| OpenCode | API key | Its provider's variable: `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` | **The key.** OpenCode's shell tool runs with the server's environment. Its per-session environment setting covers the main session but not sub-sessions, so it is not used. This is a known limit. A login saved in that Agent's OpenCode takes precedence over the variable. |
| DeepSeek Harness (`dsh`) | API key (DeepSeek) | `DEEPSEEK_API_KEY`, and nothing else of Core's `DSH_*` or `DEEPSEEK_*` variables | Not the key: dsh's subprocess service leaves credential-shaped variables (`*KEY*`, `*PASSWORD*`, `*SECRET*`, `*TOKEN*`) out of every command its tools run. That is dsh's own rule, by name, and a lab probe saw it hold at Full access on 0.2.2-rc.5, 0.2.2-rc.3 and 0.2.2-rc.1; see [DeepSeek Harness](dsh.md#a-dsh-agent). |
| Codex | Codex home | `CODEX_HOME` set to that home | The home's path. Its login file (`auth.json`, or the system keyring if the home is set up so) is readable by anything running as you. |
| Codex | API key (OpenAI) | `CODEX_HOME` set to Core's own `codex-api-home` folder in the Workspace folder (mode 0700), `-c cli_auth_credentials_store="ephemeral"`, and the key sent once over its connection, after `initialize`, with `account/login/start {"type": "apiKey"}` ([app-server](https://developers.openai.com/codex/app-server)) | Not the key: it is in no environment variable, and the ephemeral store keeps it in that app-server's memory only, never in `auth.json` ([authentication](https://developers.openai.com/codex/auth)). `codex app-server` does not read `CODEX_API_KEY`, which is for `codex exec`. |

A key from 1Password is read once at each start (`op read`), held in memory and
handed to that process (for Codex, sent over its connection). Why it cannot be read fails the start with its reason
(see [Keys in 1Password](#keys-in-1password)).

An executor with a profile cannot be forked (Codex or OpenCode): the fork
would be a new Agent with no profile, so on another account, and a Codex
fork's session would be in the source's home. Copy what you need instead.

Apart from the scrub above, none of this protects a key from a program
deliberately reading another process's environment or files as you: the 0600
file, `/proc/<pid>/environ` and login files are all yours to read.

## Readings

These are what routing decides with, as Core last observed them, and what
the status bar shows of them. Nothing here runs a model. Only a DeepSeek
key's [balance read](#a-deepseek-keys-balance) holds a key's value: it sends
it to DeepSeek.

### Time windows

A schedule is weekly slots, read in `UTC` or the Core host's `local` time.

- `days` run from 1 (Monday) to 7 (Sunday).
- `from` and `to` are `HH:MM`. `from` is inclusive and `to` exclusive, and `to` may be `24:00`.
- A slot whose `to` is not after its `from` runs past midnight into the next day.

The built-in preset `deepseek-peak` is DeepSeek's peak hours: UTC Monday to
Friday, 01:00–04:00 and 06:00–10:00. Holidays count as working days. DeepSeek
off-peak is `inside: false` on this schedule. Presets are offered for a
policy to copy; a policy always holds its schedule inline.

### The daily API spend

For an executor started with a routing key, Core counts what each turn
cost, as its harness reports it:

- **Claude Code:** what the turn added to its result's `total_cost_usd`. Claude Code reports that as the running total of its session, so Core keeps the last total it saw from each executor, across restarts, and counts the increase. A total below the last (after `/clear`, or in a new session) counts from zero. A zero total, as a crashed turn reports, counts nothing.
- **OpenCode:** each finished step's `cost`, the executor's sub-agents' too.
- **Codex:** not counted yet. Routing (S3) treats a Codex API-key candidate's spend as unknown.
- **DeepSeek Harness (dsh):** not counted: dsh reports no spend, only the context it uses. Routing treats a dsh candidate's spend as unknown too (`spendNotCounted`).

Each entry is counted once, by key id, on the Core host's local date.

- An executor on a login or a claude-swap account spends no key and counts nothing.
- An OpenCode answer that finished while Core was not connected to it is not counted.
- Entries are kept 40 days, also after their Agent is deleted.

This is what the harnesses report: **an estimate, not a bill**.

### `GET /api/routing/readings`

This route is read-only and has the same boundary as the routing keys:
- it is on Core's own port and on the phone entry;
- it refuses any `Authorization` header.

It answers from what Core last observed and starts no read itself.

```jsonc
{ "at": "2026-11-08T04:30:00+00:00",
  "staleAfterSeconds": 600,
  "spend": { "day": "2026-11-08", "zone": "local", "utcOffset": "+08:00",
    "resetsAt": "2026-11-08T16:00:00+00:00",          // the next local midnight
    "totalUsd": 1.23, "byKey": { "deepseek": 0.81 }, "note": "…", "noteZh": "…" },
  "presets": { "deepseek-peak": { "schedule": { "timeZone": "UTC", "slots": […] },
    "inside": false, "changesAt": "2026-11-09T01:00:00+00:00" } } }
```

### Subscription quotas

These are what is left of each account's weekly window. Claude and Codex
have no 5-hour quota now (YN-60), so no 5-hour window is read, and one an
older Core kept is not shown.

- **When they are read:** in the background every 5 minutes, while the policy is on and a candidate needs them:
  - a Claude Code candidate on a claude-swap pool, or on the host login with a `quota` condition;
  - a Codex candidate on the host login or a Codex home, with a `quota` condition;
  - on another machine (YN-175), its own logins, for a Claude Code or Codex `login` candidate with a `quota` condition that names `weekLeftPct` and may run there: on every registered machine when it has no `machine` condition, else on those its `machine` conditions all name.

  The host's own (claude-swap, Codex) are also read while a window shows the
  status bar's [account allowances](#account-allowances-yn-244). Otherwise nothing is read. `cswap` is `null`, and `codex` and `machines` are empty, until the first read.
- **claude-swap accounts** come from `cswap list --json`. claude-swap reads each account's usage from Anthropic itself; its `pct` is the share used, and the readings show what is left. An account claude-swap has no usage for (an expired login, say) carries `unknown` with the claude-swap status as its code. When `cswap` cannot be run, `cswap.unavailable` says why.
- **Codex** quotas are read for the host's own login and for each listed Codex home. Each read starts a `codex app-server` in that home, asks `account/read`, then `account/rateLimits/read`, and ends it. It runs no model. A login that is not a ChatGPT subscription (an API key, say) has no quota and carries `unknown`. A home taken off the list leaves the readings at the next refresh.
- **Another machine's own logins** (YN-175) are read on that machine, through the same one-shot SSH helper Agents there start with, one request per machine and pass, machines one after another:
  - **Claude Code:** `cswap list --json` there (`cswap` found by name on the helper's `PATH`, as it finds `claude`). The helper answers the usage of the account claude-swap marks as the default login only: never its email, organization or alias. No claude-swap there, no account marked, or no usage for it is `unknown`, each with its own code (`cswapMissing`, `noActiveAccount`, `usage:<status>`).
  - **Codex:** a model-less `codex app-server --stdio` there (the machine's own Codex program), asked `account/read` and, for a ChatGPT login, `account/rateLimits/read`, then ended within 15 seconds. The helper answers the login's type and limits only: never its email or account id.
  - A machine that keeps its Agents contained runs Claude Code with folders of its own, a login claude-swap there doesn't name: its Claude Code login is `unknown` (`containedLogin`) without asking. It runs no Codex, so its Codex login isn't read.
  - A machine that can't be reached, or doesn't answer, is `unknown` (`machineUnreachable`) until the next pass. Nothing is read again before it: not at a dispatch, an executor's start, a preview or a page's read.
  - The helper reads no token or credential there; claude-swap and Codex read their own logins.
- **A reading over 10 minutes old is `stale`**, and routing reads it as unknown.
- **No label or email is ever shown:** an account is its number and fingerprint.

```jsonc
  "cswap": { "observedAt": "…", "unavailable": { "code": "…", "message": "…", "messageZh": "…" },   // unavailable only when it could not be read
    "accounts": [ { "number": 2, "fingerprint": "3f2a…", "active": false,
      "week": { "leftPct": 40, "resetsAt": "…" },
      "observedAt": "…", "source": "cswap",           // "cswap" | "agent" (reported by a running Agent)
      "unknown": { "code": "…", "message": "…", "messageZh": "…" } } ] },
  "codex": [ { "home": "login", "week": { … }, "observedAt": "…", "source": "codex" },
             { "home": "work", "unknown": { … } } ],
  "machines": [ { "machine": "mac-mini", "name": "Mac mini", "observedAt": "…", "stale": false,   // YN-175
                  "claude": { "week": { "leftPct": 30, "resetsAt": "…" }, "source": "cswap" },     // only what was read there
                  "codex": { "unknown": { "code": "notSignedIn", "message": "Mac mini: …", "messageZh": "Mac mini：…" }, "source": "codex" } } ]
```

S3 adds `spend.capUsd` and `spend.byCandidate`.

### Account allowances (YN-244)

What each account and key in Accounts & keys has left, for the status bar.
It is the Workspace's: the same in every window, on Home and whichever Agent
is open. `GET /api/routing/allowances` has the readings' boundary (Core's own
port and the phone entry; any `Authorization` header is refused) and answers
from what Core keeps: no request runs claude-swap, Codex or a network read
itself.

```jsonc
{ "at": "…", "staleAfterSeconds": 600,
  "reading": false,       // true: a read of what this answer lacks is under way; ask again soon
  "nextAt": "…",          // when the background pass runs next
  "claude": { "observedAt": "…", "stale": false,             // null until claude-swap is first read
    "unavailable": { "code": "…", "message": "…", "messageZh": "…" },   // only when it could not be read
    "accounts": [ { "number": 1, "fingerprint": "3f2a…", "active": true,
      "week": { "leftPct": 100, "resetsAt": "…" }, "unknown": { … } } ] },
  "codex": [ { "id": "login" },                                // this host's login, not read yet
             { "id": "work", "label": "Work", "observedAt": "…", "stale": false, "week": { … } } ],
  "deepseek": [ { "keyId": "deepseek", "source": "local", "observedAt": "…", "stale": false, "available": true,
                  "balances": [ { "currency": "CNY", "total": "110.00", "granted": "10.00", "toppedUp": "100.00" } ] },
                { "keyId": "deepseek-op", "source": "1password" } ],   // not read yet
  "noAllowance": [ { "keyId": "anthropic", "provider": "anthropic" } ],
  "keysUnavailable": { … } }                                   // only when the key file could not be read
```

- A share is what is left of the 7-day window, as in the readings above; an Agent's own details show what is used.
- An account is its number and fingerprint, a Codex home its id and label. No email, alias, folder or key value is in the answer.
- Another machine's own logins (YN-175) are not in it: they are not in Accounts & keys.

**When Core reads them.** A request is a window looking.

- A request that finds a part missing or stale (over 10 minutes) wakes the background reader once for it. A read already under way, or already asked for, is not asked for again, and every window shares the one reader.
- For 10 minutes after the last request, each 5-minute pass also reads claude-swap, Codex and the local DeepSeek keys, whatever the routing policy needs. With no window looking, only what routing needs is read (above).
- A DeepSeek key kept in 1Password is read only while a window has the list of every account open (`?opened=true`), and not again within 10 minutes: each read is an `op read` against the service account's limits.
- These reads never read another machine.

#### A DeepSeek key's balance

Besides an executor started with a key, this is the one place a key's value
goes. Core asks `GET https://api.deepseek.com/user/balance` with the key as a
Bearer token ([DeepSeek: Get User Balance](https://api-docs.deepseek.com/api/get-user-balance)).

- **How:** over Core's HTTPS client (webpki roots, HTTPS only), through `HTTPS_PROXY`'s CONNECT tunnel when one is set (`NO_PROXY` is honoured; a proxy that is not `http://` stops the read rather than go around it). The header is marked sensitive. No redirect is followed: it would carry the key elsewhere. A read takes at most 10 seconds, and an answer over 64 KiB is not read.
- **What is kept:** whether the balance is enough for calls (`is_available`), and each currency's total, granted and topped-up amounts, each checked as a decimal, in Core's readings as `balance:<keyId>`. DeepSeek's answer, its error text and the key are never kept, logged or returned. A failure is one of a few fixed reasons: `keyRefused` (401, 403), `rateLimited`, `redirected`, `http:<status>`, `unreachable`, `timeout`, `unreadable`, `keyUnreadable`, `keyInvalid`, `proxyUnusable`.
- **What it means:** a balance is the account's. Two keys of one account show the same balance, and nothing adds balances up. It is not a spend: [the daily API spend](#the-daily-api-spend) is a separate estimate.
- A key that is removed leaves its balance at the next read.

## Shapes for routing and its Settings page

These shapes are fixed ahead of their code, so that routing (S3) and the
Settings page (YN-49) can be built against them at once.

The rules for every shape:
- Times are RFC 3339.
- Ids are 1 to 48 of `a-z`, `0-9` and `-`.
- No shape holds a key's value, an email or a token.
- Fields a later Core adds are kept by a save: on the policy, on each candidate and on each condition.

### The policy: `GET` and `PUT /api/routing/policy` (S3a)

These routes are on the same boundary as the routing keys: Core's own port
and the phone entry, which admits only its configured Tailscale login, and
any `Authorization` header is refused. No Workspace tool writes the policy.

At this version the policy is kept, checked and served, and nothing yet
chooses by it: S3b will. It is kept in the Workspace's database as the JSON
that was saved, under `executors.routing`.

A save checks the policy strictly:
- an `apiKey` credential's key must be set and fit the harness;
- a Codex home must be listed;
- a schedule's days and times must be well formed.

A credential or condition of a kind a later Core added is kept, and routing
reads it as unknown. A template whose `routing` is `"fixed"` starts its
executors as it says, whatever the policy is.

```jsonc
// GET → 200. Before the first save: { "version": 0, "policy": { "enabled": false, "candidates": [], "whenNone": "wait" }, … }
{ "version": 3, "updatedAt": "…", "limits": { "candidates": 8 },
  "policy": {
    "enabled": true,                                  // false: executors start as their template says
    "whenNone": "wait",                               // the only value in this version
    "dailyApiCapUsd": 5,                              // optional: the total across apiKey candidates
    "candidates": [
      { "id": "c-deepseek", "label": "DeepSeek off-peak", // label optional, at most 60; empty shows "harness · model"
        "enabled": true,
        "harness": "opencode",                        // "claude" | "codex" | "opencode" | "dsh"
        "model": "deepseek/deepseek-flash",           // as that harness names it; empty is its default
        "reasoningEffort": "high",                    // Codex (its catalog's) or dsh (off, low, high or max), optional
        "tiers": ["fast"],                            // optional (YN-70): "strong", "fast" or both; left out serves both
        "credential": { "kind": "apiKey", "keyId": "deepseek" },
        "conditions": [                               // all must hold
          { "kind": "timeWindow", "inside": false, "minMinutesLeft": 30,
            "schedule": { "timeZone": "UTC", "slots": [ { "days": [1,2,3,4,5], "from": "01:00", "to": "04:00" },
                                                        { "days": [1,2,3,4,5], "from": "06:00", "to": "10:00" } ] } },
          { "kind": "dailyApiCap", "usd": 2 } ],
        "unknown": "skip" } ] } }                     // "skip" (the default) | "pass"

// PUT { "expectedVersion": 3, "policy": { … } } → 200, the same as GET with the new version
// A stale version → 409 { "code": "version_conflict", "error": "…", "current": { "version", "policy", "updatedAt" } }
// A refused field → 400 { "code": "invalid", "error": "…", "path": "candidates[2].conditions[0].usd" }
```

`tiers` lists the [tiers](#tiers-yn-70) a candidate serves, each once. A
candidate without it serves both, so a policy saved before routes as it did;
an empty list, or another value, is refused (`path: "candidates[0].tiers"`).

`credential` takes one of these forms:
- `{ "kind": "login" }`: the host's own login for that harness.
- `{ "kind": "pool", "manager": "cswap", "accounts": "all" | ["<fingerprint>", …], "pick": "mostRemaining" | "soonestReset" }`: Claude Code only. `pick` is which of the pool's accounts it uses first, and is optional: `mostRemaining` (the one with the most of its week left, the default) or `soonestReset` (the one whose week resets soonest). Any other value is refused (`path: "candidates[0].credential.pick"`).
- `{ "kind": "apiKey", "keyId": "<routing key id>" }`. Its provider comes from the key; a provider that doesn't fit the harness is refused:
  - Claude Code takes `anthropic`;
  - Codex takes `openai`;
  - OpenCode takes `deepseek`, `anthropic` or `openai`;
  - DeepSeek Harness (`dsh`) takes `deepseek` only. It has no `login` of its own here: a dsh candidate needs an `apiKey`. A dispatch from a template fixed to dsh that routing gives no key is refused (`dsh_needs_key`).
- `{ "kind": "codexHome", "id": "<Codex home id>" }`: Codex only. Use one candidate per home.

`conditions[]` entries take one of these forms:
- `{ "kind": "timeWindow", "inside": bool, "schedule": { "timeZone": "UTC" | "local", "slots": […] }, "minMinutesLeft"?: n }`. With `minMinutesLeft`, the condition must still hold for that many more minutes.
- `{ "kind": "quota", "weekLeftPct": n }`: for `login`, `pool` and `codexHome` credentials. It is the share of the week left.
  - `fiveHourLeftPct`, which a Core before YN-60 took, is retired. A save from an older page is taken without it: it is dropped, and so is a condition that named nothing else. A save that names neither is refused.
  - A policy saved before is read without it. A condition that named only it is read as `{ "kind": "quota" }`: it limits nothing, the page marks it to fix, and its candidate's row says `quotaRetired` until it is given a `weekLeftPct` or removed.
  - For an executor on this Core host it reads this host's readings: claude-swap's active account for a Claude Code `login`, this host's Codex for a Codex `login`.
  - For an executor on another machine (YN-175) a `login` is that machine's own, and it reads that machine's reading (`machines`) only, never this host's. None yet, a stale one, or one that is `unknown` is unknown (`quotaUnknown`, with `params: { machine, cause }`); too little left is `quotaLow`, with `params.machine`, and both name the machine in their words.
  - With no machine named (the dispatch and its template name none, or `auto`), a `login` with one that names `weekLeftPct` was judged by this Core host's own login, so a dispatch given it runs here: `auto` chooses no other machine after routing, and its row in the record says so (`quotaHere`).
- `{ "kind": "dailyApiCap", "usd": n }`: this candidate's own cap, for `apiKey` credentials. The Workspace's `dailyApiCapUsd` always applies too.
- `{ "kind": "machine", "machines": ["local" | "<machine id>", …] }` (YN-139): the machines the candidate may run on, 1 to 16, each once; `local` is this Core host.
  - With no machine named (the dispatch and its template name none, or `auto`, and a preview), the executor's machine counts as this Core host. A dispatch like that given such a candidate runs here: `auto` chooses no other machine after routing.
  - A save takes it on any credential and doesn't check that each machine is still registered: one removed never matches. It widens nothing: a candidate that runs on this Core host only (below) still does. The page offers it for a Claude Code or Codex `login`, the only candidates that run on another machine.
  - A Core before YN-139 keeps it and reads it as a kind it doesn't know: unknown, so with `unknown: "skip"` the candidate is passed over there rather than run on that Core's host.

### `route_json`: why a candidate was chosen (S3b)

It is kept on the dispatch, beside `choice_json`, and shown in `task_get` under `executorSlot.route`.

```jsonc
{ "policyVersion": 4, "evaluatedAt": "…", "at": "dispatch",      // "dispatch" | "start" | "preview"
  "level": "auto",                                                // only with a permission level (YN-56)
  "tier": "fast", "tierSource": "template",                       // only with a tier (YN-70): "template" | "lead" | "user"
  "chosen": "c-deepseek",                                         // null when none could be chosen
  "account": { "number": 2, "fingerprint": "3f2a…" },             // or { "home": "work" }, when the credential has one
  "accountChanged": [ { "code": "accountLeftPool", "message": "…", "messageZh": "…", // a started Claude executor moved
                        "from": { "number": 2, "fingerprint": "3f2a…" },        // off an account that left its pool
                        "to": { "number": 3, "fingerprint": "9c1d…" }, "at": "…" } ], // (YN-138), the last 10
  "candidates": [
    { "id": "c-claude", "label": "Claude pool", "harness": "claude", "model": "opus",
      "state": "skipped",                                         // chosen | skipped | unknown | failed | notTried | off
      "reasons": [ { "code": "quotaLow", "message": "…", "messageZh": "…",
                     "params": { "until": "…" }, "condition": 0 } ], // params carry ISO times for the user's own time zone
      "readings": [ { "what": "weekLeft", "account": "2", "value": 12, "observedAt": "…", "source": "cswap" } ],  // a login's: the week its quota condition read, with "machine" on another machine (YN-175)
      "machines": [ { "machine": "local", "state": "ok", "weekLeftPct": 40, "resetsAt": "…", "observedAt": "…" },   // only in a preview, under a login with a quota condition (YN-175):
                    { "machine": "mac-mini", "name": "Mac mini", "state": "low", "weekLeftPct": 12, "resetsAt": "…",  // this host and each machine it may run on,
                      "observedAt": "…", "reason": { "code": "quotaLow", … } } ],                                     // ok | low | unknown
      "accounts": [ { "number": 2, "fingerprint": "3f2a…", "state": "low", "weekLeftPct": 12, "resetsAt": "…" } ] } ],   // pick | ok | low | unknown; the last two only when the reading is known
  "changedAtStart": { "from": null, "reason": "…",               // at a waiting executor's start, when one holds:
                                                                  // from its candidate before, when that left (YN-138), else null
                      "fromAccount": { "number": 2, "fingerprint": "3f2a…" }, // only when it had an account then
                      "harnessFrom": "opencode" },                // only when its harness changed then (YN-66)
  "left": { "code": "accountLeftPool", "message": "…", "messageZh": "…", "at": "…", // only when what it was routed to left
            "from": "c-claude", "fromAccount": { "number": 2, "fingerprint": "3f2a…" } }, // before it started (YN-138)
  "applyFailed": { "candidate": "c-codex", "message": "…", "at": "…" }, // still waiting: it could not be given that one now
  "earliest": { "at": "…", "candidate": "c-claude" } }            // only when none could be chosen
```

### How a candidate is chosen (S3b1)

Candidates are read in order, and the first one that meets every rule below
is chosen. The other candidates are marked `notTried`.

- **Turned on:** a candidate turned off is `off`.
- **Not already failed:** one that already failed to start this executor is `failed`, so each is tried once.
- **Of a harness it can be given:** at dispatch (YN-70) and at a waiting executor's start (YN-66), a harness its machine can't run now is `harnessUnavailable`, with `params: { harness, machine }`: OpenCode while this Core has it off, Codex on a contained machine. At dispatch `machine` is null when the dispatch and its template name none (this Core host) or `auto`. An executor something of which already ran is given its own harness only (`otherHarness`).
- **Runs on the machine:** a credential other than `login`, and any OpenCode or dsh candidate, runs on this Core host only (`hostOnly`). A candidate whose `machine` condition doesn't name the executor's machine is `otherMachine`, with `params: { machine }` (null when none is named: this Core host).
- **Keeps the permission level:** with a [permission level](#permission-levels-yn-56), a candidate whose harness doesn't keep it is `skipped`, with `levelNotKept` and `params: { level, harness }`.
- **Serves the tier:** with a [tier](#tiers-yn-70), a candidate whose `tiers` don't include it is `skipped`, with `tierNotServed` and `params: { tier }`.
- **Its credential is there:**
  - an `apiKey` key must be set (`keyMissing`);
  - a Codex home must be listed (`homeMissing`).
- **A pool picks an account:** among its accounts for which each `quota` condition holds, by its `pick` (YN-150). `mostRemaining` (the default) takes the one with the most of its week left, ties to the lower number. `soonestReset` takes the one whose week resets at the earliest known time still ahead; an account whose reset time is unknown, or has already passed, comes after one still ahead, and those are ordered by the week left and then the lower number. Under `soonestReset`, an account whose reading shows 0% left counts as used up even with no `quota` condition. Either way each account is marked `pick`, `ok`, `low` or `unknown`, and carries the share of its week left (`weekLeftPct`) and when it resets (`resetsAt`) when its reading is known.
- **Its conditions hold:**
  - `timeWindow`: `outsideWindow`, or `windowEndsSoon` when fewer than `minMinutesLeft` minutes are left. Either one's `params.until` is when the condition next holds: the start of the next stretch, inside or outside the schedule as it wants, of at least `minMinutesLeft` minutes;
  - `quota`: `quotaLow`, until the week resets. One without `weekLeftPct` holds, with the note `quotaRetired` (above). On another machine a `login`'s is read from that machine's own reading (YN-175);
  - `dailyApiCap`: `dailyCapReached`, counted on its key's spend today.
- **Under the Workspace's daily cap:** for every `apiKey` candidate, `workspaceCapReached`.

A reading that is missing, stale or unknown, or a kind this Core doesn't
know, is unknown. Codex and dsh API-key spend is unknown too. The candidate's
`unknown` rule then decides: `skip`, the default, marks it `unknown`, and
`pass` lets it be chosen, with the unknowns kept as its reasons.

When none is chosen, `earliest` names the soonest time a reason gives
(`params.until`), such as when a time window next holds or a quota's reset.
At a waiting executor's start every candidate it could be given counts,
whatever its harness.

`POST /api/routing/evaluate` and `POST /api/routing/simulate` (below) use
this evaluator, with the readings as Core last observed them.

### Permission levels (YN-56)

A permission level is a permission said once for every harness. Core maps it
to each harness's own setting, so it holds whichever harness routing chooses.

| Level | | Codex (`permissionPreset`) | Claude Code (`permissionMode`) | OpenCode (support stops at 2.2.5) | DeepSeek Harness (`dsh`) |
| --- | --- | --- | --- | --- | --- |
| `ask` | Ask you first | `ask`: its workspace-write sandbox; leaving it asks you | `default`: what its settings don't allow asks you | Everything asks but reading (a `.env` file asks), searching, listing, asking you and its to-do list | `workspace-write` sandbox, approval `ask`: leaving it asks you (a card). Inside it, commands and edits run without asking, and reads go anywhere, where OpenCode asks before each, so routing gives dsh no executor at this level (`askNotRouted`, see [dsh as the Flash executor](#dsh-as-the-flash-executor-yn-277)) |
| `auto` | Auto-approve | `auto`: the same sandbox; its automatic reviewer decides leaving it | `auto`: its classifier decides each action | A local executor on Unix: Core answers every permission request itself, never you (see [Core answers an OpenCode executor at Auto-approve](#core-answers-an-opencode-executor-at-auto-approve-yn-78)). Another OpenCode Agent at this level: everything is allowed but a folder outside its own and a loop of the same failing call, which ask; reading a `.env` file asks | The same sandbox: Core refuses leaving it and asks no one. dsh has no reviewer. An executor's file tools are refused what an OpenCode executor's are: reading a `.env` file, a protected location, Core's data directory, and writing outside the project and its own temporary directory; any other file reads, as it does for OpenCode (see [Yuzuno's file fence](dsh.md#yuzunos-file-fence-yn-277)). Another dsh Agent at this level reads and writes as dsh does |
| `full` | Full access | `full`: no sandbox, never asks | Doesn't keep it: Yuzuno never starts it in a mode that skips its checks | Everything is allowed | `danger-full-access`, approval `never`: nothing is sandboxed |
| `read-only` | Read only | `read-only`: its read-only sandbox without network, never asks; see [Read only](#read-only-yn-74) | `default`, without its shell, file writes, web or sub-agents; see [Read only](#read-only-yn-74) | Everything is denied but reading (not a `.env` file), searching, listing and the Yuzuno tools below | Doesn't keep it: its network, `web_fetch` and MCP tools are open at every level |

No level is each harness's own default for new Agents, kept everywhere. On
OpenCode that is its own configuration: its default agent allows everything
but reading a `.env` file. On dsh it is Ask you first, so routing gives dsh
no executor whose template names no level either.

dsh keeps a level as its sandbox and approval policy, written in Core's own
configuration patch at each start and read back before dsh runs; a level
change starts a new dsh ([DeepSeek Harness](dsh.md#permission-levels-and-approvals)).

OpenCode keeps a level as rules of its own. Each start of an OpenCode
executor that has a level gives that executor's `opencode serve`, and no
other process, the level's rules in `OPENCODE_CONFIG_CONTENT`. The level is
kept in its own table and read again at every start. OpenCode 2.2.5 appends
those rules to every agent's rules, after its defaults and the user's and the
project's configuration, and decides by the last rule that matches. So they
hold over an `opencode.json` that allows more.
- **The start checks it.** Core reads every agent's rules back
  (`GET /api/agent`). If an agent doesn't decide as the level does for an
  edit, a command, a fetch, a folder outside its own or a `.env` file, the
  start is refused. A configuration OpenCode reads after Yuzuno's, such as a
  managed one, is what can make them differ. The refused start is a definite
  failure, so a routed executor's rebuild tries the next candidate.
- **On OpenCode, no model reviews an action.** Codex's Auto-approve has an
  automatic reviewer and Claude Code's its classifier. OpenCode has neither.
  For a local OpenCode executor at Auto-approve, Core answers by fixed rules
  instead (below). For another OpenCode Agent at this level, everything inside
  the project is allowed, and only a folder outside it or a call that keeps
  failing asks you.
- **No sandbox confines OpenCode's commands, at any level.** OpenCode 2.2.5
  scans each shell command for its working folder and the folders it names,
  and asks for those outside the project (`external_directory`). It refuses a
  command it can't scan. A path the scan can't see, such as one inside a
  script the command runs or in a variable, is not checked, and nothing
  confines what the command does while it runs.
- **OpenCode's own read-only `plan` agent may edit too** under Auto-approve and
  Full access.
- **A Core before core.29** keeps no OpenCode level: it starts an OpenCode
  executor with OpenCode's own configuration, whose default allows everything
  but reading a `.env` file (see [With an older Core](#with-an-older-core)).
- **Ask you first** keeps the rules in the table. Core's own answers for it,
  and "always allow this folder", are not in this Core yet (YN-78 S5).

#### Core answers an OpenCode executor at Auto-approve (YN-78)

A local OpenCode executor at Auto-approve on Unix starts with Core's own
answers to its permission requests. None of its requests reaches you.
Every other Agent and level starts as the table says.

- **Only on OpenCode 2.2.5.** Core's answers were checked against that
  release's own source, so they are its alone. This is kept apart from the
  release the rest of Core's OpenCode support stops at, also 2.2.5 (YN-119,
  [OpenCode Agents](opencode.md)): a newer release that starts at another
  level does not widen it. On any other release, an executor at
  Auto-approve gets no working connection, and its error says which release
  it found and that only 2.2.5 is supported. Ask you first, Full access,
  Read only and an Agent that is not an executor are not affected.
- **One start, all or nothing.** Before its OpenCode starts, Core works out
  the protected locations below and makes its rules and an instructions file,
  `yuzuno-rules.md` in the executor's own folder, which OpenCode loads. Once
  OpenCode's server runs, Core checks its release, reads every agent's rules
  back against each part of them, and asks OpenCode which folder and Git top
  it works in, whose real paths are then fixed as the project's. If any part
  fails, the executor has no working connection, and its error says why in
  its own text. A failure before the start leaves at most the instructions
  file; one after it stops the server Core started, before any session or
  Turn on it. The executor never runs with the older, wider Auto-approve
  rules.
- **What the rules say.** Nothing statically allows a read, a search, a
  listing or a folder outside the project: each is handed to Core, or
  denied. Core's data directory, the protected locations and `.env` files are
  denied. Writing outside the project is denied, except in the executor's own
  temporary directory (`$TMPDIR`).
- **How Core answers.** Each request is tied to the tool call that made it.
  For pinned 2.2.5 that is a running call with its whole input. Core then
  decides by where the call really reaches, its links followed:
  - inside the project, as before, except reading a `.env` file;
  - outside it, a read, search or listing only, and not of a protected
    location, Core's data directory (but OpenCode's own output folders and the
    executor's temporary directory) or a `.env` file;
  - a write or a command only in the executor's own temporary directory.

  A refusal fails only that tool call, with a reason the instructions file
  explains; the run goes on. OpenCode's own tools tell the model only
  `Unable to …`, so the instructions file is how it learns why.
- **Protected locations.** Under the home, whether or not they exist:
  `.ssh`, `.gnupg`, `.aws`, `.config/gcloud`, `.azure`, `.kube`, `.docker`,
  `.config/gh`, `.password-store` and `.local/share/opencode`, on Linux also
  `.local/share/keyrings` and on macOS `Library/Keychains`; the files
  `.netrc`, `.git-credentials`, `.config/git/credentials`, `.npmrc`,
  `.pypirc`, `.cargo/credentials`, `.cargo/credentials.toml` and
  `.codex/auth.json`, on Linux also `.claude/.credentials.json`.
  - Where a variable moves one of them, both places are protected:
    `GNUPGHOME`, `AZURE_CONFIG_DIR`, `GH_CONFIG_DIR`, `CLOUDSDK_CONFIG`,
    `DOCKER_CONFIG` and `PASSWORD_STORE_DIR` whole; `auth.json` in
    `CODEX_HOME`; the credentials files in `CARGO_HOME`; `gcloud`, `gh` and
    `git/credentials` in `XDG_CONFIG_HOME`; `opencode` (and on Linux
    `keyrings`) in your own `XDG_DATA_HOME`; the files `AWS_CONFIG_FILE`,
    `AWS_SHARED_CREDENTIALS_FILE`, the npm config files, and each file
    `KUBECONFIG` lists.
  - Only those variables' values are read, never the whole environment or a
    key. An empty value, other than an XDG variable's or `KUBECONFIG`'s, a
    relative one, or one too long, stops the start rather than protecting
    less. There is no setting for more locations yet.
- **Bounded, and never your prompt.** From a request's arrival Core has 20 s
  to prepare its answer, then 30 s to start sending it, each session sending
  one answer at a time. From that first send, 30 s to deliver and check it,
  at most three sends. If its fate is still unknown, the session is
  interrupted (15 s), then the request's disappearance awaited (10 s), then
  the executor's OpenCode is ended: SIGTERM and, 12 s later, SIGKILL. That
  is at most 117 s to sending SIGKILL, plus the system's own exit time.
  Several faults of one executor share one teardown, at the earliest time
  planned. Too many requests at once (64, or 16 MiB of them), or an answer
  that can't start sending in time, closes the executor's connection the
  same way. You can reconnect it.
- **What is recorded.** An allowed request is counted, never logged one by
  one. Every other outcome (a refusal, a request gone, an unknown delivery,
  a teardown) is journaled once, as `opencode/autoAnswer`, with its reason
  only once its delivery is certain.
- **What this does not do.**
  - It is no sandbox. A command run in the project or in `$TMPDIR` can still
    read or write anywhere, as today.
  - A search inside the project is not checked for `.env` files.
  - A hard link to a protected file can't always be recognized.
  - A request another refusal rejects with it is recorded, and can't always
    be avoided.

#### Read only (YN-74)

`read-only` is for an executor that reads and proposes and changes nothing itself, such as a [workspace cleanup](workspace-cleanup.md)'s. It has no shell, except one in Codex's read-only sandbox. It has no tool that writes a file, starts no Job and has no network. Every harness but dsh keeps it.

**Yuzuno's own tools.** The executor may call only these:
- `cleanup_inventory`, `cleanup_plan_submit`, `cleanup_plan_get`, `cleanup_apply`;
- `task_get`, `task_list`, `task_update`, `task_comment`, `task_submit_result`, `task_result_get`;
- `brief_get`, `brief_update`, `brief_guide`;
- `peer_read`, `peer_send`, `peers_list`;
- `job_get` and `job_logs`, which read the inventory's Job;
- `yuzuno_guide`.

Core lists no other tool to that Agent and refuses any other call before anything runs (`read_only:`), whatever its harness was told. So `job_submit`, every other Job, run, merge, PR, review, CI, delivery and service tool, `task_create`, `task_dispatch`, `task_claim` and `cleanup_restore` are out. A tool added later is out until it is named in that list.

**Each harness:**
- **Claude Code** starts in `default` mode.
  - Started without (`disallowedTools`): `Bash`, `BashOutput`, `KillShell`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `WebFetch`, `WebSearch`, `Agent`, `Task`, and every Yuzuno tool outside the list.
  - A `PreToolUse` hook lets only `Read`, `Glob`, `Grep`, `ToolSearch` and the listed Yuzuno tools run. Anything else is denied before any permission check, so a rule in the user's settings that allows another tool, such as another MCP server's, doesn't apply.
  - It sends no permission request, and its mode can't be changed.
- **Codex** starts with its `read-only` preset: a readOnly sandbox without network, which its operating system enforces, and approval `never`.
  - On Yuzuno's MCP server, only the listed tools are enabled.
  - Every other MCP server the machine's Codex configuration names (`config/read`) is turned off for that thread. The configuration file is never written.
  - Core reads the thread back from Codex's answer to `thread/start` or `thread/resume`. A sandbox other than readOnly without network, or an approval other than `never`, refuses the start.
  - The executor's Codex permission can't be changed.
- **OpenCode** gets rules that deny everything (`"*": "deny"`), then allow `read` (but not a `.env` file), `grep`, `glob`, `list` and the listed tools as `yuzuno_<tool>`. The start reads every agent's rules back, as at every level, now also for `bash` and for a Yuzuno tool kept and one not kept.

**Read-only means it changes nothing, not that it reads only its Project.** Claude Code's `Read`, `Glob` and `Grep`, and Codex's read-only sandbox, can still read files outside the Project's folder. OpenCode's rules deny a folder outside its own (`external_directory`), as at every other level. Nothing at this level can write a file, wherever it is.

The level is kept with the executor on every harness, not only OpenCode, because each start applies more than a mode.

A Core before core.31 doesn't know `read-only`, so it can't use a template with it.

A template's level goes with each dispatch from it ([Executor
templates](executor-model.md#executor-templates)): routing passes over a
candidate whose harness doesn't keep it. When no enabled candidate keeps it,
the dispatch is not routed and starts on the default harness for new Agents,
with the level; one that harness doesn't keep is refused (`level_not_kept`).
The previews take one too (`permissionLevel`, below).

### Tiers (YN-70)

A tier is the kind of model an executor's work wants: `strong`, for
designing, investigating, deciding and checking, or `fast`, for building
what was decided. It is the user's choice of 2026-11-09: design with a
strong model, build with a fast one, and review, as now, with the
Workspace's reviewer.

- **Where an executor's tier comes from.** Its dispatch's own
  (`task_dispatch` with `executor.tier`), else its template's
  ([`tier`](executor-model.md#executor-templates)), else none. Its route and
  its materials say it with `tierSource`: `lead` or `user` for a dispatch's
  own, by who dispatched, `template` for its template's. A rebuild after a
  failed start dispatches as the first did, with the same tier.
- **Which candidates serve it.** Those whose `tiers` include it, and every
  candidate without `tiers`. Routing passes over the others
  (`tierNotServed`), at dispatch, as the stand-in of an executor that waits,
  and at a waiting executor's start. An executor without a tier may be given
  any candidate, as before.
- **When none that serves it holds now,** the executor waits, as for any
  other reason none can be chosen. When no enabled candidate serves its tier
  at all, it is not routed: at dispatch it starts on the defaults for new
  Agents, as for a level no candidate keeps, and one already waiting is
  released (`noCandidate`). To let a strong candidate take fast work while
  the fast one is out of its window, give it both tiers.
- **A template fixed to its harness** (`routing: "fixed"`), or routing off,
  starts as it would without routing; its materials still say its tier.

### Routing at dispatch (S3b2)

When the policy is on and the template is not `routing: "fixed"`, a
dispatch is routed:

- **A candidate is chosen in the dispatch's own transaction.** It reads the
  readings as Core last observed them, and gives the executor:
  - its harness, model and effort. Its permission is the template's [permission level](#permission-levels-yn-56) on that harness; a template with none gets that harness's defaults for new Agents. A candidate whose harness doesn't keep the level is passed over;
  - its account or key: its runtime profile, set as soon as the executor exists and before it can start.
  A candidate that runs on this Core host only makes it run here, and so
  does one with a `machine` condition when the dispatch names no machine or
  `auto` (it held for this Core host), and a `login` with a `quota`
  condition then (YN-175: it was judged by this host's own login). The record
  of why is kept on the dispatch (`route_json`), in `task_get` under
  `executorSlot.route`, and in `GET /api/routing/choices`.
- **When none can be chosen, the executor waits.** It is made with the
  harness of the first candidate that could run there (of a harness its
  machine runs, and not one its `machine` condition leaves out), keeps its
  level and serves its tier, a stand-in, and stays in the queue while executors after it start. At each
  slot pass routing is read again, among every candidate it could be given,
  whatever its harness (YN-66). The first that holds gives it its harness,
  model, effort, permission and account or key, and it starts in turn:
  - Nothing of it has run, so a candidate of another harness than its
    stand-in's is given it in place. It keeps its Agent, task, mail and place
    in the queue, and gets exactly what a dispatch choosing that candidate
    gives an executor: harness, model, effort and settings, the level as that
    harness's own permission, and the account or key.
  - This is done under the executor's own lock, its route written last. No
    slot pass starts it before that write, and another pass that read it as
    waiting reads it again under the lock and leaves it as it is.
  - Its route says `changedAtStart`, with `harnessFrom` when its harness changed.
  - A candidate it can't be given now, such as a default model that can't be
    checked, leaves it waiting with `applyFailed`; the next pass tries again.
  - Its machine is fixed at its dispatch: waiting on another machine, it is
    never given a candidate that runs on this Core host only, nor one whose
    `machine` condition leaves that machine out.

  If none ever could, it is released and starts in turn as it would without
  routing, on the host's own login: its route says `released`, with
  `routingOff` when routing was turned off, or `noCandidate` when no candidate
  it could be given is left: none enabled that is not excluded for it after a
  failed start, of a harness its machine runs, that keeps its level and
  serves its tier, whose `machine` condition, if it has one, names its
  machine, and, while it waits on another machine, not this Core host's
  only.
- **A start that fails for certain** is rebuilt once, as before. The rebuild
  leaves out the candidate the failed executor was started with
  (`excluded`), so it tries the next one.
- **An executor routed but not started yet keeps what it was given while it
  is there (YN-138).** When it has left, the executor is routed again before
  it starts, among every candidate, as one that waited from its dispatch.
  It has left, for certain, when:
  - its candidate was removed (`candidateRemoved`) or turned off (`candidateOff`);
  - its claude-swap account was taken out of its pool's `accounts`
    (`accountLeftPool`), or a fresh claude-swap list no longer lists it
    (`accountNotListed`);
  - its candidate runs on another account or key now (`credentialChanged`),
    or its key or Codex home is gone (`keyMissing`, `homeMissing`).

  A quota running low or a time window closing is not leaving, and a
  reading that is missing, stale or unavailable decides nothing. Routing
  off, nothing is judged. At each slot pass, under the executor's own lock
  and only while its slot still waits, one transaction writes its route
  `waiting` with `left` (why, and the candidate and account it had) and
  removes its runtime profile. The same pass then routes it: the first
  candidate that holds, whatever its harness, and its route's
  `changedAtStart` says `from` (with `fromAccount`) and `left`'s reason; none
  now, it waits, keeping `left`; none it could ever be given, it is
  released onto the host's own login. Saving the policy wakes a pass at
  once. One a pass took to start first starts as it was routed.
- **Once started, an executor keeps its candidate.** A Claude executor's
  claude-swap account that left its pool is changed for another account of
  the pool ([claude-swap accounts](#claude-swap-accounts)); nothing else of
  it is.

### A designated candidate (R-112 M9)

A dispatch can give its executor one candidate of the policy: one model,
for this dispatch only. The policy's order and every other dispatch stay as
they are. Use `task_dispatch` with
`executor.designation: {candidateId, mode, askKey?}`:

- **`preferred`** gives the executor that candidate if it can be given now.
  If it can't, the dispatch is routed as usual. The route records where the
  executor went and why.
- **`required`** gives the executor that candidate or nothing:
  - If the candidate can't be given at dispatch, the dispatch is refused
    (`designation_unavailable`, with why). No executor is made and the
    approval is not used.
  - An executor already queued for it that can't be given it any more stops
    instead of waiting without end: its route says `stopped`
    (`designationUnavailable`) and its start is refused. Core's rebuild then
    tries the same designation once more. When that fails too, Core blocks
    the task and mails the dispatcher.
  - It never takes another candidate, and routing turned off while it waits
    does not release it onto the host's login.

The candidate is checked as any candidate is: enabled, its key or account,
quota, time window, machine, harness and permission level. A designation
only narrows routing to that one candidate. Without routing there is
nothing to designate: routing off, or a template with `routing: "fixed"`,
is refused with `designation_needs_routing`.

**Who designates.** The user, in their own dispatch, names a candidate
directly (no `askKey`; the route says `by: "user"`). A lead names one only as
the user approved it on Home, each time:

1. The lead puts an Ask under the task's card with
   `ask.designation: {taskId, candidateId, harness, model?, policyVersion, mode, reason, expiresAt}`.
   Its question names the model (or, with none, the harness) and the mode,
   and says what happens if the candidate can't be given. Its options are
   `approve` and `decline`. Core refuses the Ask at once when:
   - its writer is not a lead (`designation_not_lead`);
   - the task is not in the Project (`designation_task_unknown`);
   - routing is off (`designation_routing_off`);
   - no enabled candidate has that id (`designation_candidate_unknown`);
   - the policy is at another version (`designation_policy_changed`);
   - the harness or model differs from the candidate's (`designation_candidate_changed`);
   - `expiresAt` is in the past or more than 72 hours ahead (`designation_expiry`);
   - the question does not name the model and the mode (`designation_question`).
2. The user chooses `approve` on Home. Nothing else approves it: not their
   words, a note, a comment, a message or an Agent.
3. The lead dispatches the task with `executor.designation` naming the same
   candidate and mode, and `askKey`, the Ask's key. Core reads the Ask's row
   itself, in the dispatch's transaction, and refuses the dispatch in either
   mode, with nothing made or used, when:
   - `askKey` is missing (`designation_ask_required`);
   - no live Ask with a designation has that key (`designation_ask_missing`);
   - the Ask is another lead's (`designation_not_yours`);
   - it is for another task (`designation_other_task`);
   - the dispatch names another candidate or mode (`designation_mismatch`);
   - the user declined it (`designation_declined`);
   - it is unanswered, answered in words only, or resolved (`designation_not_approved`);
   - it was written again after the reply (`designation_ask_changed`). An edit keeps a reply, so the version the user approved is the only one that counts;
   - it has expired (`designation_expired`);
   - the policy has changed since it was asked (`designation_policy_changed`);
   - the candidate has changed (`designation_candidate_changed`) or been turned off (`designation_candidate_off`);
   - the approval is used already (`designation_used`).

   Falling back to automatic routing is only for a candidate that can't be
   given now. It never stands in for an approval that doesn't check.

**Once.** The dispatch that uses an approval writes a row in
`routing_designation_uses`, keyed by the Ask's key and version. That write
is in the dispatch's own transaction, so a refusal uses nothing.
- A retry of the same request replays its answer.
- Any other request is refused (`designation_used`), even a lead's request
  named like a rebuild when no rebuild was begun.
- Two dispatches at once are ordered by the write lock: one makes an
  executor and the other is refused.
- Only the rebuild of the executor it gave takes the designation again, in
  the same mode, without the Ask (which may be resolved by then). The lead
  resolves the Ask once the dispatch is made.

**The record.** The route (`route_json`, `task_get` under
`executorSlot.route`) and the executor's materials (`Designated model`) keep
`designation`, with these fields:
- what was designated: `candidate`, `harness`, `model` and `mode`;
- `by`, the user or a lead;
- for a lead's, `approval`: the Ask's key and version, when the user replied, when it expires, the policy version, who proposed it, why, and when it was used;
- `outcome`: `designated`, `fellBack` or `stopped`;
- for a fallback or a stop, `reason`, and where the executor went: `chosen`, `waiting`, or `unrouted` when nothing could stand in.

A queued executor is routed again (YN-138) as its mode says. Its designated
candidate comes first while the policy still has it with the same harness
and model. A `preferred` one then falls back to any candidate. A `required`
one stops.

### A real DeepSeek executor: the lab check (S3b3)

`routing_policy::e2e_tests` holds one ignored test that runs a real OpenCode
executor on DeepSeek through routing, in a lab Core: the test's own
Workspace, serving Core's routes on a free loopback port, so dispatch, the
slot pass, mail delivery and the executor's MCP are Core's own. It checks
that:

- the dispatch chooses the DeepSeek candidate, and the executor is OpenCode on `deepseek/deepseek-flash` with that key's profile;
- the key is in its own `opencode serve` (and what that started) and in no other process of the lab Core, Core's own included;
- its first turn, from the assignment's mail, completes, and its result is on the task;
- the turn's cost counts toward the key's day;
- no file of the lab Core but its key store holds the key.

It runs only in a lab Job, never against the daily Core. It needs:
- `YUZUNO_OPENCODE_BIN`, a real OpenCode 2.x;
- `YN34_DEEPSEEK_KEY_FILE`, a key file of 0600 that only the test reads, into the lab's key store;
- `XDG_CONFIG_HOME` and `TMPDIR` in a lab folder removed afterwards.

```sh
cargo test --locked --lib -- --ignored --exact --nocapture \
  routing_policy::e2e_tests::a_routed_deepseek_executor_does_one_real_turn_and_submits_its_result_with_its_key_in_its_own_process_only
```

### dsh as the Flash executor (YN-277)

A dsh candidate on DeepSeek Flash can take the fast-tier work of OpenCode's
Flash candidate. `routing_policy::dsh_e2e_tests` holds the lab check for it,
run as the OpenCode one above, with `YUZUNO_DSH_BIN` (a real dsh) instead of
`YUZUNO_OPENCODE_BIN`. A lead dispatches with a fast Auto-approve template,
and the test checks that:

- for a fast executor at Ask you first, the same policy gives dsh nothing (`askNotRouted`);
- routing passes over OpenCode's Flash candidate, which is off, and chooses dsh's;
- the executor is dsh on `deepseek-flash` at Auto-approve, with the key's profile;
- the key is in its own dsh and what that started, and in no other process of the lab Core;
- it starts with [Yuzuno's file fence](dsh.md#yuzunos-file-fence-yn-277) in place, which an executor at Auto-approve gets, and with its own temporary directory as its dsh's `TMPDIR`, `TMP` and `TEMP`;
- the project's `.env` is in none of its processes;
- its first Turn reads the task's mail, works through the Workspace MCP, commits and submits its result with the dispatch's ID;
- the dispatcher gets that result's mail;
- after a disconnect, a reconnect resumes its session in a new dsh with the same temporary directory, and a second Turn, from the lead's mail, writes a file there with its file tool;
- no file of the lab Core but its key store holds the key.

```sh
cargo test --locked --lib -- --ignored --exact --nocapture \
  routing_policy::dsh_e2e_tests::a_routed_dsh_flash_executor_takes_its_tasks_mail_and_submits_its_result_to_its_dispatcher_through_the_workspace_mcp
```

A candidate for it, with the off-peak window an OpenCode Flash candidate has:

```json
{ "id": "c-dsh-flash", "label": "dsh Flash", "enabled": true, "harness": "dsh", "model": "deepseek-flash",
  "tiers": ["fast"], "credential": { "kind": "apiKey", "keyId": "deepseek" }, "unknown": "skip",
  "conditions": [ { "kind": "timeWindow", "inside": false, "minMinutesLeft": 30,
    "schedule": { "timeZone": "UTC", "slots": [ { "days": [1,2,3,4,5], "from": "01:00", "to": "04:00" },
                                                { "days": [1,2,3,4,5], "from": "06:00", "to": "10:00" } ] } } ] }
```

**Ask you first goes to another candidate.** At Ask you first, OpenCode asks
you before each command, each edit, and each read outside its folder or of a
`.env` file. dsh asks only before going past its sandbox: inside it, it runs
commands and edits files without asking, and it reads anywhere. It can't ask
as often, so routing gives dsh no executor at Ask you first (`askNotRouted`),
whether the template names that level or names none (dsh's default is Ask you
first). The executor goes to the next candidate, at its dispatch and again at
a waiting executor's start. With none, it waits as `whenNone` says, and dsh
never stands in for it. A preview that names no level judges none. A dsh Agent
made at Ask you first another way, by hand or from a fixed template that names
dsh, starts as before: dsh's own Ask you first, without the file fence, which
is not OpenCode's.

Where else it falls back to another candidate:
- **Read only.** dsh doesn't keep it (`levelNotKept`).
- **Another machine.** dsh runs on the Core host only (`hostOnly`).
- **A dsh the fence can't fence.** At Auto-approve, its start is refused, and the executor is rebuilt once on its next candidate before the task's mail reaches it.
- **No temporary directory of its own.** At Auto-approve, an executor Core can't give one (as for OpenCode: its path too long for the platform, Core's temporary root unusable) fails its start before its dsh runs, naming why, and is rebuilt the same way.

dsh's shell, and the other programs it runs, are not read-fenced, as
OpenCode's shell isn't. They write where dsh's own sandbox lets them: the
project and the executor's temporary directory, and a `/tmp` of their own
with bubblewrap, the host's `/tmp` with Landlock or on macOS (see
[Yuzuno's file fence](dsh.md#yuzunos-file-fence-yn-277)).

**A spend cap falls back only with `unknown: "skip"`.** Core counts no spend
of dsh ([The daily API spend](#the-daily-api-spend)), so the Workspace's daily
cap (`dailyApiCapUsd`) and a `dailyApiCap` condition are unknown for a dsh
candidate (`spendNotCounted`). The candidate's own `unknown` rule decides, and
this guide changes no policy's rule:
- `unknown: "skip"`, as the candidate above has it: its state is `unknown`, and
  routing passes it over for the next candidate. With none, the executor waits.
- `unknown: "pass"`: its state is `chosen`, with `spendNotCounted` among its
  reasons. The cap limits nothing: dsh is chosen after the day's spend has
  passed it, and what dsh spends is not added to the day. That is the policy's
  explicit choice, not a fallback.

`routing_policy::tests::the_guides_dsh_flash_candidate_previews_as_the_guide_says_with_unknown_skip_and_pass`
previews the candidate above both ways through `POST /api/routing/evaluate`,
with the Workspace's cap and with its own; a preview saves nothing.

**What a dsh executor costs is an estimate.** The lab check reads the token
counts dsh writes in its session files (cache hits, cache misses and output,
for each model call) and prices them at DeepSeek's published prices. That is
an estimate, not a bill. It doesn't show:
- that the counts match DeepSeek's account: they carry no request ID to match
  against its usage records;
- that each model call is counted once: dsh's retries of a failed call, a
  resumed session after a reconnect, and the model calls of `web_search` are
  not shown to be in the counts once each;
- the price: the split between cache hits and misses, and the peak or off-peak
  rate, come from that reading, not from a bill.

Until something matches them against DeepSeek's account, Core can't hold dsh
to a cap.

### More routes in S3b

- `POST /api/routing/evaluate { policy?, at?, assume?, permissionLevel?, tier? }` answers one `route_json` with `at: "preview"`.
  - `policy` is an unsaved draft; by default, the saved one.
  - `assume` takes `{ accountsUsedUp: [fingerprint], codexUsedUp: [home], spendCapReached, onePasswordDown }`.
    A Codex home assumed used up fails its quota condition even before Core has a reading of it; a claude-swap account is known only from a reading.
- `POST /api/routing/simulate { policy?, from, to, stepMinutes, assume?, permissionLevel?, tier? }` answers `{ segments: [ { from, to, chosen } ] }`. It keeps the current readings and varies only the time.
- `permissionLevel` is `ask`, `auto` or `full`, for an executor of that [level](#permission-levels-yn-56); another value is refused (`path: "permissionLevel"`). Left out, no level.
- `tier` is `strong` or `fast`, for an executor of that [tier](#tiers-yn-70); another value is refused (`path: "tier"`). Left out, no tier. A preview's record has the tier without `tierSource`.
- `GET /api/routing/choices?limit=20` answers `{ choices: [ { dispatchId, taskId, agentId, executorName?, route } ] }`, newest first. `executorName` is there while the executor's record is kept.

### The models routing's picker offers for OpenCode: `GET /api/routing/models?harness=opencode` (YN-57)

This route is on the same boundary as the routing keys.

The Settings page's model picker reads each tool's models from a different place:
- Claude Code's from `/api/models?harness=claude`;
- Codex's from `/api/models`;
- OpenCode's from this route, as a new executor's OpenCode would list them.

An Agent's own catalog (`/api/agents/:id/models`) comes from its own OpenCode, with that Agent's logins. A routed executor's OpenCode starts with a database of its own, and OpenCode lists only the providers it can reach. So the two catalogs can differ.

Each read starts an OpenCode for that read only. It gets:
- a throwaway database and XDG folders under `opencode/catalogs/` in the Workspace folder, and the cache Core's Agents share;
- the user's OpenCode config, Core's environment and Core's default folder, with models.dev fetching off;
- `yuzuno-catalog-only-not-a-key` in `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`, the variables an executor gets its routing key by. Any value Core's own environment has for them is replaced, so the process holds no key. OpenCode lists models without asking a provider.

The answer has the shape of an Agent's catalog: `models`, `providers`, `default` and `opencode`.
- A provider that OpenCode reached only through a placeholder has `source: "routingKey"` and its `keyProvider`.
- A provider that Core's own environment gives every executor stays `env`.

How a read ends:
- **Time limit:** a read takes at most 20 seconds.
- **When it stops early:** past that limit, on an error, or when its request goes away, its process group is killed and its folder removed. The next read removes any folder a stop left behind.
- **One at a time:** a request that comes during a read waits for it and takes its answer.
- **Errors:** `503 {code: "unavailable", error}` says why OpenCode could not list its models: OpenCode is off on this Core, not installed, or too slow. Any `harness` other than `opencode` gets `400 {code: "invalid"}`.

## The review order (YN-291)

A code review can choose its reviewer from this page's candidates instead of
using one fixed reviewer. It reads the same candidates, conditions, readings
and evaluation (`routing_policy::evaluate`, unchanged), in an order of its own.
Execution's order, its switches and its choices are not changed by it.

### Where it is kept, and which one a task uses

- The Workspace's order is kept under `review.order`, a project's under
  `review.order.project:{id}`, as `{version, updatedAt, enabled, autoFallback,
  items: [{id, enabled}]}`. An item names a candidate by its `id`; its harness,
  model, credential and conditions stay in the policy only. An item's `enabled`
  is the review's own: a candidate turned off for execution can still review.
- The fixed reviewer's keys (`review.settings`, `review.settings.project:{id}`)
  are not changed. They refuse fields they don't know, so an older Core reading
  the same Workspace keeps using its fixed reviewer and never sees an order.
- A new review of a task uses the first of these that applies: the project's
  order while it is on, the project's fixed reviewer, the Workspace's order
  while it is on, the Workspace's fixed reviewer, the built-in reviewer
  (Codex, GPT-6.1 Sol). With no order saved, or none on, reviews are exactly as
  before. Deleting a project deletes its order.
- In a project's settings, leaving its own order changes the reviewer under it
  first and removes the order last: for a fixed reviewer, the reviewer is
  saved and then the order deleted; to inherit, the project's own reviewer is
  cleared and then the order deleted. If the first step fails, the order still
  decides. If the removal fails or its answer is lost, the page reads the order
  again and says that new reviews still follow it; saving again retries.
- A delivery flow (`delivery_enable`, `delivery_continue`) doesn't take an
  order in this version: under one it is refused and authorizes nothing, and
  `delivery_get` shows `settings: {mode: "order", ...}`. A delivery authorized
  before the change stops as for any change of the review settings.

### Which candidates can review

| Candidate | In a review order |
| --- | --- |
| Claude Code on this host's login, with a model of the native catalog | Can review. The start is refused before the prompt unless Claude Code reports a subscription login (`subscriptionType`, no `apiKeySource`, first-party). |
| Codex on this host's login, or on a listed Codex home | Can review, always with GPT-6.1 Sol; a candidate naming no model counts as Sol. Only a `chatgpt` account whose user ID or email Codex names: see [the account a Codex reviewer is given](#the-account-a-codex-reviewer-is-given). |
| Codex with another model | Blocked (`codexModel`). |
| A Claude candidate naming no model | Blocked (`claudeModelMissing`). |
| A routing key | Blocked (`apiKey`): billed by use. |
| A claude-swap account | Blocked (`pool`). Core binds an account by email and organization UUID, but Claude Code reports the organization's name before the prompt, so the account can't be confirmed. |
| OpenCode, dsh | Blocked (`harness`). |
| A machine condition that leaves this Core host out | Skipped (`notLocal`): reviews run here. |

A blocked candidate can't be saved in an order. A skipped one can, and is
judged again each time.

### How a round's reviewer is chosen

- The items that are on and can review are judged in the order's sequence, as
  copies turned on, without tiers, for this Core host, by `evaluate`. The first
  whose conditions hold is chosen; quota, time windows and `unknown` are judged
  as for an executor. No one usable: the review is refused, saying each item's
  reason, and no round is created.
- The choice is fixed on the round when it is created: `reviewRoute` (`source`,
  `orderVersion`, `policyVersion`, `autoFallback`, the items with their
  candidates as they were, the evaluation record) and `attempts[0]`. A retried
  `requestId` returns that round; a later change of the order or the policy
  changes no started round.
- A continuation or an incremental round keeps its parent's reviewer: under an
  order, the parent's candidate, still on in the order, with the same harness
  and model, and usable now; otherwise it is refused. It never takes the next
  one. A fixed reviewer's round that follows a Codex home round is refused.
- A Codex home reaches only that review's own app-server, as `CODEX_HOME`. No
  review gets a routing key or a claude-swap account.

### The account a Codex reviewer is given

A subscription type says the account is a subscription, not whose it is. So a
Codex reviewer is given one account, and reviews with that one only:

- When it is chosen (a new round, a takeover, a round that follows another),
  Core starts a model-less app-server in its home (the host's own login for
  `login`) and asks Codex's `account/read`, as routing's quota reading does.
  Nothing of the PR is sent. It is chosen only if Codex reports a `chatgpt`
  account and names its user ID or email. The round keeps a fingerprint of
  them (`attempts[n].account.identity`: SHA-256, its first 8 bytes), never the
  email or the ID.
- One that can't be confirmed is left out of that choice with why
  (`homeMissing`, `accountUnreadable`, `notSignedIn`, `notSubscription`,
  `identityUnconfirmed`) and the next item is judged. It is never tried on the
  host's login or another home instead.
- The attempt's own app-server asks `account/read` again before `thread/start`.
  Another account, even another ChatGPT subscription, stops it with step
  `identity_mismatch`; an answer naming no account, or a round that fixed no
  identity, with `identity_unconfirmed`. Both are `before_prompt`, so with
  `autoFallback` on the next reviewer may take the round, with an identity of
  its own.
- A round that follows another keeps its parent's login or Codex home and,
  for Codex, the identity its parent fixed; another one refuses it.
- A round that follows an order's round on the host's own Codex login, once
  the task is back on a fixed reviewer, keeps that identity too: Core reads
  the login again before it creates the round, and the round's attempt
  confirms it before the prompt (`parentAccount`), and a round that follows
  that one keeps it the same way. Another account, or one Codex can't name,
  refuses it; start a new full review instead. A round that was a fixed
  reviewer's from the start follows as before.
- The trial of the order (`review-evaluate`) starts no Codex: it estimates
  from the order and its conditions only, and the account is confirmed when a
  round is created, so the reviewer a review actually gets may differ.
- A Claude Code login keeps no identity: it is this host's own login, as for a
  fixed reviewer, and the bridge checks only that it is a subscription.

### One takeover of a refused start

With `autoFallback` on (it is off by default), a round's first attempt that
failed can be handed to the next usable reviewer of the round's own items, once,
in the same task, slot, deadline and budgets. Each of these must hold:

- a full round, not a continuation or an incremental round, and its first attempt;
- no report: not completed, no findings, no correctness verdict;
- no source tool call at all, not even `review_changes`;
- not cancelled, and its process confirmed shut down before the next starts;
- the PR's base and head still the ones the round fixed, read again from GitHub once the next reviewer is chosen and its account read, just before the round is given to it;
- the round stored as the next reviewer's before that reviewer starts: if Core can't save it (the round was cancelled meanwhile, say), no other reviewer starts and the task is told of no handover;
- a failure of a class that qualifies, read from structured fields only, never from an error's text:

| Class | What says it | Handed on |
| --- | --- | --- |
| `before_prompt` | A step Core takes before the prompt failed (process, Codex's isolation checks, model, account), or the Claude bridge answered `review_start_refused` with `promptQueued: false` | Yes |
| `auth_rejected` | Claude's result: `terminal_reason: "api_error"`, status 401 or 403, type `authentication_error` or `permission_error`, no token in or out | A 403 only (PR #1213's record); a 401 is recorded |
| `quota_rejected` | This attempt's last `rate_limit_event` said `rejected`, not on overage, and its result is an error | Yes |
| `codex_after_prompt` | Codex's error notification after the prompt | No |
| `unclassified` | Anything else: a timeout, a disconnect, text only | No |

The second attempt gets nothing of the first one's output. Each attempt records
`candidateId`, `harness`, `model`, `account` (`{kind: "login"}` or
`{kind: "codexHome", id}`), `startedAt`, `promptSentAt`, `endedAt`, `outcome`,
`failure: {class, stage, code}`, `reads`, `totalCostUsd`, `shutDown` and
`takeover: {allowed, why, to?}`. `why` is `taken`, `off`, `notFullRound`,
`notFirst`, `cancelled`, `report`, `sourceRead`, `notEligible`, `notShutDown`,
`snapshotMoved`, `noNext`, `notSaved`, `deadline` or `restart`. A restart ends a running
round as `unknown`, its last attempt with it, and nobody takes it. The task
gets one line from Yuzuno Core when another reviewer takes a round. On Home a
review that stopped says `stopped: {class, code}`.

### Routes

These are on the same boundary as the routing policy: the user's page only,
refusing any `Authorization` header.

- `GET /api/routing/review-order` answers `{scope: "workspace", order, fixed,
  effective: {mode, source}, policyVersion, limits: {items: 8}, candidates}`;
  each candidate has `review: {state, code, message, messageZh}`.
- `GET /api/projects/{id}/review-order` answers the project's `order` and own
  `fixed`, what it `inherited`, and the same `effective`, `policyVersion`,
  `limits` and `candidates`.
- `PUT` on either, `{expectedVersion, order: {enabled, autoFallback, items}}`,
  saves it whole as the next version (`expectedVersion: 0` when there is none):
  `409 {code: "version_conflict", current}` if it changed since, `400 {code:
  "invalid", error, path}` for an item that is blocked, unknown or listed twice,
  or more than 8 items. `DELETE` removes it.
- `POST /api/routing/review-evaluate {projectId?, order?, assume?}` answers
  whom a new review would get now, with the rows of `/api/routing/evaluate`. A
  draft `order` is judged as given (`orderVersion: -1`). Nothing is saved,
  started or sent to a model.
- `review_list` rows of a round an order chose have `attempts` (a count) and
  `reviewer`; its `settings` is `{mode: "order", source, version,
  autoFallback, items}` under an order. A fixed reviewer's rows and settings
  are as before.

### Limits of this version

- claude-swap accounts don't review (see above).
- A 401 is recorded but not handed on, and Codex after its prompt never is.
- The bridge's `rate_limit_event`, Claude's `api_error_*` fields and Claude's
  account report before the prompt were checked against SDK 0.3.296 with a fake
  Claude Code; Codex's `account/read` with codex-cli 0.177.4 and an empty home.
  No paid review was run to check them. A signed-in Codex's `email` and
  `userId` follow Codex's protocol and were checked with a fake app-server
  only: a Codex that names neither can't review in an order.
- A Claude Code login's account isn't fixed on the round (see above).
- A missing `rate_limit_event` leaves a quota refusal unclassified: it isn't
  handed on.
