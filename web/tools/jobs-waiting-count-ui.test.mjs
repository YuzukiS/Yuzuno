// T-69: the Jobs badge counts running / queued / waiting, the last being the
// Jobs that wait for an earlier stage of their run (budget waitingCount),
// in neither of the other two. So do the panel's budget line and its "This
// machine" tab. A Core that sends no waitingCount keeps the two numbers.
import './jsdom-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { JSDOM, VirtualConsole } from 'jsdom';
import { closeTip, openTip, readTip, tipLines, tipOf } from "./tip-dom.mjs";
const root = fileURLToPath(new URL('../', import.meta.url));
await mkdir(path.join(root, 'node_modules/.cache'), { recursive: true });
const fixture = await mkdtemp(path.join(root, 'node_modules/.cache/jobs-waiting-count-ui-'));
let bundle;
try {
  const entry = path.join(fixture, 'entry.tsx');
  await writeFile(entry, `import React from 'react';import {createRoot} from 'react-dom/client';import {Jobs} from ${JSON.stringify(path.join(root, 'src/Jobs.tsx'))};window.renderJobs=p=>createRoot(document.getElementById('root')).render(<Jobs {...p}/>);`);
  const result = await build({ root, configFile: false, define: { 'process.env.NODE_ENV': JSON.stringify('production') }, logLevel: 'silent', plugins: [react()], build: { write: false, lib: { entry, name: 'JobsWaitingCountUI', formats: ['iife'] } } });
  bundle = (Array.isArray(result) ? result[0] : result).output.find(v => v.type === 'chunk').code;
} finally { await rm(fixture, { recursive: true, force: true }); }

const wait = () => new Promise(r => setTimeout(r, 25));
async function until(fn) { for (let n = 0; n < 120; n++) { if (fn()) return; await wait(); } assert.fail('Expected bounded UI state did not appear'); }
const agent = { id: 'a', name: 'Mori', cwd: '/workspace', status: 'working' };
const resources = { cpuMillis: 500, memoryMiB: 128, swapMiB: 0 };
const page = { jobs: [], liveJobs: [], hasMore: false, nextBefore: null };
const budget = (counts) => ({ budget: { cpuMillis: 4000, memoryMiB: 4096, swapMiB: 0 }, reserved: resources, ...counts, maxActive: 4, maxActiveSet: false,
  collectorOverhead: { cpuMillis: 100, memoryMiB: 64, swapMiB: 0 }, machine: { name: 'WSL', memoryAvailableMiB: 2000,
    suggestedBudget: { cpuMillis: 4000, memoryMiB: 8192, swapMiB: 0 }, logicalCpus: 32, memoryTotalMiB: 40107, swapTotalMiB: 16384, hostHeadroomMiB: 2048 } });

function mount(counts, language, list = page) {
  const vc = new VirtualConsole(), errors = [], reads = [];
  vc.on('jsdomError', e => errors.push(e.message));
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://isolated.test', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window;
  if (language) w.localStorage.setItem('yuzuno.language', JSON.stringify({ language }));
  w.fetch = async url => {
    reads.push(String(url));
    const value = url === '/api/jobs/budget' ? budget(counts) : list;
    return { ok: true, status: 200, json: async () => structuredClone(value), text: async () => JSON.stringify(value) };
  };
  w.eval(bundle);
  w.renderJobs({ workspaceId: 'w', agent, revision: '1', disabled: false });
  return { w, doc: w.document, errors, reads, close: () => w.close() };
}
const badge = p => p.doc.querySelector('.jobs-nav .nav-count');
async function open(p) {
  await until(() => badge(p));
  p.doc.querySelector('.jobs-nav').click();
  await until(() => p.doc.querySelector('.jobs-budget-counts'));
}

test('the badge counts running, queued and waiting for an earlier stage, and says so', async () => {
  const p = mount({ activeCount: 2, queuedCount: 0, waitingCount: 1 });
  try {
    await until(() => badge(p));
    assert.equal(badge(p).textContent, '2 / 0 / 1');
    assert.equal(badge(p).getAttribute('aria-label'), '2 active jobs, 0 queued jobs, 1 jobs waiting for an earlier stage');
    // The entry's one tip says the three in words (YN-44): no title of the badge's own.
    assert.equal(badge(p).hasAttribute('title'), false);
    assert.equal((await readTip(p.w, p.doc.querySelector('.jobs-nav')))[1], '2 active · 0 queued · 1 waiting for an earlier stage of their run');
    await open(p);
    assert.equal(p.doc.querySelector('.jobs-budget-counts').textContent, '2 of 4 active · 0 queued · 1 waiting');
    const tab = p.doc.querySelector('.jobs-rail-count');
    assert.equal(tab.textContent, '3', 'the local tab counts all three');
    // One tip for the whole tab (YN-44), its count in words.
    assert.deepEqual(await tipOf(tab.closest('button')), ['2 active · 0 queued · 1 waiting for an earlier stage on this machine']);
    assert.deepEqual(p.errors, []);
  } finally { p.close(); }
});

test('a 0 is shown as the third number too', async () => {
  const p = mount({ activeCount: 1, queuedCount: 1, waitingCount: 0 });
  try {
    await until(() => badge(p));
    assert.equal(badge(p).textContent, '1 / 1 / 0');
  } finally { p.close(); }
});

test('in Simplified Chinese the three are named in it', async () => {
  const p = mount({ activeCount: 2, queuedCount: 0, waitingCount: 1 }, 'zh-Hans');
  try {
    await until(() => badge(p));
    assert.equal(badge(p).textContent, '2 / 0 / 1');
    assert.equal(badge(p).getAttribute('aria-label'), '2 个活跃 Job，0 个排队 Job，1 个等待上游阶段的 Job');
    assert.equal((await readTip(p.w, p.doc.querySelector('.jobs-nav')))[1], '2 个活跃 · 0 个排队 · 1 个等待所在运行的上游阶段');
    await open(p);
    assert.equal(p.doc.querySelector('.jobs-budget-counts').textContent, '2 / 4 个活跃 · 0 个排队 · 1 个等待上游');
    assert.deepEqual(await tipOf(p.doc.querySelector('.jobs-rail-count').closest('button')), ['此机器上 2 个活跃 · 0 个排队 · 1 个等待上游阶段']);
  } finally { p.close(); }
});

test('a Core that sends no waitingCount keeps its two numbers', async () => {
  const p = mount({ activeCount: 2, queuedCount: 0 });
  try {
    await until(() => badge(p));
    assert.equal(badge(p).textContent, '2 / 0');
    assert.equal(badge(p).getAttribute('aria-label'), '2 active jobs, 0 queued jobs');
    await open(p);
    assert.equal(p.doc.querySelector('.jobs-budget-counts').textContent, '2 of 4 active · 0 queued');
  } finally { p.close(); }
});

// YN-194: the budget card names the first Job in the queue, what it waits for
// and how much it lacks, and the running Jobs that hold most of that.
const queueHead = {
  jobId: 'big', name: 'train-24g', taskRef: 'TT-3', waitingSince: new Date(Date.now() - 72 * 60 * 1000).toISOString(), waits: 'memory',
  reason: 'Waiting for shared RAM reservation: needs 24640 MiB including collector, 18496 MiB available; short 6144 MiB',
  need: { cpuMillis: 6100, memoryMiB: 24640, swapMiB: 0 }, free: { cpuMillis: 23700, memoryMiB: 18496, swapMiB: 0 },
  short: { cpuMillis: 0, memoryMiB: 6144, swapMiB: 0 },
  holders: [
    { jobId: 'h1', name: 'eval-big', reservation: { cpuMillis: 4100, memoryMiB: 18496, swapMiB: 0 }, startedAt: '2026-11-16T13:20:00Z',
      endsBy: '2026-11-16T14:20:00Z', typicalSeconds: 2400 },
    { jobId: 'h2', name: 'prep-shards', reservation: { cpuMillis: 2100, memoryMiB: 8192, swapMiB: 0 }, startedAt: null, endsBy: null, typicalSeconds: null },
  ],
};

test('the budget names the queue head, what it lacks and who holds it, in English and Chinese', async () => {
  for (const [language, line, holders] of [
    [undefined, /^Head of the queue: train-24g waits for memory, 6.0 GiB short · waiting 1h 1[12]m$/,
      /^Holding most of it: eval-big 18.1 GiB · usually about 40m · timeout at .+; prep-shards 8.0 GiB$/],
    ['zh-Hans', /^队首：train-24g 等内存，还差 6.0 GiB · 已等 1h 1[12]m$/, /^占用最多：eval-big 18.1 GiB · 通常约 40m · 最晚 .+ 超时；prep-shards 8.0 GiB$/],
  ]) {
    const p = mount({ activeCount: 2, queuedCount: 12, waitingCount: 0, queueHead }, language);
    try {
      await open(p);
      await until(() => p.doc.querySelector('.jobs-queue-head'));
      assert.match(p.doc.querySelector('.jobs-queue-head-line').textContent.replace(/\s+/g, ' ').trim(), line);
      assert.match(p.doc.querySelector('.jobs-queue-head-holders').textContent.replace(/\s+/g, ' ').trim(), holders);
      assert.deepEqual(await tipOf(p.doc.querySelector('.jobs-queue-head-line')), [queueHead.reason], "admission's reason as it came");
      assert.deepEqual(p.errors, []);
    } finally { p.close(); }
  }
});

test('nothing queued, or a Core that sends no queueHead, shows no line', async () => {
  for (const counts of [{ activeCount: 1, queuedCount: 0, queueHead: null }, { activeCount: 1, queuedCount: 0 }]) {
    const p = mount(counts);
    try {
      await open(p);
      assert.equal(p.doc.querySelector('.jobs-queue-head'), null);
    } finally { p.close(); }
  }
});

// R-68 #10: the entry's tip lists this host's unfinished Jobs one by one, by
// name and with the state the Jobs list gives each, in the badge's order;
// the panel still opens on a click.
const row = (id, name, status, extra = {}) => ({
  id, name, status, reserved: status === 'running' || status === 'starting', agentId: 'a', agent: { name: 'Mori' }, taskRef: 'TT-1',
  machine: { name: 'WSL' }, resources, reservation: resources, createdAt: '2026-12-06T10:00:00Z', startedAt: null, finishedAt: null,
  cursor: 1, requestId: id, ...extra,
});
const entry = p => p.doc.querySelector('.jobs-nav');
const entryRows = tip => [...tip.querySelectorAll('.jobs-entry-job')].map(li => [
  li.querySelector('.jobs-entry-name').textContent, li.querySelector('.jobs-entry-state').textContent, li.dataset.state]);
async function settled(p) {
  await until(() => badge(p));
  await until(() => p.reads.includes('/api/jobs'));
  // The list answer is rendered on the next tick after the read.
  await wait();
}

test('the tip names each unfinished Job with its state, in the badge order, on keyboard focus and on hover', async () => {
  const list = {
    hasMore: false, nextBefore: null,
    // Core's live rows: one holding a reservation, then the oldest first.
    liveJobs: [
      row('r1', 'cargo test --lib', 'running', { cursor: 9 }),
      row('w1', 'report · analyse', 'waiting', { cursor: 4, run: { id: 'run1', stage: 'analyse', attempt: 1 } }),
      row('q1', 'train-24g', 'queued', { cursor: 5 }),
      row('p1', 'browser check', 'running', { cursor: 6, pause: { intent: 'pause', state: 'paused' } }),
    ],
    jobs: [
      row('r1', 'cargo test --lib', 'running', { cursor: 9 }),
      row('done', 'finished build', 'succeeded', { reserved: false, finishedAt: '2026-12-06T10:30:00Z', cursor: 8 }),
      row('ssh', 'remote eval', 'running', { cursor: 7, executor: { kind: 'ssh', machineId: 'm1', machineName: 'lab' } }),
      row('stalled', 'blocked stage', 'waiting', { cursor: 3, stalled: 'upstream' }),
    ],
  };
  const p = mount({ activeCount: 2, queuedCount: 1, waitingCount: 1 }, undefined, list);
  try {
    await settled(p);
    const tip = await openTip(p.w, entry(p));
    assert.deepEqual(entryRows(tip), [
      ['cargo test --lib', 'Running', 'running'],
      ['browser check', 'Paused', 'paused'],
      ['train-24g', 'Queued', 'queued'],
      ['report · analyse', 'Waiting for upstream', 'waiting'],
    ], 'this host\'s unfinished Jobs only: not a finished one, one on an SSH machine or a stalled stage');
    const lines = tipLines(tip);
    assert.equal(lines[0], 'Jobs');
    assert.equal(lines[1], '2 active · 1 queued · 1 waiting for an earlier stage of their run');
    assert.equal(lines.at(-1), 'Local jobs, GitHub Actions and PR reviews', 'the sources the panel holds stay');
    assert.equal(tip.querySelector('.jobs-entry-list').getAttribute('aria-label'), 'Unfinished jobs on this machine');
    assert.equal(tip.querySelector('.jobs-entry-more'), null, 'all four shown');
    assert.equal(tip.querySelectorAll('.jobs-entry-job .status-mark').length, 4, 'each row has the list\'s mark');
    await closeTip(p.w, entry(p));
    // A resting pointer opens the same rows.
    const hovered = await tipOf(entry(p));
    assert.equal(hovered[0], 'Jobs');
    assert.match(hovered[2], /^cargo test --libRunning/);
    // A click still opens the panel.
    entry(p).click();
    await until(() => p.doc.querySelector('.jobs-dialog'));
    assert.deepEqual(p.errors, []);
  } finally { p.close(); }
});

test('a long list shows as many as the Jobs list does before folding, and counts the rest', async () => {
  const live = Array.from({ length: 13 }, (_, i) => row(`q${i}`, `queued job ${i + 1}`, 'queued', { cursor: 20 - i }));
  for (const [counts, more] of [
    [{ activeCount: 0, queuedCount: 13, waitingCount: 0 }, '3 more'],
    // A stage waiting for its analysis is counted but not in Core's live rows.
    [{ activeCount: 0, queuedCount: 13, waitingCount: 2 }, '5 more'],
  ]) {
    const p = mount(counts, undefined, { jobs: [], liveJobs: live, hasMore: false, nextBefore: null });
    try {
      await settled(p);
      const tip = await openTip(p.w, entry(p));
      const rows = entryRows(tip);
      assert.equal(rows.length, 10);
      assert.deepEqual(rows[0], ['queued job 1', 'Queued', 'queued']);
      assert.deepEqual(rows[9], ['queued job 10', 'Queued', 'queued']);
      assert.equal(tip.querySelector('.jobs-entry-more').textContent, more);
      await closeTip(p.w, entry(p));
    } finally { p.close(); }
  }
});

test('in Simplified Chinese the rows and the rest are in it; with nothing counted the list is not read', async () => {
  const list = { jobs: [], hasMore: false, nextBefore: null,
    liveJobs: [row('r1', 'cargo test', 'running'), ...Array.from({ length: 11 }, (_, i) => row(`q${i}`, `q${i}`, 'queued'))] };
  const p = mount({ activeCount: 1, queuedCount: 11, waitingCount: 0 }, 'zh-Hans', list);
  try {
    await settled(p);
    const tip = await openTip(p.w, entry(p));
    assert.deepEqual(entryRows(tip)[0], ['cargo test', '运行中', 'running']);
    assert.deepEqual(entryRows(tip)[1], ['q0', '排队中', 'queued']);
    assert.equal(tip.querySelector('.jobs-entry-more').textContent, '另有 2 个');
    assert.equal(tip.querySelector('.jobs-entry-list').getAttribute('aria-label'), '此机器上未完成的 Job');
    assert.equal(tipLines(tip).at(-1), '本地 Job、GitHub Actions 与 PR 审查');
    await closeTip(p.w, entry(p));
  } finally { p.close(); }
  const idle = mount({ activeCount: 0, queuedCount: 0, waitingCount: 0 }, undefined, list);
  try {
    await until(() => badge(idle));
    await wait();
    assert.deepEqual(idle.reads, ['/api/jobs/budget'], 'no list read for a badge of zeros');
    assert.deepEqual(await readTip(idle.w, entry(idle)), ['Jobs', '0 active · 0 queued · 0 waiting for an earlier stage of their run', 'Local jobs, GitHub Actions and PR reviews']);
  } finally { idle.close(); }
});
