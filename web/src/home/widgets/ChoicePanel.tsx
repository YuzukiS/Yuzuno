/**
 * The places a widget's page reads (YN-310 PR C, lead decisions in task comments 17130 §1, §3 and 17139), chosen by
 * the user alone, here: a page's `yuzuno:manage` only opens this panel, and an Agent reaches none of its routes.
 *
 * - A search sends the text typed, and Home's language, to the search host the version names, with no key; its answer
 *   stays in Core (choices.rs `search`). Home shows each candidate's texts and the numbers it would send. The host it
 *   names is the one of the very version searched (lead comment 17196 §4): until that version's offer is read, or once
 *   reading it failed, Search is off, Enter included, and a version switched to is read anew.
 * - Choosing one shows what adding it sends: those numbers, to which host and path, as which query parameter, and how
 *   often; and that the page sees its public name, never the numbers. Only Confirm adds it, exactly as shown: Core
 *   checks each of these against what it found and what the version sends (`add`).
 * - Added to a widget that reads: Core reads the new list once and keeps it only with what it read. A failure changes
 *   nothing, the list, its default and its data, and says why: Retry tries the same place again, after the time its
 *   source asked for. One add at a time, also for a second click before the page has drawn the first.
 * - Remove, order and Show first read nothing (`remove`, `order`, `default`).
 * - Beside an enabled version whose list is none of it (lead comment 17230), a new version's places are added for its
 *   trial alone, as a draft's; a Core that adds places only for the version enabled (older than this page, or another
 *   version enabled meanwhile) refuses each such add alike: said so, with no Retry.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, LoaderCircle, Trash2 } from "lucide-react";
import { Modal } from "../../components";
import { Tip, TipText } from "../../Tip";
import { useLanguage, useStrings } from "../../i18n";
import { useTimeDisplay } from "../../time-preferences";
import { absolute } from "../format";
import {
  addChoice,
  orderChoices,
  readVersion,
  removeChoice,
  searchChoice,
  setDefaultChoice,
  WidgetRefused,
  offerChoice,
  type ChoiceItem,
  type ChoiceListView,
  type ChoiceSearch,
} from "./widget-api";
import { placeName, sentValues } from "./widget-page";
import { widgetText, type WidgetText } from "./widget-text";

type Outcome =
  | { kind: "added"; name: string }
  | { kind: "removed"; name: string }
  | { kind: "notAdded"; why: string; retryAt: number; candidate: number }
  | { kind: "error"; text: string };

/**
 * The list and its search, inline: in its own dialog on the card (`ChoicePanel`), and in a version's review, where a
 * draft's first place is picked before its trial.
 */
export function ChoiceManager({ widgetId, name, version, list, active, beside, offeredHost, onList }: {
  widgetId: string;
  name: string;
  /** The version searched and added for: the one the widget reads, else the one under review. */
  version: number;
  list: Pick<ChoiceListView, "items" | "default" | "max">;
  /** The widget reads now: an added place is read once before it is kept. */
  active: boolean;
  /** The version the widget reads, when `version` is another one whose places are for its trial alone beside it. */
  beside?: number;
  /** Where `version` searches, when the caller read that version's offer; else it is read here. */
  offeredHost?: string;
  /** The list as Core has it after a change asked here; `kept` when Core kept that change (a refused add is not). */
  onList: (list: ChoiceListView, kept: boolean) => void;
}) {
  const t = useStrings(widgetText);
  const language = useLanguage();
  const time = useTimeDisplay();
  const domId = useId();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<ChoiceSearch | null>(null);
  const [searchError, setSearchError] = useState("");
  const [picked, setPicked] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [, setTick] = useState(0);
  const searchHost = useSearchHost(widgetId, version, name, offeredHost);
  // What was found, picked or said for one version is not offered for another: a search ID is the version's.
  const searchedFor = `${version}\u0000${searchHost.host ?? ""}`;
  const [shownFor, setShownFor] = useState(searchedFor);
  if (shownFor !== searchedFor) {
    setShownFor(searchedFor);
    setFound(null);
    setPicked(null);
    setSearchError("");
    setOutcome(null);
  }
  const current = useRef(searchedFor);
  current.current = searchedFor;
  // One search, add or change at a time, also for clicks made before the page has drawn the first one under way.
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A wait the source asked for counts down on Retry.
  const retryAt = outcome?.kind === "notAdded" ? outcome.retryAt : 0;
  useEffect(() => {
    if (retryAt <= Date.now()) return;
    const timer = setTimeout(() => setTick((n) => n + 1), retryAt - Date.now() + 50);
    return () => clearTimeout(timer);
  }, [retryAt]);

  const full = list.items.length >= list.max;
  const reason = (code: string) => t.choiceReasons[code] ?? t.reason(code);
  const why = (failure: unknown) => (failure instanceof WidgetRefused ? reason(failure.code) : String((failure as Error)?.message ?? failure));

  async function search(event: FormEvent) {
    event.preventDefault();
    const text = query.trim();
    if (busy.current || !text || full || !searchHost.host) return;
    const asked = current.current;
    busy.current = true;
    setSearching(true);
    setSearchError("");
    setFound(null);
    setPicked(null);
    setOutcome(null);
    try {
      const answer = await searchChoice(widgetId, name, { version, query: text, locale: language === "en" ? "en" : "zh" });
      if (mounted.current && current.current === asked) setFound(answer);
    } catch (failure) {
      if (!mounted.current || current.current !== asked) return;
      const until = failure instanceof WidgetRefused && failure.retryAt ? absolute(failure.retryAt, time) : "";
      setSearchError(`${t.errorPrefix}${why(failure)}${until ? ` · ${t.choiceRetryAt(until)}` : ""}`);
    } finally {
      busy.current = false;
      if (mounted.current) setSearching(false);
    }
  }

  async function add(candidate: number) {
    if (busy.current || !found || !found.candidates[candidate]) return;
    busy.current = true;
    setAdding(true);
    setOutcome(null);
    const shown = placeName(found.candidates[candidate].show, "");
    try {
      const answer = await addChoice(widgetId, name, version, found, candidate);
      if (!mounted.current) return;
      onList(answer.list, answer.added);
      if (answer.added) {
        setOutcome({ kind: "added", name: shown.name });
        setFound(null);
        setPicked(null);
        setQuery("");
      } else {
        const at = answer.retryAt ? Date.parse(answer.retryAt) : 0;
        setOutcome({ kind: "notAdded", why: reason(answer.error ?? ""), retryAt: Number.isFinite(at) ? at : 0, candidate });
      }
    } catch (failure) {
      if (!mounted.current) return;
      if (beside !== undefined && failure instanceof WidgetRefused && failure.code === "version_conflict") {
        setOutcome({ kind: "error", text: t.choicesBesideRefused(beside, version) });
        return;
      }
      const at = failure instanceof WidgetRefused && failure.retryAt ? Date.parse(failure.retryAt) : 0;
      setOutcome({ kind: "notAdded", why: why(failure), retryAt: Number.isFinite(at) ? at : 0, candidate });
    } finally {
      busy.current = false;
      if (mounted.current) setAdding(false);
    }
  }

  async function change(run: () => Promise<{ list: ChoiceListView }>, after?: Outcome) {
    if (busy.current) return;
    busy.current = true;
    setChanging(true);
    setOutcome(null);
    try {
      const answer = await run();
      if (!mounted.current) return;
      onList(answer.list, true);
      if (after) setOutcome(after);
    } catch (failure) {
      if (mounted.current) setOutcome({ kind: "error", text: `${t.errorPrefix}${why(failure)}` });
    } finally {
      busy.current = false;
      if (mounted.current) setChanging(false);
    }
  }

  const ids = list.items.map((item) => item.id);
  const move = (index: number, by: number) => {
    const next = [...ids];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    void change(() => orderChoices(widgetId, name, next));
  };
  const candidate = found && picked !== null ? found.candidates[picked] : null;
  const waiting = retryAt > Date.now();
  const lock = searching || adding || changing;

  return (
    <div className="home-bg-choices" data-choice={name}>
      <p className="home-note">{t.choicesLead}</p>
      {list.items.length === 0 ? (
        <p className="home-bg-empty">{active ? t.choicesEmptied : t.choicesEmpty}</p>
      ) : (
        <ol className="home-bg-choice-list">
          {list.items.map((item, index) => (
            <ChoiceRow key={item.id} t={t} item={item} first={list.default === item.id} disabled={lock}
              up={index > 0 ? () => move(index, -1) : null}
              down={index < list.items.length - 1 ? () => move(index, 1) : null}
              showFirst={() => void change(() => setDefaultChoice(widgetId, name, item.id))}
              remove={() => void change(() => removeChoice(widgetId, name, item.id),
                { kind: "removed", name: placeName(item.show, item.id).name })} />
          ))}
        </ol>
      )}
      {full ? (
        <p className="home-note">{t.choiceFull(list.max)}</p>
      ) : candidate && found && picked !== null ? (
        <ChoiceConfirm t={t} found={found} candidate={candidate} active={active} adding={adding}
          onConfirm={() => void add(picked)} onBack={() => { setPicked(null); setOutcome(null); }} />
      ) : (
        <form className="home-bg-choice-search" onSubmit={(event) => void search(event)}>
          <label htmlFor={`${domId}-q`}>{t.choiceSearchLabel}</label>
          <span className="home-bg-choice-search-row">
            <input id={`${domId}-q`} type="search" value={query} maxLength={64} autoComplete="off"
              placeholder={t.choiceSearchPlaceholder} onChange={(event) => setQuery(event.target.value)} />
            <button type="submit" className="secondary-button" disabled={lock || !query.trim() || !searchHost.host} aria-busy={searching}>
              {searching && <LoaderCircle size={13} className="spin" />} {searching ? t.choiceSearching : t.choiceSearch}
            </button>
          </span>
          {searchHost.host ? (
            <span className="home-note">{t.choiceSearchNote(searchHost.host)}</span>
          ) : searchHost.failed ? (
            <span className="inline-error" role="alert">
              {t.choiceSearchHostFailed}{" "}
              <button type="button" className="quiet-button" onClick={searchHost.retry}>{t.choiceRetry}</button>
            </span>
          ) : (
            <span className="home-note" role="status">{t.choiceSearchHostReading}</span>
          )}
          {searchError && <span className="inline-error" role="alert">{searchError}</span>}
          {found && (found.candidates.length === 0 ? (
            <p className="home-note" role="status">{t.choiceNone}</p>
          ) : (
            <ul className="home-bg-choice-found">
              {found.candidates.map((option, index) => {
                const shown = placeName(option.show, `#${index + 1}`);
                return (
                  <li key={index}>
                    <button type="button" className="quiet-button" disabled={lock} aria-label={t.choicePick(shown.name)}
                      onClick={() => { setPicked(index); setOutcome(null); }}>
                      <span className="home-bg-choice-name">{shown.name}</span>
                      {shown.more && <span className="home-bg-choice-more">{shown.more}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          ))}
        </form>
      )}
      {outcome && (
        <p className={`home-bg-note${outcome.kind === "notAdded" || outcome.kind === "error" ? " is-error" : ""}`}
          role={outcome.kind === "notAdded" || outcome.kind === "error" ? "alert" : "status"}>
          <span>
            {outcome.kind === "added" ? t.choiceAdded(outcome.name)
              : outcome.kind === "removed" ? t.choiceRemoved(outcome.name)
                : outcome.kind === "error" ? outcome.text : t.choiceNotAdded(outcome.why)}
          </span>
          {outcome.kind === "notAdded" && found && (
            <button type="button" className="quiet-button" disabled={lock || waiting} onClick={() => void add(outcome.candidate)}>
              {waiting ? t.choiceRetryAt(absolute(new Date(outcome.retryAt).toISOString(), time)) : t.choiceRetry}
            </button>
          )}
        </p>
      )}
    </div>
  );
}

function ChoiceRow({ t, item, first, disabled, up, down, showFirst, remove }: {
  t: WidgetText;
  item: ChoiceItem;
  first: boolean;
  disabled: boolean;
  up: (() => void) | null;
  down: (() => void) | null;
  showFirst: () => void;
  remove: () => void;
}) {
  const shown = placeName(item.show, item.id);
  return (
    <li className="home-bg-choice" data-choice-item={item.id}>
      <span className="home-bg-choice-text">
        <span className="home-bg-choice-name">{shown.name}</span>
        {shown.more && <span className="home-bg-choice-more">{shown.more}</span>}
      </span>
      <span className="home-bg-choice-actions">
        {first ? (
          <span className="home-bg-tag">{t.choiceShownFirst}</span>
        ) : (
          <button type="button" className="quiet-button" disabled={disabled} aria-label={t.choiceShowFirstLabel(shown.name)} onClick={showFirst}>
            {t.choiceShowFirst}
          </button>
        )}
        {/* The app's tip (Tip.tsx, YN-44), not a native title; each button's own label names it with the place. */}
        <Tip content={<TipText title={t.choiceUp} />} describe={false}>
          <button type="button" className="icon-button" disabled={disabled || !up} aria-label={t.choiceUpLabel(shown.name)}
            onClick={() => up?.()}>
            <ArrowUp size={14} />
          </button>
        </Tip>
        <Tip content={<TipText title={t.choiceDown} />} describe={false}>
          <button type="button" className="icon-button" disabled={disabled || !down} aria-label={t.choiceDownLabel(shown.name)}
            onClick={() => down?.()}>
            <ArrowDown size={14} />
          </button>
        </Tip>
        <Tip content={<TipText title={t.choiceRemove} />} describe={false}>
          <button type="button" className="icon-button" disabled={disabled} aria-label={t.choiceRemoveLabel(shown.name)}
            onClick={remove}>
            <Trash2 size={14} />
          </button>
        </Tip>
      </span>
    </li>
  );
}

/** What adding this candidate sends, and how often, before the user confirms it. */
function ChoiceConfirm({ t, found, candidate, active, adding, onConfirm, onBack }: {
  t: WidgetText;
  found: ChoiceSearch;
  candidate: ChoiceSearch["candidates"][number];
  active: boolean;
  adding: boolean;
  onConfirm: () => void;
  onBack: () => void;
}) {
  const shown = placeName(candidate.show, "");
  const every = t.every(found.intervalMinutes);
  return (
    <div className="home-bg-choice-confirm" role="group" aria-label={t.choiceConfirmTitle(shown.name)}>
      <p className="home-bg-choice-name">{t.choiceConfirmTitle(shown.name)}</p>
      {shown.more && <p className="home-bg-choice-more">{shown.more}</p>}
      <p>{t.choiceSends(found.target.host, found.target.path)}</p>
      <ul className="home-bg-choice-sends">
        {sentValues(found.target, candidate.send).map(([param, value]) => (
          <li key={param}><code>{param}={value}</code></li>
        ))}
      </ul>
      <p className="home-note">{active ? t.choiceHowActive(every) : t.choiceHowDraft(every)}</p>
      <p className="home-note">{t.choicePageSees}</p>
      <span className="home-bg-choice-confirm-actions">
        <button type="button" className="secondary-button" disabled={adding} onClick={onBack}>
          {t.choiceBack}
        </button>
        <button type="button" className="primary-button" disabled={adding} aria-busy={adding} onClick={onConfirm}>
          {adding && <LoaderCircle size={13} className="spin" />} {adding ? t.choiceAdding : t.choiceConfirm}
        </button>
      </span>
    </div>
  );
}

/**
 * Where version `version`'s list `name` searches, as its offer names it: `offered` when the caller read that offer,
 * else read here. Null until it is read for this very version, a late answer for another one taken for none, and after
 * a read that failed (`failed`), which `retry` reads again.
 */
function useSearchHost(widgetId: string, version: number, name: string, offered: string | undefined) {
  const key = JSON.stringify([widgetId, version, name]);
  const [read, setRead] = useState<{ key: string; host: string | null; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (offered !== undefined) return;
    const controller = new AbortController();
    readVersion(widgetId, version, controller.signal).then(
      (answer) => {
        if (controller.signal.aborted) return;
        const listed = offerChoice(answer.offer);
        const host = listed?.name === name ? listed.list.search.host : null;
        setRead({ key, host, failed: !host });
      },
      () => {
        if (!controller.signal.aborted) setRead({ key, host: null, failed: true });
      },
    );
    return () => controller.abort();
  }, [widgetId, version, name, offered, key, attempt]);
  if (offered !== undefined) return { host: offered, failed: false, retry: () => undefined };
  const mine = read?.key === key ? read : null;
  return {
    host: mine?.host ?? null,
    failed: !!mine?.failed,
    retry: () => {
      setRead(null);
      setAttempt((n) => n + 1);
    },
  };
}

/** The card's panel of its places: the list as Core listed it, the search host as the version it reads offers it. */
export function ChoicePanel({ widgetId, title, version, list, name, active, onClose, onChanged }: {
  widgetId: string;
  title: string;
  version: number;
  name: string;
  list: ChoiceListView;
  active: boolean;
  onClose: () => void;
  /** Read the widgets again: the list, and its data, may have changed; `kept` when a change asked here was kept. */
  onChanged: (kept: boolean) => void;
}) {
  const t = useStrings(widgetText);
  // The newer of the list as listed (another device may change it) and as a change here kept it.
  const [kept, setKept] = useState(list);
  const shown = list.revision > kept.revision ? list : kept;
  return (
    <Modal open onOpenChange={(open) => !open && onClose()} title={t.choicesTitle(title)} className="home-bg-choice-panel" closeLabel={t.close}>
      <ChoiceManager widgetId={widgetId} name={name} version={version} list={shown} active={active}
        onList={(next, kept) => {
          setKept(next);
          onChanged(kept);
        }} />
    </Modal>
  );
}
