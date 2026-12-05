/** Small display helpers for Home. Unknown values stay "unknown", never 0. */

import type { Language } from "../i18n.ts";
import { timeFormatter, type TimeDisplay } from "../time-preferences.ts";

export const UNKNOWN = "unknown";

/** "1 job", "2 jobs"; `many` for irregular plurals. */
export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export function known(value: number | null | undefined, format: (n: number) => string) {
  return value == null || !Number.isFinite(value) ? UNKNOWN : format(value);
}

export const percent = (value: number | null | undefined) =>
  known(value, (n) => `${Math.round(n)}%`);

export const mebibytes = (value: number | null | undefined) =>
  known(value, (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)} GiB` : `${Math.round(n)} MiB`));

/** "5 min ago", "in 2 h": relative to now, coarse on purpose; in Simplified
 * Chinese for a part shown in it (T-189). */
export function relative(iso: string | null | undefined, language: Language = "en", now = Date.now()) {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const diff = at - now;
  const future = diff > 0;
  const seconds = Math.abs(diff) / 1000;
  if (seconds < 45) return language === "zh-Hans" ? "刚刚" : "just now";
  const text = duration(seconds, language);
  if (language === "zh-Hans") return future ? `${text}后` : `${text}前`;
  return future ? `in ${text}` : `${text} ago`;
}

const absoluteTime = timeFormatter({ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
/** "Oct 24, 09:05 PM": written with this device's clock format and time zone. */
export function absolute(iso: string | null | undefined, time: TimeDisplay) {
  if (!iso) return "";
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? absoluteTime(time).format(at) : "";
}

const dayOfYear = timeFormatter({ month: "numeric", day: "numeric" });
const dayWithYear = timeFormatter({ year: "numeric", month: "numeric", day: "numeric" });
/** "11/28": the day only, with its year when that is not this year's; in this device's time zone. */
export function shortDate(iso: string | null | undefined, time: TimeDisplay, now = new Date()) {
  if (!iso) return "";
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return "";
  const year = (date: Date) => dayWithYear(time).formatToParts(date).find((part) => part.type === "year")?.value;
  return (year(at) === year(now) ? dayOfYear : dayWithYear)(time).format(at);
}

const clockSeconds = timeFormatter({ hour: "2-digit", minute: "2-digit", second: "2-digit" });
/** "14:31:40": a time of day with seconds, in this device's clock format. */
export function clockTime(iso: string | null | undefined, time: TimeDisplay) {
  if (!iso) return "";
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? clockSeconds(time).format(at) : "";
}

/** A used amount over its total, the unit once when both share it: "11.7 / 39.2 GiB". */
export function overTotal(used: string, total: string) {
  const unit = (value: string) => value.match(/ (\S+)$/)?.[1];
  return unit(used) && unit(used) === unit(total) ? `${used.slice(0, -unit(used)!.length - 1)} / ${total}` : `${used} / ${total}`;
}

export function duration(seconds: number, language: Language = "en") {
  const [minutes, hours, days] = language === "zh-Hans" ? [" 分钟", " 小时", " 天"] : [" min", " h", " d"];
  if (seconds < 3600) return `${Math.round(seconds / 60)}${minutes}`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}${hours}`;
  return `${Math.round(seconds / 86_400)}${days}`;
}

/** The deferral choices: an hour from now, tomorrow 9:00, next Monday 9:00. */
export function deferChoices(language: Language = "en", now = new Date()) {
  const hour = new Date(now.getTime() + 3_600_000);
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const week = new Date(now);
  week.setDate(now.getDate() + (((8 - now.getDay()) % 7) || 7));
  week.setHours(9, 0, 0, 0);
  const [inAnHour, tomorrowLabel, nextWeek] = language === "zh-Hans" ? ["1 小时", "明天", "下周"] : ["1 hour", "Tomorrow", "Next week"];
  return [
    { id: "hour", label: inAnHour, until: hour.toISOString() },
    { id: "tomorrow", label: tomorrowLabel, until: tomorrow.toISOString() },
    { id: "week", label: nextWeek, until: week.toISOString() },
  ];
}
