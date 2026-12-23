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
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { Modal } from "../../components";
import { useStrings } from "../../i18n";
import { useTimeDisplay } from "../../time-preferences";
import { refreshDateTime } from "../refresh-state";
import { absolute } from "../format";
import {
  enableOffer,
  isUsage,
  lineDiff,
  putKey,
  readKeys,
  readLimits,
  readVersion,
  shortHash,
  SIDE_OF,
  specFormat,
  specHost,
  specSlots,
  specSupport,
  specText,
  tryVersion,
  WidgetRefused,
  type BackgroundWidget,
  type KeySlot,
  type SpecSupport,
  type WidgetLimits,
  type WidgetOffer,
  type WidgetTrial,
  type WidgetVersion,
} from "./widget-api";
import { widgetText } from "./widget-text";
import { WidgetBody } from "./WidgetBody";

/** Refusals after which the version and its offer are read again: what the user saw no longer stands. */
const REREAD = new Set(["hash_mismatch", "offer_changed", "secret_missing", "secret_host_mismatch", "secret_changed", "account_changed",
  "quota_accounts", "quota_unread", "not_found"]);
/** The longest raw answer shown, in characters: the rest is still Core's, never kept here. */
const ANSWER_SHOWN = 4000;

type Read =
  | { status: "reading" }
  | { status: "failed"; code: string | null; message: string }
  | { status: "ready"; key: string; version: WidgetVersion; running: WidgetVersion | null; limits: WidgetLimits | null; keys: KeySlot[] };
/**
 * What enabling grants, exactly, as Core's offer names it: the widget, its version and digest, the targets, and the
 * keys it sends or the accounts it shows (by Core's names for them, never their labels or how many). The user's
 * confirmation of a usage widget's group is of one of these and stands for that one only. Null without an offer, or
 * when the accounts it grants (`account`) and those it lists (`accounts`) are not the same ones.
 */
type Scope = string;
function scopeOf(widgetId: string, version: number, offer: WidgetOffer | undefined): Scope | null {
  if (!offer || offer.version !== version) return null;
  const accounts = offerAccounts(offer);
  return accounts === null ? null : JSON.stringify([widgetId, version, offer.hash, offer.targets, offer.account, accounts]);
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
 * answer showed, by Core's names (`accounts`). Enabling another scope needs another trial.
 */
type Tried = { result: WidgetTrial; widgetId: string; version: number; hash: string; scope: Scope | null; accounts: string | null };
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
  authorName,
  onClose,
  onChanged,
  onEnabled,
}: {
  widget: BackgroundWidget;
  version: number;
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
      ([shown, before, limits, keys]) => {
        if (!signal.aborted) setRead({ status: "ready", key: readKey, version: shown, running: before, limits, keys });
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
  const support: SpecSupport = !shown ? "ok" : specSupport(shown) !== "ok" ? specSupport(shown) : refused ?? "ok";
  const readable = support === "ok";
  const offer = readable ? shown?.offer : undefined;
  const usage = readable && isUsage(spec);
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
  const trialOk = !!tried?.result.ok && !!tried.result.snapshot && !tried.result.error && under(tried, widget.id, version, offer);
  const accounts = offer?.accounts ?? [];
  const canEnable = readable && !!offer && settled && !trying && !enabling && trialOk && groupOk && !belowMin;
  const canTry = readable && settled && !trying && !enabling && wait === 0 && (!!offer || usage);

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

  const focusEnable = useRef(false);
  useEffect(() => {
    if (!focusEnable.current || trying || !settled) return;
    // Once: to Enable when the trial made it possible, else nowhere (a usage widget's group is confirmed first).
    focusEnable.current = false;
    if (canEnable) enableButton.current?.focus();
  }, [tried, trying, settled, canEnable]);

  async function tryOnce() {
    // As the button is drawn: a version this page doesn't read is never tried, whatever reached here.
    if (busy.current || !canTry) return;
    busy.current = "trial";
    setTrying(true);
    setTrialError("");
    setTrialStale(false);
    setNotice("");
    const asked = { widgetId: widget.id, version, hash: shown?.hash ?? "", scope: usage ? null : scopeOf(widget.id, version, offer) };
    try {
      const result = await tryVersion(widget.id, version);
      setTried({ ...asked, result, accounts: usage ? trialAccounts(result) : null });
      if (result.reading) setWaitUntil(Date.now() + 10_000);
      // A source that asked to wait: Core refuses another read before then, so the button waits too.
      if (result.retryAt && Date.parse(result.retryAt) > Date.now()) setWaitUntil(Date.parse(result.retryAt));
      // Read the version again: a usage widget's first trial may be what made its offer possible, and what an HTTPS
      // trial was made with stands only if the offer is the same after it.
      if (usage || result.ok) reread();
      // A good trial: Enable is next, once it is drawn enabled (an effect above; a disabled button takes no focus).
      focusEnable.current = !!(result.ok && result.snapshot && !result.error);
    } catch (failure) {
      // A wait refused this trial, not the one before it: that one stands for the same offer.
      const waiting = failure instanceof WidgetRefused && (failure.code === "cooldown" || failure.code === "rate_limited");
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
    busy.current = "enable";
    setEnabling(true);
    setError("");
    setNotice("");
    try {
      await enableOffer(widget.id, offer);
      onChanged();
      onEnabled();
      onClose();
    } catch (failure) {
      if (failure instanceof WidgetRefused && SIDE_OF[failure.code]) {
        setTried(null);
        setRefusedSide({ of: versionKey, side: SIDE_OF[failure.code] });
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
  const runningMinutes = ready?.running && specSupport(ready.running) === "ok" ? runningSpec?.intervalMinutes : undefined;
  const perDay = (minutes: number) => Math.ceil(1440 / minutes);
  const slots = specSlots(spec);
  const keyOf = (slot: string) => offer?.slots.find((s) => s.slot === slot) ?? ready?.keys.find((s) => s.slot === slot) ?? null;
  const trialBody = tried?.result.snapshot;

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={shown ? t.reviewTitle(shown.version, title) : t.reviewVersion(version)}
      description={support === "core" ? t.reviewIntroCore : support === "page" ? t.reviewIntroPage : t.reviewIntro}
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
                {support === "core" ? t.formatCore(specFormat(spec)) : specSupport(shown) === "ok" ? t.formatPageRefused : t.formatPage(specFormat(spec))}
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
                ) : (
                  <code className="home-bg-url">{t.readsHttp(spec.source?.url ?? "")}</code>
                )}
              </dd>
              {!usage && (
                <>
                  <dt>{t.sendsTo}</dt>
                  <dd>{(offer?.targets ?? (host ? [host] : [])).join(", ")}</dd>
                  {Object.keys({ ...spec.source?.headers, ...spec.source?.secretHeaders }).length > 0 && (
                    <>
                      <dt>{t.headers}</dt>
                      <dd>{Object.keys({ ...spec.source?.headers, ...spec.source?.secretHeaders }).sort().join(", ")}</dd>
                    </>
                  )}
                </>
              )}
              <dt>{t.howOften}</dt>
              <dd>
                {usage ? t.usageReads(spec.intervalMinutes) : t.howOftenValue(spec.intervalMinutes, offer?.requestsPerDay ?? perDay(spec.intervalMinutes))}
                {belowMin && ready?.limits && <span className="home-bg-warn"> {t.belowMin(ready.limits.minIntervalMinutes)}</span>}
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
            {shown.offerError && <p className="home-bg-warn" role="status">{t.offerRefused(t.reason(shown.offerError.error))}</p>}
            </>
          )}
          {diff && ready?.running && (
            <section className="home-bg-diff" aria-label={t.changes(ready.running.version)}>
              <h4>{t.changes(ready.running.version)}</h4>
              {readable && spec && !usage && typeof runningMinutes === "number" && runningMinutes > 0 && runningMinutes !== spec.intervalMinutes && (
                <p className="home-bg-warn">{t.perDayChange(perDay(runningMinutes), perDay(spec.intervalMinutes))}</p>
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
                  {usage ? t.tryingUsage : t.trying(host ?? "", ready?.limits?.requestTimeoutSeconds ?? 15)}
                </p>
              ) : tried && fits ? (
                tried.result.ok && trialBody && !tried.result.error ? (
                  <>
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
                  <p className="home-bg-warn">{t.trialMapping(t.reason(tried.result.error))}</p>
                ) : tried.result.reading ? (
                  <p className="home-bg-warn">{t.trialReading}</p>
                ) : (
                  <p className="home-bg-warn">
                    {t.trialFailed(t.reason(tried.result.error))}
                    {tried.result.retryAt ? ` ${t.trialWait(absolute(tried.result.retryAt, time))}` : ""}
                  </p>
                )
              ) : trialStale ? (
                <p className="home-bg-warn">{t.trialStale}</p>
              ) : (
                <p className="home-note">{t.needTrial}</p>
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
              {trying && <LoaderCircle size={13} className="spin" />} {wait > 0 ? `${t.tryOnce} · ${wait} s` : t.tryOnce}
            </button>
            <button
              ref={enableButton}
              type="button"
              className="primary-button"
              disabled={!canEnable}
              aria-describedby={readable ? undefined : formatId}
              onClick={() => void enable()}
            >
              {enabling && <LoaderCircle size={13} className="spin" />} {enabling ? t.enabling : t.enable(shown.version)}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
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
