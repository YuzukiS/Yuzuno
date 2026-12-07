import { Clock3 } from "lucide-react";
import { Tip, TipText } from "../Tip";
import { useLanguage } from "../i18n";
import { useTimeDisplay } from "../time-preferences";
import { absolute, relative } from "./format";
import { homeText } from "./home-text";

/** The age of the data, with the original timestamp available on hover. */
export function DataAsOf({ at, stale, formatLabel }: { at: string; stale: boolean; formatLabel?: (age: string) => string }) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const t = homeText(language);
  const age = relative(at, language);
  if (!age) return null;
  const label = (formatLabel ?? t.dataAsOf)(age);
  return (
    <Tip content={<TipText title={absolute(at, time)} />} describe={false}>
      <span className={stale ? "home-data-age home-stale" : "home-data-age"}>
        <Clock3 size={12} aria-hidden="true" />
        <time dateTime={at} aria-label={stale ? t.expiredAge(label) : undefined}>{label}</time>
      </span>
    </Tip>
  );
}
