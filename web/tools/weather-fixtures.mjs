// Synthetic Open-Meteo forecasts for Home's weather widget (R-130, YN-309): what the forecast API would answer for a
// place, as weather.rs asks for it (timeformat=unixtime, 36 hours from the one going on, 8 days from today), and a
// stand-in source that answers for the coordinates a read sends. Every place, name and coordinate here is synthetic.
// Used by the jsdom test and the browser check alike.
import { OPEN_METEO, SYNTHETIC_PLACES } from "./widget-core-fake.mjs";

export const H = 3600;
/** How far `zone`'s clocks are from UTC at `ms`, in minutes. */
export function offsetAt(ms, zone) {
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit" });
  const p = Object.fromEntries(format.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return Math.round((wall - Math.floor(ms / 60_000) * 60_000) / 60_000);
}
/** The local midnight `k` days after the day of `ms` in `zone`, as a Unix second. */
export function midnight(ms, zone, k) {
  const wall = Math.floor((ms + offsetAt(ms, zone) * 60_000) / 86_400_000) * 86_400_000 + k * 86_400_000;
  const guess = wall - offsetAt(ms, zone) * 60_000;
  return (wall - offsetAt(guess, zone) * 60_000) / 1000;
}
/**
 * Open-Meteo's forecast for one place in `zone` at `now`: dry and mild, but for `hours` (index → {chance, mm, code,
 * temp, day}, null for a value not given), `days` (index → {chance, mm, max, min, code}) and `current`.
 */
export function forecast(now, zone, { hours = {}, days = {}, current = {} } = {}) {
  const first = Math.floor(now / 3_600_000) * H;
  const time = Array.from({ length: 36 }, (_, i) => first + i * H);
  const pick = (o, key, fallback) => (o && key in o ? o[key] : fallback);
  const dtime = Array.from({ length: 8 }, (_, k) => midnight(now, zone, k));
  const sunrise = dtime.map((t) => t + 6.5 * H);
  const sunset = dtime.map((t) => t + 18.25 * H);
  const lit = (t) => dtime.some((_, k) => t >= sunrise[k] && t < sunset[k]);
  const hourly = { time, temperature_2m: [], weather_code: [], precipitation_probability: [], precipitation: [], is_day: [] };
  for (const [i, t] of time.entries()) {
    const o = hours[i];
    hourly.temperature_2m.push(pick(o, "temp", Math.round((12 + 6 * Math.sin(i / 4)) * 10) / 10));
    hourly.weather_code.push(pick(o, "code", 3));
    hourly.precipitation_probability.push(pick(o, "chance", 0));
    hourly.precipitation.push(pick(o, "mm", 0));
    hourly.is_day.push(pick(o, "day", lit(t) ? 1 : 0));
  }
  const day = (k, key, fallback) => pick(days[k], key, fallback);
  return {
    latitude: 0, longitude: 0, utc_offset_seconds: offsetAt(now, zone) * 60, timezone: zone,
    current_units: { time: "unixtime", temperature_2m: "°C", wind_speed_10m: "km/h" },
    hourly_units: { time: "unixtime", precipitation: "mm" },
    current: { time: Math.floor(now / 900_000) * 900, temperature_2m: 12.3, apparent_temperature: 10.6, weather_code: 3, is_day: 1,
      wind_speed_10m: 14.4, wind_direction_10m: 225, wind_gusts_10m: 31, relative_humidity_2m: 66, uv_index: 2.3, ...current },
    hourly,
    daily: {
      time: dtime,
      weather_code: dtime.map((_, k) => day(k, "code", 3)),
      temperature_2m_max: dtime.map((_, k) => day(k, "max", 14 + k)),
      temperature_2m_min: dtime.map((_, k) => day(k, "min", 4 + (k % 3))),
      precipitation_probability_max: dtime.map((_, k) => day(k, "chance", 0)),
      precipitation_sum: dtime.map((_, k) => day(k, "mm", 0)),
      sunrise,
      sunset,
      uv_index_max: dtime.map(() => 3.1),
    },
  };
}
export const place = (id, name, latitude, longitude, timezone, region) => ({ id, name, ...(region ? { region } : {}), latitude, longitude, timezone });
export const NORTHPORT = place("northport", "Northport", 52.52, 13.41, "Europe/Berlin", "Coast · Exampleland");
export const SOUTHBAY = place("southbay", "Southbay", -33.87, 151.21, "Australia/Sydney", "Harbour · Sampleia");
export const EASTVALE = place("eastvale", "Eastvale", 28.61, 77.21, "Asia/Kolkata", "Hills · Sampleia");

/**
 * The stand-in's forecast source on `core` (widgetCore): it answers a read for the coordinates it sends, each place's
 * own way (`ways`, by id), counts its reads in `core.forecasts`, and fails with `core.failNext` while that is set.
 */
export function forecastSource(core, ways = {}, now = () => Date.now()) {
  const all = [NORTHPORT, SOUTHBAY, EASTVALE, ...SYNTHETIC_PLACES.map((found) => place("x", found.name, found.latitude, found.longitude, found.timezone))];
  core.forecasts = 0;
  core.failNext = null;
  core.state.sources.set(OPEN_METEO, ({ query }) => {
    const params = new URLSearchParams(query);
    const lats = params.get("latitude").split(",");
    const lons = params.get("longitude").split(",");
    core.forecasts++;
    if (core.failNext) return { fail: core.failNext };
    return { json: lats.map((lat, i) => {
      const known = all.find((p) => p.latitude.toFixed(2) === lat && p.longitude.toFixed(2) === lons[i]);
      return forecast(now(), known.timezone, (typeof ways === "function" ? ways(known) : ways[known.id]) ?? {});
    }) };
  });
  return core;
}

/** As a user's earlier trial and enable left a weather widget of `places`, read once since (`read`). */
export function enabledWeather(core, id, places, spec, { read = true } = {}) {
  core.draft(id, spec);
  const widget = core.state.widgets.get(id);
  const version = widget.versions.length;
  const offer = core.handle("GET", `/widgets/${id}/versions/${version}`).body.offer;
  const scope = { hash: offer.hash, targets: offer.targets, account: offer.account, flowDigest: offer.flowDigest };
  const trial = core.handle("POST", `/widgets/${id}/versions/${version}/trial`, scope);
  if (!trial.body.trialId) throw new Error(`no trial ID: ${JSON.stringify(trial.body)}`);
  const enabled = core.handle("POST", `/widgets/${id}/enable`, { version, ...scope, trialId: trial.body.trialId });
  if (enabled.status !== 200) throw new Error(JSON.stringify(enabled.body));
  if (read) core.run(widget);
  core.state.trials.clear();
  core.state.reads.length = 0;
  core.forecasts = 0;
  return widget;
}

/** A wet day in the shape of the one that set the precipitation sentences (lead comment 17057): drizzle likely in a
 * few hours at about half, its highest chance later and over four hours, a few millimetres in all. */
export const SHOWERY = {
  hours: { 3: { chance: 54, mm: 0.2, code: 51 }, 4: { chance: 48, mm: 0.1, code: 51 }, 5: { chance: 22, mm: 0, code: 3 },
    19: { chance: 83, mm: 1.5, code: 61 }, 20: { chance: 83, mm: 1.6, code: 63 }, 21: { chance: 83, mm: 1.4, code: 61 }, 22: { chance: 83, mm: 1.5, code: 61 },
    23: { chance: 40, mm: 0.3, code: 61 }, 12: { chance: null, mm: null } },
  days: { 0: { chance: 54, mm: 0.3, code: 51 }, 1: { chance: 83, mm: 6.3, code: 61 }, 3: { chance: 30, mm: 0.8, code: 80 }, 5: { chance: 10, mm: 0 } },
  current: { weather_code: 2 },
};
