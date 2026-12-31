/**
 * A weather widget's views on its Home card (R-130, YN-309 design v2): the user's places as tabs, and five views of the
 * one picked on one carousel, swiped or picked from the tabs under it: now, the next 24 hours, 7 days, precipitation
 * and details. Always °C, every time in the place's own zone.
 *
 * It shows only what Core kept (the snapshot, weather.rs `map`), each place by its id: switching places or views reads
 * nothing and sends nothing, and keeps the view. A place the snapshot doesn't name says so instead of showing another's.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useLanguage, type Language } from "../../i18n";
import { useTimeDisplay, type TimeDisplay } from "../../time-preferences";
import {
  beaufort,
  compass,
  dayKey,
  dayOf,
  dayScale,
  daysFrom,
  degrees,
  hoursFrom,
  iconFor,
  millimetres,
  precipOutlook,
  precipShort,
  temperatureColour,
  todayOf,
  toneOf,
  uvBand,
  weatherBody,
  zoneParts,
  KNOWN_CODES,
  type PlaceWeather,
  type WeatherDay,
  type WeatherHour,
} from "./weather";
import { HoursChart, PrecipChart, type Namer } from "./WeatherCharts";
import { WeatherIcon } from "./WeatherIcon";
import { weatherText, type WeatherText } from "./weather-text";
import type { WeatherPlace } from "./widget-api";
import "./weather.css";

const VIEWS = ["now", "hours", "days", "precip", "more"] as const;

/** Whether times are shown on a 12-hour clock: as the user set it, else as this browser's own clock is. */
export function twelveHour(time: TimeDisplay): boolean {
  if (time.clock === "h12") return true;
  if (time.clock === "h24") return false;
  const cycle = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle;
  return cycle === "h11" || cycle === "h12";
}

const clockFormats = new Map<string, Intl.DateTimeFormat>();
/** A moment's clock time in `zone`, on the clock the user reads. */
export function zoneClock(second: number, zone: string, language: Language, h12: boolean): string {
  const key = `${language} ${zone} ${h12}`;
  let format = clockFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(language === "zh-Hans" ? "zh-CN" : "en-US", { timeZone: zone, hour: "2-digit", minute: "2-digit",
      hourCycle: h12 ? "h12" : "h23" });
    clockFormats.set(key, format);
  }
  return format.format(new Date(second * 1000));
}

/** How a place's hours are named, in its own zone. */
export function namerFor(t: WeatherText, zone: string, hours: WeatherHour[], language: Language, h12: boolean): Namer {
  const first = hours.length ? dayKey(hours[0].time * 1000, zone) : 0;
  const weekday = (second: number) => t.weekdays[zoneParts(second * 1000, zone).weekday] ?? "";
  const name = (i: number) => {
    if (i === 0) return t.now;
    const hour = hours[i];
    if (!hour) return "";
    const label = t.hourName(zoneParts(hour.time * 1000, zone).hour, h12);
    return dayKey(hour.time * 1000, zone) === first ? label : t.onDay(weekday(hour.time), label);
  };
  return {
    name,
    span: (from, to) => {
      const a = hours[from];
      const b = hours[to];
      if (to <= from || !a || !b) return name(from);
      const day = dayKey(a.time * 1000, zone);
      if (from === 0 || day !== dayKey(b.time * 1000, zone)) return t.range({ from: name(from), to: name(to) });
      return t.hourSpan(day === first ? null : weekday(a.time), zoneParts(a.time * 1000, zone).hour, zoneParts(b.time * 1000, zone).hour, h12);
    },
    short: (i) => (i === 0 ? t.now : hours[i] ? t.hourShort(zoneParts(hours[i].time * 1000, zone).hour, h12) : ""),
    clock: (second) => zoneClock(second, zone, language, h12),
    weekday,
    condition: (code) => (code === null || !KNOWN_CODES.has(code) ? t.conditionUnknown : t.conditions[code] ?? t.conditionUnknown),
  };
}

/** The places in the order their tabs show them: the default first, then the others as the user listed them. */
export const orderedPlaces = (places: WeatherPlace[], defaultId: string | null) => {
  const first = places.find((place) => place.id === defaultId);
  return first ? [first, ...places.filter((place) => place !== first)] : places;
};

export function WeatherWidget({
  places,
  defaultId,
  body,
  now,
  selected,
  onSelect,
  onAdd,
  addDisabled = false,
}: {
  places: WeatherPlace[];
  defaultId: string | null;
  /** The snapshot Core kept (or a trial's, until Core's first read). */
  body: unknown;
  /** The minute shown, as Home ticks it. */
  now: number;
  /** The place shown, as the card keeps it. */
  selected: string;
  onSelect: (id: string) => void;
  /** Open the place search. */
  onAdd: () => void;
  addDisabled?: boolean;
}) {
  const language = useLanguage();
  const t = weatherText(language);
  const time = useTimeDisplay();
  const h12 = twelveHour(time);
  const domId = useId();
  const [view, setView] = useState(0);
  const track = useRef<HTMLDivElement>(null);
  const lastTrack = useRef<HTMLDivElement | null>(null);
  const settling = useRef<number | null>(null);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tabs = useRef<HTMLDivElement>(null);
  const viewTabs = useRef<HTMLDivElement>(null);
  const shown = orderedPlaces(places, defaultId);
  const place = shown.find((item) => item.id === selected) ?? shown[0];
  const data = useMemo(() => weatherBody(body), [body]);
  const weather = place && data ? data.get(place.id) ?? null : null;

  // The carousel follows the view picked; a swipe (or a trackpad) moves the view to where it comes to rest.
  useEffect(() => {
    const element = track.current;
    if (!element) return;
    // A carousel just drawn (another place) is put on the view at once; one already there moves to it.
    const fresh = element !== lastTrack.current;
    lastTrack.current = element;
    const left = view * element.clientWidth;
    if (Math.abs(element.scrollLeft - left) < 1) return;
    const smooth = !fresh && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    settling.current = view;
    if (typeof element.scrollTo === "function") element.scrollTo({ left, behavior: smooth ? "smooth" : "auto" });
    else element.scrollLeft = left;
  }, [view, weather?.id]);
  useEffect(() => () => clearTimeout(scrollTimer.current), []);
  function onTrackScroll() {
    const element = track.current;
    if (!element || !element.clientWidth) return;
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => {
      const rest = Math.max(0, Math.min(VIEWS.length - 1, Math.round(element.scrollLeft / element.clientWidth)));
      if (settling.current !== null && rest !== settling.current) return;
      settling.current = null;
      setView(rest);
    }, 90);
  }

  function cityKeys(event: KeyboardEvent<HTMLButtonElement>, i: number) {
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: shown.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = shown[(to + shown.length) % shown.length];
    onSelect(next.id);
    // A place's id is of a-z, 0-9 and - only (spec.rs `Place`).
    tabs.current?.querySelector<HTMLElement>(`[data-place="${next.id}"]`)?.focus();
  }
  function viewKeys(event: KeyboardEvent<HTMLButtonElement>, i: number) {
    const n = VIEWS.length;
    const to = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    setView(to);
    viewTabs.current?.querySelector<HTMLElement>(`[data-view="${to}"]`)?.focus();
  }

  const panelId = `${domId}-panel`;
  return (
    <div className="wx" data-weather-place={place?.id}>
      <div className="wx-tabs-row">
        <div className="wx-tabs" role="tablist" aria-label={t.cities} ref={tabs}>
          {shown.map((item, i) => {
            const on = item.id === place?.id;
            const temperature = data?.get(item.id)?.current.temperature ?? null;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                className="wx-tab"
                id={`${domId}-tab-${i}`}
                data-place={item.id}
                aria-selected={on}
                aria-controls={panelId}
                tabIndex={on ? 0 : -1}
                onClick={() => onSelect(item.id)}
                onKeyDown={(event) => cityKeys(event, i)}
              >
                <span className="wx-tab-name">{item.name}</span>
                <span className="wx-tab-temp">{data?.has(item.id) ? degrees(temperature) : "…"}</span>
                {item.id === defaultId && (
                  <span className="wx-tab-default">
                    <span className="sr-only">{t.defaultCity}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <button type="button" className="wx-tab-add" aria-label={t.add} disabled={addDisabled} onClick={onAdd}>
          <WeatherIcon name="plus" />
        </button>
      </div>
      <div className="wx-panel" role="tabpanel" id={panelId} aria-labelledby={`${domId}-tab-${Math.max(0, shown.indexOf(place))}`}>
        {!data ? (
          <p className="wx-note" role="status">{t.unreadable}</p>
        ) : !weather || !place ? (
          <p className="wx-note" role="status">{t.placeMissing(place?.name ?? "")}</p>
        ) : (
          <Views
            key={weather.id}
            t={t}
            place={place}
            weather={weather}
            now={now}
            language={language}
            h12={h12}
            view={view}
            setView={setView}
            domId={domId}
            track={track}
            viewTabs={viewTabs}
            onTrackScroll={onTrackScroll}
            viewKeys={viewKeys}
          />
        )}
      </div>
    </div>
  );
}

function Views({ t, place, weather, now, language, h12, view, setView, domId, track, viewTabs, onTrackScroll, viewKeys }: {
  t: WeatherText;
  place: WeatherPlace;
  weather: PlaceWeather;
  now: number;
  language: Language;
  h12: boolean;
  view: number;
  setView: (view: number) => void;
  domId: string;
  track: RefObject<HTMLDivElement | null>;
  viewTabs: RefObject<HTMLDivElement | null>;
  onTrackScroll: () => void;
  viewKeys: (event: KeyboardEvent<HTMLButtonElement>, i: number) => void;
}) {
  const zone = weather.timezone;
  const hours = hoursFrom(weather, now);
  const days = daysFrom(weather, now);
  const today = todayOf(weather, now);
  const namer = namerFor(t, zone, hours, language, h12);
  const todayKey = dayKey(now, zone);
  const dayName = (day: WeatherDay) => (dayOf(day, zone) === todayKey ? t.today : namer.weekday(day.time + 6 * 3600));
  const current = weather.current;
  const panes = [
    <NowView key="now" t={t} place={place} weather={weather} hours={hours} today={today} now={now} namer={namer} />,
    hours.length > 1 ? <HoursChart key="hours" t={t} place={weather} hours={hours} namer={namer} /> : <p key="hours" className="wx-note">{t.fewHours}</p>,
    <DaysView key="days" t={t} days={days} current={current.temperature} dayName={dayName} namer={namer} />,
    hours.length > 1 ? (
      <PrecipChart
        key="precip"
        t={t}
        place={weather}
        hours={hours}
        namer={namer}
        days={days.map((day) => {
          const name = dayName(day);
          const chance = day.precipitationProbabilityMax;
          const amount = day.precipitationSum;
          return { name, chance, amount,
            label: t.dayPrecip(name, chance === null ? t.missing : `${chance}%`, amount === null ? t.missing : `${millimetres(amount)} mm`) };
        })}
      />
    ) : <p key="precip" className="wx-note">{t.fewHours}</p>,
    <DetailsView key="more" t={t} weather={weather} today={today} namer={namer} />,
  ];
  return (
    <>
      <div className="wx-track" ref={track} onScroll={onTrackScroll}>
        {panes.map((pane, k) => (
          <section
            key={VIEWS[k]}
            className={`wx-pane is-${VIEWS[k]}`}
            role="tabpanel"
            id={`${domId}-view-${VIEWS[k]}`}
            aria-labelledby={`${domId}-viewtab-${VIEWS[k]}`}
            data-tone={k === 0 ? toneOf(current.weatherCode, current.isDay) : undefined}
            inert={k !== view}
          >
            {pane}
          </section>
        ))}
      </div>
      <div className="wx-views" role="tablist" aria-label={t.viewsLabel} ref={viewTabs}>
        {VIEWS.map((name, i) => (
          <button
            key={name}
            type="button"
            role="tab"
            className="wx-view-tab"
            id={`${domId}-viewtab-${name}`}
            data-view={i}
            aria-controls={`${domId}-view-${name}`}
            aria-selected={i === view}
            tabIndex={i === view ? 0 : -1}
            onClick={() => setView(i)}
            onKeyDown={(event) => viewKeys(event, i)}
          >
            {t.views[i]}
          </button>
        ))}
      </div>
    </>
  );
}

function NowView({ t, place, weather, hours, today, now, namer }: {
  t: WeatherText;
  place: WeatherPlace;
  weather: PlaceWeather;
  hours: WeatherHour[];
  today: WeatherDay | null;
  now: number;
  namer: Namer;
}) {
  const current = weather.current;
  const condition = namer.condition(current.weatherCode);
  const outlook = precipOutlook(hours);
  const summary = precipShort(t, outlook, namer.name);
  const temperature = current.temperature === null ? null : Math.round(current.temperature);
  return (
    <>
      <p className="wx-place">
        <span className="wx-city">{place.name}</span>
        {place.region && <span className="wx-region">{place.region}</span>}
        <span className="wx-local">{t.local(namer.clock(now / 1000), namer.weekday(now / 1000))}</span>
      </p>
      <div className="wx-now-main">
        <div className="wx-now-temp">
          <WeatherIcon name={iconFor(current.weatherCode, current.isDay)} className="wx-now-icon" label={condition} />
          <span className="wx-temp" role="img" aria-label={temperature === null ? t.missing : t.degreesLabel(String(temperature))}>
            {temperature === null ? "—" : temperature}
            <span className="wx-temp-unit" aria-hidden="true">°C</span>
          </span>
        </div>
        <div className="wx-now-side">
          <p className="wx-cond">{condition}</p>
          <p className="wx-hilo">
            <span>{t.high(degrees(today?.temperatureMax ?? null))}</span>
            <span>{t.low(degrees(today?.temperatureMin ?? null))}</span>
          </p>
          <p className="wx-hilo wx-feels">{t.feels(degrees(current.apparentTemperature))}</p>
        </div>
      </div>
      {hours.length > 1 ? (
        <ol className="wx-next" aria-label={t.nextHours}>
          {hours.slice(0, 6).map((hour, i) => (
            <li key={hour.time} aria-label={t.readHour(namer.name(i), namer.condition(hour.weatherCode),
              hour.temperature === null ? t.missing : degrees(hour.temperature))}>
              <span className="wx-n-time" aria-hidden="true">{namer.short(i)}</span>
              <WeatherIcon name={iconFor(hour.weatherCode, hour.isDay)} className="wx-n-icon" />
              <span className={`wx-n-temp${hour.temperature === null ? " is-missing" : ""}`} aria-hidden="true">{degrees(hour.temperature)}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="wx-note">{t.fewHours}</p>
      )}
      <p className={`wx-summary${outlook.kind === "wet" ? " has-precip" : ""}`} data-precip={outlook.kind}>
        <WeatherIcon name={outlook.kind === "wet" ? "droplet" : outlook.kind === "none" ? "sun" : "alert"} className="wx-sum-icon" />
        <span>{summary}</span>
      </p>
    </>
  );
}

function DaysView({ t, days, current, dayName, namer }: {
  t: WeatherText;
  days: WeatherDay[];
  current: number | null;
  dayName: (day: WeatherDay) => string;
  namer: Namer;
}) {
  if (!days.length) return <p className="wx-note">{t.noDays}</p>;
  const scale = dayScale(days, current);
  const share = (value: number) => (scale ? ((value - scale.low) / (scale.high - scale.low)) * 100 : 0);
  return (
    <ol className="wx-day-list">
      {days.map((day, k) => {
        const name = dayName(day);
        const condition = namer.condition(day.weatherCode);
        const chance = day.precipitationProbabilityMax;
        const low = day.temperatureMin;
        const high = day.temperatureMax;
        const label = t.dayLabel(name, condition, chance === null ? t.missing : `${chance}%`,
          day.precipitationSum === null ? t.missing : `${millimetres(day.precipitationSum)} mm`,
          low === null ? t.missing : t.degreesLabel(String(Math.round(low))), high === null ? t.missing : t.degreesLabel(String(Math.round(high))));
        return (
          <li key={day.time} className="wx-day" aria-label={label}>
            <span className="wx-d-name" aria-hidden="true">{name}</span>
            <WeatherIcon name={iconFor(day.weatherCode, true)} className="wx-d-icon" />
            <span className={`wx-d-pop${chance === null ? " is-missing" : ""}`} aria-hidden="true">
              {chance === null ? "—" : chance >= 10 ? `${chance}%` : ""}
            </span>
            <span className="wx-d-min" aria-hidden="true">{degrees(low)}</span>
            <span className="wx-d-track" aria-hidden="true">
              {low !== null && high !== null && scale && (
                <i
                  className="wx-d-fill"
                  style={{
                    left: `${share(low).toFixed(1)}%`,
                    right: `${(100 - share(high)).toFixed(1)}%`,
                    background: `linear-gradient(90deg, ${temperatureColour(low)}, ${temperatureColour((low + high) / 2)}, ${temperatureColour(high)})`,
                  }}
                />
              )}
              {k === 0 && current !== null && scale && name === t.today && <b className="wx-d-dot" style={{ left: `${share(current).toFixed(1)}%` }} />}
            </span>
            <span className="wx-d-max" aria-hidden="true">{degrees(high)}</span>
          </li>
        );
      })}
    </ol>
  );
}

function DetailsView({ t, weather, today, namer }: { t: WeatherText; weather: PlaceWeather; today: WeatherDay | null; namer: Namer }) {
  const current = weather.current;
  const speed = current.windSpeed;
  const direction = current.windDirection;
  const gusts = current.windGusts;
  const windParts = [
    direction === null ? null : t.directions[compass(direction)],
    speed === null ? null : t.force(beaufort(speed)),
    gusts === null ? null : t.gusts(`${Math.round(gusts)} km/h`),
  ].filter((part): part is string => part !== null);
  const uv = current.uvIndex;
  const band = uv === null ? null : uvBand(uv);
  const todayUv = today?.uvIndexMax ?? null;
  const rise = today?.sunrise ?? null;
  const set = today?.sunset ?? null;
  const daylight = rise !== null && set !== null && set > rise ? Math.round((set - rise) / 60) : null;
  const riseText = rise === null ? "—" : namer.clock(rise);
  const setText = set === null ? "—" : namer.clock(set);
  return (
    <div className="wx-tiles">
      <div className="wx-tile">
        <p className="wx-t-label"><WeatherIcon name="wind" className="wx-t-icon" />{t.wind}</p>
        <p className="wx-t-value">
          {speed === null ? "—" : Math.round(speed)}
          <small> km/h</small>
          {direction !== null && speed !== null && (
            <span className="wx-wind-dir" style={{ transform: `rotate(${(direction + 180) % 360}deg)` }} aria-hidden="true">
              <WeatherIcon name="arrow" />
            </span>
          )}
        </p>
        <p className="wx-t-sub">{windParts.join(" · ")}</p>
      </div>
      <div className="wx-tile">
        <p className="wx-t-label"><WeatherIcon name="droplet" className="wx-t-icon" />{t.humidity}</p>
        <p className="wx-t-value">
          {current.humidity === null ? "—" : Math.round(current.humidity)}
          <small>%</small>
        </p>
        <p className="wx-t-sub">{t.humidityNote}</p>
      </div>
      <div className="wx-tile">
        <p className="wx-t-label"><WeatherIcon name="uv" className="wx-t-icon" />{t.uv}</p>
        <p className="wx-t-value">
          {uv === null ? "—" : Math.round(uv)}
          <small> {band === null ? t.missing : t.uvBands[band]}</small>
        </p>
        <span className="wx-uv-scale" aria-hidden="true">
          {uv !== null && <b style={{ left: `${Math.min(100, (uv / 11) * 100).toFixed(1)}%` }} />}
        </span>
        <p className="wx-t-sub">{t.uvTodayMax(todayUv === null ? "—" : `${Math.round(todayUv)} · ${t.uvBands[uvBand(todayUv)]}`)}</p>
      </div>
      <div className="wx-tile">
        <p className="wx-t-label"><WeatherIcon name="sunrise" className="wx-t-icon" />{t.sun}</p>
        <p className="wx-t-value wx-t-sun" role="img" aria-label={t.sunPair(riseText, setText)}>
          <span><WeatherIcon name="sunrise" className="wx-sun-i" />{riseText}</span>
          <span><WeatherIcon name="sunset" className="wx-sun-i" />{setText}</span>
        </p>
        <p className="wx-t-sub">{daylight === null ? "" : t.daylight(Math.floor(daylight / 60), daylight % 60)}</p>
      </div>
    </div>
  );
}

/** A weather trial's answer, as the review shows it before the user enables it: each place it names, now and today. */
export function WeatherTrial({ body, places, now }: { body: unknown; places: WeatherPlace[]; now: number }) {
  const language = useLanguage();
  const t = weatherText(language);
  const h12 = twelveHour(useTimeDisplay());
  const data = weatherBody(body);
  if (!data) return <p className="wx-note">{t.unreadable}</p>;
  return (
    <ul className="wx wx-trial">
      {places.map((place) => {
        const weather = data.get(place.id);
        if (!weather) return <li key={place.id} data-place={place.id}>{t.placeMissing(place.name)}</li>;
        const namer = namerFor(t, weather.timezone, hoursFrom(weather, now), language, h12);
        const today = todayOf(weather, now);
        const current = weather.current;
        return (
          <li key={place.id} data-place={place.id}>
            <WeatherIcon name={iconFor(current.weatherCode, current.isDay)} className="wx-trial-icon" />
            <span className="wx-trial-name">{place.name}</span>{" "}
            <span className="wx-trial-now">
              {namer.condition(current.weatherCode)} · {current.temperature === null ? "—" : `${Math.round(current.temperature)}°C`}
            </span>{" "}
            <span className="wx-trial-day">
              {t.high(degrees(today?.temperatureMax ?? null))} · {t.low(degrees(today?.temperatureMin ?? null))}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
