/**
 * Managing a weather widget's places on its Home card (R-130, YN-309 design v2 §2–4): the user searches for a city,
 * picks it, sees what enabling the new list sends and confirms; or removes one; or makes one the default.
 *
 * - **A search only when asked.** Typing sends nothing; Search sends the name to Core, which asks Open-Meteo's place
 *   search once and keeps nothing (routes.rs `search`). The page never reads a location: no GPS, no time zone guess.
 * - **A new list is a new version, tried and enabled by the user.** Confirming saves the list as a version, reads the
 *   offer Core makes of it, and goes on only when the offer is what the panel showed: one read of `api.open-meteo.com`'s
 *   forecast with no key, sending exactly these coordinates, as often as shown. Then one trial under that offer, and
 *   the enable of that offer with that trial's ID, as the review does (WidgetReview.tsx). Anything else stops before
 *   anything is sent, and the version waits as a draft the review shows whole. A retry uses the same version.
 * - **The default place is a setting, not a version**: setting it sends nothing and reads nothing, on every device.
 * - **The trial's weather is shown until Core's first read** of the list enabled, in memory only.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { LoaderCircle } from "lucide-react";
import { useLanguage } from "../../i18n";
import { useTimeDisplay } from "../../time-preferences";
import { absolute } from "../format";
import { coordinate, placeId } from "./weather";
import { weatherText, type WeatherText } from "./weather-text";
import { twelveHour, zoneClock } from "./WeatherWidget";
import { WeatherIcon } from "./WeatherIcon";
import {
  chainOffer,
  enableOffer,
  isWeather,
  MAX_PLACES,
  readVersion,
  redraftWidget,
  searchPlaces,
  tryVersion,
  WEATHER_HOST,
  WEATHER_PATH,
  WidgetRefused,
  type BackgroundWidget,
  type PlaceFound,
  type WeatherPlace,
  type WidgetOffer,
  type WidgetSpec,
} from "./widget-api";
import { widgetText } from "./widget-text";

/** Requests a day at an interval, as Core counts them (chain.rs `requests`). */
export const perDay = (minutes: number) => Math.ceil(1440 / Math.max(1, minutes));
/** The coordinates a list sends, as its read writes them: every latitude, then every longitude, in order. */
export const sentCoordinates = (places: WeatherPlace[]) => ({
  latitude: places.map((place) => coordinate(place.latitude)).join(","),
  longitude: places.map((place) => coordinate(place.longitude)).join(","),
});

/**
 * Whether Core's offer of the version made for `places` is what the panel showed: that version and digest, the one
 * forecast host with no key, one read of its forecast sending these coordinates and nothing from elsewhere, no code, and
 * the requests a day of `minutes`. The page tries and enables nothing else from the panel.
 */
export function offerAsShown(offer: WidgetOffer, made: { version: number; hash: string }, places: WeatherPlace[], minutes: number): boolean {
  const flow = chainOffer(offer);
  if (!flow || offer.version !== made.version || offer.hash !== made.hash || offer.transform != null) return false;
  if (offer.targets.length !== 1 || offer.targets[0] !== WEATHER_HOST || offer.account !== "" || offer.slots.length) return false;
  if (flow.steps.length !== 1) return false;
  const [step] = flow.steps;
  if (step.host !== WEATHER_HOST || step.path !== WEATHER_PATH || step.slots.length || step.keeps?.length) return false;
  if (step.sends.some((send) => send.from !== undefined)) return false;
  const sent = sentCoordinates(places);
  const value = (param: string) => step.sends.filter((send) => send.param === param).map((send) => send.value);
  if (JSON.stringify(value("latitude")) !== JSON.stringify([sent.latitude])) return false;
  if (JSON.stringify(value("longitude")) !== JSON.stringify([sent.longitude])) return false;
  return flow.requests.scheduledMax === perDay(minutes) && flow.requests.perTrial === 1;
}

/** A place as a definition holds it, from what a search found. */
export function placeFrom(found: PlaceFound, places: WeatherPlace[]): WeatherPlace {
  const region = [found.admin1, found.country].filter((part) => part && part !== found.name).join(" · ").slice(0, 80);
  return {
    id: placeId(found.name, places.map((place) => place.id)),
    name: found.name.slice(0, 80),
    ...(region ? { region } : {}),
    latitude: found.latitude,
    longitude: found.longitude,
    timezone: found.timezone,
  };
}
/** Whether a place found is one the list has: the same coordinates, as a definition holds them. */
const listed = (found: PlaceFound, places: WeatherPlace[]) =>
  places.some((place) => coordinate(place.latitude) === coordinate(found.latitude) && coordinate(place.longitude) === coordinate(found.longitude));

/** A change of places being made: adding one or removing one, to the list `places`. */
export type ChangeWhat = { kind: "add" | "remove"; name: string; places: WeatherPlace[]; minutes: number; place: string };
export type Change =
  | { step: "idle" }
  | { step: "saving" | "trying" | "enabling"; what: ChangeWhat }
  | { step: "done"; what: ChangeWhat }
  | { step: "failed"; what: ChangeWhat; message: string; version: number | null; differs: boolean; waitUntil: number };
/** A trial's weather, shown for the version it was a trial of until Core has read it itself. */
export type Interim = { version: number; hash: string; body: unknown; observedAt: string };

/**
 * Changing a weather widget's places: the version made for the new list (once, kept for a retry), its offer checked
 * against what was shown, one trial under it, and the enable of it with that trial's ID.
 */
export function usePlaceChange(widget: BackgroundWidget, onChanged: () => void, onApplied: (what: ChangeWhat) => void) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const t = weatherText(language);
  const wt = widgetText(language);
  const [change, setChange] = useState<Change>({ step: "idle" });
  const [interim, setInterim] = useState<Interim | null>(null);
  const busy = useRef(false);
  // The version made for a list, by the list: a retry of the same change tries it again instead of making another.
  const made = useRef<{ key: string; version: number; hash: string } | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  async function apply(what: ChangeWhat) {
    if (busy.current) return;
    busy.current = true;
    const set = (next: Change) => live.current && setChange(next);
    const key = JSON.stringify([widget.id, what.places, what.minutes]);
    try {
      let version = made.current?.key === key ? made.current : null;
      if (!version) {
        set({ step: "saving", what });
        const base = await readVersion(widget.id, widget.enabled?.version ?? widget.latestVersion);
        if (!isWeather(base.spec)) throw new WidgetRefused(wt.reason("invalid_input"), "invalid_input", 400);
        const spec: WidgetSpec = { ...base.spec, source: { type: "weather", places: what.places } };
        const answer = await redraftWidget(widget.id, spec);
        version = { key, version: answer.version, hash: answer.hash };
        made.current = version;
      }
      set({ step: "trying", what });
      const shown = await readVersion(widget.id, version.version);
      const offer = shown.offer;
      if (!offer) throw new WidgetRefused(shown.offerError?.message ?? "", shown.offerError?.error ?? "offer_changed", 409);
      const flow = chainOffer(offer);
      if (!flow || !offerAsShown(offer, version, what.places, what.minutes)) {
        set({ step: "failed", what, message: t.offerDiffers, version: version.version, differs: true, waitUntil: 0 });
        return;
      }
      const trial = await tryVersion(widget.id, version.version, { hash: offer.hash, targets: offer.targets, account: offer.account,
        flowDigest: flow.flowDigest });
      if (!trial.ok || trial.error || !trial.snapshot || trial.stale || typeof trial.trialId !== "string" || !trial.trialId) {
        const retryAt = trial.retryAt ? Date.parse(trial.retryAt) : NaN;
        const why = trial.stale ? wt.reason("offer_changed") : wt.reason(trial.error ?? "connect");
        set({ step: "failed", what, version: version.version, differs: false, waitUntil: Number.isFinite(retryAt) ? retryAt : 0,
          message: Number.isFinite(retryAt) && trial.retryAt ? `${t.applyFailed(why)} ${t.waitUntil(absolute(trial.retryAt, time))}` : t.applyFailed(why) });
        return;
      }
      set({ step: "enabling", what });
      await enableOffer(widget.id, offer, { flowDigest: flow.flowDigest, trialId: trial.trialId });
      made.current = null;
      if (live.current) {
        setInterim({ version: version.version, hash: offer.hash, body: trial.snapshot, observedAt: trial.observedAt ?? new Date().toISOString() });
        setChange({ step: "done", what });
        onApplied(what);
      }
    } catch (failure) {
      const code = failure instanceof WidgetRefused ? failure.code : "";
      const seconds = failure instanceof WidgetRefused ? failure.message.match(/in (\d+) s/) : null;
      const until = failure instanceof WidgetRefused ? failure.message.match(/before (\S+)$/) : null;
      const untilAt = until ? Date.parse(until[1].replace(/;$/, "")) : NaN;
      const why = code ? wt.reason(code) : String((failure as Error)?.message ?? failure);
      const message = code === "cooldown" && seconds ? `${t.applyFailed(why)} ${wt.tryAgainIn(Number(seconds[1]))}`
        : code === "rate_limited" && until && Number.isFinite(untilAt) ? `${t.applyFailed(why)} ${t.waitUntil(absolute(until[1].replace(/;$/, ""), time))}`
          : t.applyFailed(why);
      const waitUntil = code === "cooldown" && seconds ? Date.now() + Number(seconds[1]) * 1000 : Number.isFinite(untilAt) ? untilAt : 0;
      set({ step: "failed", what, message, version: made.current?.version ?? null, differs: false, waitUntil });
    } finally {
      busy.current = false;
      // The list says what Core has now: the version made, or the one enabled.
      if (live.current) onChanged();
    }
  }

  // What came through is said a few seconds, as the card's other notes are; a failure stays until the next change.
  useEffect(() => {
    if (change.step !== "done") return;
    const timer = setTimeout(() => setChange((now) => (now === change ? { step: "idle" } : now)), 6000);
    return () => clearTimeout(timer);
  }, [change]);
  const retry = () => change.step === "failed" && void apply(change.what);
  const clear = () => setChange({ step: "idle" });
  const working = change.step === "saving" || change.step === "trying" || change.step === "enabling";
  return { change, interim, apply, retry, clear, working, h12: twelveHour(time) };
}

/** What a change is doing, or what came of it, and what can be done then. */
export function ChangeStatus({ t, change, onRetry, onReview }: { t: WeatherText; change: Change; onRetry: () => void; onReview: (version: number) => void }) {
  const [, setTick] = useState(0);
  const waitUntil = change.step === "failed" ? change.waitUntil : 0;
  useEffect(() => {
    if (waitUntil <= Date.now()) return;
    const timer = setTimeout(() => setTick((n) => n + 1), waitUntil - Date.now() + 50);
    return () => clearTimeout(timer);
  }, [waitUntil]);
  if (change.step === "idle") return null;
  if (change.step === "done") {
    return <p className="wx-change is-done" role="status">{change.what.kind === "add" ? t.applied(change.what.name) : t.removed(change.what.name)}</p>;
  }
  if (change.step !== "failed") {
    return (
      <p className="wx-change" role="status">
        <LoaderCircle size={13} className="spin" />{" "}
        {change.step === "saving" ? t.stepSaving : change.step === "enabling" ? t.stepEnabling
          : change.what.kind === "add" ? t.stepTrying(change.what.name) : t.stepTryingList}
      </p>
    );
  }
  const waiting = change.waitUntil > Date.now();
  return (
    <div className="wx-change is-failed" role="alert">
      <p>{change.message}</p>
      {change.version !== null && <p className="wx-s-hint">{t.stillDraft(change.version)}</p>}
      <div className="wx-confirm-actions">
        {!change.differs && (
          <button type="button" className="secondary-button" disabled={waiting} onClick={onRetry}>
            {t.tryAgain}
          </button>
        )}
        {change.version !== null && (
          <button type="button" className="quiet-button" onClick={() => onReview(change.version!)}>
            {t.openReview}
          </button>
        )}
      </div>
    </div>
  );
}

/** The search for a place: a name, sent only when the user presses Search, and what it found. */
export function PlaceSearch({ t, places, disabled, inputId, onPick, inputRef }: {
  t: WeatherText;
  places: WeatherPlace[];
  disabled: boolean;
  inputId: string;
  onPick: (found: PlaceFound) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const wt = widgetText(language);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ status: "idle" | "searching" | "short" | "none" | "failed"; message?: string } | { status: "found"; results: PlaceFound[] }>({ status: "idle" });
  const asked = useRef<AbortController | null>(null);
  useEffect(() => () => asked.current?.abort(), []);
  const full = places.length >= MAX_PLACES;

  async function search(event: FormEvent) {
    event.preventDefault();
    const name = query.trim();
    if ([...name].length < 2) {
      setFound({ status: "short" });
      return;
    }
    asked.current?.abort();
    const controller = new AbortController();
    asked.current = controller;
    setFound({ status: "searching" });
    try {
      const results = await searchPlaces(name, language === "zh-Hans" ? "zh" : "en", controller.signal);
      if (controller.signal.aborted) return;
      setFound(results.length ? { status: "found", results } : { status: "none" });
    } catch (failure) {
      if (controller.signal.aborted) return;
      setFound({ status: "failed", message: t.searchFailed(failure instanceof WidgetRefused ? wt.reason(failure.code) : String((failure as Error)?.message ?? failure)) });
    }
  }
  const h12 = twelveHour(time);
  const searching = found.status === "searching";
  return (
    <>
      <form className="wx-search" role="search" onSubmit={(event) => void search(event)}>
        <label className="wx-s-label" htmlFor={inputId}>{t.searchLabel}</label>
        <div className="wx-s-row">
          <input
            id={inputId}
            ref={inputRef}
            className="wx-input"
            type="search"
            autoComplete="off"
            maxLength={64}
            placeholder={t.searchPlaceholder}
            value={query}
            disabled={disabled || full}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="primary-button wx-search-button" disabled={disabled || full || searching}>
            {searching ? <LoaderCircle size={14} className="spin" /> : <WeatherIcon name="search" />}
            <span>{t.search}</span>
          </button>
        </div>
        <p className="wx-s-hint">{full ? t.full(MAX_PLACES) : t.searchHint}</p>
      </form>
      {found.status === "short" && <p className="wx-s-msg" role="status">{t.tooShort}</p>}
      {found.status === "none" && <p className="wx-s-msg" role="status">{t.noResults}</p>}
      {found.status === "searching" && <p className="wx-s-msg" role="status">{t.searching}</p>}
      {found.status === "failed" && <p className="wx-s-msg is-error" role="alert">{found.message}</p>}
      {found.status === "found" && (
        <>
          <p className="wx-s-msg" role="status">{t.results(found.results.length)}</p>
          <ul className="wx-results">
            {found.results.map((result, i) => {
              const added = listed(result, places);
              const region = [result.admin1, result.admin2, result.country].filter(Boolean).join(" · ");
              const meta = [
                result.population !== null ? t.population(t.populationNumber(result.population)) : null,
                t.localNow(zoneClock(Date.now() / 1000, result.timezone, language, h12)),
                `${coordinate(result.latitude)}, ${coordinate(result.longitude)}`,
              ].filter(Boolean).join(" · ");
              return (
                <li key={`${result.latitude},${result.longitude},${i}`}>
                  <button type="button" className="wx-result" disabled={added || disabled || full} onClick={() => onPick(result)}>
                    <span className="wx-r-name">
                      {result.name}
                      {region && <span className="wx-r-region">{region}</span>}
                    </span>
                    <span className="wx-r-meta">{added ? t.added : meta}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}

/** What adding or removing a place sends, before the user confirms it: the list's coordinates, to the one host, as
 * often as the widget reads. */
function Sends({ t, places, minutes }: { t: WeatherText; places: WeatherPlace[]; minutes: number }) {
  const sent = sentCoordinates(places);
  return (
    <dl className="wx-confirm-facts">
      <div>
        <dt>{t.sends}</dt>
        <dd>
          {t.sendsValue(places.length)}{" "}
          <code className="wx-sent">latitude={sent.latitude}&amp;longitude={sent.longitude}</code>
        </dd>
      </div>
      <div>
        <dt>{t.sendsTo}</dt>
        <dd><code>{WEATHER_HOST}</code></dd>
      </div>
      <div>
        <dt>{t.howOften}</dt>
        <dd>{t.howOftenValue(minutes, perDay(minutes))}</dd>
      </div>
    </dl>
  );
}

/** Adding a place found: where it is, what the new list sends, and the user's confirmation. */
export function PlaceConfirm({ t, found, places, minutes, busy, onConfirm, onBack }: {
  t: WeatherText;
  found: PlaceFound;
  places: WeatherPlace[];
  minutes: number;
  busy: boolean;
  onConfirm: (place: WeatherPlace) => void;
  onBack: () => void;
}) {
  const headingId = useId();
  const place = placeFrom(found, places);
  const next = [...places, place];
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => confirm.current?.focus(), []);
  return (
    <div className="wx-confirm" role="group" aria-labelledby={headingId}>
      <h4 id={headingId}>{t.confirmTitle(place.region ? `${place.name} · ${place.region}` : place.name)}</h4>
      <dl className="wx-confirm-facts">
        <div>
          <dt>{t.coordinates}</dt>
          <dd>{coordinate(place.latitude)}, {coordinate(place.longitude)}</dd>
        </div>
        <div>
          <dt>{t.timeZone}</dt>
          <dd>{place.timezone}</dd>
        </div>
      </dl>
      <Sends t={t} places={next} minutes={minutes} />
      <p className="wx-s-hint">{t.confirmNote}</p>
      <div className="wx-confirm-actions">
        <button ref={confirm} type="button" className="primary-button" disabled={busy} onClick={() => onConfirm(place)}>
          {t.confirmAdd}
        </button>
        <button type="button" className="quiet-button" disabled={busy} onClick={onBack}>
          {t.back}
        </button>
      </div>
    </div>
  );
}

/** A weather widget with no place yet: what it is, and the search to add the first. */
export function WeatherEmpty({ t, widget, minutes, change, onAdd, onRetry, onReview }: {
  t: WeatherText;
  widget: BackgroundWidget;
  minutes: number;
  change: ReturnType<typeof usePlaceChange>;
  onAdd: (place: WeatherPlace) => void;
  onRetry: () => void;
  onReview: (version: number) => void;
}) {
  const inputId = useId();
  const [picked, setPicked] = useState<PlaceFound | null>(null);
  const places = widget.weather?.places ?? [];
  return (
    <div className="wx-empty">
      <p className="wx-empty-title"><WeatherIcon name="pin" className="wx-empty-icon" />{t.emptyTitle}</p>
      <p className="wx-empty-body">{t.emptyBody}</p>
      {picked ? (
        <PlaceConfirm t={t} found={picked} places={places} minutes={minutes} busy={change.working}
          onConfirm={onAdd} onBack={() => setPicked(null)} />
      ) : (
        <PlaceSearch t={t} places={places} disabled={change.working} inputId={inputId} onPick={(found) => {
          change.clear();
          setPicked(found);
        }} />
      )}
      <ChangeStatus t={t} change={change.change} onRetry={onRetry} onReview={onReview} />
    </div>
  );
}

/**
 * The places panel, over the card: the search and the list, each place with Make default and Remove. Escape goes back
 * a step, or closes it; Tab stays inside it while it is open, and closed, focus goes back to what opened it.
 */
export function WeatherPlacesSheet({ t, widget, places, defaultId, minutes, change, canPause, onAdd, onRemove, onSetDefault, onRetry, onReview,
  onPause, onRemoveWidget, onClose }: {
  t: WeatherText;
  widget: BackgroundWidget;
  places: WeatherPlace[];
  defaultId: string | null;
  minutes: number;
  change: ReturnType<typeof usePlaceChange>;
  canPause: boolean;
  onAdd: (place: WeatherPlace) => void;
  onRemove: (place: WeatherPlace) => void;
  onSetDefault: (place: WeatherPlace) => Promise<string | null>;
  onRetry: () => void;
  onReview: (version: number) => void;
  onPause: () => void;
  onRemoveWidget: () => void;
  onClose: () => void;
}) {
  const headingId = useId();
  const inputId = useId();
  const sheet = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<PlaceFound | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [defaultError, setDefaultError] = useState("");
  const [settingDefault, setSettingDefault] = useState<string | null>(null);
  const language = useLanguage();
  const time = useTimeDisplay();
  const h12 = twelveHour(time);
  useEffect(() => {
    input.current?.focus();
  }, []);
  // A change that came through ends the confirmation it was asked from.
  useEffect(() => {
    if (change.change.step === "done") {
      setPicked(null);
      setRemoving(null);
    }
  }, [change.change.step]);
  // A removal asked: focus goes to its question; cancelled, back to that place's Remove.
  const removingWas = useRef<string | null>(null);
  useEffect(() => {
    const root = sheet.current;
    const row = (id: string) => root?.querySelector(`[data-place-row="${id}"]`);
    if (removing) row(removing)?.querySelector<HTMLElement>(".wx-m-confirm button")?.focus();
    else if (removingWas.current) row(removingWas.current)?.querySelector<HTMLElement>(".wx-m-actions button:last-child")?.focus();
    removingWas.current = removing;
  }, [removing]);
  // A control that goes with what it did (Make default, Remove, a confirmation) takes focus with it: keep focus in the
  // panel, so Escape and Tab still work there.
  useEffect(() => {
    const active = document.activeElement;
    if (sheet.current && (!active || active === document.body)) sheet.current.focus({ preventScroll: true });
  });
  const ordered = (() => {
    const first = places.find((place) => place.id === defaultId);
    return first ? [first, ...places.filter((place) => place !== first)] : places;
  })();

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (picked) setPicked(null);
      else if (removing) setRemoving(null);
      else onClose();
      return;
    }
    if (event.key !== "Tab" || !sheet.current) return;
    const all = [...sheet.current.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), a[href]")];
    if (!all.length) return;
    const first = all[0];
    const last = all[all.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === sheet.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  let body: ReactNode;
  if (picked) {
    body = <PlaceConfirm t={t} found={picked} places={places} minutes={minutes} busy={change.working}
      onConfirm={onAdd} onBack={() => setPicked(null)} />;
  } else {
    body = <PlaceSearch t={t} places={places} disabled={change.working} inputId={inputId} inputRef={input} onPick={(found) => {
      change.clear();
      setRemoving(null);
      setPicked(found);
    }} />;
  }
  return (
    <div className="wx-sheet" role="dialog" aria-modal="true" aria-labelledby={headingId} ref={sheet} tabIndex={-1} onKeyDown={keys}
      data-widget={widget.id}>
      <div className="wx-sheet-head">
        <h3 id={headingId}>{t.manage}</h3>
        <span className="wx-count">{t.count(places.length, MAX_PLACES)}</span>
        <button type="button" className="icon-button" aria-label={t.close} onClick={onClose}>
          <WeatherIcon name="x" />
        </button>
      </div>
      <div className="wx-sheet-body">
        {body}
        <ChangeStatus t={t} change={change.change} onRetry={onRetry} onReview={onReview} />
        {ordered.length > 0 && (
          <ul className="wx-m-list">
            {ordered.map((place) => {
              const isDefault = place.id === defaultId;
              const last = places.length === 1;
              const rest = places.filter((item) => item.id !== place.id);
              return (
                <li key={place.id} className={`wx-m-row${removing === place.id ? " is-removing" : ""}`} data-place-row={place.id}>
                  <div className="wx-m-place">
                    <span className="wx-m-name">
                      {place.name}
                      {isDefault && <span className="wx-badge">{t.isDefault}</span>}
                    </span>
                    <span className="wx-m-region">
                      {[place.region, t.localNow(zoneClock(Date.now() / 1000, place.timezone, language, h12))].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                  {removing === place.id ? (
                    <div className="wx-m-confirm" role="group" aria-label={t.removeTitle(place.name)}>
                      {last ? (
                        <>
                          <p>{t.lastPlace(place.name)}</p>
                          <div className="wx-confirm-actions">
                            {canPause && <button type="button" className="secondary-button" onClick={onPause}>{t.pauseWidget}</button>}
                            <button type="button" className="quiet-button danger-button" onClick={onRemoveWidget}>{t.removeWidget}</button>
                            <button type="button" className="quiet-button" onClick={() => setRemoving(null)}>{t.cancel}</button>
                          </div>
                        </>
                      ) : (
                        <>
                          <p>{t.removeConfirm(place.name, rest.length)}</p>
                          <Sends t={t} places={rest} minutes={minutes} />
                          <p className="wx-s-hint">{t.confirmNote}</p>
                          <div className="wx-confirm-actions">
                            <button type="button" className="quiet-button danger-button" disabled={change.working} onClick={() => onRemove(place)}>
                              {t.confirmRemove}
                            </button>
                            <button type="button" className="quiet-button" disabled={change.working} onClick={() => setRemoving(null)}>{t.cancel}</button>
                          </div>
                        </>
                      )}
                    </div>
                  ) : (
                    <div className="wx-m-actions">
                      {!isDefault && (
                        <button
                          type="button"
                          className="quiet-button"
                          aria-label={t.setDefaultLabel(place.name)}
                          disabled={settingDefault !== null}
                          onClick={async () => {
                            setSettingDefault(place.id);
                            setDefaultError("");
                            const failed = await onSetDefault(place);
                            setSettingDefault(null);
                            if (failed) setDefaultError(t.defaultFailed(failed));
                          }}
                        >
                          {settingDefault === place.id && <LoaderCircle size={13} className="spin" />} {t.setDefault}
                        </button>
                      )}
                      <button
                        type="button"
                        className="quiet-button"
                        aria-label={t.removeLabel(place.name)}
                        disabled={change.working}
                        onClick={() => {
                          setPicked(null);
                          change.clear();
                          setRemoving(place.id);
                        }}
                      >
                        <WeatherIcon name="x" /> {t.remove}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {defaultError && <p className="wx-s-msg is-error" role="alert">{defaultError}</p>}
        <p className="wx-s-hint">{t.defaultSynced}</p>
      </div>
    </div>
  );
}
