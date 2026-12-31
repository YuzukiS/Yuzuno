import type { AnswerDetail, NamedDeliverable, ProjectRequest, RecordedActor, RequestUpdate, RequestUpdates, ReplyDetail } from "./project-talk-api";
import type { LookNow } from "./request-blocks";

/**
 * A request's conversation with what its tasks said and delivered on the way (R-87 §3.3): Core's updates
 * (project_requests/updates.rs) joined to its words, notes, follow-ups and lines, by time. Pure: the same records give
 * the same entries, and only the same record, an explicit reference or the same words make one entry of two:
 *
 * - R1: a progress whose words, spaces aside, are the task's previous progress's is not listed again.
 * - R2: a progress written in the same record as the task's done or cancel is that ending's words; one written with its
 *   reopening is listed, said to reopen it.
 * - R3: each result is one entry; what an earlier result here delivered is said to be delivered again, a result that
 *   named nothing says so, and one written with the task's done says that too.
 * - R4: a short answer in the words of a note is said to be the same as that note, not said twice.
 * - R5: more than three progress entries of one task in a row, nothing between, show the newest three; the older fold.
 * - R6: the entry the card's Now shows is marked as such.
 *
 * Unknown authors stay unknown (`by` null). A status version whose lead is the one before's is no progress.
 */

/** Who a record names, as a line names it; null where none. */
export type UpdateBy = { agentId: string; name: string } | null;

/** A status version a progress entry was read from: opened on the report page at that version. */
export type UpdateStatus = { sectionId: number; key: string; version: number; title: string };

export type ThreadUpdate =
  | { kind: "progress"; id: string; task: string; at: string; by: UpdateBy; text: string; reopened: boolean; now: boolean; status: UpdateStatus | null }
  | {
      kind: "result"; id: string; task: string; at: string; by: UpdateBy;
      /** What it delivered that no earlier result here did, in the order named (its answer apart). */
      listed: Exclude<NamedDeliverable, { kind: "answer" }>[];
      /** What an earlier result here delivered already, said as delivered again. */
      reused: Exclude<NamedDeliverable, { kind: "answer" }>[];
      /** Its short answer, with its whole answer (R-134) unless the note in its words (R4) shows the same one. */
      answer: { title: string | null; text: string; detail: AnswerDetail | null } | null;
      /** Its answer in the words of a note (R4): the follow-ups that note replies to, none when it names none. */
      same: { replyTo: number[] | null } | null;
      /** It named nothing (R3). */
      none: boolean;
      /** Written with the task's done (R3), and the progress written with it (R2). */
      done: boolean;
      closing: string | null;
    }
  | { kind: "state"; id: string; task: string; at: string; by: UpdateBy; to: "done" | "cancelled" | "reopened"; closing: string | null }
  | { kind: "more"; id: string; task: string; at: string };

/** One entry of the conversation: one of its own (`base`), an update, or the older progress entries folded (R5). */
export type ThreadEntry<T> =
  | { kind: "base"; item: T; at: number }
  | { kind: "update"; update: ThreadUpdate; at: number }
  | { kind: "fold"; task: string; updates: Extract<ThreadUpdate, { kind: "progress" }>[]; at: number };

/** At most this many progress entries of a task in a row show; the older fold (R5). */
export const PROGRESS_SHOWN = 3;

const ENDED = new Set(["done", "cancelled"]);

const time = (iso: string | null | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : 0;
};

const byOf = (recorded: RecordedActor | undefined): UpdateBy =>
  recorded && recorded.agentId && recorded.name ? { agentId: recorded.agentId, name: recorded.name } : null;

const words = (text: string) => text.replace(/\s+/g, "");

/**
 * A short answer's whole answer as a request shows it (R-134): its text, unless `reply` (the note in the answer's words)
 * already shows the same whole answer, spaces aside, which is then said once, under that note. None without text.
 */
export function answerDetail(detail: AnswerDetail | null | undefined, reply: { detail?: ReplyDetail | null } | null | undefined): AnswerDetail | null {
  const text = detail && typeof detail.text === "string" && detail.text.trim() ? detail.text : null;
  if (!text) return null;
  const shown = reply?.detail?.text;
  return typeof shown === "string" && words(shown) === words(text) ? null : { text };
}

/** The same thing delivered (deliverables.rs `same_as`): a report by its identity and version, a PR or release by its link. */
const sameKey = (item: NamedDeliverable) =>
  item.kind === "report" ? `report:${item.sectionId}:${item.version}` : item.kind === "answer" ? `answer:${item.text}` : `link:${item.url}`;

/**
 * The entries Core's `updates` make for `request` (R1–R4, R6), oldest first; none without updates. `now` is the card's
 * Now line, which R6 marks.
 */
export function updateEntries(updates: RequestUpdates | null, request: ProjectRequest, now: LookNow): ThreadUpdate[] {
  if (!updates?.items.length) return [];
  const items = [...updates.items].sort((a, b) => time(a.at) - time(b.at) || (a.seq ?? Infinity) - (b.seq ?? Infinity));
  // What one record of a task wrote together (its activity seq): an ending, a reopening, a result, a progress.
  const together = new Map<string, RequestUpdate[]>();
  for (const item of items) {
    if (item.seq === undefined) continue;
    const key = `${item.task}:${item.seq}`;
    together.set(key, [...(together.get(key) ?? []), item]);
  }
  const of = (item: RequestUpdate) => (item.seq === undefined ? [] : together.get(`${item.task}:${item.seq}`) ?? []);
  const ending = (item: RequestUpdate) => of(item).find((one): one is Extract<RequestUpdate, { kind: "state" }> => one.kind === "state" && ENDED.has(one.to));
  const reopening = (item: RequestUpdate) => of(item).find((one) => one.kind === "state" && !ENDED.has(one.to));
  const progressOf = (item: RequestUpdate) => of(item).find((one): one is Extract<RequestUpdate, { kind: "progress" }> => one.kind === "progress");
  const resultOf = (item: RequestUpdate) => of(item).find((one) => one.kind === "result");

  const entries: ThreadUpdate[] = [];
  const delivered = new Set<string>();
  const leads = new Map<number, string>();
  // R1: each task's previous progress, its words, and the entry that stands for it (one dropped as the same marks that).
  const previous = new Map<string, { words: string; entry: Extract<ThreadUpdate, { kind: "progress" }> }>();
  const progress = (entry: Extract<ThreadUpdate, { kind: "progress" }>) => {
    const before = previous.get(entry.task);
    if (before && !entry.reopened && before.words === words(entry.text)) return before.entry;
    previous.set(entry.task, { words: words(entry.text), entry });
    entries.push(entry);
    return entry;
  };
  let marked: Extract<ThreadUpdate, { kind: "progress" }> | null = null;
  let newestOfNow: Extract<ThreadUpdate, { kind: "progress" }> | null = null;
  for (const item of items) {
    const by = byOf(item.by);
    switch (item.kind) {
      case "progress": {
        // R2: an ending's own words are that ending's (or, with a result, that result's).
        if (ending(item)) break;
        const entry = progress({ kind: "progress", id: `progress:${item.task}:${item.seq}`, task: item.task, at: item.at, by, text: item.text,
          reopened: !!reopening(item), now: false, status: null });
        if (now.kind === "progress" && item.task === now.task) {
          newestOfNow = entry;
          if (now.at && item.at === now.at) marked = entry;
        }
        break;
      }
      case "status": {
        // A version whose lead is the one before's says nothing new (R-87 §3.3: a status version whose lead changed).
        const lead = (item.lead || item.title).trim();
        const was = leads.get(item.sectionId);
        leads.set(item.sectionId, lead);
        if (!lead || was === lead) break;
        const entry = progress({ kind: "progress", id: `status:${item.sectionId}:${item.version}`, task: item.task, at: item.at, by, text: lead,
          reopened: false, now: false, status: { sectionId: item.sectionId, key: item.key, version: item.version, title: item.title } });
        if (now.kind === "status" && now.section.id === item.sectionId && now.section.version === item.version) marked = entry;
        break;
      }
      case "result": {
        const listed: Extract<ThreadUpdate, { kind: "result" }>["listed"] = [];
        const reused: Extract<ThreadUpdate, { kind: "result" }>["reused"] = [];
        let said: Extract<NamedDeliverable, { kind: "answer" }> | null = null;
        for (const d of item.deliverables ?? []) {
          if (d.kind === "answer") {
            said ??= d;
            continue;
          }
          const key = sameKey(d);
          if (delivered.has(key)) reused.push(d);
          else listed.push(d);
          delivered.add(key);
        }
        // R4: only the same words, spaces aside; the newest such note.
        const note = said ? [...request.notes].reverse().find((one) => words(one.note) === words(said!.text)) : undefined;
        const answer = said ? { title: said.title, text: said.text, detail: answerDetail(said.detail, note) } : null;
        // R3: written with its task's done, it says so, with the words written with it (R2); a cancel is its own entry.
        const done = ending(item)?.to === "done";
        entries.push({
          kind: "result", id: `result:${item.task}:${item.seq}`, task: item.task, at: item.at, by, listed, reused, answer,
          same: note ? { replyTo: Array.isArray(note.replyTo) && note.replyTo.length ? note.replyTo : null } : null,
          none: !item.deliverables?.length,
          done,
          closing: done ? progressOf(item)?.text ?? null : null,
        });
        break;
      }
      case "state": {
        if (ENDED.has(item.to)) {
          // R3: a result written with its done says so; the ending is no entry of its own then.
          if (item.to === "done" && resultOf(item)) break;
          entries.push({ kind: "state", id: `state:${item.task}:${item.seq}`, task: item.task, at: item.at, by, to: item.to as "done" | "cancelled",
            closing: progressOf(item)?.text ?? null });
        } else if (!progressOf(item)) {
          // R2: a reopening with its progress is that progress, said to reopen it.
          entries.push({ kind: "state", id: `state:${item.task}:${item.seq}`, task: item.task, at: item.at, by, to: "reopened", closing: null });
        }
        break;
      }
    }
  }
  // R6: the entry the card's Now shows, by its record's time; one whose time Core did not give (or gave to the second
  // only), its task's newest.
  const near = (entry: Extract<ThreadUpdate, { kind: "progress" }>) => now.kind === "progress" && (!now.at || Math.abs(time(entry.at) - time(now.at)) < 1000);
  const shown = marked ?? (newestOfNow && near(newestOfNow) ? newestOfNow : null);
  if (shown) shown.now = true;
  // What each task keeps beyond those shown is on the task, said once before its oldest entry here.
  for (const task of new Set(updates.more.map((more) => more.task))) {
    const first = entries.find((entry) => entry.task === task);
    entries.push({ kind: "more", id: `more:${task}`, task, at: first ? new Date(time(first.at) - 1).toISOString() : new Date(0).toISOString() });
  }
  return entries.sort((a, b) => time(a.at) - time(b.at));
}

/**
 * The conversation's entries: its own (`base`, each with its time) and `updates`, by time, its own first at the same
 * time; then R5: of more than PROGRESS_SHOWN progress entries of one task in a row, the older fold into one entry where
 * they began.
 */
export function threadEntries<T extends { at: number }>(base: readonly T[], updates: readonly ThreadUpdate[]): ThreadEntry<T>[] {
  const merged: ThreadEntry<T>[] = [
    ...base.map((item) => ({ kind: "base" as const, item, at: item.at })),
    ...updates.map((update) => ({ kind: "update" as const, update, at: time(update.at) })),
  ];
  // A stable sort: its own entries, listed first, stay before updates of the same time.
  merged.sort((a, b) => a.at - b.at);
  const out: ThreadEntry<T>[] = [];
  let run: Extract<ThreadUpdate, { kind: "progress" }>[] = [];
  const flush = () => {
    if (run.length > PROGRESS_SHOWN) {
      const older = run.slice(0, run.length - PROGRESS_SHOWN);
      out.push({ kind: "fold", task: older[0].task, updates: older, at: time(older[0].at) });
      run = run.slice(-PROGRESS_SHOWN);
    }
    for (const update of run) out.push({ kind: "update", update, at: time(update.at) });
    run = [];
  };
  for (const entry of merged) {
    if (entry.kind === "update" && entry.update.kind === "progress") {
      if (run.length && run[0].task !== entry.update.task) flush();
      run.push(entry.update);
      continue;
    }
    flush();
    out.push(entry);
  }
  flush();
  return out;
}
