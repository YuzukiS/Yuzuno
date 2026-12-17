# YN-285: a Claude Agent's wait for its own Job is refused before it starts

An Agent that submits a Job is mailed its outcome by Core. The mail starts the Agent's next turn once it is idle, so a shell loop that waits for the Job only keeps the turn open. Now two things change:

- `job_submit` and `job_run_submit` answers say this in `whenDone`.
- A Claude Agent connected to a Workspace has a Bash or Monitor call refused before it starts when its command only waits for one of its own unfinished Jobs. The refusal names the Job and what to do instead.

`check.py` drives this through the entries the user's Core uses, on an isolated Core:

```sh
python3 acceptance/yn285-job-wait-guard/check.py <report.json> <old runtimes/claude dir>
```

It needs:
- `target/debug/yuzuno-workspace`;
- `runtimes/claude/node_modules` (`npm ci`);
- the installed Claude Code CLI on PATH;
- the systemd user manager (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`), for the lab Core's Jobs.

The old runtime is `runtimes/claude` of the base commit (`git archive 06db9403 runtimes/claude`), with this checkout's `node_modules` linked in. The lab goes under `.tmp/yn285/` of the checkout.

| Part | Real or stand-in |
| --- | --- |
| Core | Real: the binary built from this checkout, with its own data folder, home and port. |
| Jobs | Real: the lab Core's Job runner (systemd user units). Each Job waits for a release file the lab writes, then succeeds or exits 3. |
| Claude runtime | Real: `bridge.mjs` with the pinned Agent SDK and its `PreToolUse` hook, the installed Claude Code CLI, and the Workspace MCP it calls. `tee-bridge.mjs` sits between Core and the bridge. It passes every line through and logs only op names, versions, Core runs and Job IDs (a `start` carries the MCP token). |
| Model | A stand-in: a local Messages API fixture (`ANTHROPIC_BASE_URL`). It answers each step of each turn with a fixed tool call or text, and takes Job IDs from the `job_submit` results as a model would. It answers at once, with no thinking time. No account, no model call. |
| Approvals | The lab grants every approval Claude asks for, and records it. A refused call asks none. |

## Phases

| Phase | What happens | What must hold |
| --- | --- | --- |
| submit | The model submits Job A (artifact `checks/out.json`). Right after the answer, it asks for a background `until [ -f checks/out.json ]; do sleep 30; done` (a mark first), then the same loop in the foreground. | The answer has `whenDone`. The bridge took the list naming A before the model's next request. Both calls are refused with A's ID, ask no approval and never run (no mark, no background task). |
| normal | While A runs, the model does unrelated work. | These run after the lab's approval: a one-time `cat` of A's file, a wait for an unrelated file, `( … ) & wait $!`, and an unrelated background command. Refused: Monitor `tail -f` of A's log (named by its ID); after submitting Job B, a background `sleep 20; cat <B's log>`. Then two reads of A's file that are no wait run: `printf "%s\n" "sleep later" >> <mark>; cat checks/out.json …` (a quoted argument) and `sleep 1; touch <mark>; cat checks/out.json …` (a sleep with other work next). |
| mail-a | A is released and succeeds. | Core's mail starts the next turn. The bridge took the list without A before that turn's prompt. The model reads the mail, the same until-loop now runs and ends at once, and the turn ends with its summary. |
| mail-b | B is released and fails (exit 3). | The mail turn reads it and `job_get`, and summarises. The list without B came before its prompt. |
| restart | The model submits Job C; Core restarts. | The new runtime's first list (a new Core run) names C and is taken before its first prompt. The same wait for C is refused. |
| old-bridge | Core restarts with the base commit's bridge, which has no hook and no `job_waits`. | One list is sent, answered `Unknown operation`, and no more. The wait for C runs and ends when C is released. C's mail turn summarises as before. |

## Results

The lab ran as Yuzuno Job `108e5ad9` on commit `b16ff521`, with Core rebuilt from it. Versions: Claude Code 2.1.337, Agent SDK 0.3.296, Node 22.23.2, on Linux. All six phases passed, in 31 s. The report stayed local (sha256 `78111f7fc403…`).

| Phase | Observed |
| --- | --- |
| submit | `whenDone`: "When this Job ends (succeeded, failed, cancelled or another end), Core mails you its outcome. The mail does not enter a turn while it runs: it starts your next turn once you are idle, so nothing has to wait for it (no Shell, Monitor, sleep or polling). With no other independent work now, end this turn; after the mail, read job_get(jobId=…) and job_logs. …". The list naming A was taken 64 ms before the model's next request. Both waits were refused with the same text, and no mark was written. |
| normal | The read printed `not-yet`, and the three other calls wrote their marks. The quoted-argument read and the sleep-with-work read both ran while A was running, and both printed `not-yet`. There were 5 approvals, one for each of these five calls. Monitor and the sleep before B's log were refused, naming A (`starting`) and B (`queued`). |
| mail-a | A succeeded. The list without A was taken 53 ms before the mail's prompt. The loop printed `{"ok":true}`, and the turn ended "Summary: Job A succeeded; …". |
| mail-b | B failed (`exit-code`). The list without B was taken 11.4 s before its mail's prompt, and the turn ended "Summary: Job B failed (exit 3); …". |
| restart | After the restart: `start`, a list during startup (answered "Runtime is not ready"), the list at ready (taken), then the prompt. The wait for C (`starting`) was refused. |
| old-bridge | One list, answered `Unknown operation`. The wait ran (one mark) and ended when C was released. C's mail turn ended "Summary: Job C succeeded; …". |

Claude Code shows a `PreToolUse` deny to the model as `PreToolUse:Bash hook error: <reason>` (`Monitor` for Monitor), as it does for the Read only hook. The reason is Yuzuno's:

> Yuzuno refused this Bash call before it started, so nothing was started: it waits for Job 39cc7bbf "lab a" (queued), your own unfinished work that Core tracks. Core mails you its outcome when it ends: succeeded, failed or cancelled. The mail starts your next turn once this one ends; it never enters a running turn. With no other independent work, end your turn now, and after the mail read job_get(jobId=39cc7bbf). Hand steps that need its result to Core instead of waiting: stages with needs, waitForAnalysis or afterRuns (job_run_submit). A command that reads these files once, without a wait loop, sleep or follow, is not refused.

Earlier runs, before the two no-wait reads were added and before the classifier fix: Jobs `837b6877` and `33bb0a61` on commit `5473cd4a` also passed all six phases. The first stored `whenDone` as empty because of how the lab read the submit result, which has since been fixed.

Seen, not changed here: a failed Job's mail started its turn about 11 s after the Job ended, while a succeeded Job's started at once.

## What this does not show

- A real model's choices: whether it ends its turn on the refusal and how it words its summary. The stand-in follows a script.
- A Claude Agent on an SSH machine. There, the Job's files are matched only when the Job runs on that machine, and its ID otherwise. The bridge and Core paths are the same.
- Waits the guard lets through run, as the unit tests record: another language, a script file, globs and unknown variables, and a call that does other work before or inside its wait.
