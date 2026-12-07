import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// YN-258: reads slow down while Core is busy, and one read at a time; in an
// in-memory bundle, with each read answered by the test.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "read-pacing-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {busy, busyWait, BUSY_FIRST_MS, BUSY_MAX_MS} from ${JSON.stringify(path.join(root, "src/read-pacing.ts"))};
import {liveRead} from ${JSON.stringify(path.join(root, "src/live-read.ts"))};
import {useSnapshot} from ${JSON.stringify(path.join(root, "src/useSnapshot.ts"))};
import {HttpError, NetworkError, retryAfterMs} from ${JSON.stringify(path.join(root, "src/api.ts"))};
import {SnapshotTimeoutError} from ${JSON.stringify(path.join(root, "src/snapshot-request.ts"))};
Object.assign(window, {busy, busyWait, BUSY_FIRST_MS, BUSY_MAX_MS, HttpError, NetworkError, SnapshotTimeoutError, retryAfterMs});
window.taken = []; window.failures = [];
window.reader = liveRead('/waits/live', (value, id) => window.taken.push([id, value]), (error, id) => window.failures.push([id, error.name, error.status ?? null]));
window.snapshots = []; window.snapshotErrors = [];
function Reader({ revision }) {
  useSnapshot('/workspace', revision, (data) => window.snapshots.push(data), (error) => window.snapshotErrors.push(error.status ?? error.name));
  return null;
}
const reactRoot = createRoot(document.getElementById('root'));
window.renderReader = (revision) => reactRoot.render(<Reader revision={revision}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    plugins: [react()],
    build: { write: false, lib: { entry, name: "ReadPacingUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(read, what, tries = 120) {
  for (let i = 0; i < tries; i++) {
    if (read()) return;
    await tick();
  }
  assert.fail(`Timed out waiting for ${what}`);
}

function mount() {
  const calls = [];
  const replies = [];
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e.message));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: vc });
  // Each read waits for the test: `answer(value)`, `answer({status, retryAfter})` or `answer(error)`.
  dom.window.fetch = (url, init = {}) => {
    calls.push({ url, signal: init.signal, at: Date.now() });
    return new Promise((resolve, reject) => {
      replies.push((value) => {
        if (value instanceof Error) return reject(value);
        if (value?.status) {
          const headers = new Map(value.retryAfter ? [["retry-after", value.retryAfter]] : []);
          return resolve({ ok: false, status: value.status, headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
            text: async () => JSON.stringify({ error: "busy", code: "read_busy" }), json: async () => ({}) });
        }
        resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => structuredClone(value), text: async () => JSON.stringify(value) });
      });
    });
  };
  dom.window.eval(bundle);
  return { window: dom.window, calls, replies, errors, close: () => dom.window.close() };
}

test("only a busy or slow Core is waited for, from its Retry-After, doubling to a read's own deadline", () => {
  const p = mount();
  try {
    const w = p.window;
    assert.equal(w.busy(new w.HttpError("busy", 503)), true);
    assert.equal(w.busy(new w.HttpError("slow down", 429)), true);
    assert.equal(w.busy(new w.SnapshotTimeoutError()), true);
    assert.equal(w.busy(new w.HttpError("not found", 404)), false, "a refusal is not a busy Core");
    assert.equal(w.busy(new w.NetworkError(new TypeError("Failed to fetch"))), false, "no network: reading again costs Core nothing");
    // Drawn between half and all of the doubled wait, never past the cap.
    assert.equal(w.busyWait(1, undefined, () => 1), w.BUSY_FIRST_MS);
    assert.equal(w.busyWait(1, undefined, () => 0), w.BUSY_FIRST_MS / 2);
    assert.equal(w.busyWait(3, undefined, () => 1), w.BUSY_FIRST_MS * 4);
    assert.equal(w.busyWait(20, undefined, () => 1), w.BUSY_MAX_MS);
    // Core's own Retry-After is the least.
    assert.equal(w.busyWait(1, new w.HttpError("busy", 503, "read_busy", 7000), () => 0), 7000);
    assert.equal(w.retryAfterMs("2"), 2000);
    assert.equal(w.retryAfterMs(new Date(Date.now() + 3000).toUTCString()) > 1000, true);
    assert.equal(w.retryAfterMs("soon"), undefined);
    assert.equal(w.retryAfterMs("999999"), 300_000, "held to five minutes");
  } finally {
    p.close();
  }
});

test("refreshes while a read is on its way are one read after it; a busy answer delays the next; another workspace reads at once", async () => {
  const p = mount();
  try {
    const { reader } = p.window;
    reader.refresh("w1");
    reader.refresh("w1");
    reader.refresh("w1");
    assert.equal(p.calls.length, 1, "one read on its way");
    p.replies.shift()({ agents: { a: 1 } });
    await waitFor(() => p.calls.length === 2, "the one read asked for meanwhile");
    assert.equal(p.calls[0].signal.aborted, false, "never aborted for a newer refresh");
    // Core is busy: the next read waits its Retry-After (1 s), however many refreshes come.
    p.replies.shift()({ status: 503, retryAfter: "1" });
    await waitFor(() => p.window.failures.length === 1, "the busy answer");
    // Built in the page's realm: compared as a plain array of this one.
    assert.deepEqual([...p.window.failures[0]], ["w1", "HttpError", 503]);
    const failedAt = Date.now();
    reader.refresh("w1");
    reader.refresh("w1");
    await tick(300);
    assert.equal(p.calls.length, 2, "nothing asked during the wait");
    await waitFor(() => p.calls.length === 3, "the read after the wait", 120);
    assert.ok(p.calls[2].at - failedAt >= 950, `waited ${p.calls[2].at - failedAt} ms`);
    p.replies.shift()({ agents: {} });
    await waitFor(() => p.window.taken.length === 2, "its answer");
    // After a success, no wait.
    reader.refresh("w1");
    assert.equal(p.calls.length, 4, "read at once again");
    // A busy answer, then another workspace: read at once, the old one dropped.
    p.replies.shift()({ status: 503, retryAfter: "5" });
    await waitFor(() => p.window.failures.length === 2, "busy again");
    reader.refresh("w2");
    assert.equal(p.calls.length, 5, "another workspace does not wait");
    // A network failure costs Core nothing: the next read does not wait.
    p.replies.shift()(new TypeError("Failed to fetch"));
    await waitFor(() => p.window.failures.length === 3, "the network failure");
    await tick();
    reader.refresh("w2");
    assert.equal(p.calls.length, 6, "read at once after a network failure");
    // Cleared while a read is on its way: its answer is dropped.
    reader.clear();
    assert.equal(p.calls[5].signal.aborted, true);
    p.replies.shift()({ agents: { late: 1 } });
    await tick();
    assert.equal(p.window.taken.length, 2, "a cleared read's answer is not taken");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("a snapshot read after a busy one waits too, and revisions meanwhile are one read", async () => {
  const p = mount();
  try {
    p.window.renderReader(0);
    await waitFor(() => p.calls.length === 1, "the first read");
    p.replies.shift()({ status: 503, retryAfter: "1" });
    await waitFor(() => p.window.snapshotErrors.length === 1, "the busy answer");
    const failedAt = Date.now();
    p.window.renderReader(1);
    await tick(50);
    p.window.renderReader(2);
    await tick(300);
    assert.equal(p.calls.length, 1, "nothing asked during the wait");
    await waitFor(() => p.calls.length === 2, "one read after the wait", 120);
    assert.ok(p.calls[1].at - failedAt >= 950, `waited ${p.calls[1].at - failedAt} ms`);
    p.replies.shift()({ agents: [] });
    await waitFor(() => p.window.snapshots.length === 1, "its answer");
    await tick(100);
    assert.equal(p.calls.length, 2, "two revisions during the wait were one read");
    p.window.renderReader(3);
    await waitFor(() => p.calls.length === 3, "read at once after a success", 8);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});
