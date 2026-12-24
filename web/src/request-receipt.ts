import type { Language } from "./i18n";

/**
 * What a task write's receipt says of the requests routed to its card, and
 * whom it mailed (R-86 ②), in the page's language: one line per request,
 * labelled R-n, from Core's structured fields (core/src/project_requests/
 * receipt.rs `entry`), never from its English `text`; and the mail line
 * apart. A receipt from a Core before them has neither, and shows neither.
 */
export type ReceiptLine = { label: string; value: string };

type Answer = Record<string, unknown>;

const record = (value: unknown): value is Answer => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

const words = {
  en: {
    request: (n: number) => `R-${n}`,
    delivered: "delivered now",
    notNew: "nothing new delivered",
    acceptable: "waits for your Confirm done",
    confirmed: "you confirmed it; it stays confirmed",
    closed: "closed on its own, nothing for you to confirm; a follow-up reopens it",
    waiting: "not yours to confirm yet",
    because: (why: string) => `not yours to confirm yet: ${why}`,
    review: (task: string, who: string) => `${task} awaits ${who}'s review`,
    card: (task: string, status: string, who: string | null) => (who ? `${task} is ${status} (${who})` : `${task} is ${status}`),
    followUp: (m: number, who: string) => `your follow-up #${m} awaits ${who}`,
    ask: "an open Ask on its card is yours to answer first",
    unsent: "its words haven't reached the front desk",
    frontDesk: (who: string) => `no card or answer yet from ${who}`,
    archived: "its project is archived",
    next: (who: string) => `next: ${who}`,
    you: "you",
    frontDeskName: "the front desk",
    mail: "Mail",
    unbound: "no one: this task has no dispatcher",
    userDispatch: "no Agent: you dispatched this task",
    pending: (who: string) => `${who}, who dispatched it`,
    error: (reason: string) => `not sent (${reason})`,
    none: "a task update mails no one",
  },
  "zh-Hans": {
    request: (n: number) => `R-${n}`,
    delivered: "本次算新交付",
    notNew: "本次不算新交付",
    acceptable: "等你确认完成",
    confirmed: "你已确认，仍为已确认",
    closed: "已自动结束，无需你确认；追问会重新打开",
    waiting: "还不能确认",
    because: (why: string) => `还不能确认：${why}`,
    review: (task: string, who: string) => `${task} 等 ${who} 审阅`,
    card: (task: string, status: string, who: string | null) => (who ? `${task} ${status}（${who} 负责）` : `${task} ${status}`),
    followUp: (m: number, who: string) => `你的追问 #${m} 等 ${who} 答复`,
    ask: "卡上有待你回答的 Ask",
    unsent: "请求还没送到前台",
    frontDesk: (who: string) => `${who} 还没有建卡或答复`,
    archived: "项目已归档",
    next: (who: string) => `下一步：${who}`,
    you: "你",
    frontDeskName: "前台",
    mail: "通知",
    unbound: "未通知任何人：这项任务没有派发者",
    userDispatch: "未通知 Agent：这项任务由你派发",
    pending: (who: string) => `已通知 ${who}（派发者）`,
    error: (reason: string) => `未能通知（${reason}）`,
    none: "任务更新不发通知",
  },
};

const STATUS: Record<Language, Record<string, string>> = {
  en: { todo: "to do", doing: "in progress", blocked: "blocked", review: "in review", done: "done", cancelled: "cancelled" },
  "zh-Hans": { todo: "待办", doing: "进行中", blocked: "受阻", review: "待审", done: "已完成", cancelled: "已取消" },
};

const agentName = (value: unknown) => (record(value) ? text(value.name) : null);

/** One line per request the receipt names, in its order. */
export function requestLines(answer: Answer, language: Language): ReceiptLine[] {
  const t = words[language] ?? words.en;
  const requests = Array.isArray(answer.requests) ? answer.requests.filter(record) : [];
  const lines: ReceiptLine[] = [];
  for (const request of requests) {
    if (typeof request.n !== "number") continue;
    const parts: string[] = [];
    if (request.confirmed === true) {
      parts.push(t.confirmed, request.delivered === true ? t.delivered : t.notNew);
    } else if (request.closed === true) {
      // Core closed it on its own (R-124, receipt.rs): never said as the user's confirmation.
      parts.push(request.delivered === true ? t.delivered : t.notNew, t.closed);
    } else if (request.acceptable === true) {
      parts.push(request.delivered === true ? t.delivered : t.notNew, t.acceptable);
    } else {
      if (request.delivered === true) parts.push(t.delivered);
      const why = (Array.isArray(request.waitingOn) ? request.waitingOn.filter(record) : []).map((on) => waitingOn(on, t, language));
      parts.push(why.length ? t.because(why.join(language === "en" ? "; " : "；")) : t.waiting);
      const next = record(request.next) ? request.next : null;
      const who = next?.kind === "user" ? t.you : agentName(next);
      if (who) parts.push(t.next(who));
    }
    lines.push({ label: t.request(request.n), value: parts.join(" · ") });
  }
  return lines;
}

function waitingOn(on: Answer, t: (typeof words)["en"], language: Language): string {
  const who = agentName(on.agent);
  switch (on.kind) {
    case "card": {
      const task = text(on.task) ?? "";
      if (on.review === true && who) return t.review(task, who);
      const status = text(on.status) ?? "";
      return t.card(task, STATUS[language]?.[status] ?? status, who);
    }
    case "followUp":
      return t.followUp(typeof on.followUp === "number" ? on.followUp : 0, who ?? t.frontDeskName);
    case "ask":
      return t.ask;
    case "unsent":
      return t.unsent;
    case "frontDesk":
      return t.frontDesk(who ?? t.frontDeskName);
    case "archived":
      return t.archived;
    default:
      return text(on.kind) ?? "";
  }
}

/** Whom the write mailed (`notified`), apart from what it did to requests; null without one. */
export function mailLine(answer: Answer, language: Language): ReceiptLine | null {
  const t = words[language] ?? words.en;
  const notified = record(answer.notified) ? answer.notified : null;
  if (!notified) return null;
  const state = text(notified.state);
  const reason = text(notified.reason);
  const value =
    state === "none" ? t.none
    : state === "not_requested" && reason === "unbound_result" ? t.unbound
    : state === "not_requested" && reason === "user_dispatch" ? t.userDispatch
    : state === "pending" ? t.pending(agentName(notified.recipient) ?? "?")
    : state === "error" ? t.error(reason ?? "?")
    : text(notified.text) ?? state ?? "";
  return { label: t.mail, value };
}
