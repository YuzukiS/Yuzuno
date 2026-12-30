/**
 * One background widget on Home's "My widgets" (YN-296, design §12, lead
 * comments 15581 and 15781): Home's own card (`home-section
 * home-summary-card`), the snapshot Core kept and how old it is, why it isn't
 * reading when it isn't, and the user's actions.
 *
 * - A draft says it reads nothing, and opens its review: the user tries it
 *   once and enables that exact version (WidgetReview.tsx).
 * - A newer draft of an enabled widget waits beside it; the enabled version
 *   keeps running until the user enables the new one.
 * - A key set again since the widget was enabled never carries the grant
 *   on: the card says so, and only the user's new enable, choosing that key,
 *   reads with it. Nothing here resumes a widget because a key changed.
 * - Refresh now asks Core, which joins a read going on or shows one within
 *   its cooldown; it never reads before a wait the source asked for.
 * - A widget Core paused because the version it runs is of a later definition
 *   format than it reads (`spec_unsupported`, design r2 §6.5) keeps its last
 *   data and says so. While Core still can't read that format (its
 *   capabilities don't name it, design r2 §5.5) it refuses to resume it
 *   (`spec_version`), so the card offers no Resume; the user updates Core, or
 *   has the Agent write a version this Core reads. Once the Core the page reads
 *   now names that format, the reason it paused no longer holds: the card says
 *   so and offers Resume, which the user chooses (2-1w). Nothing resumes it by
 *   itself, and Core checks it again as it resumes.
 * - A widget whose version runs code (PR 2-4) is resumed and refreshed only
 *   while Core says code runs here (`capabilities.transforms` `ready`,
 *   `codeGate`). Paused because none could (`transforms_off`, `runner_*`),
 *   it keeps its last data and says why; once code runs again it says so and
 *   offers Resume, which the user chooses for each widget. A switch turned
 *   back on resumes none by itself.
 * - A refresh Core started (`started`) or joined is not an update: the card
 *   says it is reading, then what came of that run as the list shows it
 *   (`runs`), updated or why not, and keeps the last data when it failed.
 * - A weather widget (spec 3, R-130) draws its own views of the user's places
 *   (WeatherWidget.tsx) and credits Open-Meteo. Its places are kept on the
 *   card (WeatherPlaces.tsx): with none yet it shows the search for the first;
 *   a list changed is a new version the user confirms, tried once and enabled
 *   as offered, and the default place is a setting that sends nothing.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { LoaderCircle, MapPin, MoreHorizontal, RefreshCw } from "lucide-react";
import { useStrings } from "../../i18n";
import { useTimeDisplay } from "../../time-preferences";
import { Tip, TipText } from "../../Tip";
import { DataAsOf } from "../DataAsOf";
import { clockTime } from "../format";
import { refreshClock, refreshDateTime } from "../refresh-state";
import {
  changedKeys,
  CLOSED_CODES,
  codeGate,
  deleteWidget,
  isUsageGrant,
  pauseWidget,
  readVersion,
  refreshWidget,
  resumeWidget,
  setDefaultPlace,
  snapshotStale,
  WidgetRefused,
  type BackgroundWidget as Widget,
  specFormat,
  type KeySlot,
  type WeatherPlace,
  type WidgetCapabilities,
  type WidgetSpec,
} from "./widget-api";
import { widgetText } from "./widget-text";
import { WidgetBody } from "./WidgetBody";
import { RemoveWidget, WidgetReview } from "./WidgetReview";
import { weatherText } from "./weather-text";
import { orderedPlaces, WeatherWidget } from "./WeatherWidget";
import { ChangeStatus, usePlaceChange, WeatherEmpty, WeatherPlacesSheet } from "./WeatherPlaces";
import "./widgets.css";

/** Home's id for a background widget in My widgets and its layout. */
export const backgroundWidgetId = (id: string) => `bg:${id}`;

/** What the card shows of the version a widget runs, beyond Core's list: its attribution and its history's label, and
 * the definition format it is in and whether it runs code (`transform`), which say whether a Core reads it. */
type Shown = { attribution: WidgetSpec["attribution"] | null; history: { label: string; unit?: string } | null; format: number | null; code: boolean };
/** Each version read, by widget, version and digest: a version never changes, so it is read once a page. In memory only. */
const versions = new Map<string, Promise<Shown | null>>();
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
/** Only the parts of these kinds, as spec 1 has them: a definition of another format may lack any of them or differ. */
function shownOf(spec: unknown): Shown {
  const display = record(record(spec)?.display);
  const history = record(display?.history);
  const metrics = Array.isArray(display?.metrics) ? display.metrics.map(record) : [];
  const label = text(history?.label);
  const unit = label ? text(metrics.find((metric) => metric && metric.path === history?.path)?.unit) : undefined;
  const credit = record(record(spec)?.attribution);
  const credited = text(credit?.text);
  return {
    attribution: credited ? { text: credited, url: text(credit?.url) } : null,
    history: label ? { label, ...(unit ? { unit } : {}) } : null,
    format: specFormat(spec),
    code: !!record(spec) && "transform" in (spec as object),
  };
}
/** The version a widget runs: its attribution, which its source asks to be shown beside its data (design §14), and
 * what its history is of. */
function useRunningVersion(widget: Widget): Shown | null {
  const id = widget.id;
  const version = widget.enabled?.version ?? null;
  const key = widget.enabled ? `${id}@${widget.enabled.version}:${widget.enabled.hash}` : null;
  const [shown, setShown] = useState<{ key: string; shown: Shown | null } | null>(null);
  useEffect(() => {
    if (!key || version === null) return;
    let current = true;
    let read = versions.get(key);
    if (!read) {
      read = readVersion(id, version).then((answer) => shownOf(answer.spec), () => {
        versions.delete(key);
        return null;
      });
      versions.set(key, read);
    }
    void read.then((value) => current && setShown({ key, shown: value }));
    return () => {
      current = false;
    };
  }, [key, id, version]);
  return shown && shown.key === key ? shown.shown : null;
}

/** A history's values as a line, each labelled as the chart's axis shows it: by clock time within a day, by date and
 * time across days, and to the second where two share a minute (a refresh just after a timed read); of two still
 * labelled alike, the later. */
function historyLine(points: Widget["history"], label: (at: string, long: boolean) => string, second: (at: string) => string) {
  if (points.length < 2) return [];
  const times = points.map((point) => Date.parse(point.observedAt));
  const long = Math.max(...times) - Math.min(...times) > 20 * 3600_000;
  const names = points.map((point) => label(point.observedAt, long));
  const shared = new Set(names.filter((name, i) => names.indexOf(name) !== i));
  const byLabel = new Map<string, number>();
  points.forEach((point, i) => {
    const name = shared.has(names[i]) && !long ? second(point.observedAt) : names[i];
    byLabel.delete(name);
    byLabel.set(name, point.value);
  });
  return [...byLabel.entries()];
}

/** Codes that a paused widget's resume can't get past: the user enables it again, as things are now. */
const ENABLE_AGAIN = new Set(["secret_changed", "secret_missing", "secret_host_mismatch", "account_changed", "offer_changed", "hash_mismatch"]);

export function BackgroundWidgetCard({
  widget,
  keys,
  capabilities = null,
  now,
  authorName,
  onChanged,
}: {
  widget: Widget;
  /** The key slots as Core lists them (never a key); null when they couldn't be read. */
  keys: KeySlot[] | null;
  /** What the Core read last says it reads (design r2 §5.5); null for one that says nothing, which reads spec 1. */
  capabilities?: WidgetCapabilities | null;
  /** The minute stale is measured at. */
  now: number;
  /** Who wrote a version: "user", or an Agent's id. */
  authorName: (author: string) => string;
  /** Read the widgets again after an action here. */
  onChanged: () => void;
}) {
  const t = useStrings(widgetText);
  const time = useTimeDisplay();
  const domId = useId();
  const [busy, setBusy] = useState<"refresh" | "pause" | "resume" | null>(null);
  const [note, setNote] = useState<{ text: string; error?: boolean; enableAgain?: boolean } | null>(null);
  // The run a refresh started or joined, until the list shows how it ended.
  const [watching, setWatching] = useState<string | null>(null);
  const [review, setReview] = useState<number | null>(null);
  const [removing, setRemoving] = useState(false);
  // A weather widget's places (spec 3): the one shown, as this card keeps it, and its places panel.
  const wt = useStrings(weatherText);
  const weather = widget.weather ?? null;
  const places = weather?.places ?? [];
  const defaultPlace = weather?.default ?? null;
  const [place, setPlace] = useState<string | null>(null);
  const shownPlace = place !== null && places.some((item) => item.id === place) ? place : orderedPlaces(places, defaultPlace)[0]?.id ?? "";
  const [sheet, setSheet] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  const sheetFrom = useRef<HTMLElement | null>(null);
  const placeChange = usePlaceChange(widget, onChanged, (what) => {
    // The place added is shown; the one removed, if it was, gives way to the default.
    if (what.kind === "add") setPlace(what.place);
    else if (what.place === shownPlace) setPlace(null);
  });
  const title = widget.title || widget.id;
  const draftOnly = widget.state === "draft";
  const stale = snapshotStale(widget, now);
  const changed = changedKeys(widget, keys);
  const usage = isUsageGrant(widget.enabled);
  // To the minute, as Home's scheduled refreshes say it; with its day when it isn't within the day around now.
  const clock = (at: string | null | undefined) =>
    !at ? "" : Math.abs(Date.parse(at) - now) < 20 * 3600_000 ? refreshClock(time)(at) : refreshDateTime(time)(at);
  const retryAt = widget.retryAt && Date.parse(widget.retryAt) > now ? widget.retryAt : null;
  const resets = useCallback((at: string) => t.resetsAt(refreshDateTime(time)(at)), [t, time]);
  const running = useRunningVersion(widget);
  const attribution = running?.attribution ?? null;
  const history = useMemo(
    () => (running?.history && widget.history.length > 1
      ? { title: running.history.label, axis: t.historyAxis, unit: running.history.unit, caption: t.historyCaption(running.history.label),
        points: historyLine(widget.history, (at, long) => (long ? refreshDateTime(time)(at) : refreshClock(time)(at)), (at) => clockTime(at, time)) }
      : null),
    [running, widget.history, t, time],
  );

  // A note of the last action stays a few seconds; an error until the next action.
  useEffect(() => {
    if (!note || note.error) return;
    const timer = setTimeout(() => setNote(null), 6000);
    return () => clearTimeout(timer);
  }, [note]);

  async function act(kind: "refresh" | "pause" | "resume") {
    setBusy(kind);
    setNote(null);
    try {
      if (kind === "refresh") {
        const answer = await refreshWidget(widget.id);
        setNote({ text: t[answer.how] });
        // Started is not updated: what the run did comes with the list (`runs`), and the card says it then.
        setWatching(answer.how !== "coalesced" && typeof answer.runId === "string" ? answer.runId : null);
      } else if (kind === "pause") await pauseWidget(widget.id);
      else await resumeWidget(widget.id);
      onChanged();
    } catch (error) {
      const code = error instanceof WidgetRefused ? error.code : "";
      setNote({ text: `${t.errorPrefix}${code ? t.reason(code) : String((error as Error)?.message ?? error)}`, error: true,
        enableAgain: ENABLE_AGAIN.has(code) && !!widget.enabled });
      // What it refused about may have changed: the card shows it as it is.
      onChanged();
    } finally {
      setBusy(null);
    }
  }

  // How the run a refresh started ended, as the list shows it: updated, or why not, with the last data kept.
  const watched = watching ? widget.runs.find((run) => run.id === watching) : undefined;
  useEffect(() => {
    if (!watched || watched.status === "running") return;
    setWatching(null);
    setNote(watched.status === "ok" ? { text: t.refreshDone }
      : { text: t.refreshFailed(t.reason(watched.reason ?? watched.status)), error: true });
  }, [watched, t]);

  const enableAgain = () => widget.enabled && setReview(widget.enabled.version);
  const authError = widget.lastError ?? "";
  // Paused as of a later definition format than this Core reads: Core refuses to resume it (spec_version)...
  const laterFormat = widget.state === "paused" && widget.pausedReason === "failing" && authError === "spec_unsupported";
  // ...until a Core that reads it: its format among those the Core read now names, and no code to run.
  const readsNow = laterFormat && !!running && !running.code && running.format !== null
    && (capabilities?.specs ?? [1]).includes(running.format);
  // Code it runs, or paused because code couldn't run: resumed and refreshed only while Core says code runs here.
  const gate = codeGate(capabilities);
  const closedPause = widget.state === "paused" && widget.pausedReason === "failing" && CLOSED_CODES.has(authError);
  const codeClosed = (!!running?.code || closedPause) && gate !== null;
  const stateLine = (() => {
    if (draftOnly) return { text: t.draftLead(authorName(widget.draft?.author ?? widget.createdBy)), tone: "" };
    if (widget.state === "paused" && codeClosed && widget.pausedReason !== "failing" && widget.pausedReason !== "auth") {
      const why = widget.pausedReason === "agent" ? t.pausedAgent(authorName(widget.pausedBy ?? ""))
        : widget.pausedReason === "restored" ? t.pausedRestored : t.pausedUser;
      return { text: `${why} ${t.codeCantRun}`, tone: "is-attention", code: true };
    }
    if (widget.state === "paused") {
      switch (widget.pausedReason) {
        case "user":
          return { text: t.pausedUser, tone: "is-attention", resume: true };
        case "agent":
          return { text: t.pausedAgent(authorName(widget.pausedBy ?? "")), tone: "is-attention", resume: true };
        case "auth": {
          const key = /^auth_\d+$/.test(authError) || authError === "secret_missing";
          return { text: `${t.pausedAuth(t.reason(authError || "secret_changed"))} ${key ? t.pausedAuthKey : t.pausedEnableAgain}`, tone: "is-error",
            enableAgain: true, key };
        }
        case "failing":
          // Of a later format than this Core reads: Core refuses to resume it; its last data stays. Once Core reads it,
          // the user may resume it.
          if (readsNow) return { text: t.pausedLaterReads, tone: "is-attention", resume: true };
          if (laterFormat) return { text: t.pausedLater(!!widget.snapshot), tone: "is-error" };
          // Paused because no code could run: until it can, nothing resumes it; then the user does, widget by widget.
          if (closedPause) return codeClosed ? { text: t.pausedCode(t.reason(authError), !!widget.snapshot), tone: "is-error", code: true }
            : { text: t.pausedCodeRuns, tone: "is-attention", resume: true };
          if (codeClosed) return { text: `${t.pausedFailing(widget.failures, t.reason(authError))} ${t.codeCantRun}`, tone: "is-error", code: true };
          return { text: t.pausedFailing(widget.failures, t.reason(authError)), tone: "is-error", resume: true };
        case "restored":
          return { text: t.pausedRestored, tone: "is-attention", resume: true };
        default:
          return { text: t.pausedUser, tone: "is-attention", resume: true };
      }
    }
    if (changed.length) return { text: t.keyChanged(changed.join(", ")), tone: "is-attention", enableAgain: true };
    if (codeClosed) return { text: t.codeCantRun, tone: "is-attention", code: true };
    if (retryAt && /^rate_limited/.test(authError)) return { text: t.rateWait(clock(retryAt)), tone: "is-attention" };
    if (widget.failures > 0 && authError) return { text: t.failing(widget.failures, t.reason(authError), retryAt ? clock(retryAt) : null), tone: "is-error" };
    return null;
  })();
  // A version the places panel is making and enabling now is no draft waiting for the user.
  const pending = !draftOnly && !placeChange.working && widget.draft && widget.enabled && widget.draft.version > widget.enabled.version
    ? widget.draft : null;
  // A trial's weather, for the version it tried, until Core has read that version itself.
  const interim = placeChange.interim;
  const interimShown = !!weather && !!interim && !!widget.enabled && widget.enabled.version === interim.version
    && widget.enabled.hash === interim.hash && !widget.snapshot ? interim : null;
  const openSheet = () => {
    // What opened it, if focus was on it; a click that focuses nothing (Safari's) goes back to Manage.
    const from = document.activeElement;
    sheetFrom.current = from instanceof HTMLElement && from !== document.body ? from : null;
    setSheet(true);
  };
  const closeSheet = () => {
    setSheet(false);
    const back = sheetFrom.current?.isConnected ? sheetFrom.current : manageButton.current;
    setTimeout(() => back?.focus(), 0);
  };
  const minutes = widget.intervalMinutes ?? 30;
  const addPlace = (added: WeatherPlace) =>
    void placeChange.apply({ kind: "add", name: added.name, place: added.id, places: [...places, added], minutes });
  const removePlace = (gone: WeatherPlace) =>
    void placeChange.apply({ kind: "remove", name: gone.name, place: gone.id, places: places.filter((item) => item.id !== gone.id), minutes });
  const source = usage || !widget.enabled ? (usage ? t.usageSource : null) : widget.enabled.targets.join(", ");
  const nextAt = widget.state === "active" ? retryAt ?? widget.nextDue : null;

  return (
    <article
      className={`home-section home-summary-card home-bg-widget${weather ? " home-bg-weather" : ""}${draftOnly ? " is-draft" : ""}${widget.state === "paused" ? " is-paused" : ""}${stale ? " is-stale" : ""}`}
      data-bg-widget={widget.id}
      data-state={widget.state}
      aria-labelledby={`${domId}-title`}
    >
      <header className="home-summary-head" inert={sheet}>
        <span className="home-kind">{t.kind}</span>
        {draftOnly ? (
          <span className="home-bg-tag is-draft">{t.draftTag}</span>
        ) : widget.state === "paused" ? (
          <span className="home-bg-tag is-paused">{t.pausedTag}</span>
        ) : (
          widget.intervalMinutes && <span className="home-bg-tag">{t.every(widget.intervalMinutes)}</span>
        )}
        <span className="home-summary-actions">
          {widget.state === "active" && (
            <Tip content={<TipText title={t.refresh} />} describe={false}>
              <button
                type="button"
                className="icon-button home-bg-refresh"
                aria-label={t.refreshLabel(title)}
                disabled={busy !== null || widget.running || codeClosed}
                aria-busy={busy === "refresh" || widget.running}
                onClick={() => void act("refresh")}
              >
                {busy === "refresh" || widget.running ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
              </button>
            </Tip>
          )}
          {weather && places.length > 0 && (
            <Tip content={<TipText title={wt.manage} />} describe={false}>
              <button
                ref={manageButton}
                type="button"
                className="icon-button home-bg-places"
                aria-label={wt.manageLabel(title)}
                aria-haspopup="dialog"
                aria-expanded={sheet}
                onClick={openSheet}
              >
                <MapPin size={14} />
              </button>
            </Tip>
          )}
          <MoreMenu
            title={title}
            items={[
              ...(widget.state === "active" ? [{ label: t.pause, run: () => void act("pause") }] : []),
              ...(widget.state === "paused" && widget.pausedReason !== "auth" && (!laterFormat || readsNow) && !codeClosed
                ? [{ label: t.resume, run: () => void act("resume") }] : []),
              { label: draftOnly ? t.review : t.viewDefinition, run: () => setReview(widget.enabled?.version ?? widget.latestVersion) },
              { label: draftOnly ? t.removeDraft : t.remove, run: () => setRemoving(true), danger: true },
            ]}
          />
        </span>
      </header>
      <div className="home-summary-body" inert={sheet}>
        <div className="home-summary-text">
          <h3 id={`${domId}-title`} className="home-summary-title">
            {title}
          </h3>
          {stateLine && (
            <p className={`home-bg-state ${stateLine.tone}`} role={stateLine.tone ? "status" : undefined}
              data-code={"code" in stateLine && stateLine.code ? gate ?? undefined : undefined}>
              <span>{stateLine.text}</span>
              {"resume" in stateLine && stateLine.resume && (
                <button type="button" className="quiet-button" disabled={busy !== null} onClick={() => void act("resume")}>
                  {busy === "resume" && <LoaderCircle size={13} className="spin" />} {t.resume}
                </button>
              )}
              {"enableAgain" in stateLine && stateLine.enableAgain && widget.enabled && (
                <button type="button" className="quiet-button" onClick={enableAgain}>
                  {"key" in stateLine && stateLine.key ? t.setKey : t.enableAgain}
                </button>
              )}
            </p>
          )}
          {pending && (
            <p className="home-bg-state">
              <span>{t.newDraft(pending.version, authorName(pending.author), widget.enabled!.version)}</span>
              <button type="button" className="quiet-button" onClick={() => setReview(pending.version)}>
                {t.reviewVersion(pending.version)}
              </button>
            </p>
          )}
          {note && (
            <p className={`home-bg-note${note.error ? " is-error" : ""}`} role={note.error ? "alert" : "status"}>
              <span>{note.text}</span>
              {note.enableAgain && (
                <button type="button" className="quiet-button" onClick={enableAgain}>
                  {t.enableAgain}
                </button>
              )}
            </p>
          )}
        </div>
        {weather ? (
          places.length === 0 ? (
            <WeatherEmpty t={wt} widget={widget} minutes={minutes} change={placeChange} onAdd={addPlace} onRetry={placeChange.retry}
              onReview={setReview} />
          ) : draftOnly ? (
            <p className="home-bg-places-list">{wt.places(places.map((item) => item.name).join(", "))}</p>
          ) : widget.snapshot || interimShown ? (
            <div className="home-bg-data">
              <WeatherWidget
                places={places}
                defaultId={defaultPlace}
                body={(widget.snapshot ?? interimShown)?.body}
                now={now}
                selected={shownPlace}
                onSelect={setPlace}
                onAdd={openSheet}
                addDisabled={placeChange.working}
              />
            </div>
          ) : (
            <p className="home-bg-empty">{nextAt ? t.noDataNext(clock(nextAt)) : t.noData}</p>
          )
        ) : draftOnly ? null : widget.snapshot ? (
          <div className="home-bg-data">
            <WidgetBody body={widget.snapshot.body} widgetId={widget.id} title={title} history={history} resets={resets} />
          </div>
        ) : (
          <p className="home-bg-empty">{nextAt ? t.noDataNext(clock(nextAt)) : t.noData}</p>
        )}
        {weather && places.length > 0 && !sheet && placeChange.change.step !== "idle" && (
          <ChangeStatus t={wt} change={placeChange.change} onRetry={placeChange.retry} onReview={setReview} />
        )}
      </div>
      <footer className="home-summary-foot" inert={sheet}>
        <span className="home-summary-byline">
          {widget.snapshot && <DataAsOf at={widget.snapshot.observedAt} stale={stale} formatLabel={stale ? t.staleAsOf : undefined} />}
          {!widget.snapshot && interimShown && <span className="home-bg-interim">{wt.trialData(clock(interimShown.observedAt))}</span>}
          {nextAt && <span className="home-bg-next">{t.next(clock(nextAt))}</span>}
          {source && <span className="home-bg-source">{source}</span>}
          {weather && (
            <span className="home-bg-attribution">
              <a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">{wt.attribution}</a>
              {" · "}
              <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">{wt.licence}</a>
            </span>
          )}
          {attribution && !draftOnly && !weather && (
            <span className="home-bg-attribution">
              {attribution.url ? (
                <a href={attribution.url} target="_blank" rel="noopener noreferrer">
                  {attribution.text}
                </a>
              ) : (
                attribution.text
              )}
            </span>
          )}
        </span>
        {draftOnly && !(weather && places.length === 0) && (
          <span className="home-bg-draft-actions">
            <button type="button" className="primary-button" onClick={() => setReview(widget.latestVersion)}>
              {t.review}
            </button>
          </span>
        )}
      </footer>
      {review !== null && (
        <WidgetReview
          widget={widget}
          version={review}
          capabilities={capabilities}
          authorName={authorName}
          onClose={() => setReview(null)}
          onChanged={onChanged}
          onEnabled={() => setNote({ text: t.enabled(title) })}
        />
      )}
      {sheet && weather && (
        <WeatherPlacesSheet
          t={wt}
          widget={widget}
          places={places}
          defaultId={defaultPlace}
          minutes={minutes}
          change={placeChange}
          canPause={widget.state === "active"}
          onAdd={addPlace}
          onRemove={removePlace}
          onSetDefault={async (chosen) => {
            try {
              await setDefaultPlace(widget.id, chosen.id);
              return null;
            } catch (failure) {
              return failure instanceof WidgetRefused ? t.reason(failure.code) : String((failure as Error)?.message ?? failure);
            } finally {
              onChanged();
            }
          }}
          onRetry={placeChange.retry}
          onReview={(version) => {
            setSheet(false);
            setReview(version);
          }}
          onPause={() => {
            closeSheet();
            void act("pause");
          }}
          onRemoveWidget={() => {
            setSheet(false);
            setRemoving(true);
          }}
          onClose={closeSheet}
        />
      )}
      {removing && (
        <RemoveWidget
          title={title}
          onClose={() => setRemoving(false)}
          onRemove={async () => {
            await deleteWidget(widget.id);
            onChanged();
          }}
        />
      )}
    </article>
  );
}

/** The card's More: its actions in a short list, closed by Escape, a click elsewhere or an action. */
function MoreMenu({ title, items }: { title: string; items: { label: string; run: () => void; danger?: boolean }[] }) {
  const t = useStrings(widgetText);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <span
      className="home-summary-more"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <Tip content={open ? null : <TipText title={t.more} />} describe={false}>
        <button
          ref={trigger}
          type="button"
          className="icon-button"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={t.moreLabel(title)}
          onClick={() => setOpen((value) => !value)}
        >
          <MoreHorizontal size={14} />
        </button>
      </Tip>
      <span id={listId} className="home-summary-more-list" role="group" aria-label={t.more} hidden={!open}>
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            className={`quiet-button${item.danger ? " danger-button" : ""}`}
            onClick={() => {
              setOpen(false);
              item.run();
            }}
          >
            {item.label}
          </button>
        ))}
      </span>
    </span>
  );
}
