/**
 * The weather widget's icons (R-130, YN-309 design v2): Yuzuno's lucide set (lucide-react's own path data, ISC), each
 * drawn in parts so the sun, the moon, the cloud, the rain and the lightning take their own colours (weather.css
 * `.wx-i .i-s` and the others). Decorative unless given a label.
 */
import type { ReactNode } from "react";
import type { IconName } from "./weather";

type Tone = "s" | "m" | "c" | "r" | "l" | "u";
type Part = [Tone, ReactNode];

const CLOUD = <path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242" />;
const SUN = (
  <>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2" />
    <path d="M12 20v2" />
    <path d="m4.93 4.93 1.41 1.41" />
    <path d="m17.66 17.66 1.41 1.41" />
    <path d="M2 12h2" />
    <path d="M20 12h2" />
    <path d="m6.34 17.66-1.41 1.41" />
    <path d="m19.07 4.93-1.41 1.41" />
  </>
);
const SUN_RAYS = (
  <>
    <path d="M12 2v2" />
    <path d="m4.93 4.93 1.41 1.41" />
    <path d="M20 12h2" />
    <path d="m19.07 4.93-1.41 1.41" />
    <path d="M15.947 12.65a4 4 0 0 0-5.925-4.128" />
  </>
);
const MOON_PEEK = <path d="M10.188 8.5A6 6 0 0 1 16 4a1 1 0 0 0 6 6 6 6 0 0 1-3 5.197" />;
const SHOWER_CLOUD = <path d="M3 20a5 5 0 1 1 8.9-4H13a3 3 0 0 1 2 5.24" />;
const SHOWER_RAIN = (
  <>
    <path d="M11 20v2" />
    <path d="M7 19v2" />
  </>
);

export type ExtraIcon = "sunrise" | "sunset" | "wind" | "droplet" | "uv" | "pin" | "plus" | "x" | "search" | "arrow" | "alert";
const ICONS: Record<IconName | ExtraIcon, Part[]> = {
  sun: [["s", SUN]],
  moon: [["m", <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />]],
  cloudSun: [["s", SUN_RAYS], ["c", <path d="M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6Z" />]],
  cloudMoon: [["m", MOON_PEEK], ["c", <path d="M13 16a3 3 0 1 1 0 6H7a5 5 0 1 1 4.9-6Z" />]],
  cloud: [["c", <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />]],
  fog: [["c", CLOUD], ["c", <><path d="M16 17H7" /><path d="M17 21H9" /></>]],
  drizzle: [["c", CLOUD], ["r", <><path d="M8 19v1" /><path d="M8 14v1" /><path d="M16 19v1" /><path d="M16 14v1" /><path d="M12 21v1" /><path d="M12 16v1" /></>]],
  rain: [["c", CLOUD], ["r", <><path d="M16 14v6" /><path d="M8 14v6" /><path d="M12 16v6" /></>]],
  sleet: [["c", CLOUD], ["r", <><path d="M16 14v2" /><path d="M8 14v2" /><path d="M16 20h.01" /><path d="M8 20h.01" /><path d="M12 16v2" /><path d="M12 22h.01" /></>]],
  snow: [["c", CLOUD], ["r", <><path d="M8 15h.01" /><path d="M8 19h.01" /><path d="M12 17h.01" /><path d="M12 21h.01" /><path d="M16 15h.01" /><path d="M16 19h.01" /></>]],
  showerDay: [["s", SUN_RAYS], ["c", SHOWER_CLOUD], ["r", SHOWER_RAIN]],
  showerNight: [["m", MOON_PEEK], ["c", SHOWER_CLOUD], ["r", SHOWER_RAIN]],
  storm: [["c", <path d="M6 16.326A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 .5 8.973" />], ["l", <path d="m13 12-3 5h4l-3 5" />]],
  unknown: [["c", <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />], ["c", <path d="M12 16h.01" />]],
  sunrise: [["s", <><path d="M12 2v8" /><path d="m4.93 10.93 1.41 1.41" /><path d="M2 18h2" /><path d="M20 18h2" /><path d="m19.07 10.93-1.41 1.41" /><path d="M22 22H2" /><path d="m8 6 4-4 4 4" /><path d="M16 18a4 4 0 0 0-8 0" /></>]],
  sunset: [["s", <><path d="M12 10V2" /><path d="m4.93 10.93 1.41 1.41" /><path d="M2 18h2" /><path d="M20 18h2" /><path d="m19.07 10.93-1.41 1.41" /><path d="M22 22H2" /><path d="m16 6-4 4-4-4" /><path d="M16 18a4 4 0 0 0-8 0" /></>]],
  wind: [["c", <><path d="M12.8 19.6A2 2 0 1 0 14 16H2" /><path d="M17.5 8a2.5 2.5 0 1 1 2 4H2" /><path d="M9.8 4.4A2 2 0 1 1 11 8H2" /></>]],
  droplet: [["r", <path d="M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z" />]],
  uv: [["s", SUN]],
  pin: [["u", <><path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0" /><circle cx="12" cy="10" r="3" /></>]],
  plus: [["u", <><path d="M5 12h14" /><path d="M12 5v14" /></>]],
  x: [["u", <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>]],
  search: [["u", <><circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" /></>]],
  arrow: [["u", <><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></>]],
  alert: [["u", <><circle cx="12" cy="12" r="10" /><path d="M12 8v4" /><path d="M12 16h.01" /></>]],
};

/** An icon; with `label`, an image a screen reader names, else hidden from it. */
export function WeatherIcon({ name, className = "", label }: { name: IconName | ExtraIcon; className?: string; label?: string }) {
  return (
    <svg
      className={`wx-i ${className}`.trim()}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {ICONS[name].map(([tone, part], i) => (
        <g key={i} className={`i-${tone}`}>
          {part}
        </g>
      ))}
    </svg>
  );
}
