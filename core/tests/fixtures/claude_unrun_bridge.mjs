// The real bridge (runtimes/claude/bridge.mjs) over a scripted Claude SDK,
// as the bridge process Core starts in its integration tests (YN-267). The
// frames are those Claude Code 2.1.337 sent in the YN-267 lab (Job bd2bf963,
// r2 bridge-auto and bridge-default-deny; cli-deny-rule), with synthetic
// paths, ids and the address of the stand-in model service. No model or CLI
// is called.
//
// Each prompt names one case:
//  - "unchecked": auto mode could not check a Bash call, so it did not run;
//    the turn ends with Claude's reply and `is_error` for that alone.
//  - "mixed": the same, with an API error as well (constructed: the lab
//    could not make the API fail beside an unchecked call).
//  - "optout": the same with CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1:
//    no error, the call still listed.
//  - "rule": a deny rule refused the call.
//  - "ask": Claude asks; the test answers through Core, and a denial's
//    reason reaches Claude as the bridge words it.
//  - any other prompt: a plain reply.
import { ClaudeBridge, PromptQueue } from '../../../runtimes/claude/bridge.mjs';

const session = 'e0e0e0e0-0000-4000-8000-000000000267';
const notice = "Auto mode can't check actions in this session. Its safety check runs on the server, and your requests go through 127.0.0.1:40000, which doesn't pass it through. Nobody can be asked to approve actions in this session, so every action that needs the check is refused. To run these actions, use another permission mode. To use auto mode, ask whoever runs 127.0.0.1:40000 to pass Claude Code's server-side safety check through: https://code.claude.com/docs/en/permission-modes#server-side-classifier-review";
const uncheckedMessage = "Auto mode is unavailable: its safety check does not run for this session, so Bash was not run. Other actions that need the check will be denied too, and retrying won't help. Finish what you can without them, then tell the user what is blocked and that they can switch to another permission mode.";
const uncheckedError = 'Auto mode could not check some actions Claude tried, so they did not run: Bash. To run them, use another permission mode. [auto_mode_unchecked]';

function query({ prompt, options }) {
  const output = new PromptQueue();
  output.initializationResult = async () => ({});
  output.setMcpServers = async () => ({ added: [], removed: [], errors: {} });
  output.interrupt = async () => {};
  output.supportedModels = async () => [];
  output.setModel = async () => {};
  output.setPermissionMode = async () => {};
  const push = frame => output.push({ session_id: session, ...frame });
  (async () => {
    let n = 0;
    for await (const message of prompt) {
      n += 1;
      const uuid = message.uuid;
      const stamp = { user_message_uuid: uuid, user_message_uuids: [uuid] };
      const text = JSON.stringify(message.message ?? message);
      const name = /\b(unchecked|mixed|optout|rule|ask)\b/.exec(text)?.[1];
      push({ type: 'system', subtype: 'init', uuid: `init-${n}`, model: 'fixture', claude_code_version: '2.1.337' });
      const reply = (said, result) => {
        push({ type: 'assistant', uuid: `reply-${n}`, parent_tool_use_id: null,
          message: { id: `msg-reply-${n}`, role: 'assistant', content: [{ type: 'text', text: said }] }, ...stamp });
        push({ type: 'result', subtype: 'success', uuid: `result-${n}`, duration_ms: 5, num_turns: 2, stop_reason: 'end_turn',
          terminal_reason: 'completed', result: said, ...result, ...stamp });
      };
      if (!name) {
        reply('Plain answer.', { is_error: false, permission_denials: [] });
        continue;
      }
      const call = `toolu_fixture_${name}_${n}`;
      const command = name === 'rule' || name === 'ask' ? `touch fixture-${name}.txt` : `python3 -c "open('fixture-${name}.txt', 'w').write('x')"`;
      const input = { command, description: 'Write a fixture marker file' };
      push({ type: 'assistant', uuid: `call-${n}`, parent_tool_use_id: null,
        message: { id: `msg-call-${n}`, role: 'assistant', content: [{ type: 'tool_use', id: call, name: 'Bash', input }] }, ...stamp });
      let refused;
      let denial = { tool_name: 'Bash', tool_use_id: call, tool_input: input };
      if (name === 'ask') {
        const decision = await options.canUseTool('Bash', input, { signal: new AbortController().signal, toolUseID: call,
          decisionReason: 'Claude Code asks before a shell command changes files here (synthetic)', blockedPath: '/work/fixture/fixture-ask.txt' });
        if (decision.behavior === 'allow') {
          push({ type: 'user', uuid: `ran-${n}`, parent_tool_use_id: null,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: '(Bash completed with no output)', is_error: false }] } });
          reply('Created it.', { is_error: false, permission_denials: [] });
          continue;
        }
        refused = decision.message;
      } else if (name === 'rule') {
        refused = `Permission to use Bash with command ${command} has been denied.`;
        push({ type: 'system', subtype: 'permission_denied', uuid: `denied-${n}`, tool_name: 'Bash', tool_use_id: call,
          decision_reason_type: 'rule', message: refused });
      } else {
        refused = uncheckedMessage;
        denial = { ...denial, auto_mode_unchecked: 'no_check_in_session' };
        push({ type: 'system', subtype: 'informational', uuid: `notice-${n}`, content: notice, isMeta: false, level: 'warning',
          tag: 'auto_mode_no_server_check' });
        push({ type: 'system', subtype: 'permission_denied', uuid: `denied-${n}`, tool_name: 'Bash', tool_use_id: call,
          decision_reason_type: 'classifier', decision_reason_code: 'auto_mode_no_check_in_session',
          decision_reason: 'Classifier unavailable', message: uncheckedMessage });
      }
      push({ type: 'user', uuid: `refused-${n}`, parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: refused, is_error: true }] } });
      const said = `The marker file was not written: ${name}.`;
      const errors = name === 'unchecked' ? [uncheckedError]
        : name === 'mixed' ? ['API Error: 529 {"type":"overloaded_error"} (synthetic)', uncheckedError] : null;
      reply(said, { is_error: !!errors, ...(errors ? { errors } : {}), permission_denials: [denial] });
    }
  })();
  return output;
}

const bridge = new ClaudeBridge({
  query,
  emit: (_event, encoded) => process.stdout.write(`${encoded}\n`),
  resolveCli: () => '/fixture/claude',
  version: async () => '2.1.337',
});
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    void bridge.handle(command).then(() => { if (command?.op === 'close') process.exit(0); });
  }
});
process.stdin.on('end', () => { bridge.close(); process.exit(0); });
