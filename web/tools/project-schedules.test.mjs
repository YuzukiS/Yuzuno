import test from "node:test";
import assert from "node:assert/strict";
import { CARD_GONE, projectSchedules, scheduleLine } from "../src/home/project-schedules.ts";

// YN-264 (R-78): a Project's scheduled tasks as its page lists them, apart from
// any Core or browser. Synthetic refreshes only, shaped as GET /api/brief-refreshes
// lists them (core/src/project_brief/refresh.rs `list`).
const reason = (code, message, messageZh) => ({ code, message, messageZh });
const item = (extra = {}) => ({
  projectId: "p1", projectName: "Research", identity: 7, key: "weekly", title: "Weekly round-up", live: true,
  version: 1, cadence: { every: "week", at: "09:00", days: [1] }, zone: "local", utcOffset: "-05:00",
  instruction: "Summarise the week.", enabled: true, pausedReason: null, weeklyRuns: 1,
  nextAt: "2026-12-14T14:00:00Z", lastSlot: null, run: null, recent: [], failures: 0, waiting: null, versions: 1,
  createdAt: "2026-12-07T06:00:00Z", createdBy: "lead", updatedAt: "2026-12-07T06:00:00Z", ...extra,
});
const titles = (items) => items.map((entry) => entry.title ?? entry.key);
const date = (iso) => (iso ? `<${iso.slice(5, 16)}>` : "");

test("a Project's schedules are its own by id: another Project of the same name lists its own", () => {
  const items = [
    item({ identity: 1, title: "Ours" }),
    item({ projectId: "p2", identity: 1, title: "Theirs, same identity" }),
    item({ projectId: "p2", identity: 2, title: "Theirs" }),
  ];
  assert.deepEqual(titles(projectSchedules(items, "p1")), ["Ours"]);
  // Both on, at the same time: by name.
  assert.deepEqual(titles(projectSchedules(items, "p2")), ["Theirs", "Theirs, same identity"]);
  assert.deepEqual(projectSchedules(items, "p3"), []);
});

test("one on a report marked seen stays; one whose card left Home is left out, every other pause stays", () => {
  const items = [
    item({ identity: 1, title: "Seen, still on", live: false }),
    item({ identity: 2, title: "Paused by you", enabled: false, nextAt: null, pausedReason: reason("paused", "Paused by you", "你暂停了它") }),
    item({ identity: 3, title: "Failed", enabled: false, nextAt: null, pausedReason: reason("failures", "Paused after 3 failures in a row", "连续失败 3 次，已自动暂停") }),
    item({ identity: 4, title: "Owner left", enabled: false, nextAt: null, pausedReason: reason("owner_left", "Mori, the card's owner, left the Project", "卡片的主人 Mori 已离开项目") }),
    item({ identity: 5, title: "Restored", enabled: false, nextAt: null, pausedReason: reason("restored", "Restored from a backup", "从备份恢复") }),
    ...[...CARD_GONE].map((code, n) => item({ identity: 10 + n, title: `Gone ${code}`, live: false, enabled: false, nextAt: null,
      pausedReason: reason(code, "The card is no longer on Home", "卡片已不在主页上") })),
  ];
  assert.deepEqual(titles(projectSchedules(items, "p1")), ["Seen, still on", "Failed", "Owner left", "Paused by you", "Restored"]);
  assert.deepEqual([...CARD_GONE].sort(), ["card_archived", "card_removed", "not_report", "project_archived", "project_gone"]);
});

test("the ones on come first, soonest first; then the paused ones by name", () => {
  const items = [
    item({ identity: 1, title: "Zeta paused", enabled: false, nextAt: null, pausedReason: reason("paused", "Paused by you", "你暂停了它") }),
    item({ identity: 2, title: "Later", nextAt: "2026-12-14T14:00:00Z" }),
    item({ identity: 3, title: "Alpha paused", enabled: false, nextAt: null, pausedReason: null }),
    item({ identity: 4, title: "Sooner", nextAt: "2026-12-08T01:00:00Z" }),
    item({ identity: 5, title: "No next time", nextAt: null }),
    item({ identity: 6, title: null, key: "untitled-daily", nextAt: "2026-12-09T01:00:00Z" }),
  ];
  assert.deepEqual(titles(projectSchedules(items, "p1")), ["Sooner", "untitled-daily", "Later", "No next time", "Alpha paused", "Zeta paused"]);
  // Core's order is left as it was.
  assert.deepEqual(items.map((entry) => entry.identity), [1, 2, 3, 4, 5, 6]);
});

test("a line says the schedule as the card does and the next run, or why it is paused, in both languages", () => {
  assert.deepEqual(scheduleLine(item(), "en", date),
    { title: "Weekly round-up", schedule: "Weekly Mon 09:00", paused: false, state: "Next <12-14T14:00>", pausedTag: "Paused" });
  assert.deepEqual(scheduleLine(item(), "zh-Hans", date),
    { title: "Weekly round-up", schedule: "每周 一 09:00", paused: false, state: "下次 <12-14T14:00>", pausedTag: "已暂停" });
  assert.deepEqual(scheduleLine(item({ cadence: { every: "hours", at: "00:00", hours: 6 }, nextAt: null }), "en", date),
    { title: "Weekly round-up", schedule: "Every 6 h", paused: false, state: "", pausedTag: "Paused" });
  const paused = item({ enabled: false, nextAt: null, pausedReason: reason("failures", "Paused after 3 failures in a row", "连续失败 3 次，已自动暂停") });
  assert.deepEqual(scheduleLine(paused, "en", date),
    { title: "Weekly round-up", schedule: "Weekly Mon 09:00", paused: true, state: "Paused after 3 failures in a row", pausedTag: "Paused" });
  assert.deepEqual(scheduleLine(paused, "zh-Hans", date),
    { title: "Weekly round-up", schedule: "每周 一 09:00", paused: true, state: "连续失败 3 次，已自动暂停", pausedTag: "已暂停" });
  // Core's reason without its Chinese: its English. Without one: the tag alone.
  assert.equal(scheduleLine(item({ enabled: false, pausedReason: { code: "paused", message: "Paused by you" } }), "zh-Hans", date).state, "Paused by you");
  assert.equal(scheduleLine(item({ enabled: false, pausedReason: null }), "en", date).state, "");
  // A blank title reads as its key.
  assert.equal(scheduleLine(item({ title: "  " }), "en", date).title, "weekly");
});
