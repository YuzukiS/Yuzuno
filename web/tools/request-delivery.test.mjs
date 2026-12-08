// YN-274 (R-88): a request's bar counts what its tasks' Agents marked done, and under it Yuzuno's delivery line says
// each PR once by its current head's checks, review and merge entry, or whether it merged and is installed. The three
// cards of R-88's screenshots (their Plans as the investigation recomputed them, results/yn-274/recompute.mjs), a new
// head, a failure, no PR, several PRs and tasks, and an older Core. Every PR, check and commit here is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { pageBlocks } from "../src/home/request-blocks.ts";
import { deliveryOf } from "../src/home/request-delivery.ts";

const NOW = Date.now();
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const lead = { agentId: "lead", name: "Dev Lead", state: "active" };
const who = (id) => ({ agentId: id, name: `${id} · 按批准的设计实现`, kind: "executor", state: "running" });
let ids = 7000;
const card = (key, task, steps, minutes = 3) => ({
  id: ids++, key, kind: "status", title: `${task} 进展`, version: 2, owner: lead, updatedAt: at(minutes), updatedTurnId: "t",
  attachments: [], refs: {}, seen: null, history: false, status: { asOf: at(minutes), validFor: 86_400, stale: false },
  card: { task: { id: task, title: task, status: "doing", archived: false }, responsible: who(task) },
  body: { root: "body", elements: {
    body: { type: "BriefBody", props: { summary: { lead: "lead", progress: steps ? "plan" : undefined, size: "wide" } },
      children: steps ? ["lead", "plan"] : ["lead"] },
    lead: { type: "Markdown", props: { text: "进展。" } },
    ...(steps ? { plan: { type: "Plan", props: { steps } } } : {}),
  } },
});
const step = (id, text, state, prs) => (prs ? { id, text, state, prs } : { id, text, state });
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
/** A PR as Core reads it now: `delivery` its open head's facts (github/pull_stage.rs); none from an older Core. */
const pull = (number, state, delivery, extra = {}) => ({ number, title: `PR ${number}`, url: `https://example.test/o/r/pull/${number}`,
  repository: "o/r", state, mergedAt: state === "merged" ? at(1) : null, installed: null, ...(delivery ? { delivery } : {}), ...extra });
const facts = ({ head = HEAD, checks = null, review = null, earlierReview = false, mergeQueue = null, stale = false, readFailed = false } = {}) =>
  ({ headSha: head, observedAt: at(3), stale, readFailed, lastAttemptAt: readFailed ? at(1) : null, checks, review, earlierReview, mergeQueue });
const checks = (state, { failed = [], pending = [], passed = 0, cancelled = [] } = {}) =>
  ({ state, complete: true, observedAt: at(3), failed, cancelled, pending, passed });
const routedTo = (section, task, prs) => ({
  sectionId: section.id, key: section.key, title: section.title, live: true,
  task: { id: task, status: "doing", archived: false, progress: null, blocker: null }, responsible: who(task),
  result: null, deliverables: null, prs: { items: prs },
});
const request = (n, cards) => ({
  id: `req-${n}`, n, text: `R-${n}`, textBlocks: null, images: [], files: [], title: `R-${n}`, createdAt: at(300), frontAgentId: "lead",
  messageId: `m${n}`, delivery: "accepted", replies: [], notes: [], routes: [], state: "doing", lines: [],
  progress: { cards: cards.length, ended: 0 }, cards,
});
/** The block of one request whose tasks have these cards, each with its PRs. */
function blockOf(n, tasks) {
  const sections = tasks.map(([section]) => section);
  const { blocks } = pageBlocks([request(n, tasks.map(([section, task, prs]) => routedTo(section, task, prs)))], sections);
  return blocks[0];
}
const lines = (b) => b.delivery?.lines.map((line) => [line.stage, line.items.map((i) => i.pr.number)]) ?? null;

test("R-88's three cards: the bar counts what each Agent marked, and the delivery line says where each PR is", () => {
  // Picture 1 (R-84): four features marked done, each naming #1196, CI passed on its head, no review of it yet.
  const yn270 = card("yn-270", "YN-270", [step("p1", "答完最后一问后卡片自动移走", "done", [1196]), step("p2", "答复卡显示是否已送达及重发", "done", [1196]),
    step("p3", "任务结束时收起已答的提问", "done", [1196]), step("p4", "把答复原话写进任务记录", "done", [1196]), step("verify", "在真实浏览器里演示并截图", "done")]);
  const r84 = blockOf(84, [[yn270, "YN-270", [pull(1196, "open", facts({ checks: checks("success", { passed: 6 }) }))]]]);
  assert.deepEqual([r84.now.done, r84.now.total], [5, 5], "was 1/5: the shared open PR no longer turns each feature to in progress");
  assert.deepEqual(lines(r84), [["reviewWaiting", [1196]]]);
  assert.equal(r84.next, null, "no step in progress: the delivery line says what is next");

  // Picture 2 (R-86): three features done naming the draft #1197; the fourth, the checks and review, not begun.
  const yn272 = card("yn-272", "YN-272", [step("p1", "无人内审的结果交你确认完成", "done", [1197]), step("p2", "提交回执逐个请求说明进度", "done", [1197]),
    step("p3", "仅答疑的回复恢复原交付", "done", [1197]), step("p4", "CI 与独立审查通过", "todo")]);
  // Its review of an earlier head asked for changes; the new head's checks run.
  const r86 = blockOf(86, [[yn272, "YN-272", [pull(1197, "draft", facts({ head: NEXT, checks: checks("pending", { pending: ["Core build and test"], passed: 3 }),
    earlierReview: true }))]]]);
  assert.deepEqual([r86.now.done, r86.now.total], [3, 4], "was 0/4");
  assert.deepEqual(lines(r86), [["checksRunning", [1197]]], "the earlier head's review is not this head's");
  assert.equal(r86.delivery.items[0].draft, true);

  // Picture 3 (R-87): four features done naming no PR, the delivery step names #1198, whose Core checks failed.
  const yn273 = card("yn-273", "YN-273", [step("images", "对话里显示你附的图片和文件", "done"), step("reply", "卡面保留项目回复并写明交付人", "done"),
    step("history", "对话补上每次进展、结果和完成", "done"), step("browser", "中英文桌面和手机实测", "done"), step("pr", "提交 PR，等 CI 和审查", "doing", [1198])]);
  const failed = facts({ checks: checks("failure", { failed: ["Core build and test"], passed: 5 }) });
  const r87 = blockOf(87, [[yn273, "YN-273", [pull(1198, "open", failed)]]]);
  assert.deepEqual([r87.now.done, r87.now.total], [4, 5], "unchanged: it named the PR on its delivery step only");
  assert.deepEqual(lines(r87), [["checksFailed", [1198]]]);
  assert.deepEqual(r87.delivery.items[0].failed, ["Core build and test"]);
  // Had it named #1198 on every step, as the skill said before: the same 4/5 now, no longer 0/5.
  const everywhere = card("yn-273", "YN-273", yn273.body.elements.plan.props.steps.map((s) => ({ ...s, prs: [1198] })));
  assert.equal(blockOf(87, [[everywhere, "YN-273", [pull(1198, "open", failed)]]]).now.done, 4);
});

test("a new head starts at its own checks; a failure, then green, moves the line on by itself", () => {
  const steps = [step("a", "导出 CSV", "done"), step("pr", "交付 #7", "doing", [7])];
  const line = (pr) => lines(blockOf(7, [[card("yn-7", "YN-7", steps), "YN-7", [pr]]]))[0][0];
  // Green and reviewed on the old head; a new head has no checks read yet: neither the green nor the review carries.
  assert.equal(line(pull(7, "open", facts({ checks: checks("success"), review: { reviewId: "r1", status: "completed", conclusion: "no_findings", findings: {} } }))),
    "mergeReady");
  assert.equal(line(pull(7, "open", facts({ head: NEXT, earlierReview: true }))), "checksUnknown");
  assert.equal(line(pull(7, "open", facts({ head: NEXT, checks: checks("failure", { failed: ["Web tests"] }), earlierReview: true }))), "checksFailed");
  assert.equal(line(pull(7, "open", facts({ head: NEXT, checks: checks("success"), earlierReview: true }))), "reviewWaiting");
  assert.equal(line(pull(7, "open", facts({ head: NEXT, checks: checks("success"), review: { reviewId: "r2", status: "running", findings: {} } }))),
    "reviewRunning");
  const changes = pull(7, "open", facts({ head: NEXT, checks: checks("success"),
    review: { reviewId: "r2", status: "completed", conclusion: "changes_requested", findings: { P3: 2, P2: 1, P1: 1 } } }));
  assert.equal(line(changes), "reviewChanges");
  assert.deepEqual(deliveryOf([changes]).items[0].blocking, [["P1", 1], ["P2", 1]], "only what blocks, highest first");
  // The queue holds it: its entry says it, over checks and review; stopped, only once nothing else is in the way.
  const queued = (state, extra = {}) => pull(7, "open", facts({ head: NEXT, checks: checks("success"),
    review: { reviewId: "r3", status: "completed", conclusion: "approved_with_notes", findings: { P3: 1 } }, mergeQueue: { state, ...extra } }));
  assert.equal(line(queued("waiting")), "queued");
  assert.equal(line(queued("ready", { blocker: { code: "queue_paused" } })), "queuePaused");
  assert.equal(line(queued("stopped", { reason: "main_red" })), "queueStopped");
  assert.equal(deliveryOf([queued("stopped", { reason: "main_red" })]).items[0].reason, "main_red");
  assert.equal(line(queued("merged")), "merged", "merged by the queue before Core read the PR merged");
  // Merged: installed, not in the running version, or not verified, by commit.
  assert.equal(line(pull(7, "merged", null, { installed: true })), "installed");
  assert.equal(line(pull(7, "merged", null, { installed: false })), "notInstalled");
  assert.equal(line(pull(7, "merged", null)), "merged");
});

test("old or failed reads are said; no PR, a closed PR and an older Core", () => {
  const steps = [step("a", "导出 CSV", "done")];
  const one = (prs) => blockOf(9, [[card("yn-9", "YN-9", steps), "YN-9", prs]]);
  // A running check read long ago may be out of date; a failure read long ago keeps its time, not called out of date.
  const old = one([pull(9, "open", facts({ checks: checks("pending"), stale: true }))]).delivery.items[0];
  assert.deepEqual([old.stage, old.stale, typeof old.at], ["checksRunning", true, "string"]);
  assert.equal(one([pull(9, "open", facts({ checks: checks("failure"), stale: true }))]).delivery.items[0].stale, false);
  const failedRead = one([pull(9, "open", facts({ checks: checks("failure"), stale: true, readFailed: true }))]).delivery.items[0];
  assert.deepEqual([failedRead.stale, failedRead.readFailed], [true, true], "a failed refresh: out of date whatever it said");
  // No PR, or only a closed one: no delivery line, and the bar keeps its plain count.
  assert.equal(one([]).delivery, null);
  assert.equal(one([pull(10, "closed", null)]).delivery, null);
  // An older Core keeps no delivery facts: an open PR is said not merged, nothing more is claimed.
  const older = one([pull(11, "open", null), pull(12, "draft", null)]);
  assert.deepEqual(lines(older), [["open", [11]], ["open", [12]]]);
  assert.equal(older.delivery.items[1].draft, true);
  assert.equal(deliveryOf([pull(13, "unknown", null)]), null, "a state Core could not tell, with no facts: nothing said");
});

test("several PRs and tasks: each PR once, what needs a fix first, merged ones one line per stage; no Plan too", () => {
  const a = card("yn-20", "YN-20", [step("x", "导入", "done", [20])]);
  const b = card("yn-21", "YN-21", null);
  const shared = (review) => pull(20, "open", facts({ checks: checks("success"), review }));
  const block = blockOf(20, [
    [a, "YN-20", [shared(null), pull(18, "merged", null, { installed: true }), pull(17, "merged", null, { installed: true })]],
    // The same PR linked by a second task, with the review that task started: said once, with the fuller facts.
    [b, "YN-21", [shared({ reviewId: "r", status: "running", findings: {} }), pull(22, "open", facts({ checks: checks("failure", { failed: ["Lint"] }) })),
      pull(19, "merged", null)]],
  ]);
  assert.deepEqual(lines(block), [["checksFailed", [22]], ["reviewRunning", [20]], ["merged", [19]], ["installed", [17, 18]]]);
  assert.equal(block.delivery.items.length, 5, "each PR once");
  // A request with no Plan: Core's own bar from its PRs stays, and the delivery line is under it all the same.
  const plain = blockOf(21, [[b, "YN-21", [pull(31, "open", facts({ checks: checks("pending") })), pull(32, "merged", null, { installed: true })]]]);
  assert.equal(plain.now, null);
  assert.equal(plain.track.segments.length, 2);
  assert.deepEqual(lines(plain), [["checksRunning", [31]], ["installed", [32]]]);
});
