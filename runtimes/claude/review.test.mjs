import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceReadShape } from "./review.mjs";

test("review source reads require explicit positive integer line ranges", () => {
  const schema = z.strictObject(sourceReadShape);
  const request = { path: "src/large.rs", revision: "head", startLine: 501, endLine: 700 };
  assert.deepEqual(schema.parse(request), request);
  assert.equal(schema.safeParse({ ...request, revision: "mergeBase" }).success, true);
  for (const bad of [
    { path: request.path, revision: "head" },
    { ...request, startLine: 0 },
    { ...request, endLine: 2.5 },
    { ...request, revision: "main" },
    { ...request, command: "cat file" },
  ]) assert.equal(schema.safeParse(bad).success, false);
});

const { sourceTools, reviewOptions, createReviewServer } = await import("./review.mjs");

test("search cursor defaults only when omitted; explicit continuations are preserved", () => {
  const shape = sourceTools.find(([name]) => name === "source_search")[2];
  const schema = z.strictObject(shape);
  const request = { revision: "head", query: "important_symbol", pathPrefix: "" };
  assert.deepEqual(schema.parse(request), { ...request, cursor: "0:1" });
  assert.deepEqual(schema.parse({ ...request, cursor: "12:99" }), { ...request, cursor: "12:99" });
  assert.equal(schema.safeParse({ ...request, cursor: null }).success, false);
  const advertised = z.toJSONSchema(schema, { io: "input" });
  assert.equal(advertised.required.includes("cursor"), false);
});

test("actual MCP requests forward original malformed arguments to Core but forbid other tools", async () => {
  const calls = [];
  const server = createReviewServer(async (name, args) => {
    calls.push({ name, args });
    return { content: [{ type: "text", text: JSON.stringify({ error: "Correct arguments", correction: { maxIdenticalFailures: 3 } }) }], isError: true };
  });
  // Exercise the SDK server's public transport, including tools/list, rather
  // than calling the handler directly or requiring a paid native model.
  let resolveResponse;
  const transport = { start: async () => {}, close: async () => {}, send: async (message) => resolveResponse?.(message) };
  await server.instance.connect(transport);
  let id = 0;
  const request = (method, params) => new Promise((resolve) => {
    resolveResponse = resolve;
    transport.onmessage({ jsonrpc: "2.0", id: ++id, method, params });
  });
  try {
    const listed = await request("tools/list", {});
    const search = listed.result.tools.find((t) => t.name === "source_search");
    assert.equal(search.inputSchema.required.includes("cursor"), false);
    assert.equal(search.inputSchema.properties.cursor.default, "0:1");
    const original = { revision: "head", query: "symbol", pathPrefix: "" };
    const response = await request("tools/call", { name: "source_search", arguments: original });
    assert.equal(response.result.isError, true);
    assert.deepEqual(calls.pop(), { name: "source_search", args: original });
    for (const bad of [{}, { cursor: "bad" }, { query: 123, command: "unsafe" }]) {
      await request("tools/call", { name: "source_search", arguments: bad });
      assert.deepEqual(calls.pop(), { name: "source_search", args: bad });
    }
    const forbidden = await request("tools/call", { name: "shell", arguments: { command: "unsafe" } });
    assert.ok(forbidden.error);
    assert.equal(calls.length, 0);
  } finally {
    await server.instance.close();
  }
});
test("isolated review exposes only the five paginated source tools", () => {
  assert.deepEqual(sourceTools.map(([name]) => name), ["review_changes", "source_diff", "source_paths", "source_search", "source_read"]);
  for (const [name, , shape] of sourceTools) {
    assert.equal(z.strictObject(shape).safeParse({ command: "echo unsafe" }).success, false, name);
  }
  // CI deliberately has no installed native Claude. This test inspects options
  // without launching a runtime; provide only a discoverable inert executable.
  const directory = mkdtempSync(join(tmpdir(), "review-options-"));
  const previousPath = process.env.PATH;
  const outputSchema = { type: "object", properties: { priority: { type: "integer", enum: [0, 1, 2, 3] } } };
  let options;
  try {
    writeFileSync(join(directory, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    process.env.PATH = directory;
    options = reviewOptions({ cwd: "/tmp/review", model: "test", schema: outputSchema }, {}, new AbortController());
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.allowedTools, sourceTools.map(([name]) => `mcp__review__${name}`));
  assert.equal(options.maxTurns, 164);
  assert.equal(options.outputFormat.type, "json_schema");
  assert.strictEqual(options.outputFormat.schema, outputSchema, "forward Core's schema unchanged");
});

// YN-291: a review start that queues no prompt says so with a code before its
// error answer, and Claude's rate-limit event reaches Core. A fake Claude Code
// on PATH speaks just enough stream-json for the pinned SDK; it calls no model
// and reads no credentials. HOME is a temporary folder.
const { spawn } = await import("node:child_process");
const { readFileSync } = await import("node:fs");
const { createInterface } = await import("node:readline");
const { dirname } = await import("node:path");
const { fileURLToPath } = await import("node:url");
const here = dirname(fileURLToPath(import.meta.url));

const FAKE_CLAUDE = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const log = (v) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(v) + "\\n");
if (process.argv.includes("--version")) { console.log("2.1.337 (Claude Code)"); process.exit(0); }
const out = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const accounts = {
  max: { email: "reviewer@example.com", organization: "Example Org", subscriptionType: "max", apiProvider: "firstParty" },
  key: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
  bedrock: { subscriptionType: "max", apiProvider: "bedrock" },
};
const session = "00000000-0000-4000-8000-000000000000";
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log({ received: m.type });
  if (m.type === "control_request") {
    const response = m.request.subtype === "initialize"
      ? { commands: [], agents: [], output_style: "default", available_output_styles: ["default"],
          models: [{ value: "claude-opus-5-5", displayName: "Opus", description: "", resolvedModel: "claude-opus-5-5" }],
          account: accounts[process.env.FAKE_ACCOUNT] }
      : {};
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
    return;
  }
  if (m.type !== "user") return;
  out({ type: "system", subtype: "init", session_id: session, model: "claude-opus-5-5", claude_code_version: "2.1.337", tools: [],
    uuid: "00000000-0000-4000-8000-000000000001", cwd: process.cwd(), apiKeySource: "none", mcp_servers: [], permissionMode: "dontAsk",
    slash_commands: [], output_style: "default", skills: [], plugins: [] });
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: 1900000000, isUsingOverage: false },
    uuid: "00000000-0000-4000-8000-000000000002", session_id: session });
  out({ type: "result", subtype: "success", is_error: true, duration_ms: 1, duration_api_ms: 0, num_turns: 1, result: "API Error: 403",
    stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [],
    terminal_reason: "api_error", api_error_status: 403, api_error_type: "permission_error", api_error_code: "oauth_not_allowed_for_organization",
    uuid: "00000000-0000-4000-8000-000000000003", session_id: session });
});
`;

/** Starts a review process with the fake on PATH (unless `cli` is false) and sends one review_start.
 * PATH holds only a folder of its own, with node for the fake: never node's own folder, where an
 * installed Claude Code would be found. */
async function reviewStart({ account = "max", cli = true, model = "claude-opus-5-5", requireSubscription = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "review-start-"));
  const log = join(directory, "received.log");
  writeFileSync(log, "");
  const bin = join(directory, "bin");
  const { mkdirSync, symlinkSync } = await import("node:fs");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  if (cli) writeFileSync(join(bin, "claude"), FAKE_CLAUDE, { mode: 0o700 });
  const child = spawn(process.execPath, [join(here, "bridge.mjs"), "--review"], {
    env: { PATH: bin, HOME: directory, FAKE_LOG: log, FAKE_ACCOUNT: account },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const events = [];
  let wake;
  createInterface({ input: child.stdout }).on("line", (line) => {
    events.push(JSON.parse(line));
    wake?.();
  });
  const until = async (found, what) => {
    const deadline = Date.now() + 20000;
    while (!events.some(found)) {
      assert.ok(Date.now() < deadline, `waited for ${what}: ${JSON.stringify(events)}`);
      await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 200); });
    }
  };
  child.stdin.write(`${JSON.stringify({ op: "review_start", id: 1, cwd: directory, model, schema: { type: "object" }, prompt: "Review the fixed revision", requireSubscription })}\n`);
  await until((e) => e.type === "response", "the answer");
  const answer = events.find((e) => e.type === "response");
  if (answer.result?.accepted) await until((e) => e.type === "review_result", "the result");
  child.stdin.end();
  child.kill();
  const received = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).received);
  rmSync(directory, { recursive: true, force: true });
  return { events, answer, promptSent: received.includes("user") };
}

test("a review on a subscription starts, and its rate-limit event and result reach Core", async () => {
  const { events, answer, promptSent } = await reviewStart();
  assert.equal(answer.result.accepted, true, JSON.stringify(events));
  assert.equal(promptSent, true);
  const limit = events.find((e) => e.type === "review_rate_limit");
  assert.deepEqual(limit.info, { status: "rejected", rateLimitType: "seven_day", resetsAt: 1900000000, isUsingOverage: false });
  const result = events.find((e) => e.type === "review_result").event;
  assert.deepEqual([result.api_error_status, result.api_error_type, result.usage.input_tokens], [403, "permission_error", 0]);
  assert.ok(!events.some((e) => e.type === "review_start_refused"));
});

test("a reviewer from a review order is refused before any prompt without a subscription login", async () => {
  for (const account of ["key", "bedrock", "none"]) {
    const { events, answer, promptSent } = await reviewStart({ account });
    assert.ok(answer.error, `${account}: ${JSON.stringify(events)}`);
    const refused = events.findIndex((e) => e.type === "review_start_refused");
    assert.deepEqual(events[refused], { type: "review_start_refused", code: "not_subscription", promptQueued: false }, account);
    assert.ok(refused < events.indexOf(answer), "the refusal comes before the answer");
    assert.equal(promptSent, false, `${account}: nothing of the PR was sent`);
  }
  // A fixed reviewer doesn't ask: its start is as before.
  const fixed = await reviewStart({ account: "key", requireSubscription: false });
  assert.equal(fixed.answer.result.accepted, true);
});

test("a missing model or Claude Code refuses the start with its code and sends nothing", async () => {
  const missing = await reviewStart({ model: "claude-not-listed" });
  assert.equal(missing.events.find((e) => e.type === "review_start_refused")?.code, "model_unavailable");
  assert.match(missing.answer.error, /unavailable in the native catalog/);
  assert.equal(missing.promptSent, false);
  const none = await reviewStart({ cli: false });
  assert.equal(none.events.find((e) => e.type === "review_start_refused")?.code, "cli_missing");
  assert.ok(none.answer.error);
});
