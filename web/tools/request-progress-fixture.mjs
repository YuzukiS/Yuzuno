// Synthetic project data shared by the browser check and the request card preview.
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  { ...base, id: "x", name: "YN-300 · 七步实施", kind: "executor", status: "working",
    executor: { state: "running", task: { id: "YN-300", title: "七步实施", shortName: "七步实施" } } },
];
const projects = [{ id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const executor = { agentId: "x", name: "YN-300 · 七步实施", kind: "executor", state: "running" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const md = (text) => ({ root: "body", elements: { body: node("BriefBody", {}, ["t"]), t: node("Markdown", { text }) } });
const BLOCKER = "旧版高 CPU 峰值未复现；出现可比的样本时在本任务续查。";
const SEVEN = ["第一步：合成报告改版时保留表格", "第二步：写明任务卡计划的步骤名", "第三步：按原话另开关联的新请求", "第四步：让执行者查到所属的请求",
  "第五步：按提交汇总检查并通知换头", "第六步：对齐资源说明与目录报错", "第七步：拒绝超前时间并标明来源"];
const status14 = { id: 701, key: "yn-197", kind: "status", title: "CPU 调查", version: 3, owner: lead, author: { agentId: "l", name: "Dev Lead" },
  updatedAt: at(45), updatedTurnId: "t1", status: { asOf: at(45), validFor: 86_400, stale: false },
  body: md("十分钟采样完成；旧版高负载现场尚未复现。"), attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: "YN-197", title: "YN-197", shortName: "CPU调查", status: "blocked", archived: false }, responsible: { ...lead, kind: "lead" } } };
const plan70 = { id: 702, key: "yn-300", kind: "status", title: "YN-300 · 实施中", version: 2, owner: lead, author: { agentId: "x", name: executor.name },
  updatedAt: at(3), updatedTurnId: "t2", status: { asOf: at(3), validFor: 86_400, stale: false },
  body: { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", progress: "plan", size: "wide" } }, ["lead", "plan"]),
    lead: node("Markdown", { text: "In progress." }),
    plan: node("Plan", { title: "Steps", steps: SEVEN.map((text, i) => ({ id: `s${i + 1}`, text, state: i === 0 ? "done" : i === 1 ? "doing" : "todo" })) }),
  } },
  attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: "YN-300", title: "YN-300", shortName: null, status: "doing", archived: false }, responsible: executor } };
const projectStatus = {
  id: 703, key: "project-status", kind: "status", title: "Project sampling update", version: 1,
  owner: lead, updatedAt: at(5), status: { asOf: at(65 * 24 * 60), validFor: 14_400, stale: true },
  body: { root: "body", elements: {
    body: node("BriefBody", {}, ["lead", "tasks"]),
    lead: node("Markdown", { text: "Waiting for a comparable sample." }),
    tasks: node("LiveRefs", { items: [{ kind: "task", id: "YN-197" }] }),
  } },
  attachments: [], refs: {}, seen: null, history: false,
};
const sections = [status14, plan70];
const pull = (number, title) => ({ number, title, url: `https://example.test/pull/${number}`, repository: "o/r", state: "merged",
  mergedAt: at(600), installed: true });
const request = (n, minutes, title, card) => ({
  id: `req-${n}`, n, text: `R-${n} 的原话`, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "l",
  messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ note: "好，交给执行者。", by: { agentId: "l", name: "Dev Lead" }, at: at(minutes - 1) }],
  routes: [], cards: [card], state: "doing", confirmedAt: null, progress: { cards: 1, ended: 0 }, lines: [],
});
const requests = [
  request(70, 60, "七步的请求", { sectionId: plan70.id, key: plan70.key, title: plan70.title, live: true, responsible: executor,
    task: { id: "YN-300", status: "doing", archived: false, progress: null, blocker: null }, result: null, deliverables: null, prs: { items: [] } }),
  request(14, 900, "检查 Core CPU 与优化覆盖", { sectionId: status14.id, key: status14.key, title: status14.title, live: true,
    responsible: { ...lead, kind: "lead" }, task: { id: "YN-197", status: "blocked", archived: false, progress: null, blocker: BLOCKER },
    result: null, deliverables: null,
    prs: { items: [pull(1040, "perf(core): 收件查询只读自己的邮件"), pull(1042, "perf(core): 状态文件整块读，输出按需读"),
      pull(1047, "perf(core): 自动继续先看列表再读全文")] } }),
];
const home = () => ({
  generatedAt: at(0), order: ["p-dev"], needsYou: [],
  projects: [{
    project: { id: "p-dev", name: "Atlas dev" }, agents: { working: 1, idle: 1, waiting: 0, error: 0, offline: 0, total: 2 },
    contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
    brief: { version: 9, history: [], sections: [projectStatus, ...sections] },
  }],
});

export { agents, at, BLOCKER, home, projects, projectStatus, requests, sections };
