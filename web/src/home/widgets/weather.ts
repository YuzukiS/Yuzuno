/**
 * A weather widget's snapshot as Home reads it (R-130, YN-309 design v2): Core's typed body (weather.rs `map`), each
 * place's current conditions, hours and days, and what the views work out of them. Pure: no request, no storage, no
 * clock but the one passed in.
 *
 * - **In the place's own time.** Every time is a Unix second; hours, days, weekdays, midnight and the clocks changing
 *   are read in the place's IANA time zone (`Intl`), as Open-Meteo advises for `timeformat=unixtime`, so a day of 23
 *   or 25 hours and a zone half an hour off UTC show as they are.
 * - **Missing is missing.** A value Core kept as `null` is never taken as 0: it shows as not known, a line breaks
 *   there, and no sentence calls an hour dry because nothing is known of it (lead comment 17057).
 * - **One place, one entry.** Places are matched by their id, never by their place in a list, so a snapshot of
 *   another list shows nothing of a place it doesn't name.
 */

import type { WeatherText } from "./weather-text";

export type Num = number | null;
export type WeatherNow = {
  time: number;
  temperature: Num;
  apparentTemperature: Num;
  weatherCode: Num;
  isDay: boolean | null;
  windSpeed: Num;
  windDirection: Num;
  windGusts: Num;
  humidity: Num;
  uvIndex: Num;
};
export type WeatherHour = { time: number; temperature: Num; weatherCode: Num; precipitationProbability: Num; precipitation: Num; isDay: boolean | null };
export type WeatherDay = {
  time: number;
  weatherCode: Num;
  temperatureMax: Num;
  temperatureMin: Num;
  precipitationProbabilityMax: Num;
  precipitationSum: Num;
  sunrise: Num;
  sunset: Num;
  uvIndexMax: Num;
};
export type PlaceWeather = { id: string; name: string; region: string | null; timezone: string; current: WeatherNow; hourly: WeatherHour[]; daily: WeatherDay[] };

export const HOUR_MS = 3_600_000;
/** The hours the charts show: the current one and the next 24, so both ends are labelled. */
export const HOURS_SHOWN = 25;
/** The hours a sentence speaks of: the current one and the 23 after it. */
export const HOURS_SAID = 24;
export const DAYS_SHOWN = 7;
/** A chance of precipitation at or above this is said, and drawn in full. */
export const WET_CHANCE = 10;
/** The hour precipitation is said to start: the first this likely, or with this much; else the first wet one. */
const LIKELY_CHANCE = 40;
const LIKELY_MM = 0.1;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const num = (value: unknown): Num => (typeof value === "number" && Number.isFinite(value) ? value : null);
const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const second = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null);

/** Whether this browser shows times in `zone`. */
export function readsZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A series' rows: its times, strictly rising, and each field's value at them; null for a series of another shape. */
function rows<K extends string>(block: unknown, fields: readonly K[]): ({ time: number } & Record<K, unknown>)[] | null {
  const series = record(block);
  if (!series || !Array.isArray(series.time) || series.time.length === 0) return null;
  const times = series.time.map(second);
  if (times.some((time, i) => time === null || (i > 0 && time <= (times[i - 1] as number)))) return null;
  const columns = new Map<K, unknown[] | null>();
  for (const field of fields) {
    const column = series[field];
    if (column === undefined || column === null) columns.set(field, null);
    else if (Array.isArray(column) && column.length === times.length) columns.set(field, column);
    else return null;
  }
  return times.map((time, i) => {
    const row = { time } as { time: number } & Record<K, unknown>;
    for (const field of fields) (row as Record<string, unknown>)[field] = columns.get(field)?.[i] ?? null;
    return row;
  });
}

const HOUR_FIELDS = ["temperature", "weatherCode", "precipitationProbability", "precipitation", "isDay"] as const;
const DAY_FIELDS = ["weatherCode", "temperatureMax", "temperatureMin", "precipitationProbabilityMax", "precipitationSum", "sunrise", "sunset",
  "uvIndexMax"] as const;

/** One place of the body, when it is one this page can show; null otherwise. */
function placeWeather(value: unknown): PlaceWeather | null {
  const place = record(value);
  if (!place || typeof place.id !== "string" || !place.id || typeof place.name !== "string" || typeof place.timezone !== "string"
    || !readsZone(place.timezone)) return null;
  const current = record(place.current);
  const time = second(current?.time);
  const hours = rows(place.hourly, HOUR_FIELDS);
  const days = rows(place.daily, DAY_FIELDS);
  if (!current || time === null || !hours || !days) return null;
  return {
    id: place.id,
    name: place.name,
    region: typeof place.region === "string" && place.region ? place.region : null,
    timezone: place.timezone,
    current: {
      time,
      temperature: num(current.temperature),
      apparentTemperature: num(current.apparentTemperature),
      weatherCode: num(current.weatherCode),
      isDay: flag(current.isDay),
      windSpeed: num(current.windSpeed),
      windDirection: num(current.windDirection),
      windGusts: num(current.windGusts),
      humidity: num(current.humidity),
      uvIndex: num(current.uvIndex),
    },
    hourly: hours.map((row) => ({
      time: row.time,
      temperature: num(row.temperature),
      weatherCode: num(row.weatherCode),
      precipitationProbability: num(row.precipitationProbability),
      precipitation: num(row.precipitation),
      isDay: flag(row.isDay),
    })),
    daily: days.map((row) => ({
      time: row.time,
      weatherCode: num(row.weatherCode),
      temperatureMax: num(row.temperatureMax),
      temperatureMin: num(row.temperatureMin),
      precipitationProbabilityMax: num(row.precipitationProbabilityMax),
      precipitationSum: num(row.precipitationSum),
      sunrise: second(row.sunrise),
      sunset: second(row.sunset),
      uvIndexMax: num(row.uvIndexMax),
    })),
  };
}

/**
 * A weather snapshot's places, by id, as Core made it (`{"weather": {"provider": "open-meteo", "places": [...]}}`);
 * null for any other body. A place this page can't read (another shape, a time zone this browser doesn't know) is left
 * out, and the others still show.
 */
export function weatherBody(body: unknown): Map<string, PlaceWeather> | null {
  const weather = record(record(body)?.weather);
  if (!weather || weather.provider !== "open-meteo" || !Array.isArray(weather.places)) return null;
  const places = new Map<string, PlaceWeather>();
  for (const item of weather.places) {
    const place = placeWeather(item);
    if (place && !places.has(place.id)) places.set(place.id, place);
  }
  return places;
}

// ---------- Time in a place's own zone ----------

export type ZoneParts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };
const zoneFormats = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** A moment's date and time on the clocks of `zone`. */
export function zoneParts(ms: number, zone: string): ZoneParts {
  let format = zoneFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", weekday: "short" });
    zoneFormats.set(zone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24,
    minute: Number(parts.minute), weekday: WEEKDAYS.indexOf(parts.weekday) };
}
/** The date of a moment in `zone`, as one number (20261230), to compare days by. */
export const dayKey = (ms: number, zone: string) => {
  const parts = zoneParts(ms, zone);
  return parts.year * 10_000 + parts.month * 100 + parts.day;
};
/** How far `zone`'s clocks are from UTC at a moment, in minutes. */
export function offsetMinutes(ms: number, zone: string): number {
  const parts = zoneParts(ms, zone);
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return Math.round((wall - Math.floor(ms / 60_000) * 60_000) / 60_000);
}
/** A daily row's date: its local midnight, read a few hours in so a day that starts at another hour reads as itself. */
export const dayOf = (day: WeatherDay, zone: string) => dayKey(day.time * 1000 + 6 * HOUR_MS, zone);

// ---------- What the views show ----------

/** The hours from the one going on at `nowMs` (the last that started by then), at most `HOURS_SHOWN`. */
export function hoursFrom(place: PlaceWeather, nowMs: number): WeatherHour[] {
  const now = nowMs / 1000;
  let start = 0;
  for (let i = 0; i < place.hourly.length && place.hourly[i].time <= now; i++) start = i;
  return place.hourly.slice(start, start + HOURS_SHOWN);
}
/** The days from today, in the place's own time, at most `DAYS_SHOWN`; today first only while the data has it. */
export function daysFrom(place: PlaceWeather, nowMs: number): WeatherDay[] {
  const today = dayKey(nowMs, place.timezone);
  return place.daily.filter((day) => dayOf(day, place.timezone) >= today).slice(0, DAYS_SHOWN);
}
/** Today's row, when the data still has it. */
export function todayOf(place: PlaceWeather, nowMs: number): WeatherDay | null {
  const first = daysFrom(place, nowMs)[0];
  return first && dayOf(first, place.timezone) === dayKey(nowMs, place.timezone) ? first : null;
}
/** A temperature scale the days share: from the lowest to the highest of them and the temperature now, 1° at least. */
export function dayScale(days: WeatherDay[], now: Num): { low: number; high: number } | null {
  const values = [...days.flatMap((day) => [day.temperatureMin, day.temperatureMax]), now].filter((value): value is number => value !== null);
  if (!values.length) return null;
  const low = Math.min(...values);
  const high = Math.max(...values);
  return high - low < 1 ? { low: low - 0.5, high: low + 0.5 } : { low, high };
}
/** Where an hour's clocks moved from the hour before (+60 when summer time starts, −60 when it ends); 0 otherwise. */
export function clockChange(hours: WeatherHour[], i: number, zone: string): number {
  if (i <= 0 || i >= hours.length) return 0;
  return offsetMinutes(hours[i].time * 1000, zone) - offsetMinutes(hours[i - 1].time * 1000, zone);
}
/** Sunrises and sunsets within the hours shown, each with where it falls between them (0 to hours − 1). */
export function sunEvents(place: PlaceWeather, hours: WeatherHour[]): { at: number; kind: "sunrise" | "sunset"; position: number }[] {
  if (hours.length < 2) return [];
  const first = hours[0].time;
  const last = hours[hours.length - 1].time;
  const out: { at: number; kind: "sunrise" | "sunset"; position: number }[] = [];
  for (const day of place.daily) {
    for (const kind of ["sunrise", "sunset"] as const) {
      const at = day[kind];
      if (at !== null && at > first && at < last) out.push({ at, kind, position: ((at - first) / (last - first)) * (hours.length - 1) });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
/** The sunrise or sunset within an hour, if one is. */
export function sunIn(place: PlaceWeather, hour: WeatherHour): { at: number; kind: "sunrise" | "sunset" }[] {
  const out: { at: number; kind: "sunrise" | "sunset" }[] = [];
  for (const day of place.daily) {
    for (const kind of ["sunrise", "sunset"] as const) {
      const at = day[kind];
      if (at !== null && at >= hour.time && at < hour.time + 3600) out.push({ at, kind });
    }
  }
  return out;
}

// ---------- Precipitation, as a sentence says it (lead comment 17057, task comment 17058) ----------

const chance = (hour: WeatherHour) => hour.precipitationProbability;
const amount = (hour: WeatherHour) => hour.precipitation;
/** An hour with a chance worth saying, or any amount. */
export const wetHour = (hour: WeatherHour) => (chance(hour) ?? -1) >= WET_CHANCE || (amount(hour) ?? 0) > 0;
/** An hour nothing is known of: neither its chance nor its amount. */
export const unknownHour = (hour: WeatherHour) => chance(hour) === null && amount(hour) === null;

export type PrecipKind = "drizzle" | "rain" | "snow" | "storm" | "shower";
/** What falls, by WMO code; rain when the code is not known. */
export function precipKind(code: Num): PrecipKind {
  if (code === null) return "rain";
  if (code >= 51 && code <= 57) return "drizzle";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code >= 95) return "storm";
  if (code >= 80 && code <= 82) return "shower";
  return "rain";
}

/**
 * What the next 24 hours hold of precipitation, as the sentences say it:
 * - `none`: every hour is known, and none is wet;
 * - `unknown`: nothing is known of any hour;
 * - `dry`: no hour known is wet, and `missing` hours are not known;
 * - `wet`: from hour `start` (0: now), the first likely or with an amount, else the first wet one, with that hour's own
 *   chance (`chance`, null when not known: never 0) and whether it is likely (`likely`) or only wet; while wet from now, until the first hour that isn't (`until`,
 *   null when it lasts the 24 hours); the highest chance known and the hours it holds from its first (`peak`, null
 *   with no chance known); the amount known over the 24 hours (`sum`, null with none known); and the hours not known.
 */
export type PrecipOutlook =
  | { kind: "none" }
  | { kind: "unknown" }
  | { kind: "dry"; missing: number }
  | { kind: "wet"; start: number; likely: boolean; code: Num; chance: Num; until: number | null; peak: { chance: number; from: number; to: number } | null;
      sum: number | null; missing: number };
export function precipOutlook(hours: WeatherHour[]): PrecipOutlook {
  const said = hours.slice(0, HOURS_SAID);
  if (!said.length || said.every(unknownHour)) return { kind: "unknown" };
  const missing = said.filter(unknownHour).length;
  const wet = said.findIndex(wetHour);
  if (wet < 0) return missing ? { kind: "dry", missing } : { kind: "none" };
  const likely = said.findIndex((hour) => (chance(hour) ?? -1) >= LIKELY_CHANCE || (amount(hour) ?? 0) >= LIKELY_MM);
  const start = likely >= 0 ? likely : wet;
  let until: number | null = null;
  if (start === 0) {
    const dry = said.findIndex((hour) => !wetHour(hour));
    until = dry < 0 ? null : dry;
  }
  const chances = said.map(chance);
  const known = chances.filter((value): value is number => value !== null);
  let peak: { chance: number; from: number; to: number } | null = null;
  if (known.length) {
    const high = Math.max(...known);
    const from = chances.indexOf(high);
    let to = from;
    while (to + 1 < said.length && chances[to + 1] === high) to++;
    peak = { chance: high, from, to };
  }
  const amounts = said.map(amount).filter((value): value is number => value !== null);
  const sum = amounts.length ? Math.round(amounts.reduce((total, value) => total + value, 0) * 10) / 10 : null;
  return { kind: "wet", start, likely: likely >= 0, code: said[start].weatherCode, chance: chance(said[start]), until, peak, sum, missing };
}

/** The now view's one line of precipitation: the hour it starts and that hour's own chance, never the day's highest
 * (lead comment 17057); `hour` names an hour shown by its index. */
export function precipShort(t: WeatherText, outlook: PrecipOutlook, hour: (i: number) => string): string {
  switch (outlook.kind) {
    case "none":
      return t.shortNone;
    case "unknown":
      return t.shortUnknown;
    case "dry":
      return t.shortDry(outlook.missing);
    case "wet": {
      const word = t.precipWord[precipKind(outlook.code)];
      const chance = t.chanceOf(outlook.chance);
      return outlook.start === 0 ? t.shortNow(word, chance, outlook.until === null ? null : hour(outlook.until))
        : t.shortFrom(hour(outlook.start), word, chance, outlook.likely);
    }
  }
}
/** The precipitation view's sentence: when it starts, its highest chance known and the hours it holds, the amount
 * known, and the hours not known. */
export function precipSentence(t: WeatherText, outlook: PrecipOutlook, namer: { name: (i: number) => string; span: (from: number, to: number) => string }): string {
  const hour = namer.name;
  switch (outlook.kind) {
    case "none":
      return t.precipNone;
    case "unknown":
      return t.precipUnknown;
    case "dry":
      return t.precipDry(outlook.missing);
    case "wet": {
      const word = t.precipWord[precipKind(outlook.code)];
      const peak = outlook.peak && { chance: outlook.peak.chance, hours: namer.span(outlook.peak.from, outlook.peak.to) };
      const now = outlook.start === 0;
      return t.precipLine(word, now ? null : hour(outlook.start), now && outlook.until !== null ? hour(outlook.until) : null, peak,
        outlook.sum ? millimetres(outlook.sum) : null, outlook.missing, outlook.likely);
    }
  }
}

// ---------- Numbers as the views write them ----------

/** A temperature, rounded, with its degree sign; "—" when not known. */
export const degrees = (value: Num) => (value === null ? "—" : `${Math.round(value)}°`);
/** An amount in millimetres: 0, one decimal under 10, whole above. */
export const millimetres = (value: number) => (value === 0 ? "0" : value < 10 ? value.toFixed(1) : String(Math.round(value)));
/** The Beaufort force of a wind speed in km/h (WMO). */
export function beaufort(kmh: number): number {
  const limits = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
  let force = 0;
  while (force < limits.length && kmh >= limits[force]) force++;
  return force;
}
/** The WHO band of a UV index: 0 low, 1 moderate, 2 high, 3 very high, 4 extreme. */
export function uvBand(index: number): number {
  const rounded = Math.round(index);
  return rounded < 3 ? 0 : rounded < 6 ? 1 : rounded < 8 ? 2 : rounded < 11 ? 3 : 4;
}
/** Which of eight directions a wind blows from (0 north, clockwise). */
export const compass = (degreesFrom: number) => Math.round((((degreesFrom % 360) + 360) % 360) / 45) % 8;

/** WMO codes Open-Meteo gives (its docs' table). */
export const KNOWN_CODES = new Set([0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99]);
export type IconName = "sun" | "moon" | "cloudSun" | "cloudMoon" | "cloud" | "fog" | "drizzle" | "rain" | "sleet" | "snow" | "showerDay"
  | "showerNight" | "storm" | "unknown";
/** The icon of a WMO code, by day or night. */
export function iconFor(code: Num, isDay: boolean | null): IconName {
  if (code === null || !KNOWN_CODES.has(code)) return "unknown";
  const day = isDay !== false;
  if (code === 0) return day ? "sun" : "moon";
  if (code === 1 || code === 2) return day ? "cloudSun" : "cloudMoon";
  if (code === 3) return "cloud";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 55) return "drizzle";
  if (code === 56 || code === 57 || code === 66 || code === 67) return "sleet";
  if (code >= 61 && code <= 65) return "rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code >= 80 && code <= 82) return day ? "showerDay" : "showerNight";
  return "storm";
}
/** The now view's light: clear or fair by day, clear by night, cloud, rain, snow or storm. */
export function toneOf(code: Num, isDay: boolean | null): string {
  if (code === null || !KNOWN_CODES.has(code)) return "cloudy";
  const day = isDay !== false;
  if (code <= 1) return day ? "clear-day" : "clear-night";
  if (code === 2) return day ? "fair-day" : "clear-night";
  if (code === 3 || code === 45 || code === 48) return "cloudy";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code >= 95) return "storm";
  return "rain";
}

/** A temperature's colour on the bars and the line, cold blue to hot red (decorative only: every value is also written). */
const TEMPERATURE_STOPS: [number, [number, number, number]][] = [[-15, [107, 143, 214]], [-5, [90, 166, 201]], [5, [98, 179, 154]],
  [15, [183, 194, 90]], [22, [227, 180, 64]], [28, [229, 141, 60]], [35, [214, 90, 58]], [42, [184, 50, 60]]];
export function temperatureColour(value: number): string {
  const stops = TEMPERATURE_STOPS;
  if (value <= stops[0][0]) return `rgb(${stops[0][1].join(",")})`;
  for (let i = 1; i < stops.length; i++) {
    const [high, top] = stops[i];
    const [low, bottom] = stops[i - 1];
    if (value <= high) {
      const share = (value - low) / (high - low);
      return `rgb(${bottom.map((part, j) => Math.round(part + (top[j] - part) * share)).join(",")})`;
    }
  }
  return `rgb(${stops[stops.length - 1][1].join(",")})`;
}

/** The two decimals a definition and its read hold a coordinate to, `-0.00` as `0.00` (weather.rs `coordinate`). */
export function coordinate(value: number): string {
  const text = value.toFixed(2);
  return text === "-0.00" ? "0.00" : text;
}
/** A place's id for a definition: its name's letters and digits, else `place`, then a number when taken (spec.rs
 * `Place::id`: 1 to 16 of a-z, 0-9 and -, starting with a letter). */
export function placeId(name: string, taken: readonly string[]): string {
  // Accents come apart from their letters (NFKD) and go: São is sao, not sa-o.
  const ascii = name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const base = (/^[a-z]/.test(ascii) ? ascii : `place${ascii ? `-${ascii}` : ""}`).slice(0, 12).replace(/-+$/, "") || "place";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!taken.includes(id)) return id;
  }
}
