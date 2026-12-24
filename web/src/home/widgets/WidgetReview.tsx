/**
 * The review before a version of a background widget is enabled (YN-296,
 * design §7, lead comments 15581 §2, 15781 and 15790): the user sees which
 * widget and version it is, its digest, what it reads, where it sends it, how
 * often and as which key or accounts; tries it once; and enables that exact
 * offer.
 *
 * - The offer is Core's (`GET …/versions/{v}`): the hosts it reaches and each
 *   key's version, or a usage widget's whole group of accounts. Enable sends
 *   it back unchanged, and Core refuses it when anything in it no longer
 *   stands; the page then reads the version and its offer again, drops the
 *   trial, and the user checks and tries it once more.
 * - A trial (`POST …/trial`) goes to this page only and is kept nowhere. Enable
 *   waits for a trial of this version under this offer that showed something.
 * - A usage widget shows a whole group of accounts: the user confirms the group
 *   it lists, as Core grants it; there is no choosing one by one. The
 *   confirmation is of that scope exactly (`Scope`): once the version reads
 *   with other accounts, or none, it is cleared and asked for again.
 * - One trial or enable at a time, and neither while the version is read
 *   again: Enable sends only the offer drawn, settled, with it enabled.
 * - A key is typed into its own write only (`PUT /api/widget-keys/{slot}`),
 *   bound to the version's host. Setting one resumes and enables nothing: it
 *   only changes what the offer names, which the user then tries and enables.
 * - A version of a definition format this page doesn't read (design r2 §6.6,
 *   2-0w) is shown as its text only, with which side is behind: the page
 *   (refresh it) or Core (update it, or have the Agent write a version it reads),
 *   and the line under the title says what can be done with it here. Nothing of
 *   it is tried or enabled from here, by a button or a call made before the
 *   page drew it, and a trial of another version counts nothing for it.
 * - A version of spec 2 (design r2 §5.2–5.4, 2-1w) reads in steps on one host.
 *   The page shows each step as Core's offer names it (its host and fixed
 *   path, where each query parameter comes from, what it keeps, of what type
 *   and range, and for how long), its requests a day and for a trial or a
 *   refresh, and what changes from the version running, each marked + or −.
 *   Its trial names the offer drawn (`{hash, targets, account, flowDigest}`),
 *   and only a trial that read it all under that offer gives the ID that
 *   enables it (`trialId`): once, within 30 minutes, with that same offer.
 *   Enable waits for one, and once the trial is used, expired or unknown to
 *   Core, or the offer changed, the page reads it again and asks for another
 *   trial. Nothing is sent again by itself, and an answer that comes back for
 *   another version, or after the review moved on, enables nothing.
 * - A Core that names no capabilities reads spec 1 only, and a version that
 *   runs code (`transform`) is never tried or enabled here: this Core runs
 *   none, and this page reviews none.
 */
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { useAllowancesSeen } from "../../account-allowances";
import { Modal } from "../../components";
import { useStrings } from "../../i18n";
import { useTimeDisplay } from "../../time-preferences";
import { refreshDateTime } from "../refresh-state";
import { absolute } from "../format";
import {
  chained,
  chainOffer,
  enableOffer,
  isUsage,
  lineDiff,
  PAGE_SPECS,
  putKey,
  readKeys,
  readLimits,
  readRunLimits,
  readVersion,
  shortHash,
  SIDE_OF,
  specFormat,
  specHeaders,
  specHost,
  specSlots,
  specSupport,
  specText,
  TRIAL_FOR_MS,
  tryVersion,
  usageOffer,
  WidgetRefused,
  type BackgroundWidget,
  type ChainSend,
  type ChainStep,
  type KeySlot,
  type RunLimits,
  type SpecSupport,
  type TrialScope,
  type WidgetCapabilities,
  type WidgetLimits,
  type WidgetOffer,
  type WidgetTrial,
  type WidgetVersion,
} from "./widget-api";
import type { Part, WidgetText } from "./widget-text";
import { partsText, widgetText } from "./widget-text";
import { WidgetBody } from "./WidgetBody";

/** Refusals after which the version and its offer are read again: what the user saw no longer stands. */
const REREAD = new Set(["hash_mismatch", "offer_changed", "secret_missing", "secret_host_mismatch", "secret_changed", "account_changed",
  "quota_accounts", "quota_unread", "not_found"]);
/** Refusals of a spec 2 enable whose trial no longer enables it (authorize.rs `enable`): the user tries it again. */
const TRY_AGAIN = new Set(["trial_missing", "trial_expired", "trial_used"]);
/** A trial's ID is taken as expired this long before Core's 30 minutes, which began as Core recorded it. */
const TRIAL_MARGIN_MS = 30_000;
/** How many times a usage version Core couldn't offer yet (`quota_unread`) is read again by itself, each after the
 * status bar's own read found the accounts read at a time not seen before: a few, never a poll of its own. */
const UNREAD_CHECKS = 3;
/** The longest raw answer shown, in characters: the rest is still Core's, never kept here. */
const ANSWER_SHOWN = 4000;

type Read =
  | { status: "reading" }
  | { status: "failed"; code: string | null; message: string }
  | { status: "ready"; key: string; version: WidgetVersion; running: WidgetVersion | null; limits: WidgetLimits | null; keys: KeySlot[];
      runLimits: RunLimits | null };
/**
 * What enabling grants, exactly, as Core's offer names it: the widget, its version and digest, the targets, and the
 * keys it sends or the accounts it shows (by Core's names for them, never their labels or how many), and the digest of
 * its reads where Core names one (`flowDigest`). The user's confirmation of a usage widget's group is of one of these
 * and stands for that one only. Null without an offer, or when the accounts it grants (`account`) and those it lists
 * (`accounts`) are not the same ones.
 */
type Scope = string;
function scopeOf(widgetId: string, version: number, offer: WidgetOffer | undefined): Scope | null {
  if (!offer || offer.version !== version) return null;
  const accounts = offerAccounts(offer);
  return accounts === null ? null
    : JSON.stringify([widgetId, version, offer.hash, offer.targets, offer.account, accounts, offer.flowDigest ?? null]);
}
/** The accounts an offer grants, sorted: a usage offer's list must name the same ones. */
function offerAccounts(offer: WidgetOffer): string | null {
  const granted = offer.account.split(",").filter(Boolean).sort().join(",");
  if (!offer.accounts) return granted;
  return offer.accounts.map((item) => item.account).sort().join(",") === granted ? granted : null;
}
/**
 * A trial and what it was a trial of. An HTTPS read's is the offer it was asked under (`scope`), and the version is
 * read again after it: a key set again meanwhile makes that offer another. A usage widget's is the accounts its
 * answer showed, by Core's names (`accounts`). Enabling another scope needs another trial. A spec 2 version's is the
 * offer its body named, and the ID Core gave for it (`trialId`), with when it came back (`at`).
 */
type Tried = { result: WidgetTrial; widgetId: string; version: number; hash: string; scope: Scope | null; accounts: string | null;
  trialId: string | null; at: number };
/** Whether a trial was made under this offer exactly. */
function under(tried: Tried | null, widgetId: string, version: number, offer: WidgetOffer | undefined): tried is Tried {
  if (!tried || !offer || tried.widgetId !== widgetId || tried.version !== version || offer.version !== version || tried.hash !== offer.hash) return false;
  if (tried.scope !== null) return tried.scope === scopeOf(widgetId, version, offer);
  return !!tried.accounts && tried.accounts === offerAccounts(offer);
}
/** The accounts a usage widget's trial showed, by Core's names, sorted. */
function trialAccounts(result: WidgetTrial): string {
  const listed = (result.answer as { accounts?: { account?: unknown }[] } | undefined)?.accounts;
  return Array.isArray(listed) ? listed.map((item) => String(item?.account ?? "")).filter(Boolean).sort().join(",") : "";
}

export function WidgetReview({
  widget,
  version,
  capabilities = null,
  authorName,
  onClose,
  onChanged,
  onEnabled,
}: {
  widget: BackgroundWidget;
  version: number;
  /** What Core says it reads (design r2 §5.5); null for a Core that says nothing, which reads spec 1 only. */
  capabilities?: WidgetCapabilities | null;
  authorName: (author: string) => string;
  onClose: () => void;
  onChanged: () => void;
  onEnabled: () => void;
}) {
  const t = useStrings(widgetText);
  const time = useTimeDisplay();
  const resets = useCallback((at: string) => t.resetsAt(refreshDateTime(time)(at)), [t, time]);
  const [read, setRead] = useState<Read>({ status: "reading" });
  const [reads, setReads] = useState(0);
  const [tried, setTried] = useState<Tried | null>(null);
  const [trying, setTrying] = useState(false);
  const [trialError, setTrialError] = useState("");
  // A trial set aside because what it was a trial of no longer stands.
  const [trialStale, setTrialStale] = useState(false);
  const [waitUntil, setWaitUntil] = useState(0);
  const [, setTick] = useState(0);
  // The scope the user confirmed a usage widget's group for; another scope is not confirmed.
  const [confirmed, setConfirmed] = useState<Scope | null>(null);
  const [recheck, setRecheck] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Core said of a trial or an enable of this version which side is behind (`needs_newer_page`, `spec_version`).
  const [refusedSide, setRefusedSide] = useState<{ of: string; side: Exclude<SpecSupport, "ok"> } | null>(null);
  const formatId = useId();
  const enableButton = useRef<HTMLButtonElement>(null);
  // What had focus as it opened (Review on the card): closed, focus goes back there. A dialog with no trigger of its
  // own would otherwise leave it on the page itself.
  const returnTo = useRef<HTMLElement | null>(null);
  // One trial or enable at a time, also for clicks made before the page has drawn the first one under way.
  const busy = useRef<"trial" | "enable" | null>(null);
  const reread = useCallback(() => setReads((n) => n + 1), []);

  // The version running now, to compare with; read again only when that changes, not on each read of the list.
  const running = widget.enabled && widget.enabled.version !== version ? widget.enabled.version : null;
  // The read the page wants now: until the read made for it is in, Enable and Try once wait.
  const readKey = JSON.stringify([widget.id, version, running, reads]);
  // The version under review. What was said of another one is not said of it.
  const versionKey = JSON.stringify([widget.id, version]);
  // The version under review as an answer comes back: one asked of another says nothing more of this one.
  const current = useRef(versionKey);
  current.current = versionKey;
  const [said, setSaid] = useState(versionKey);
  if (said !== versionKey) {
    setSaid(versionKey);
    setTrialError("");
    setTrialStale(false);
    setNotice("");
    setError("");
  }
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([
      readVersion(widget.id, version, signal),
      running ? readVersion(widget.id, running, signal).catch(() => null) : Promise.resolve(null),
      readLimits(signal).catch(() => null),
      readKeys(signal).catch(() => []),
    ]).then(
      async ([shown, before, limits, keys]) => {
        // A chain's run limits (design r2 §6.4), read only for one: how long its trial may take, and its steps' most.
        const runLimits = chained(shown.spec) ? await readRunLimits(signal).catch(() => null) : null;
        if (!signal.aborted) setRead({ status: "ready", key: readKey, version: shown, running: before, limits, keys, runLimits });
      },
      (failure) => {
        if (!signal.aborted)
          setRead({ status: "failed", code: failure instanceof WidgetRefused ? failure.code : null, message: String(failure?.message ?? failure) });
      },
    );
    return () => controller.abort();
  }, [widget.id, running, version, readKey]);

  // A wait Core asked for counts down on the button.
  useEffect(() => {
    if (waitUntil <= Date.now()) return;
    const timer = setInterval(() => {
      setTick((n) => n + 1);
      if (Date.now() >= waitUntil) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [waitUntil]);

  const ready = read.status === "ready" ? read : null;
  const settled = !!ready && ready.key === readKey;
  const shown = ready?.version;
  const spec = shown?.spec;
  // Whether this page reads the version shown (design r2 §6.6): as its read says, or Core said of it since.
  const refused = refusedSide?.of === versionKey ? refusedSide.side : null;
  const readsAs = shown ? specSupport(shown, capabilities) : "ok";
  const support: SpecSupport = readsAs !== "ok" ? readsAs : refused ?? "ok";
  const readable = support === "ok";
  const offer = readable ? shown?.offer : undefined;
  const usage = readable && isUsage(spec);
  // Spec 2: tried and enabled with the offer drawn, by its digest, and enabled with a trial's ID (design r2 §5.2–5.3).
  const chain = readable && chained(spec);
  const flow = chain && offer && !usage ? chainOffer(offer) : null;
  const flowDigest = chain && offer ? (usage ? usageOffer(offer) : flow)?.flowDigest ?? null : null;
  const trialScope: TrialScope | undefined = chain && offer && flowDigest
    ? { hash: offer.hash, targets: offer.targets, account: offer.account, flowDigest } : undefined;
  const host = readable ? specHost(spec) : null;
  const title = (typeof spec?.title === "string" && spec.title) || widget.title || widget.id;
  const wait = Math.max(0, Math.ceil((waitUntil - Date.now()) / 1000));
  const belowMin = readable && !!ready?.limits && !!spec && spec.intervalMinutes < ready.limits.minIntervalMinutes;
  const scope = scopeOf(widget.id, version, offer);
  const groupOk = !usage || (!!scope && confirmed === scope);
  // A trial of this version that still fits what is offered now. One that read nothing enables nothing and stands as
  // what happened, as does one without an offer (a usage widget's first trial may be what makes one possible).
  const fits = !!tried && tried.widgetId === widget.id && tried.version === version
    && (!offer || !tried.result.ok || under(tried, widget.id, version, offer));
  const shows = !!tried?.result.ok && !!tried.result.snapshot && !tried.result.error;
  // A spec 2 trial's ID enables it once, within 30 minutes of the trial (guard.rs `TRIAL_FOR`); after that, it is tried again.
  const expired = chain && !!tried?.trialId && Date.now() >= tried.at + TRIAL_FOR_MS - TRIAL_MARGIN_MS;
  const trialOk = shows && under(tried, widget.id, version, offer)
    && (!chain || (!!tried?.trialId && !tried.result.stale && !expired));
  const accounts = offer?.accounts ?? [];
  const canEnable = readable && !!offer && settled && !trying && !enabling && trialOk && groupOk && !belowMin && (!chain || !!trialScope);
  const canTry = readable && settled && !trying && !enabling && wait === 0 && (chain ? !!trialScope : !!offer || usage);
  const tooManySteps = !!flow && !!ready?.runLimits && flow.steps.length > ready.runLimits.maxSteps;

  // A spec 2 usage version Core can't offer before its quota reader has read the accounts (`quota_unread`): its trial
  // names the offer, so none can be made yet. It is read again here, in place: when the user asks, or when the status
  // bar's own read of the allowances (StatusBar `useAllowances`) finds the accounts read at a time not seen before, a
  // few times at most. Nothing here reads the allowances, opens the list of accounts or reads a key: the read again is
  // the review's own, of this version only, and goes with it when the review closes or moves to another version.
  const unread = chain && usage && !offer && shown?.offerError?.error === "quota_unread";
  const allowances = useAllowancesSeen();
  const readerAt = allowances.view?.claude?.observedAt ?? null;
  const unreadChecks = useRef<{ of: string; at: string[] }>({ of: versionKey, at: [] });
  if (unreadChecks.current.of !== versionKey) unreadChecks.current = { of: versionKey, at: [] };
  const [checksAsked, setChecksAsked] = useState<{ of: string; n: number }>({ of: versionKey, n: 0 });
  const askedChecks = checksAsked.of === versionKey ? checksAsked.n : 0;
  const checkedAgain = askedChecks + unreadChecks.current.at.length;
  useEffect(() => {
    const seen = unreadChecks.current;
    if (!unread || !settled || !readerAt || seen.of !== versionKey || seen.at.includes(readerAt) || seen.at.length >= UNREAD_CHECKS) return;
    seen.at.push(readerAt);
    reread();
  }, [unread, settled, readerAt, versionKey, reread]);
  function checkAgain() {
    // One read at a time: pressed again while it is out, nothing more is asked.
    if (!unread || !settled) return;
    setChecksAsked({ of: versionKey, n: askedChecks + 1 });
    reread();
  }

  // Once the version is read as it is now, a confirmation or a trial of another scope counts no more: it is
  // cleared, not kept for when that scope comes back, and the page says what to do again.
  useEffect(() => {
    if (confirmed === null || confirmed === scope || !settled) return;
    setConfirmed(null);
    setRecheck(true);
  }, [confirmed, scope, settled]);
  useEffect(() => {
    if (!tried || fits || !settled) return;
    setTried(null);
    // A trial of this version under another offer: what it reads changed after it. One of another version (the
    // review moved on while it was under way) says nothing of this one.
    setTrialStale(tried.widgetId === widget.id && tried.version === version);
  }, [tried, fits, settled, widget.id, version]);

  // Drawn again as a trial's ID expires, so Enable is drawn disabled then, and says why.
  const expiresAt = chain && tried?.trialId ? tried.at + TRIAL_FOR_MS - TRIAL_MARGIN_MS : 0;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, expiresAt - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const focusEnable = useRef(false);
  useEffect(() => {
    if (!focusEnable.current || trying || !settled) return;
    // Once: to Enable when the trial made it possible, else nowhere (a usage widget's group is confirmed first).
    focusEnable.current = false;
    if (canEnable) enableButton.current?.focus();
  }, [tried, trying, settled, canEnable]);

  async function tryOnce() {
    // As the button is drawn: a version this page doesn't read is never tried, whatever reached here.
    // A spec 2 version's trial names the offer drawn, as Core gave it; a spec 1 version's is `{}`, as it always was.
    const named = chain ? trialScope : undefined;
    if (busy.current || !canTry || (chain && !named)) return;
    busy.current = "trial";
    setTrying(true);
    setTrialError("");
    setTrialStale(false);
    setNotice("");
    const asked = { widgetId: widget.id, version, hash: shown?.hash ?? "", scope: usage && !chain ? null : scopeOf(widget.id, version, offer) };
    const askedKey = JSON.stringify([asked.widgetId, asked.version]);
    try {
      const result = await tryVersion(widget.id, version, named);
      // The ID of a trial that read it all under the offer named, as Core gives it; none for another trial.
      const trialId = chain && result.ok && !result.error && !result.stale && typeof result.trialId === "string" && result.trialId
        ? result.trialId : null;
      setTried({ ...asked, result, accounts: usage && !chain ? trialAccounts(result) : null, trialId, at: Date.now() });
      // An answer for a version no longer under review says nothing of this one: no wait, and no focus.
      const here = current.current === askedKey;
      if (here && result.reading) setWaitUntil(Date.now() + 10_000);
      // A source that asked to wait: Core refuses another read before then, so the button waits too.
      if (here && result.retryAt && Date.parse(result.retryAt) > Date.now()) setWaitUntil(Date.parse(result.retryAt));
      // Read the version again: a usage widget's first trial may be what made its offer possible, and what an HTTPS
      // trial was made with stands only if the offer is the same after it (a stale one: it changed as it read).
      if (usage || result.ok || result.stale) reread();
      // A good trial: Enable is next, once it is drawn enabled (an effect above; a disabled button takes no focus).
      focusEnable.current = here && !!(result.ok && result.snapshot && !result.error && (!chain || trialId));
    } catch (failure) {
      // A wait refused this trial, not the one before it: that one stands for the same offer. So does a trial another
      // page has under way (`trial_running`), whose answer goes there, never here.
      const waiting = failure instanceof WidgetRefused && ["cooldown", "rate_limited", "trial_running"].includes(failure.code);
      if (!waiting) setTried(null);
      if (failure instanceof WidgetRefused && SIDE_OF[failure.code]) {
        // A side is behind for this version: said instead of a failed trial, and nothing more is tried or enabled.
        setRefusedSide({ of: JSON.stringify([asked.widgetId, asked.version]), side: SIDE_OF[failure.code] });
      } else if (failure instanceof WidgetRefused) {
        const seconds = failure.message.match(/in (\d+) s/);
        if (failure.code === "cooldown" && seconds) setWaitUntil(Date.now() + Number(seconds[1]) * 1000);
        const until = failure.message.match(/before (\S+)$/);
        const untilAt = until ? Date.parse(until[1].replace(/;$/, "")) : NaN;
        if (failure.code === "rate_limited" && untilAt > Date.now()) setWaitUntil(untilAt);
        setTrialError(
          failure.code === "rate_limited" && until ? t.trialWait(absolute(until[1].replace(/;$/, ""), time))
            : failure.code === "cooldown" && seconds ? `${t.reason("cooldown")}. ${t.tryAgainIn(Number(seconds[1]))}`
              : failure.code === "trial_running" ? t.trialRunning
                : t.trialFailed(t.reason(failure.code)),
        );
        if (REREAD.has(failure.code)) reread();
      } else setTrialError(t.trialFailed(String((failure as Error)?.message ?? failure)));
    } finally {
      busy.current = null;
      setTrying(false);
    }
  }

  async function enable() {
    // The offer drawn with Enable enabled: the one the trial and the confirmation are of.
    if (busy.current || !offer || !canEnable) return;
    // A spec 2 version is enabled with the digest drawn and the ID of the trial of exactly that offer.
    const trial = chain ? (tried?.trialId && trialScope ? { flowDigest: trialScope.flowDigest, trialId: tried.trialId } : null) : undefined;
    if (trial === null) return;
    // Past its 30 minutes as it is pressed (a page in the background may draw late): drawn again, and nothing sent.
    if (chain && tried && Date.now() >= tried.at + TRIAL_FOR_MS - TRIAL_MARGIN_MS) {
      setTick((n) => n + 1);
      return;
    }
    busy.current = "enable";
    setEnabling(true);
    setError("");
    setNotice("");
    try {
      await enableOffer(widget.id, offer, trial);
      onChanged();
      onEnabled();
      onClose();
    } catch (failure) {
      if (failure instanceof WidgetRefused && SIDE_OF[failure.code]) {
        setTried(null);
        setRefusedSide({ of: versionKey, side: SIDE_OF[failure.code] });
      } else if (failure instanceof WidgetRefused && TRY_AGAIN.has(failure.code)) {
        // Its trial no longer enables it (used, expired, or one Core doesn't know): read it again, and try it again.
        setTried(null);
        setNotice(t.trialAgain(t.reason(failure.code)));
        reread();
        onChanged();
      } else if (failure instanceof WidgetRefused && REREAD.has(failure.code)) {
        // What the user saw no longer stands: read it again, and try and confirm it again under what it is now.
        setTried(null);
        setConfirmed(null);
        setNotice(t.reread);
        reread();
        onChanged();
      } else setError(`${t.errorPrefix}${failure instanceof WidgetRefused ? t.reason(failure.code) : String((failure as Error)?.message ?? failure)}`);
    } finally {
      busy.current = null;
      setEnabling(false);
    }
  }

  const author = shown ? authorName(shown.author) : "";
  const runningSpec = ready?.running?.spec;
  const diff = runningSpec !== undefined && spec !== undefined ? lineDiff(specText(runningSpec), specText(spec)) : null;
  // Reads a day before and after, when both versions are ones this page reads.
  const runningMinutes = ready?.running && specSupport(ready.running, capabilities) === "ok" ? runningSpec?.intervalMinutes : undefined;
  // What changes from the running version, item by item, for a chain (design r2 §5.4 4).
  const flowChanges = flow && ready?.running?.offer ? chainChanges(t, ready.running.offer, flow) : null;
  const perDay = (minutes: number) => Math.ceil(1440 / minutes);
  const slots = specSlots(spec);
  const keyOf = (slot: string) => offer?.slots.find((s) => s.slot === slot) ?? ready?.keys.find((s) => s.slot === slot) ?? null;
  const trialBody = tried?.result.snapshot;

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={shown ? t.reviewTitle(shown.version, title) : t.reviewVersion(version)}
      description={support === "core" ? t.reviewIntroCore : support === "page" ? t.reviewIntroPage : support === "code" ? t.reviewIntroCode
        : t.reviewIntro}
      wide
      confirm
      className="home-bg-review"
      closeLabel={t.close}
      onOpenAutoFocus={() => {
        returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (returnTo.current?.isConnected) returnTo.current.focus();
      }}
    >
      {read.status === "reading" && (
        <p className="home-note" role="status">
          <LoaderCircle size={13} className="spin" /> {t.loadingVersion}
        </p>
      )}
      {read.status === "failed" && <p className="inline-error" role="alert">{read.code ? t.reason(read.code) : read.message}</p>}
      {shown && (
        <>
          <p className="home-bg-review-sub">{t.reviewSub(author, shown.version, shortHash(shown.hash), absolute(shown.createdAt, time))}</p>
          {!readable && (
            <div className="home-bg-format" id={formatId} role="status" data-side={support}>
              <p>
                {support === "core" ? t.formatCore(specFormat(spec)) : support === "code" ? t.formatCode
                  : readsAs === "ok" ? t.formatPageRefused
                    // A format this page reads, of an offer that names more than it shows (another kind of step, code).
                    : PAGE_SPECS.includes(specFormat(spec) ?? -1) ? t.formatPageOffer : t.formatPage(specFormat(spec))}
              </p>
              <p className="home-note">{t.formatAsKept}</p>
            </div>
          )}
          {readable && spec && (
            <>
            <dl className="home-bg-facts">
              <dt>{t.reads}</dt>
              <dd>
                {usage ? (
                  t.readsUsage((spec.source?.show ?? []).join(", "))
                ) : flow ? (
                  <ChainSteps t={t} steps={flow.steps} />
                ) : (
                  <code className="home-bg-url">{t.readsHttp(spec.source?.url ?? "")}</code>
                )}
              </dd>
              {!usage && (
                <>
                  <dt>{t.sendsTo}</dt>
                  <dd>{(offer?.targets ?? (host ? [host] : [])).join(", ")}</dd>
                  {specHeaders(spec).length > 0 && (
                    <>
                      <dt>{t.headers}</dt>
                      <dd>{specHeaders(spec).join(", ")}</dd>
                    </>
                  )}
                </>
              )}
              <dt>{flow ? t.requests : t.howOften}</dt>
              <dd>
                {usage ? t.usageReads(spec.intervalMinutes)
                  : flow ? t.requestsDay(flow.requests.scheduledExpected, flow.requests.scheduledMax, spec.intervalMinutes)
                    : t.howOftenValue(spec.intervalMinutes, offer?.requestsPerDay ?? perDay(spec.intervalMinutes))}
                {flow && <span className="home-bg-requests-each">{t.requestsEach(flow.requests.perTrial, flow.requests.perRefresh)}</span>}
                {belowMin && ready?.limits && <span className="home-bg-warn"> {t.belowMin(ready.limits.minIntervalMinutes)}</span>}
                {tooManySteps && ready?.runLimits && <span className="home-bg-warn"> {t.reason("steps")} ({ready.runLimits.maxSteps}).</span>}
              </dd>
              {!usage && (
                <>
                  <dt>{t.keys}</dt>
                  <dd>
                    {slots.length === 0 ? (
                      t.noKeys
                    ) : (
                      <ul className="home-bg-keys">
                        {slots.map((slot) => {
                          const key = keyOf(slot);
                          const elsewhere = key && host && key.host !== host;
                          return (
                            <li key={slot} data-slot={slot}>
                              <span>
                                {key && !elsewhere
                                  ? t.keyLine(slot, key.host, absolute(key.setAt, time), key.keyVersion.slice(0, 8))
                                  : elsewhere
                                    ? t.keyElsewhere(slot, key.host)
                                    : t.keyMissing(slot, host ?? "")}
                              </span>
                              {host && (
                                <KeyField
                                  slot={slot}
                                  host={host}
                                  set={!!key && !elsewhere}
                                  onSaved={() => {
                                    setTried(null);
                                    reread();
                                    onChanged();
                                  }}
                                />
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </dd>
                </>
              )}
              {usage && accounts.length > 0 && (
                <>
                  <dt>{t.accounts}</dt>
                  <dd>
                    <p className="home-bg-accounts-note">{t.accountsAll(accounts.length)}</p>
                    <ul className="home-bg-accounts">
                      {accounts.map((account) => (
                        <li key={account.account}>
                          <span className="home-bg-scope">{account.scope}</span> {account.label}
                        </li>
                      ))}
                    </ul>
                    <label className="home-bg-group">
                      <input
                        type="checkbox"
                        checked={groupOk}
                        disabled={!scope || enabling}
                        onChange={(event) => {
                          // For this scope only: what is listed now, as Core names it.
                          setConfirmed(event.target.checked ? scope : null);
                          if (event.target.checked) setRecheck(false);
                        }}
                      />
                      {t.accountsConfirm(accounts.length)}
                    </label>
                    {recheck && !groupOk && <p className="home-bg-warn" role="status">{t.accountsRecheck}</p>}
                  </dd>
                </>
              )}
              {spec.attribution && (
                <>
                  <dt>{t.attributionFact}</dt>
                  <dd>
                    {spec.attribution.url ? (
                      <a href={spec.attribution.url} target="_blank" rel="noreferrer">
                        {spec.attribution.text}
                      </a>
                    ) : (
                      spec.attribution.text
                    )}
                  </dd>
                </>
              )}
            </dl>
            {unread ? (
              <div className="home-bg-unread">
                <p className="home-bg-warn" role="status">
                  {t.quotaUnread(!settled ? t.quotaUnreadChecking : allowances.view?.reading ? t.quotaUnreadReading : checkedAgain > 0 ? t.quotaUnreadStill : null)}
                </p>
                <button type="button" className="secondary-button" disabled={!settled} onClick={checkAgain}>
                  {!settled && <LoaderCircle size={13} className="spin" />} {t.checkAgain}
                </button>
              </div>
            ) : (
              shown.offerError && <p className="home-bg-warn" role="status">{t.offerRefused(t.reason(shown.offerError.error))}</p>
            )}
            </>
          )}
          {diff && ready?.running && (
            <section className="home-bg-diff" aria-label={t.changes(ready.running.version)}>
              <h4>{t.changes(ready.running.version)}</h4>
              {readable && spec && !usage && !flow && typeof runningMinutes === "number" && runningMinutes > 0 && runningMinutes !== spec.intervalMinutes && (
                <p className="home-bg-warn">{t.perDayChange(perDay(runningMinutes), perDay(spec.intervalMinutes))}</p>
              )}
              {flowChanges && (
                flowChanges.length > 0 ? (
                  <ul className="home-bg-chain-diff" aria-label={t.chainChanges}>
                    {flowChanges.map((item) => (
                      <li key={`${item.kind}:${item.text}`} className={`is-${item.kind}`}>
                        <span className="home-bg-chain-mark">{item.kind === "add" ? "+ " : item.kind === "del" ? "− " : "± "}</span>
                        {item.text}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="home-note">{t.chainSame}</p>
                )
              )}
              {diff.some((line) => line.kind !== "same") ? (
                <pre>
                  {diff.map((line, index) => (
                    <span key={index} className={`is-${line.kind}`}>
                      {line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}
                      {line.text}
                      {"\n"}
                    </span>
                  ))}
                </pre>
              ) : (
                <p className="home-note">{t.noChanges}</p>
              )}
            </section>
          )}
          <details className="home-bg-definition" open={!readable || undefined}>
            <summary>{t.definition}</summary>
            <pre>{specText(spec)}</pre>
          </details>
          {readable && (
            <section className="home-bg-trial" aria-live="polite">
              {trying ? (
                <p className="home-note">
                  <LoaderCircle size={13} className="spin" />{" "}
                  {usage ? t.tryingUsage : t.trying(host ?? "", flow ? ready?.runLimits?.runTimeoutSeconds ?? 45 : ready?.limits?.requestTimeoutSeconds ?? 15)}
                </p>
              ) : tried && fits ? (
                tried.result.ok && trialBody && !tried.result.error ? (
                  <>
                    {chain && tried.result.stale ? <p className="home-bg-warn">{t.trialStaleRead}</p>
                      : chain && !tried.trialId ? <p className="home-bg-warn">{t.trialNoId}</p>
                        : expired ? <p className="home-bg-warn">{t.trialExpired}</p> : null}
                    <TrialSteps t={t} steps={tried.result.steps} />
                    <div className="home-bg-trial-view">
                      <WidgetBody body={trialBody} widgetId={`${widget.id}-trial`} title={title} resets={resets} density="high" />
                    </div>
                    <p className="home-note">
                      {tried.result.observedAt && (usage ? t.trialUsageAt(absolute(tried.result.observedAt, time)) : t.trialAt(host ?? "", absolute(tried.result.observedAt, time)))}{" "}
                      {t.trialNote}
                    </p>
                    {tried.result.answer !== undefined && !usage && (
                      <details className="home-bg-answer">
                        <summary>{t.trialAnswer}</summary>
                        <pre>{JSON.stringify(tried.result.answer, null, 2).slice(0, ANSWER_SHOWN)}</pre>
                      </details>
                    )}
                  </>
                ) : tried.result.ok && tried.result.error ? (
                  <>
                    <TrialSteps t={t} steps={tried.result.steps} />
                    <p className="home-bg-warn">{t.trialMapping(t.reason(tried.result.error))}</p>
                  </>
                ) : tried.result.reading ? (
                  <p className="home-bg-warn">{t.trialReading}</p>
                ) : tried.result.stale ? (
                  <>
                    <TrialSteps t={t} steps={tried.result.steps} />
                    <p className="home-bg-warn">{t.trialStaleRead}</p>
                  </>
                ) : (
                  <>
                    <TrialSteps t={t} steps={tried.result.steps} />
                    <p className="home-bg-warn">
                      {t.trialFailed(t.reason(tried.result.error))}
                      {tried.result.retryAt ? ` ${t.trialWait(absolute(tried.result.retryAt, time))}` : ""}
                    </p>
                  </>
                )
              ) : trialStale ? (
                <p className="home-bg-warn">{t.trialStale}</p>
              ) : (
                <p className="home-note">{chain ? t.needTrialChain : t.needTrial}</p>
              )}
              {trialError && <p className="inline-error" role="alert">{trialError}</p>}
            </section>
          )}
          {notice && <p className="home-bg-warn" role="status">{notice}</p>}
          {error && <p className="inline-error" role="alert">{error}</p>}
          <div className="modal-actions">
            <button type="button" className="quiet-button" onClick={onClose}>
              {widget.enabled && widget.enabled.version !== version ? t.keepRunning(widget.enabled.version) : t.close}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={!canTry}
              aria-describedby={readable ? undefined : formatId}
              onClick={() => void tryOnce()}
            >
              {trying && <LoaderCircle size={13} className="spin" />}{" "}
              {(() => {
                const label = flow ? t.tryChain(flow.requests.perTrial) : t.tryOnce;
                return wait > 0 ? `${label} · ${wait} s` : label;
              })()}
            </button>
            <button
              ref={enableButton}
              type="button"
              className="primary-button"
              disabled={!canEnable}
              aria-describedby={readable ? undefined : formatId}
              onClick={() => void enable()}
            >
              {enabling && <LoaderCircle size={13} className="spin" />}{" "}
              {enabling ? t.enabling : flow && spec ? t.enableChain(spec.intervalMinutes, flow.requests.scheduledExpected) : t.enable(shown.version)}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** A value a query parameter sends, as text: what the definition wrote, never a key (a key goes only in a header). */
const valueText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value) ?? "");
/** Where a query parameter's value comes from (design r2 §5.4 1): as written, an input with its value, or a field an
 * earlier step on the same host kept. */
function sendLine(t: WidgetText, send: ChainSend): Part[] {
  if (send.from === undefined) return send.value === undefined ? t.sendBare(send.param) : t.sendFixed(send.param, valueText(send.value));
  const dot = send.from.indexOf(".");
  if (dot < 0) return t.sendFrom(send.param, send.from);
  const [origin, field] = [send.from.slice(0, dot), send.from.slice(dot + 1)];
  // An input's comes with its value (chain.rs `sends`); a kept value's never does, as no step has read it yet.
  if (origin === "inputs" && send.value !== undefined) return t.sendInput(send.param, field, valueText(send.value));
  return t.sendStep(send.param, origin, field);
}
const keepLine = (t: WidgetText, keep: NonNullable<ChainStep["keeps"]>[number]): Part[] =>
  [{ code: keep.name }, `: ${t.keepType(keep.type)}${t.keepRange(keep.min, keep.max)}${keep.type === "text" && keep.maxLength ? t.keepLength(keep.maxLength) : ""}`];
/** A line of parts: its names and values as code, its words as text. */
const Line = ({ parts }: { parts: Part[] }) => (
  <>{parts.map((part, index) => (typeof part === "string" ? <Fragment key={index}>{part}</Fragment> : <code key={index}>{part.code}</code>))}</>
);

/** Each read of a chain, in order, the source last, as Core's offer names it. */
function ChainSteps({ t, steps }: { t: WidgetText; steps: ChainStep[] }) {
  return (
    <ol className="home-bg-steps" aria-label={t.steps(steps.length)}>
      {steps.map((step, index) => (
        <li key={step.id} data-step={step.id}>
          <span className="home-bg-step-name">{t.stepName(index + 1, step.id, index === steps.length - 1)}</span>
          <code className="home-bg-url">{t.stepPath(step.host, step.path)}</code>
          <ul className="home-bg-step-facts">
            <li>
              {step.sends.length === 0 ? t.stepSendsNone : (
                <>
                  <span className="home-bg-step-label">{t.stepSends}</span>
                  <ul className="home-bg-step-sends">
                    {step.sends.map((send) => <li key={send.param}><Line parts={sendLine(t, send)} /></li>)}
                  </ul>
                </>
              )}
            </li>
            {step.slots.length > 0 && <li>{t.stepKeys(step.slots.join(", "))}</li>}
            {step.keeps && step.keeps.length > 0 && (
              <li>
                <span className="home-bg-step-label">{t.stepKeeps}</span>
                <ul className="home-bg-step-sends">
                  {step.keeps.map((keep) => <li key={keep.name}><Line parts={keepLine(t, keep)} /></li>)}
                </ul>
              </li>
            )}
            {index < steps.length - 1 && <li>{step.cacheMinutes ? t.stepCache(step.cacheMinutes) : t.stepNoCache}</li>}
          </ul>
        </li>
      ))}
    </ol>
  );
}

/** What each step before the source gave in a trial: the values it kept, or why it gave none. */
function TrialSteps({ t, steps }: { t: WidgetText; steps: WidgetTrial["steps"] }) {
  if (!steps || steps.length === 0) return null;
  return (
    <div className="home-bg-trial-steps">
      <span className="home-bg-step-label">{t.trialSteps}</span>
      <ul>
        {steps.map((step) => (
          <li key={step.id} className={step.ok ? undefined : "home-bg-warn"}>
            {step.ok
              ? t.trialStepKept(step.id, step.host, Object.entries(step.kept ?? {}).map(([name, value]) => `${name} = ${valueText(value)}`).join(", "))
              : t.trialStepFailed(step.id, step.host, t.reason(step.error))}
          </li>
        ))}
      </ul>
    </div>
  );
}

type Change = { kind: "add" | "del" | "change"; text: string };
/** What a chain changes from the version running (design r2 §5.4 4): hosts, steps, what they send and keep, key
 * slots and requests a day, each + or −. A running version Core offers no steps of (a usage widget, an older Core)
 * is compared by its hosts, slots and requests only. */
function chainChanges(t: WidgetText, before: WidgetOffer, after: WidgetOffer & { steps: ChainStep[] }): Change[] {
  const changes: Change[] = [];
  const compare = (was: string[], now: string[], add: (item: string) => string, del: (item: string) => string) => {
    for (const item of now) if (!was.includes(item)) changes.push({ kind: "add", text: add(item) });
    for (const item of was) if (!now.includes(item)) changes.push({ kind: "del", text: del(item) });
  };
  compare(before.targets, after.targets, t.chainHostAdded, t.chainHostRemoved);
  const steps = (offer: WidgetOffer) => (Array.isArray(offer.steps) ? offer.steps : []);
  const stepText = (step: ChainStep) => `${step.id} · ${t.stepPath(step.host, step.path)}`;
  if (Array.isArray(before.steps)) {
    compare(steps(before).map(stepText), after.steps.map(stepText), (item) => item, (item) => item);
    const flows = (offer: WidgetOffer) => steps(offer).flatMap((step) => [
      ...step.sends.map((send) => t.chainSendAdded(step.id, partsText(sendLine(t, send)))),
      ...(step.keeps ?? []).map((keep) => t.chainSendAdded(step.id, `${t.stepKeeps} ${partsText(keepLine(t, keep))}`)),
      ...(step.cacheMinutes ? [t.chainSendAdded(step.id, t.stepCache(step.cacheMinutes))] : []),
    ]);
    compare(flows(before), flows(after), (item) => item, (item) => item);
  }
  const slots = (offer: WidgetOffer) => (offer.slots ?? []).map((slot) => slot.slot);
  compare(slots(before), slots(after), t.chainKeyAdded, t.chainKeyRemoved);
  const day = (offer: WidgetOffer) => offer.requests?.scheduledExpected ?? offer.requestsPerDay;
  if (day(before) !== day(after)) changes.push({ kind: "change", text: t.chainCount(day(before), day(after)) });
  const most = (offer: WidgetOffer) => offer.requests?.scheduledMax ?? offer.requestsPerDay;
  if (most(before) !== most(after)) changes.push({ kind: "change", text: t.chainMax(most(before), most(after)) });
  return changes;
}

/**
 * A key, typed into its own write: the field is cleared once Core has it, and
 * nothing keeps it here. It is bound to the one host this version reads from.
 */
export function KeyField({ slot, host, set, onSaved }: { slot: string; host: string; set: boolean; onSaved: (view: KeySlot) => void }) {
  const t = useStrings(widgetText);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(!set);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  async function save() {
    const value = input.current?.value ?? "";
    if (value.length < 8) {
      setError(t.keyTooShort);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const view = await putKey(slot, host, value);
      if (input.current) input.current.value = "";
      setSaved(true);
      setOpen(false);
      onSaved(view);
    } catch (failure) {
      setError(`${t.errorPrefix}${failure instanceof WidgetRefused ? t.reason(failure.code) : String((failure as Error)?.message ?? failure)}`);
    } finally {
      setSaving(false);
    }
  }
  if (!open)
    return (
      <span className="home-bg-key-set">
        {saved && <span role="status">{t.keySaved(slot)}</span>}
        <button type="button" className="quiet-button" onClick={() => { setSaved(false); setOpen(true); }}>
          {t.setKey}
        </button>
      </span>
    );
  return (
    <form
      className="home-bg-key-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label>
        <span>{t.keyFor(slot, host)}</span>
        <input ref={input} type="password" autoComplete="off" spellCheck={false} placeholder={t.keyPlaceholder} disabled={saving} />
      </label>
      <button type="submit" className="secondary-button" disabled={saving}>
        {saving && <LoaderCircle size={13} className="spin" />} {saving ? t.keySaving : t.keySave}
      </button>
      <small className="home-note">{t.keyNote}</small>
      {error && <span className="inline-error" role="alert">{error}</span>}
    </form>
  );
}

/** Deleting a widget: Core stops reading it and deletes all of it; its keys stay. */
export function RemoveWidget({ title, onClose, onRemove }: { title: string; onClose: () => void; onRemove: () => Promise<void> }) {
  const t = useStrings(widgetText);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal open onOpenChange={(open) => !open && onClose()} title={t.removeTitle(title)} description={t.removeBody} confirm closeLabel={t.close}>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="quiet-button" onClick={onClose}>
          {t.cancel}
        </button>
        <button
          type="button"
          className="primary-button danger-button"
          disabled={removing}
          onClick={async () => {
            setRemoving(true);
            setError("");
            try {
              await onRemove();
              onClose();
            } catch (failure) {
              setError(`${t.errorPrefix}${failure instanceof WidgetRefused ? t.reason(failure.code) : String((failure as Error)?.message ?? failure)}`);
              setRemoving(false);
            }
          }}
        >
          {removing && <LoaderCircle size={13} className="spin" />} {removing ? t.removing : t.remove}
        </button>
      </div>
    </Modal>
  );
}
