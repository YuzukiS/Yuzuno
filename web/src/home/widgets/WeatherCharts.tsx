/**
 * The weather widget's two charts (R-130, YN-309 design v2): the next 24 hours' temperature as one line, and their
 * precipitation, its chance above a line and its amount below it, apart. Each is a slider: a drag, a tap or ← → picks an
 * hour, which the line above it reads out, Home and End go to the ends and Escape back to the summary. A screen reader
 * hears each hour as the line says it, and a table of every hour under it.
 *
 * Every hour is the place's own (weather.ts): weekdays at its midnights, sunrise, sunset and the clocks changing in a
 * band under the line, where they cover no label and no point. A value not known breaks the line, or shows as a dashed
 * mark, and reads as not known; it is never drawn or read as 0.
 */
import { useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import {
  clockChange,
  dayKey,
  degrees,
  iconFor,
  millimetres,
  precipOutlook,
  precipSentence,
  sunEvents,
  sunIn,
  temperatureColour,
  type PlaceWeather,
  type WeatherHour,
} from "./weather";
import { WeatherIcon } from "./WeatherIcon";
import type { WeatherText } from "./weather-text";

/** How the hours shown are named: in a sentence (`name`, its weekday when on another day than the first), on the axis
 * (`short`), a moment's clock time and weekday in the place's zone, and a WMO code's words. */
export type Namer = {
  name: (i: number) => string;
  /** Hours `from` to `to` as one span: the day named once when both are on it. */
  span: (from: number, to: number) => string;
  short: (i: number) => string;
  clock: (second: number) => string;
  weekday: (second: number) => string;
  condition: (code: number | null) => string;
};

/** Where the hours sit across each chart, in % of its width (first, span), so the labels at both ends stay inside. */
const SPAN = { hours: [6, 88], precip: [5, 90] } as const;
const xAt = (i: number, n: number, [first, span]: readonly [number, number]) => first + (n > 1 ? (i / (n - 1)) * span : 0);
const fixed = (value: number) => value.toFixed(2);

/** The hour picked on a chart, and how it is picked: by pointer, keys or none. */
function useScrub(n: number) {
  const [picked, setPicked] = useState<number | null>(null);
  const dragging = useRef(false);
  const shown = picked !== null && picked < n ? picked : null;
  const at = (element: HTMLElement, clientX: number, span: readonly [number, number]) => {
    const box = element.getBoundingClientRect();
    if (!box.width) return 0;
    const share = (((clientX - box.left) / box.width) * 100 - span[0]) / span[1];
    return Math.max(0, Math.min(n - 1, Math.round(share * (n - 1))));
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
    let next: number | null | undefined;
    // With no hour picked the slider stands at the first, as its value says: an arrow moves on from there.
    if (step) next = Math.max(0, Math.min(n - 1, (shown ?? 0) + step));
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = n - 1;
    else if (event.key === "Escape" && shown !== null) next = null;
    if (next === undefined) return;
    event.preventDefault();
    // Escape on a chart clears the hour, and closes nothing around it.
    event.stopPropagation();
    setPicked(next);
  };
  const pointer = (span: readonly [number, number]) => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      dragging.current = true;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      event.currentTarget.focus({ preventScroll: true });
      setPicked(at(event.currentTarget, event.clientX, span));
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      if (dragging.current) setPicked(at(event.currentTarget, event.clientX, span));
    },
    onPointerUp: () => {
      dragging.current = false;
    },
    onPointerCancel: () => {
      dragging.current = false;
    },
  });
  return { shown, keys, pointer };
}

/** The axis under a chart: every third hour, the current one first. */
function Axis({ hours, span, namer }: { hours: WeatherHour[]; span: readonly [number, number]; namer: Namer }) {
  return (
    <div className="wx-axis" aria-hidden="true">
      {hours.map((_, i) => (i % 3 ? null : (
        <span key={i} style={{ left: `${fixed(xAt(i, hours.length, span))}%` }} className={i === 0 ? "is-now" : undefined}>
          {namer.short(i)}
        </span>
      )))}
    </div>
  );
}

/** A slider over a chart, with the line that reads it out above it. */
function Slider({ chart, label, n, shown, text, keys, pointer, children, readoutClass = "" }: {
  chart: "hours" | "precip";
  label: string;
  n: number;
  shown: number | null;
  text: string;
  keys: (event: KeyboardEvent<HTMLElement>) => void;
  pointer: ReturnType<ReturnType<typeof useScrub>["pointer"]>;
  children: ReactNode;
  readoutClass?: string;
}) {
  return (
    <>
      <p className={`wx-readout ${readoutClass}`.trim()} data-readout={chart} aria-hidden="true">
        {text}
      </p>
      <div
        className={`wx-scrub wx-${chart}-chart`}
        data-chart={chart}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, n - 1)}
        aria-valuenow={shown ?? 0}
        aria-valuetext={text}
        onKeyDown={keys}
        {...pointer}
      >
        {children}
      </div>
    </>
  );
}

/** Every hour as a row, for a screen reader. */
function HourTable({ t, hours, namer }: { t: WeatherText; hours: WeatherHour[]; namer: Namer }) {
  const [hour, weather, temperature, chance, amount] = t.hourColumns;
  return (
    <div className="sr-only">
      <table>
        <caption>{t.hourTable}</caption>
        <thead>
          <tr>
            <th scope="col">{hour}</th>
            <th scope="col">{weather}</th>
            <th scope="col">{temperature}</th>
            <th scope="col">{chance}</th>
            <th scope="col">{amount}</th>
          </tr>
        </thead>
        <tbody>
          {hours.map((item, i) => (
            <tr key={item.time}>
              <th scope="row">{namer.name(i)}</th>
              <td>{namer.condition(item.weatherCode)}</td>
              <td>{item.temperature === null ? t.missing : `${degrees(item.temperature)}C`}</td>
              <td>{item.precipitationProbability === null ? t.missing : `${item.precipitationProbability}%`}</td>
              <td>{item.precipitation === null ? t.missing : `${millimetres(item.precipitation)} mm`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The temperature line's scale: y in the plot's 0–50 box, warm at the top, the band under 33 left for the sun. */
function lineScale(hours: WeatherHour[]) {
  const known = hours.map((hour) => hour.temperature).filter((value): value is number => value !== null);
  const low = (known.length ? Math.min(...known) : 0) - 1;
  const high = (known.length ? Math.max(...known) : 0) + 1;
  return { low, high, y: (value: number) => 33 - ((value - low) / (high - low)) * 29 };
}

/** The sentence of one hour on the temperature chart: its time, weather and temperature, a chance worth saying, and the
 * clocks changing, sunrise or sunset within it. */
function hourLine(t: WeatherText, place: PlaceWeather, hours: WeatherHour[], i: number, namer: Namer): string {
  const hour = hours[i];
  let line = t.readHour(namer.name(i), namer.condition(hour.weatherCode), hour.temperature === null ? t.missing : degrees(hour.temperature));
  if ((hour.precipitationProbability ?? -1) >= 10) line += ` · ${t.readChance(`${hour.precipitationProbability}%`)}`;
  const moved = clockChange(hours, i, place.timezone);
  if (moved) line += ` · ${t.clockChange(namer.name(i), moved > 0).replace(/[。.]$/, "")}`;
  for (const sun of sunIn(place, hour)) line += ` · ${t[sun.kind]} ${namer.clock(sun.at)}`;
  return line;
}

/** The temperature chart's summary: the highest and lowest of the hours and when, and the clocks changing in words. */
function hoursSummary(t: WeatherText, place: PlaceWeather, hours: WeatherHour[], namer: Namer): string {
  const known = hours.map((hour, i) => [hour.temperature, i] as const).filter((pair): pair is readonly [number, number] => pair[0] !== null);
  if (!known.length) return t.hoursUnknown;
  const high = known.reduce((a, b) => (b[0] > a[0] ? b : a));
  const low = known.reduce((a, b) => (b[0] < a[0] ? b : a));
  let tail: string | null = null;
  for (let i = 1; i < hours.length && tail === null; i++) {
    const moved = clockChange(hours, i, place.timezone);
    if (moved) tail = t.clockChange(namer.name(i), moved > 0);
  }
  return t.hoursSummary(degrees(high[0]), namer.name(high[1]), degrees(low[0]), namer.name(low[1]), tail);
}

/** The next 24 hours' temperature, one line on one scale, every third hour's icon and value over it. */
export function HoursChart({ t, place, hours, namer }: { t: WeatherText; place: PlaceWeather; hours: WeatherHour[]; namer: Namer }) {
  const gradient = useId();
  const n = hours.length;
  const { shown, keys, pointer } = useScrub(n);
  const span = SPAN.hours;
  const scale = lineScale(hours);
  const points = hours.map((hour, i) => (hour.temperature === null ? null : ([xAt(i, n, span), scale.y(hour.temperature)] as const)));
  let line = "";
  let pen = false;
  for (const point of points) {
    if (!point) {
      pen = false;
      continue;
    }
    line += `${pen ? "L" : "M"}${fixed(point[0])} ${fixed(point[1])} `;
    pen = true;
  }
  const runs: (readonly [number, number])[][] = [];
  let run: (readonly [number, number])[] = [];
  for (const point of points) {
    if (point) run.push(point);
    else {
      if (run.length > 1) runs.push(run);
      run = [];
    }
  }
  if (run.length > 1) runs.push(run);
  const area = runs.map((part) => `M${fixed(part[0][0])} 50 ${part.map((p) => `L${fixed(p[0])} ${fixed(p[1])}`).join(" ")} L${fixed(part[part.length - 1][0])} 50 Z`).join(" ");
  const suns = sunEvents(place, hours).map((sun) => ({ ...sun, x: span[0] + (n > 1 ? (sun.position / (n - 1)) * span[1] : 0) }));
  const marks: ReactNode[] = [];
  hours.forEach((hour, i) => {
    if (!i) return;
    if (dayKey(hour.time * 1000, place.timezone) !== dayKey(hours[i - 1].time * 1000, place.timezone)) {
      marks.push(
        <i key={`d${i}`} className="wx-h-day" style={{ left: `${fixed(xAt(i, n, span))}%` }}>
          <b>{namer.weekday(hour.time)}</b>
        </i>,
      );
    }
    const moved = clockChange(hours, i, place.timezone);
    if (!moved) return;
    // The chip shares the band under the line with sunrise and sunset: it goes to the side with more room.
    const x = (xAt(i - 1, n, span) + xAt(i, n, span)) / 2;
    const right = Math.min(span[0] + span[1], ...suns.map((sun) => sun.x).filter((sx) => sx > x)) - x;
    const left = x - Math.max(span[0], ...suns.map((sun) => sun.x).filter((sx) => sx < x));
    marks.push(
      <i key={`c${i}`} className={`wx-h-dst${right >= left ? "" : " is-left"}`} style={{ left: `${fixed(x)}%` }}>
        <b>{t.clockChip(moved > 0)}</b>
      </i>,
    );
  });
  for (const sun of suns) {
    marks.push(
      <i key={`s${sun.at}`} className="wx-h-sun" data-sun={sun.kind} style={{ left: `${fixed(sun.x)}%` }}>
        <WeatherIcon name={sun.kind} />
      </i>,
    );
  }
  const every3 = hours.map((hour, i) => [hour, i] as const).filter(([, i]) => i % 3 === 0);
  const picked = shown !== null ? points[shown] : null;
  const text = shown === null ? hoursSummary(t, place, hours, namer) : hourLine(t, place, hours, shown, namer);
  return (
    <>
      <Slider chart="hours" label={t.chartHours} n={n} shown={shown} text={text} keys={keys} pointer={pointer(span)}>
        <div className="wx-h-icons" aria-hidden="true">
          {every3.map(([hour, i]) => (
            <span key={i} style={{ left: `${fixed(xAt(i, n, span))}%` }}>
              <WeatherIcon name={iconFor(hour.weatherCode, hour.isDay)} className="wx-h-icon" />
            </span>
          ))}
        </div>
        <div className="wx-h-temps" aria-hidden="true">
          {every3.map(([hour, i]) => (
            <span key={i} style={{ left: `${fixed(xAt(i, n, span))}%` }} className={hour.temperature === null ? "is-missing" : undefined}>
              {degrees(hour.temperature)}
            </span>
          ))}
        </div>
        <div className="wx-h-plot" aria-hidden="true">
          <svg viewBox="0 0 100 50" preserveAspectRatio="none" focusable="false">
            <defs>
              <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" y1={fixed(scale.y(scale.high))} x2="0" y2={fixed(scale.y(scale.low))}>
                <stop offset="0" stopColor={temperatureColour(scale.high)} />
                <stop offset="1" stopColor={temperatureColour(scale.low)} />
              </linearGradient>
            </defs>
            <path className="wx-h-area" d={area} />
            <path className="wx-h-line" d={line.trim()} stroke={`url(#${gradient})`} />
          </svg>
          {marks}
          {picked && shown !== null && <b className="wx-h-dot" style={{ left: `${fixed(picked[0])}%`, top: `${fixed(picked[1] * 2)}%` }} />}
        </div>
        <Axis hours={hours} span={span} namer={namer} />
        {shown !== null && <i className="wx-sel" aria-hidden="true" style={{ left: `${fixed(xAt(shown, n, span))}%` }} />}
      </Slider>
      <HourTable t={t} hours={hours} namer={namer} />
    </>
  );
}

/** The sentence of one hour on the precipitation chart: its chance and its amount, apart, and the clocks changing. */
function precipLine(t: WeatherText, place: PlaceWeather, hours: WeatherHour[], i: number, namer: Namer): string {
  const hour = hours[i];
  let line = t.readPrecip(namer.name(i), hour.precipitationProbability === null ? t.missing : `${hour.precipitationProbability}%`,
    hour.precipitation === null ? t.missing : `${millimetres(hour.precipitation)} mm`);
  const moved = clockChange(hours, i, place.timezone);
  if (moved) line += ` · ${t.clockChange(namer.name(i), moved > 0).replace(/[。.]$/, "")}`;
  return line;
}

/** The next 24 hours' precipitation: each hour's chance up from a line and its amount down from it, on scales of their
 * own, and each day's chance and amount under them. */
export function PrecipChart({ t, place, hours, days, namer }: {
  t: WeatherText;
  place: PlaceWeather;
  hours: WeatherHour[];
  days: { name: string; label: string; chance: number | null; amount: number | null }[];
  namer: Namer;
}) {
  const n = hours.length;
  const { shown, keys, pointer } = useScrub(n);
  const span = SPAN.precip;
  const most = Math.max(1, ...hours.map((hour) => hour.precipitation ?? 0));
  const outlook = precipOutlook(hours);
  const text = shown === null ? precipSentence(t, outlook, namer) : precipLine(t, place, hours, shown, namer);
  return (
    <div className="wx-pgrid">
      <div className="wx-caps is-hours" aria-hidden="true">
        <span className="c-pop">{t.capChance}</span>
        <span className="c-mm">{t.capAmount}</span>
      </div>
      <div className="wx-pchart">
        <Slider chart="precip" label={t.chartPrecip} n={n} shown={shown} text={text} keys={keys} pointer={pointer(span)}
          readoutClass={outlook.kind === "wet" ? "has-precip" : ""}>
          <div className="wx-p-up" aria-hidden="true">
            {hours.map((hour, i) => {
              const left = `${fixed(xAt(i, n, span))}%`;
              const value = hour.precipitationProbability;
              if (value === null) return <i key={i} className="is-missing" style={{ left }} />;
              return value > 0 ? <i key={i} className={value < 10 ? "is-low" : undefined} style={{ left, height: `${Math.max(4, value)}%` }} /> : null;
            })}
          </div>
          <div className="wx-p-down" aria-hidden="true">
            {hours.map((hour, i) => {
              const left = `${fixed(xAt(i, n, span))}%`;
              const value = hour.precipitation;
              if (value === null) return <i key={i} className="is-missing" style={{ left }} />;
              return value > 0 ? <i key={i} style={{ left, height: `${Math.max(10, Math.round((value / most) * 100))}%` }} /> : null;
            })}
          </div>
          <Axis hours={hours} span={span} namer={namer} />
          {shown !== null && <i className="wx-sel" aria-hidden="true" style={{ left: `${fixed(xAt(shown, n, span))}%` }} />}
        </Slider>
      </div>
      <div className="wx-caps is-days" aria-hidden="true">
        <span>{t.capDaily}</span>
        <span className="c-pop">{t.capChance}</span>
        <span className="c-mm">{t.capAmount}</span>
      </div>
      <ol className="wx-p-days">
        {days.map((day) => (
          <li key={day.name} aria-label={day.label}>
            <span className="wx-pd-name" aria-hidden="true">{day.name}</span>
            <span className={`wx-pd-pop${day.chance === null ? " is-missing" : day.chance < 10 ? " is-zero" : ""}`} aria-hidden="true">
              {day.chance === null ? "—" : `${day.chance}%`}
            </span>
            <span className={`wx-pd-mm${day.amount === null ? " is-missing" : day.amount === 0 ? " is-zero" : ""}`} aria-hidden="true">
              {day.amount === null ? "—" : millimetres(day.amount)}
            </span>
          </li>
        ))}
      </ol>
      <HourTable t={t} hours={hours} namer={namer} />
    </div>
  );
}
