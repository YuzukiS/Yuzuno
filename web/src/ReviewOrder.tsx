import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Ban, ChevronDown, ChevronUp, CircleAlert, CircleCheck, CircleMinus, GripVertical, Plus, X } from "lucide-react";
import { errorText, HttpError } from "./api";
import { moved, type NamedMachine } from "./executor-routing";
import { credentialWords, nameOf, text as routingText, titleOf } from "./executor-routing-text";
import { strings, useLanguage, type Language } from "./i18n";
import {
  OrderRefused, deleteReviewOrder, draftOf, evaluateReview, itemPlace, readReviewOrder, reviewerWords, sameDraft, saveReviewOrder,
  type OrderDraft, type ReviewCandidate, type ReviewOrderView, type ReviewTrial,
} from "./review-order";
import { readAccountsShared, type AccountsView } from "./routing-keys";
import type { Reason } from "./routing-live";
import { StatePill } from "./RoutingLive";
import { ConditionChips } from "./RoutingChips";
import { useSaveBarPart } from "./SettingsSaveBar";
import { timeFormatter, useTimeDisplay } from "./time-preferences";
import "./executor-routing.css";
import "./review-order.css";

/** The review order's words (YN-291), in English and Chinese, as the approved preview words them. */
export const orderText = strings({
  title: "Review routing",
  intro: "New full reviews take, from executor routing's candidates and in an order of their own, the first that can review, is on and whose conditions all hold now. Reviews already started keep their reviewer.",
  reading: "Reading the review order…",
  unavailable: "This Core has no review order yet: new reviews use the fixed reviewer under Code review.",
  how: "How the reviewer is chosen",
  fixed: "Fixed reviewer",
  byOrder: "By order",
  fixedNow: (r: string) => `Every new review uses ${r}.`,
  fixedKept: (r: string) => `Switching to By order keeps this setting; switch back and it is ${r} again.`,
  editFixed: "Change it under Code review",
  orderTitle: "Review order",
  version: (n: number) => `version ${n}`,
  unsaved: "not saved yet",
  orderHelp: "From the top, the first candidate that can review, is on and whose conditions all hold now. Drag a handle or use the arrows. Candidates are shared with Executors: edit their conditions and accounts there. Turning one off here leaves Executors as they are.",
  empty: "No candidate yet. Add one below.",
  needsItem: "Add a candidate to save the order.",
  useForReview: (n: string) => `Use ${n} for reviews`,
  remove: (n: string) => `Remove ${n}`,
  execOff: "Off for executors",
  deleted: "No longer a candidate: it was removed from Executors",
  deletedName: (id: string) => `Removed candidate ${id}`,
  cantSave: (names: string) => `Remove what can't review to save: ${names}.`,
  join: ", ",
  add: "Add a candidate",
  addTitle: "From executor routing's candidates",
  addNone: "Every candidate is in the order already.",
  addIt: "Add",
  addName: (n: string) => `Add ${n}`,
  max: (n: number) => `At most ${n} candidates.`,
  takeover: "On a launch failure, try the next one",
  takeoverHelp: "Off by default. When on, a new full review that fails to start hands the same round, once, to the next candidate that can review now.",
  takeoverWhen: "When it hands over",
  takeoverList: [
    "Only a proven failure before any source was read: a check Core runs before the prompt failed (the process, sign-in, Codex home or model), Claude refused the attempt with 403 permission_error, or the attempt's own quota was refused. Core reads these from structured fields, never from error text.",
    "The first attempt gave no report and read no source, and its process is confirmed to have exited; the PR's base and head are still the ones the round froze.",
    "At most one more full attempt, after the first and never beside it, with what is left of the same round's time, calls and bytes. Both attempts are recorded with their reasons and cost.",
    "Never for a continuation, an incremental round or a delivery round: those keep their reviewer.",
  ],
  trialTitle: "A trial of the order",
  trialHelp: "An estimate from the order and its conditions, on the current readings: it starts no review, calls no model and checks no account. A reviewer's account is checked only when a review starts, so the reviewer it actually gets may differ.",
  draft: "with your unsaved changes",
  nobody: "No candidate now: a review request is refused and no review starts.",
  earliest: (time: string, who: string) => `The earliest back is ${who}, from ${time}.`,
  trialFailed: "Couldn't get Core's trial:",
  trialRefused: "Core can't judge this draft yet:",
  trialUnavailable: "This Core can't try a review order yet.",
  trialFixed: (r: string) => `New reviews use the fixed reviewer ${r}.`,
  conflictOff: "Its order is off: new reviews use the fixed reviewer.",
  refusedAt: (n: number) => `Core didn't accept candidate ${n} of the review order:`,
  refused: "Core didn't accept the review order:",
  busy: "Core is saving another change to this order. Try again in a moment.",
  save: "Save review order",
  saving: "Saving…",
}, {
  title: "审查路由",
  intro: "新的完整审查按自己的顺序，从执行者路由的候选里选第一个能审查、开着、此刻条件都满足的。已开始的审查不换审查者。",
  reading: "正在读取审查顺序…",
  unavailable: "这个 Core 还没有审查顺序：新审查用「代码审查」里的固定审查者。",
  how: "选择方式",
  fixed: "固定审查者",
  byOrder: "按顺序",
  fixedNow: (r) => `新审查都用 ${r}。`,
  fixedKept: (r) => `切到「按顺序」不会改这个设置；切回来就还是 ${r}。`,
  editFixed: "在「代码审查」里修改",
  orderTitle: "审查顺序",
  version: (n) => `版本 ${n}`,
  unsaved: "还没保存",
  orderHelp: "从上往下，选第一个能审查、开着、此刻条件都满足的候选。拖动把手或用箭头排序。候选与「执行」共用，条件和账号在那里改；这里关掉某一项，不影响执行。",
  empty: "还没有候选。从下面添加。",
  needsItem: "添加一个候选才能保存这个顺序。",
  useForReview: (n) => `审查时使用 ${n}`,
  remove: (n) => `移除 ${n}`,
  execOff: "执行里已关闭",
  deleted: "已不是候选：它已从「执行」里删除",
  deletedName: (id) => `已删除的候选 ${id}`,
  cantSave: (names) => `移除不能审查的候选后才能保存：${names}。`,
  join: "、",
  add: "添加候选",
  addTitle: "从执行者路由的候选里添加",
  addNone: "所有候选都已在顺序里。",
  addIt: "添加",
  addName: (n) => `添加 ${n}`,
  max: (n) => `最多 ${n} 项。`,
  takeover: "启动失败时换下一位",
  takeoverHelp: "默认关闭。开着时，一轮新的完整审查如果没能启动，会在同一轮里交给下一位此刻能审查的候选，只换一次。",
  takeoverWhen: "什么时候会换",
  takeoverList: [
    "只认已证实、且发生在读任何源码之前的故障：Core 在发提示前的自查失败（进程、登录、Codex 目录或模型），Claude 以 403 permission_error 拒绝这次尝试，或这次尝试自己的额度被拒。Core 按结构化字段判断，从不看报错文字。",
    "第 1 次没有报告、没读任何源码，进程已确认退出；PR 的 base 和 head 仍是这一轮冻结的那两个。",
    "最多再完整试一次：在第 1 次之后串行进行，绝不并跑，用同一轮剩下的时间、调用次数和字节预算。两次的原因和费用都会记录。",
    "续审、增量和交付流程（delivery）的轮次从不换人：它们沿用原来的审查者。",
  ],
  trialTitle: "试算顺序",
  trialHelp: "这里只按顺序和条件、用现有读数估算：不启动审查，不调用模型，也不核验账号。正式开始审查时才核验审查者的账号，实际选中的审查者可能不同。",
  draft: "包含未保存的改动",
  nobody: "现在没人可选：审查请求会被拒绝，不开始审查。",
  earliest: (time, who) => `最早 ${time} 起 ${who} 可用。`,
  trialFailed: "没能拿到 Core 的试算：",
  trialRefused: "Core 还判断不了这份草稿：",
  trialUnavailable: "这个 Core 还不能试算审查顺序。",
  trialFixed: (r) => `新审查用固定审查者 ${r}。`,
  conflictOff: "那个版本的顺序关着：新审查用固定审查者。",
  refusedAt: (n) => `Core 不接受审查顺序里的第 ${n} 项：`,
  refused: "Core 不接受这个审查顺序：",
  busy: "Core 正在保存这个顺序的另一处改动，请稍后再试。",
  save: "保存审查顺序",
  saving: "正在保存…",
});
type Text = ReturnType<typeof orderText>;

const BUILT_IN = { harness: "codex", model: "gpt-6.1-sol" };
const savedAt = timeFormatter({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const clock = timeFormatter({ weekday: "short", hour: "numeric", minute: "2-digit" });
const words = (r: { message: string; messageZh: string }, language: Language) => (language === "zh-Hans" ? r.messageZh : r.message);

/** The order of a scope as read and as edited: saved whole against the version read, a newer version shown, never
 * overwritten unasked; a refusal kept with its path. A read that comes back while there are changes keeps them. */
export function useOrderState(projectId: string | undefined, active: boolean) {
  const [view, setView] = useState<ReviewOrderView | null>(null);
  const [draft, setDraft] = useState<OrderDraft | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [readError, setReadError] = useState("");
  const [conflict, setConflict] = useState<ReviewOrderView | null>(null);
  const [refused, setRefused] = useState<{ text: string; path?: string } | null>(null);
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);
  const editing = useRef<{ changed: boolean; version: number }>({ changed: false, version: 0 });
  const adopt = (next: ReviewOrderView) => { setView(next); setDraft(draftOf(next.order)); setConflict(null); setRefused(null); setSaveError(""); setBusy(false); };
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setReadError("");
    readReviewOrder(projectId, controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      setUnavailable(!next);
      if (!next) return;
      if (!editing.current.changed) adopt(next);
      else if ((next.order?.version ?? 0) !== editing.current.version) setConflict(next);
    }).catch((e) => { if (!controller.signal.aborted) setReadError(errorText(e)); });
    return () => controller.abort();
  }, [active, projectId]);
  const changed = !!view && !!draft && !sameDraft(draft, draftOf(view.order));
  editing.current = { changed, version: view?.order?.version ?? 0 };
  const edit = (change: (d: OrderDraft) => OrderDraft) => { setDraft((d) => (d ? change(d) : d)); setRefused(null); setSaveError(""); setBusy(false); };
  // version_conflict and invalid are the order's own refusals; record_busy (503) is said as a retry; any other
  // answer ({error} with 400, a project that doesn't exist) is shown as Core gave it.
  const refusal = async (e: unknown) => {
    if (e instanceof OrderRefused && e.code === "version_conflict") setConflict(e.current ?? await readReviewOrder(projectId).catch(() => null));
    else if (e instanceof OrderRefused && e.code === "invalid") setRefused({ text: e.message, path: e.path });
    else if (e instanceof OrderRefused && e.code === "record_busy") setBusy(true);
    else setSaveError(errorText(e));
    return false;
  };
  // Each save is answered anew: what an earlier one was refused for goes until this one's answer says.
  const sending = () => { setRefused(null); setSaveError(""); setBusy(false); };
  async function save(next: OrderDraft | null = draft): Promise<boolean> {
    if (!view || !next) return false;
    sending();
    try {
      adopt(await saveReviewOrder(projectId, view.order?.version ?? 0, next));
      return true;
    } catch (e) {
      return refusal(e);
    }
  }
  async function remove(): Promise<boolean> {
    sending();
    try {
      adopt(await deleteReviewOrder(projectId));
      return true;
    } catch (e) {
      return refusal(e);
    }
  }
  return {
    view, draft, unavailable, readError, conflict, refused, saveError, busy, changed, edit, adopt, save, remove,
    /** Keeps the changes, to save them over the newer version. */
    keepMine: () => { if (conflict) { setView(conflict); setConflict(null); } },
  };
}
export type OrderState = ReturnType<typeof useOrderState>;

/** What keeps a draft from being saved: candidates that can never review, and ids no longer candidates. */
export function unsavable(draft: OrderDraft, view: ReviewOrderView) {
  return draft.items.filter((i) => { const c = view.candidates.find((x) => x.id === i.id); return !c || c.review.state === "blocked"; });
}
const nameIn = (view: ReviewOrderView, t: Text) => (id: string) => {
  const c = view.candidates.find((x) => x.id === id);
  return c ? nameOf(c) : t.deletedName(id);
};
/** Each candidate's colour by its place among Executors' candidates, as their cards show it. */
const colourIn = (view: ReviewOrderView) => (id: string) => {
  const i = view.candidates.findIndex((c) => c.id === id);
  return i < 0 ? "var(--text-quiet)" : `var(--route-c${(i % 8) + 1})`;
};

/** A version saved meanwhile, a field Core refused, or a failed save: said where the order is. */
export function OrderNotices({ state }: { state: OrderState }) {
  const language = useLanguage();
  const t = orderText(language);
  const rt = routingText(language);
  const time = useTimeDisplay();
  const { conflict, refused, saveError, busy, view } = state;
  const place = itemPlace(refused?.path);
  const name = view ? nameIn(conflict ?? view, t) : (id: string) => id;
  return <>
    {conflict && (
      <div className="routing-conflict" role="alert">
        <p><CircleAlert size={14} className="routing-icon" aria-hidden="true" /> {rt.conflict(conflict.order?.version ?? 0,
          conflict.order?.updatedAt && Number.isFinite(Date.parse(conflict.order.updatedAt)) ? savedAt(time).format(Date.parse(conflict.order.updatedAt)) : "")}</p>
        <p className="settings-row-help">{conflict.order?.enabled ? rt.conflictOrder : t.conflictOff}</p>
        {conflict.order?.enabled && <ol className="routing-conflict-order">{conflict.order.items.map((i) => <li key={i.id}>{name(i.id)}</li>)}</ol>}
        <div className="routing-form-actions">
          <button type="button" className="secondary-button" onClick={() => state.adopt(conflict)}>{rt.useSaved}</button>
          <button type="button" className="quiet-button" onClick={state.keepMine}>{rt.keepMine}</button>
        </div>
      </div>
    )}
    {refused && (
      <p className="inline-error routing-refused" role="alert">
        {place != null ? t.refusedAt(place + 1) : t.refused} <span lang="en">{refused.text}</span>
      </p>
    )}
    {busy && <p className="inline-error" role="alert">{t.busy}</p>}
    {saveError && <p className="inline-error" role="alert">{saveError}</p>}
  </>;
}

/**
 * Settings → Routing → Reviews (YN-291): how the Workspace's new reviews choose their reviewer, the fixed reviewer
 * or an order of execution routing's candidates, saved through the page's save bar against the version read.
 */
export function ReviewOrder({ active, machines = null, onOpenReview }: { active: boolean; machines?: readonly NamedMachine[] | null; onOpenReview?: () => void }) {
  const language = useLanguage();
  const t = orderText(language);
  const state = useOrderState(undefined, active);
  const { view, draft } = state;
  const blocking = view && draft?.enabled ? unsavable(draft, view) : [];
  const empty = !!draft?.enabled && draft.items.length === 0;
  const [saving, setSaving] = useState(false);
  const inBar = useSaveBarPart("review-order:workspace", state.changed && view ? {
    ready: !state.conflict && !blocking.length && !empty,
    save: () => state.save(),
    discard: () => state.adopt(view),
  } : null);
  const fixed = view?.fixed ?? BUILT_IN;
  const fixedName = reviewerWords(fixed.harness, fixed.model);
  return <>
    <header className="settings-section-heading">
      <div>
        <h3 id="review-order-title">{t.title}</h3>
        <p>{t.intro}</p>
      </div>
    </header>
    {state.readError && <p className="inline-error" role="alert">{state.readError}</p>}
    {active && !view && !state.readError && !state.unavailable && <p className="settings-row-help" role="status">{t.reading}</p>}
    {state.unavailable && <p className="settings-block-help">{t.unavailable}</p>}
    <OrderNotices state={state} />
    {view && draft && <>
      <div className="settings-group">
        <div className="settings-row review-order-mode">
          <div className="settings-row-main">
            <span className="settings-row-title">{t.how}</span>
            <p className="settings-row-help">
              {draft.enabled ? t.fixedKept(fixedName) : t.fixedNow(fixedName)}
              {onOpenReview && <> <button type="button" className="quiet-button review-order-link" onClick={onOpenReview}>{t.editFixed}</button></>}
            </p>
          </div>
          <div className="routing-seg" role="group" aria-label={t.how}>
            <button type="button" aria-pressed={!draft.enabled} onClick={() => state.edit((d) => ({ ...d, enabled: false }))}>{t.fixed}</button>
            <button type="button" aria-pressed={draft.enabled} onClick={() => state.edit((d) => ({ ...d, enabled: true }))}>{t.byOrder}</button>
          </div>
        </div>
      </div>
      {draft.enabled && (
        <OrderEditor view={view} draft={draft} edit={state.edit} active={active} changed={state.changed} machines={machines} refusedAt={itemPlace(state.refused?.path)} />
      )}
      {!inBar && state.changed && (
        <div className="routing-form-actions">
          <button type="button" className="primary-button" disabled={saving || !!state.conflict || !!blocking.length || empty}
            onClick={() => { setSaving(true); void state.save().finally(() => setSaving(false)); }}>{saving ? t.saving : t.save}</button>
        </div>
      )}
    </>}
  </>;
}

/**
 * A scope's order being edited: its candidates in order, each with its account, conditions and whether it can
 * review, its own switch for reviews, moved by a handle's drag, its arrow keys or the arrows beside it; added from
 * routing's candidates (one that can't review shown with why, not addable) and removed; the switch to try the next
 * one when a start fails, with when it does; and whom Core would choose now. `disabled`: shown, not editable.
 */
export function OrderEditor({ view, draft, edit, active, changed, machines = null, projectId, refusedAt, disabled = false }: {
  view: ReviewOrderView; draft: OrderDraft; edit: (change: (d: OrderDraft) => OrderDraft) => void; active: boolean; changed: boolean;
  machines?: readonly NamedMachine[] | null; projectId?: string; refusedAt?: number; disabled?: boolean;
}) {
  const language = useLanguage();
  const t = orderText(language);
  const rt = routingText(language);
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  const [picking, setPicking] = useState(false);
  const [live, setLive] = useState("");
  const focusGrip = useRef<string | null>(null);
  useEffect(() => {
    if (!active) return;
    let gone = false;
    // A Codex account by its label: read as Accounts & keys reads it; unread, it is named by its id.
    readAccountsShared().then((next) => { if (!gone) setAccounts(next); }).catch(() => {});
    return () => { gone = true; };
  }, [active]);
  useLayoutEffect(() => {
    const id = focusGrip.current;
    if (!id) return;
    focusGrip.current = null;
    [...document.querySelectorAll<HTMLElement>(".review-order-item")].find((li) => li.dataset.cand === id)?.querySelector<HTMLButtonElement>(".routing-grip")?.focus();
  });
  const byId = new Map(view.candidates.map((c) => [c.id, c]));
  const name = nameIn(view, t);
  const colour = colourIn(view);
  const limit = view.limits.items;
  const blocking = unsavable(draft, view);
  const move = (from: number, to: number, focus = false) => {
    if (to < 0 || to >= draft.items.length || from === to) return;
    const item = draft.items[from];
    edit((d) => ({ ...d, items: moved(d.items, from, to) }));
    setLive(rt.movedTo(name(item.id), to + 1));
    if (focus) focusGrip.current = item.id;
  };
  const rest = view.candidates.filter((c) => !draft.items.some((i) => i.id === c.id));
  return (
    <fieldset className="review-order-editor" disabled={disabled}>
      <div className="routing-order-head">
        <h4 className="settings-group-title">{t.orderTitle} <span className="settings-current">{view.order ? t.version(view.order.version) : t.unsaved}</span></h4>
        <p className="settings-block-help">{t.orderHelp}</p>
      </div>
      {draft.items.length ? (
        <OrderList draft={draft} byId={byId} t={t} language={language} accounts={accounts} machines={machines} name={name} colour={colour} refusedAt={refusedAt}
          onMove={move} onEdit={edit} />
      ) : <p className="settings-block-help routing-none">{t.empty}</p>}
      <p className="sr-only" role="status" aria-live="polite">{live}</p>
      {blocking.length > 0 && <p className="settings-block-help review-order-blocking" role="status">
        <CircleAlert size={13} className="routing-icon" aria-hidden="true" /> {t.cantSave(blocking.map((i) => name(i.id)).join(t.join))}</p>}
      {draft.items.length === 0 && <p className="settings-block-help review-order-blocking">{t.needsItem}</p>}
      <div className="routing-list-foot">
        <button type="button" className="secondary-button" aria-expanded={picking} disabled={draft.items.length >= limit} onClick={() => setPicking(!picking)}>
          <Plus size={14} /> {t.add}
        </button>
        {draft.items.length >= limit && <small className="settings-row-meta">{t.max(limit)}</small>}
      </div>
      {picking && draft.items.length < limit && (
        <div className="settings-group review-order-picker">
          <p className="settings-row-help">{rest.length ? t.addTitle : t.addNone}</p>
          {rest.length > 0 && <ul aria-label={t.addTitle}>
            {rest.map((c) => {
              const cred = credentialWords(c, rt, null, accounts);
              return (
                <li key={c.id} className={c.review.state === "blocked" ? "is-blocked" : undefined}>
                  <span className="review-order-pick-main">
                    <b>{titleOf(c)}</b> <span className="settings-tag">{c.credential.kind === "apiKey" ? rt.tagApi : rt.tagSub}</span>
                    <small>{cred.text}</small>
                    <Eligibility c={c} language={language} t={t} />
                  </span>
                  <button type="button" className="secondary-button" aria-label={t.addName(nameOf(c))} disabled={c.review.state === "blocked"}
                    onClick={() => { edit((d) => ({ ...d, items: [...d.items, { id: c.id, enabled: true }] })); setPicking(false); }}>{t.addIt}</button>
                </li>
              );
            })}
          </ul>}
        </div>
      )}
      <div className="settings-group">
        <div className="settings-row review-order-takeover">
          <div className="settings-row-main">
            <span className="settings-row-title">{t.takeover}</span>
            <p className="settings-row-help">{t.takeoverHelp}</p>
          </div>
          <input type="checkbox" role="switch" className="settings-toggle" aria-label={t.takeover} checked={draft.autoFallback}
            onChange={(e) => edit((d) => ({ ...d, autoFallback: e.target.checked }))} />
        </div>
        {/* Under the row, so the switch stays beside its words on a phone too. */}
        <details className="review-order-when">
          <summary>{t.takeoverWhen}</summary>
          <ol>{t.takeoverList.map((line) => <li key={line}>{line}</li>)}</ol>
        </details>
      </div>
      <Trial view={view} draft={draft} changed={changed} active={active} projectId={projectId} name={name} colour={colour} t={t} language={language} />
    </fieldset>
  );
}

/** Whether a candidate can review, as Core says it, in a line. */
function Eligibility({ c, language, t }: { c: ReviewCandidate | undefined; language: Language; t: Text }) {
  if (!c) return <span className="review-elig is-blocked"><CircleAlert size={13} aria-hidden="true" />{t.deleted}</span>;
  const Icon = c.review.state === "usable" ? CircleCheck : c.review.state === "blocked" ? Ban : CircleMinus;
  return <span className={`review-elig is-${c.review.state}`} data-code={c.review.code}><Icon size={13} aria-hidden="true" />{words(c.review, language)}</span>;
}

function OrderList({ draft, byId, t, language, accounts, machines, name, colour, refusedAt, onMove, onEdit }: {
  draft: OrderDraft; byId: Map<string, ReviewCandidate>; t: Text; language: Language; accounts: AccountsView | null; machines: readonly NamedMachine[] | null;
  name: (id: string) => string; colour: (id: string) => string; refusedAt?: number;
  onMove: (from: number, to: number, focus?: boolean) => void; onEdit: (change: (d: OrderDraft) => OrderDraft) => void;
}) {
  const rt = routingText(language);
  const list = useRef<HTMLOListElement>(null);
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number; y0: number; line: number } | null>(null);
  const cards = () => [...(list.current?.querySelectorAll<HTMLLIElement>(":scope > .review-order-item") ?? [])];
  // As Executor routing's cards move: the place among the others whose middles are above the dragged card's.
  const start = (event: ReactPointerEvent<HTMLButtonElement>, index: number) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ from: index, to: index, dy: 0, y0: event.clientY, line: -1 });
  };
  const follow = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!drag || !list.current) return;
    const dy = event.clientY - drag.y0;
    const items = cards();
    const dragged = items[drag.from];
    if (!dragged) return;
    const top = list.current.getBoundingClientRect().top;
    const middle = dragged.getBoundingClientRect().top - drag.dy + dragged.offsetHeight / 2 + dy;
    const others = items.filter((_, i) => i !== drag.from);
    let to = 0;
    for (const other of others) if (other.getBoundingClientRect().top + other.offsetHeight / 2 < middle) to++;
    const edge = to < others.length ? others[to].getBoundingClientRect().top - 4 : others.at(-1) ? others.at(-1)!.getBoundingClientRect().bottom + 4 : 0;
    setDrag({ ...drag, dy, to, line: edge - top });
  };
  const end = () => {
    if (drag && drag.to !== drag.from) onMove(drag.from, drag.to);
    setDrag(null);
  };
  const keyMove = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    onMove(index, index + (event.key === "ArrowUp" ? -1 : 1), true);
  };
  const setItem = (id: string, enabled: boolean) => onEdit((d) => ({ ...d, items: d.items.map((i) => (i.id === id ? { ...i, enabled } : i)) }));
  return (
    <ol ref={list} className="routing-list review-order-list" aria-label={t.orderTitle}>
      {draft.items.map((item, i) => {
        const c = byId.get(item.id);
        const n = name(item.id);
        const blocked = !c || c.review.state === "blocked";
        const dragging = drag?.from === i;
        const cred = c ? credentialWords(c, rt, null, accounts) : null;
        return (
          <li key={item.id} data-cand={item.id}
            className={`routing-cand review-order-item${item.enabled && !blocked ? "" : " is-disabled"}${blocked ? " is-blocked" : ""}${dragging ? " is-dragging" : ""}${refusedAt === i ? " is-refused" : ""}`}
            style={{ ["--cc" as string]: colour(item.id), ...(dragging ? { transform: `translateY(${drag.dy}px)` } : {}) }}>
            <div className="routing-cand-head">
              <button type="button" className="routing-grip" aria-label={rt.grip(n)} aria-roledescription="sortable"
                onPointerDown={(e) => start(e, i)} onPointerMove={follow} onPointerUp={end} onPointerCancel={() => setDrag(null)} onKeyDown={(e) => keyMove(e, i)}>
                <GripVertical size={16} aria-hidden="true" />
              </button>
              <span className={`routing-num${colour(item.id) === "var(--route-c4)" ? " is-light" : ""}`} aria-hidden="true">{i + 1}</span>
              <div className="routing-cand-main">
                <div className="routing-cand-title">
                  <span>{c ? titleOf(c) : n}</span>
                  {c && (c.credential.kind === "apiKey" ? <span className="settings-tag">{rt.tagApi}</span> : <span className="settings-tag">{rt.tagSub}</span>)}
                  {c && !c.enabled && <span className="settings-tag">{t.execOff}</span>}
                </div>
                {cred && <div className="routing-cand-sub">{cred.text}</div>}
              </div>
              <div className="routing-cand-end">
                <span className="routing-move">
                  <button type="button" className="icon-button" aria-label={rt.moveUp(n)} disabled={i === 0} onClick={() => onMove(i, i - 1)}><ChevronUp size={16} /></button>
                  <button type="button" className="icon-button" aria-label={rt.moveDown(n)} disabled={i === draft.items.length - 1} onClick={() => onMove(i, i + 1)}><ChevronDown size={16} /></button>
                </span>
                <input type="checkbox" role="switch" className="settings-toggle" aria-label={t.useForReview(n)} checked={item.enabled && !blocked} disabled={blocked}
                  onChange={(e) => setItem(item.id, e.target.checked)} />
                <button type="button" className="icon-button" aria-label={t.remove(n)}
                  onClick={() => onEdit((d) => ({ ...d, items: d.items.filter((x) => x.id !== item.id) }))}><X size={15} /></button>
              </div>
            </div>
            <div className="routing-cand-body">
              {c && <ConditionChips c={c} t={rt} machines={machines} />}
              <Eligibility c={c} language={language} t={t} />
            </div>
          </li>
        );
      })}
      {drag && drag.to !== drag.from && <li className="routing-drop-line" aria-hidden="true" style={{ top: drag.line }} />}
    </ol>
  );
}

/** Core's trial of the order being edited (a draft once it has changes), now: asked again a moment after each change
 * and every minute while shown. A draft Core can't judge (400) is a note, not an error. */
function useReviewTrial(projectId: string | undefined, order: OrderDraft | undefined, active: boolean) {
  const [trial, setTrial] = useState<ReviewTrial | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState("");
  const [refused, setRefused] = useState("");
  const [tick, setTick] = useState(0);
  const sent = useRef(0);
  useEffect(() => {
    if (!active) return;
    const every = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(every);
  }, [active]);
  const key = order ? JSON.stringify(draftOf(order)) : "";
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const asked = ++sent.current;
    const wait = window.setTimeout(() => {
      evaluateReview({ projectId, order }, controller.signal).then((next) => {
        if (controller.signal.aborted || asked !== sent.current) return;
        setUnavailable(next === null);
        setTrial(next);
        setError("");
        setRefused("");
      }).catch((e) => {
        if (controller.signal.aborted || asked !== sent.current) return;
        const refusal = e instanceof HttpError && e.status === 400;
        setRefused(refusal ? errorText(e) : "");
        setError(refusal ? "" : errorText(e));
      });
    }, 350);
    return () => { window.clearTimeout(wait); controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, key, tick, projectId]);
  return { trial: refused ? null : trial, unavailable, error, refused };
}

function Trial({ view, draft, changed, active, projectId, name, colour, t, language }: {
  view: ReviewOrderView; draft: OrderDraft; changed: boolean; active: boolean; projectId?: string;
  name: (id: string) => string; colour: (id: string) => string; t: Text; language: Language;
}) {
  const time = useTimeDisplay();
  const { trial, unavailable, error, refused } = useReviewTrial(projectId, changed ? { ...draft, enabled: true } : undefined, active && draft.items.length > 0);
  const record = trial?.record;
  const rowName = (row: { id: string; label?: string; harness?: string; model?: string }) =>
    view.candidates.some((c) => c.id === row.id) ? name(row.id) : row.label || (row.harness ? reviewerWords(row.harness, row.model ?? "") : row.id);
  const reasons = (list: Reason[]) => list.map((r) => words(r, language)).join(language === "zh-Hans" ? "；" : "; ");
  const earliest = record && !record.chosen && record.earliest && Number.isFinite(Date.parse(record.earliest.at)) ? record.earliest : null;
  return (
    <section className="review-trial" aria-labelledby={`review-trial-${projectId ?? "workspace"}`}>
      <h4 id={`review-trial-${projectId ?? "workspace"}`} className="settings-group-title">{t.trialTitle}</h4>
      <p className="settings-block-help">{t.trialHelp}</p>
      {unavailable && <p className="settings-block-help">{t.trialUnavailable}</p>}
      {refused && <p className="settings-block-help">{t.trialRefused} <span lang="en">{refused}</span></p>}
      {error && <p className="inline-error" role="alert">{t.trialFailed} {error}</p>}
      {draft.items.length === 0 && <p className="settings-block-help">{t.empty}</p>}
      {trial && draft.items.length > 0 && (
        <div className="settings-group review-trial-box">
          {trial.mode === "fixed" && trial.fixed ? <p className="review-trial-none" role="status">{t.trialFixed(reviewerWords(trial.fixed.harness, trial.fixed.model))}</p> : <>
            <ul className="review-trial-rows">
              {trial.record.candidates.map((row) => (
                <li key={row.id} data-cand={row.id} data-state={row.state} style={{ ["--cc" as string]: colour(row.id) }}>
                  <StatePill state={row.state} />
                  <span><b>{rowName(row)}</b>{row.reasons.length ? <span className="routing-why"> · {reasons(row.reasons)}</span> : null}</span>
                </li>
              ))}
            </ul>
            {!trial.record.chosen && (
              <p className="review-trial-none" role="status">{t.nobody}{earliest ? ` ${t.earliest(clock(time).format(Date.parse(earliest.at)), rowName({ id: earliest.candidate }))}` : ""}</p>
            )}
          </>}
          {changed && <p className="settings-row-meta review-trial-draft">{t.draft}</p>}
        </div>
      )}
    </section>
  );
}
