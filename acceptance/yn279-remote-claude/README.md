# YN-279: a remote Claude Agent's turn and approvals survive an SSH drop

The SSH session of a remote Claude Agent can now end without Core's goodbye: the network goes, or Core stops or restarts. When that happens, the Agent's host on the machine keeps the turn running and its approvals waiting. Once the machine answers again, Core takes the same session and turn back by itself. Nobody has to press Reconnect or send a message. The host protocol is described in `runtimes/claude/README.md` §3.

## Before (on `c52aa1f7`)

The real `remote-host.mjs` was run with a stand-in bridge:
- When the client dropped, the host **denied** the waiting approval ("Yuzuno lost its connection … not approved").
- It kept no frames, so the output from while no one was attached was lost.
- A reconnect while the turn ran was refused (`hostBusy`).
- Core marked the turn's outcome unknown. Only after the turn ended could a reconnect resume the session and read the result from history.

## The check

`check.py` drives an isolated Core through its HTTP API, the entries the UI uses:

```sh
python3 acceptance/yn279-remote-claude/check.py <report.json>
```

It needs `target/debug/yuzuno-workspace` and `runtimes/claude/node_modules` (`npm ci`). The lab lives under `$TMPDIR`, which must be short: the host's Unix socket path must stay under 104 bytes. A Yuzuno Job's own TMPDIR fits.

What is real and what is a stand-in:

| Part | Real or stand-in |
| --- | --- |
| SSH | Real OpenSSH: a user-level sshd on 127.0.0.1 with its own host key, authorized key and config. Its sessions get a lab `HOME`. |
| Core | The binary built from this checkout, with its own data folder, home and port, and its remote helper and Claude host (`remote-host.mjs`). |
| Claude runtime | Real: `bridge.mjs` with the pinned Agent SDK and the installed Claude Code CLI. The machine is `contained`, so Claude Code's folders are under the lab's data root, not `~/.claude`. |
| Model | A stand-in: a local Messages API fixture (`ANTHROPIC_BASE_URL`) that asks for one Bash call per task. There is no account and no model call. |
| Machine | The same physical host over loopback; no separate machine was used. On loopback, Core's Workspace MCP reverse forward would listen on the lab Core's own port, so the lab's `ssh` wrapper moves only that forward's listen address to 127.0.0.2. The Claude host's own SSH session is as Core makes it. |

The network is "lost" by stopping sshd and the sessions it holds, and comes back when sshd starts again. The check never presses Reconnect and never sends a second message.

| Check | What happens | What must hold |
| --- | --- | --- |
| away | The network goes while Claude streams its answer. The rest of it and its approval arrive while no one is attached. | While down, the Agent says the turn is held and the approval waits, neither allowed nor denied, and nothing connects. When the network is back, Core takes up the same turn by itself, with the output from while away. The approval is answerable; allowed, the call runs **once**, and a second answer is refused. |
| restart | Core stops while Claude streams its answer. The rest of it and its approval arrive while Core is stopped. | Started again, Core takes up the same turn and the approval by itself. The output in between is marked unknown (待核), not claimed. Denied, the call runs **zero** times. Once the turn ends, that output is read from Claude's saved session. |
| ended | The turn ends while the network is gone. | When it is back, the turn shows how it ended. The session goes on, and the task is never sent again. |
| close | SSH drops while an approval waits, and the user closes the Agent. | The host is told goodbye, denies the approval (never allows it) and ends. |
| unreachable | The user closes the Agent while its machine can't be reached. | The Agent says its host wasn't told. The approval still waits there, never allowed, and nothing connects to the closed Agent again. |
| crash | Claude's bridge on the machine is killed (`SIGKILL`) while an approval waits and Core is attached. | Not a drop: the turn ends as unknown, the Agent says Claude ended on that machine, nothing connects again by itself, and nothing is answered, run or sent again. |

## Results

### The review fix, on `f2afddd0`

Review `412a6da9` found that a bridge crashing while Core was attached was taken for a dropped SSH session. The fix is commit `f2afddd0`. The lab ran again as Yuzuno Job `339e4ab5`, with a Git guard on commit `f2afddd0ccd87756c8728557d625fc337146f134` and no tracked changes:
- **Versions:** unchanged (OpenSSH 10.6p1, Claude Code 2.1.337, Agent SDK 0.3.296, Node 22.23.2).
- **Files:** the lab Core is a `target/debug` build (sha256 `0eeeaaecbe1e…`). `bridge.mjs` is `32b1e55aa908…` (unchanged) and `remote-host.mjs` is `77e7cf15bb53…`.
- **Tests in the same Job:** the Core tests around this change passed 346/346, including the new crash test with the real host. The bridge and host tests passed 117/117.
- **Checks:** all 6 passed (away 26 s, restart 10 s, ended 8 s, close 7 s, unreachable 12 s, crash 12 s). The report stayed local (sha256 `732342aa7a73…`).
- **crash:** the bridge was identified by its parent (the host) and its arguments, then killed. Core showed the turn as `outcomeUnknown` with "Claude 在 lab-loopback 上已经结束，正在执行的一轮随之结束，是否完成未获确认；等待中的批准不再有效，没有重发任何操作。…（Claude ended on this machine without finishing (signal SIGKILL).）". The host logged `bridgeExited` then `stopping`. Ten seconds later the Agent was still disconnected with the same notice: there was no attempt to connect again. Nothing was denied or run, and the model got the task once.

The next commit only renames that check's report field from `error` to `agentError`, because the script prints a check's `error` as its failure.

### The first run, on `c6f9f0aa`

The lab ran as Yuzuno Job `33b2756e` with a Git guard on commit `c6f9f0aaf22d1a79c5cdbeb81b860e914f8efa05`, with no tracked changes:
- **Versions:** OpenSSH 10.6p1, Claude Code 2.1.337, Agent SDK 0.3.296, Node 22.23.2, on Linux.
- **Files:** the lab Core is a `target/debug` build (sha256 `94d7641ba8d4…`). `bridge.mjs` is `32b1e55aa908…` and `remote-host.mjs` is `4f93bdec20f8…`.
- **Tests in the same Job:** the Core tests around this change passed 345/345, and the bridge and host tests passed 113/113.
- **Checks:** all 5 passed. The report stayed local (sha256 `f45807a7…`).

| Check | Seconds | Observed |
| --- | --- | --- |
| away | 26 | While down, the Agent said the turn is held and the approval waits, followed by "（上次重试没能连上：…Connection refused）". The host held one approval and denied nothing. When the network was back, Core took up the same turn by itself, with "While away, away goes on.". Allowed, the mark file got one line, and a second answer was refused (HTTP 400). The model got the task once. |
| restart | 10 | After Core started again, the turn showed only "Starting restart.", the approval was answerable, and the Agent said the output in between is unknown (待核). Denied, nothing ran. After the turn ended, it read "Starting restart. While away, restart goes on." / "Done restart.", and the Agent's notice was gone. |
| ended | 8 | The turn showed `completed` with "Finished while away". The Agent was idle with no error, and the model got the task once. |
| close | 7 | Core's own SSH session to the host was killed, then the user closed the Agent. The goodbye came from the Close, through the helper's `claude_find`: the host log shows no `replayed`. The host logged `goodbye`, `denied` and `bridgeClosed`, then exited, and nothing ran. |
| unreachable | 12 | Close said "Close 没能通知 lab-loopback 上的 Claude 主机（…Connection refused）…". When sshd was back, the host still held one approval, unattached, with nothing denied, and the closed Agent stayed disconnected. |

Four earlier attempts (Jobs `430ac126`, `15a6ba2d`, `a0ed1e0c` and `8a778391`) stopped on the lab itself. The causes:
- folders created before the lab existed;
- the loopback MCP forward;
- a check picking the wrong SSH session.

`8a778391` also showed two faults in the change, both fixed before `c6f9f0aa`:
- The bridge refused to read the history of a session it had started rather than resumed.
- A failed retry replaced the held-turn notice.

## Known limits

- After a Core restart, or once more than 64 MiB of frames have come since the drop, the output in between is not replayed. It is marked unknown (待核) and read from Claude's saved session when the turn ends.
- A Close while the machine can't be reached leaves the host holding the turn for up to 24 hours. The approval is never executed, and the host denies it when the hold ends.
- No separate physical host was used, and the model is a stand-in. Tool permissions, the SSH transport and the Claude runtime are real.
