import { CircleHelp, Clock, Gauge, Layers, Monitor, Tag, Wallet } from "lucide-react";
import { isKnown, tiersOf, type AnyCondition, type Candidate, type NamedMachine } from "./executor-routing";
import { chipText, slotWords, zoneWords, type Text } from "./executor-routing-text";
import { Tip, TipText } from "./Tip";

const chipIcon = (c: AnyCondition) => (c.kind === "timeWindow" ? Clock : c.kind === "quota" ? Gauge : c.kind === "dailyApiCap" ? Wallet : c.kind === "machine" ? Monitor : CircleHelp);

/** A candidate's conditions as chips, as its card in Executor routing shows them, and in the review order (YN-291). */
export function ConditionChips({ c, t, machines }: { c: Candidate; t: Text; machines: readonly NamedMachine[] | null }) {
  const readingBound = c.conditions.some((x) => x.kind === "quota") || c.credential.kind === "pool";
  return (
    <div className="routing-chips">
      {c.conditions.map((cond, n) => {
        const Icon = chipIcon(cond);
        const chip = <span key={n} className="routing-chip"><Icon size={13} aria-hidden="true" /><span>{chipText(cond, t, machines)}</span></span>;
        // A time window's chip names its first period; its tip has every one (YN-44's Tip).
        return isKnown(cond) && cond.kind === "timeWindow"
          ? <Tip key={n} content={<TipText title={`${t.timeWindow} · ${zoneWords(cond.schedule, t)}`} status={cond.inside ? t.insideOption : t.outsideOption}
              body={cond.schedule.slots.map((slot) => slotWords(slot, t)).join(t.slotJoin)} />}>{chip}</Tip>
          : chip;
      })}
      {c.credential.kind === "pool" && <span className="routing-chip"><Layers size={13} aria-hidden="true" /><span>{t.chipPick(c.credential.pick)}</span></span>}
      {readingBound && <span className="routing-chip"><CircleHelp size={13} aria-hidden="true" /><span>{c.unknown === "pass" ? t.chipPass : t.chipSkip}</span></span>}
      {/* YN-70: only when it takes one kind of work; both is as before, and says nothing. */}
      {tiersOf(c).length === 1 && <span className="routing-chip routing-chip-tier"><Tag size={13} aria-hidden="true" />
        <span>{tiersOf(c)[0] === "strong" ? t.chipStrongOnly : t.chipFastOnly}</span></span>}
    </div>
  );
}
