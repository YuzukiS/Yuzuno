/** Signing a machine's Claude Code or Codex in, on the user's consent
 * (YN-283): a button where the machine's login is shown, and the dialog it
 * opens. Consent first, with the fixed command; then what the CLI asks of
 * the user (Anthropic's page, which comes back to the CLI by itself, or
 * OpenAI's page and a device code); then the result as the CLI reported it.
 * Closing the dialog doesn't cancel: the button says the sign-in goes on and
 * opens it again. A Claude sign-in comes back only to a browser on the Core
 * host: elsewhere, this dialog says so and starts nothing; on a page served
 * there, it first opens the check address Core gave it, and shows the link
 * only if Core then gives it (this browser was on the Core host, for this
 * sign-in, while its way back held).
 * Only with a Core that takes the code Anthropic's page shows (tests and the
 * isolated preview) is there a field for it: sent once, for that machine's
 * launch, and emptied at once, or when the dialog closes. No password or
 * token. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { BadgeCheck, ChevronDown, ChevronRight, CircleAlert, Copy, ExternalLink, KeyRound, LoaderCircle, ShieldCheck } from "lucide-react";
import { errorText, HttpError } from "./api";
import { moment } from "./claude-sign-in";
import { codexView, codexWords } from "./codex-account";
import { STALE_AFTER_MS } from "./machine-checks";
import { Modal } from "./components";
import type { Language } from "./i18n";
import type { WorkspaceMachine } from "./RemoteCreateAgent";
import {
  cancelLaunch,
  COMMANDS,
  holds,
  launchWords,
  onCoreHost,
  pageHost,
  reachCore,
  readLaunch,
  reasonText,
  running,
  sendCode,
  startLaunch,
  untilText,
  waiting as cliWaiting,
  wholeCode,
  type Launch,
  type SignInHarness,
} from "./sign-in-launch";
import { Tip, TipText } from "./Tip";
import "./claude-sign-in.css";

type Held = { subject: string; launch: Launch | null; takesCode: boolean; error: string };
/** A request's place: the machine and CLI it was made for, and its turn. */
export type Ticket = { subject: string; n: number };

/**
 * This machine's latest launch of `harness`, read again while it runs. What
 * it holds belongs to that machine and CLI: given another, it starts from
 * nothing at once, and an answer that comes back for the one before is
 * dropped. Of answers for the same one, a later request's wins.
 */
export function useLaunch(machineId: string, harness: SignInHarness, every = 2000) {
  const subject = `${harness}:${machineId}`;
  const [held, setHeld] = useState<Held>(() => ({ subject, launch: null, takesCode: false, error: "" }));
  const current = useRef(subject);
  const asked = useRef(0);
  const applied = useRef(0);
  useLayoutEffect(() => {
    current.current = subject;
    return () => { current.current = ""; };
  }, [subject]);
  /** A ticket for a request made now, for the machine and CLI shown now. */
  const ticket = useCallback((): Ticket => ({ subject, n: ++asked.current }), [subject]);
  /** Takes in a request's answer, if it is still for what is shown and no later one was. */
  const put = useCallback((ticket: Ticket, change: Partial<Omit<Held, "subject">>) => {
    if (current.current !== ticket.subject || ticket.n < applied.current) return false;
    applied.current = ticket.n;
    setHeld((was) => current.current !== ticket.subject ? was
      : { ...(was.subject === ticket.subject ? was : { launch: null, takesCode: false, error: "" }), ...change, subject: ticket.subject });
    return true;
  }, []);
  const refresh = useCallback(async (id?: string) => {
    const mine = ticket();
    try {
      const { launch: next, takesCode } = await readLaunch(machineId, harness, id);
      return put(mine, { launch: next, takesCode, error: "" }) ? next : null;
    } catch (e) {
      put(mine, { error: errorText(e) });
      return null;
    }
  }, [machineId, harness, ticket, put]);
  useEffect(() => { void refresh(); }, [refresh]);
  const shown = held.subject === subject;
  const launch = shown ? held.launch : null;
  const takesCode = shown && held.takesCode;
  const error = shown ? held.error : "";
  const id = launch?.id;
  const going = running(launch);
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(() => void refresh(id), every);
    return () => clearInterval(timer);
  }, [going, id, every, refresh]);
  /** This page's own words for what is shown now; no request's answer is dropped for them. */
  const setError = useCallback((text: string) => {
    setHeld((was) => (was.subject === current.current ? { ...was, error: text } : was));
  }, []);
  return { launch, takesCode, error, setError, refresh, ticket, put };
}

/** Opens a launch's check address (`url`, Core's `reach`) once, then reads the launch again
 * (`again`): true once both are done. Whether this browser got there is Core's to say, by giving the
 * return link or not; nothing is read from the check's own answer. */
function useReach(url: string | undefined, again: () => Promise<unknown>) {
  const [done, setDone] = useState<string>();
  const after = useRef(again);
  useLayoutEffect(() => { after.current = again; });
  useEffect(() => {
    if (!url) return;
    let live = true;
    void reachCore(url).then(() => after.current()).finally(() => { if (live) setDone(url); });
    return () => { live = false; };
  }, [url]);
  return !!url && done === url;
}

type LaunchProps = {
  machineId: string;
  machineName: string;
  harness: SignInHarness;
  who: string;
  language: Language;
  onSignedIn?: () => void;
  /** Whether the button is offered (YN-293). Not offered, nothing shows but a
   * sign-in already running, which is read all the same. */
  offer?: boolean;
  /** What the button says: a sign-in (`signIn`), or on a machine's page
   * another account for one signed in (`switch`) or one not known to need it
   * (`anyway`), quieter. */
  ask?: "signIn" | "switch" | "anyway";
};

/**
 * The button that opens the sign-in for a machine, and the dialog. `who` is
 * the machine's name, its system user and the CLI's folder as its check
 * found them. `onSignedIn` is told once a sign-in ended signed in (the
 * machine was checked again then). Another machine or CLI (New agent's
 * machine changed, say) is a new one: the dialog closes and nothing shown,
 * asked or answered for the one before carries over.
 */
export function SignInLaunch(props: LaunchProps) {
  return <MachineSignIn key={`${props.harness}:${props.machineId}`} {...props} />;
}

function MachineSignIn({ machineId, machineName, harness, who, language, onSignedIn, offer = true, ask = "signIn" }: LaunchProps) {
  const t = launchWords(language);
  const { launch, takesCode, error, setError, refresh, ticket, put } = useLaunch(machineId, harness);
  // Where a Claude sign-in can come back by itself: a page served on the Core
  // host opens the check Core gave it, and Core gives the link only if this
  // browser got there.
  const here = onCoreHost();
  const claudeWaits = harness === "claude" && here && launch?.phase === "waiting" && !launch.endedAt;
  const check = claudeWaits ? launch?.reach : undefined;
  const checked = useReach(check?.url, () => refresh(launch?.id));
  const back = claudeWaits ? launch?.returnPage : undefined;
  const [open, setOpen] = useState(false);
  const [consent, setConsent] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  // The code from Anthropic's page, until it is sent or the dialog closes;
  // and why it wasn't sent.
  const [code, setCode] = useState("");
  const [hint, setHint] = useState("");
  const showing = useCallback((next: boolean) => {
    if (!next) {
      setCode("");
      setHint("");
    }
    setOpen(next);
  }, []);
  // The launches seen running here: only their end is told, once.
  const watched = useRef(new Set<string>());
  const going = running(launch);
  useEffect(() => {
    if (!launch) return;
    if (running(launch)) watched.current.add(launch.id);
    else if (launch.phase === "signedIn" && launch.endedAt && watched.current.delete(launch.id)) onSignedIn?.();
  }, [launch, onSignedIn]);
  function show() {
    setError("");
    setConsent(!going);
    setOpen(true);
    if (going && launch) void refresh(launch.id);
  }
  async function start() {
    if (busy) return;
    setBusy(true);
    setError("");
    const mine = ticket();
    try {
      const { launch: started } = await startLaunch(machineId, harness);
      if (put(mine, { launch: started, error: "" })) {
        setConsent(false);
        void refresh(started.id);
      }
    } catch (e) {
      put(mine, { error: errorText(e) });
    } finally {
      setBusy(false);
    }
  }
  async function stop() {
    if (!launch || busy) return;
    setBusy(true);
    const mine = ticket();
    try {
      put(mine, { launch: await cancelLaunch(machineId, launch.id) });
    } catch (e) {
      put(mine, { error: errorText(e) });
    } finally {
      setBusy(false);
    }
  }
  async function give(event: FormEvent) {
    event.preventDefault();
    if (!launch || busy) return;
    const given = code.trim();
    if (!wholeCode(given)) {
      setHint(t.notWhole);
      return;
    }
    // Emptied before it is sent: the field never holds a code it gave.
    setCode("");
    setHint("");
    setError("");
    setBusy(true);
    const mine = ticket();
    try {
      put(mine, { launch: await sendCode(machineId, launch.id, given), error: "" });
    } catch (e) {
      put(mine, { error: e instanceof HttpError && e.code && t.codeRefused[e.code] || errorText(e) });
    } finally {
      setBusy(false);
    }
  }
  async function copy(code: string) {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* the code stays shown to copy by hand */
    }
  }
  const primary = "primary-button";
  const secondary = "secondary-button";
  const until = launch ? untilText(launch.deadline, language) : "";
  const account = launch?.account;
  // The CLI's own words; a contained machine's folders refused are said in
  // the reason itself, not as the CLI's (it never started).
  const words = launch?.message && launch.reason !== "foldersRefused"
    && <p className="sign-in-cli-words"><span>{t.cliWords}: </span>{launch.message}</p>;
  const again = (
    <div className="sign-in-buttons">
      <button type="button" className={secondary} onClick={() => showing(false)}>{t.close}</button>
      <button type="button" className={primary} onClick={() => { setConsent(true); setError(""); }}>{t.restart}</button>
    </div>
  );
  let title = t.title[harness](machineName);
  let body: ReactNode;
  if ((consent || !launch) && harness === "claude" && !here && !takesCode) {
    // Its page couldn't come back here, and there is nothing else to give: nothing is started.
    body = (
      <>
        <p data-sign-in="not-here">{t.notHere(machineName)}</p>
        <div className="sign-in-note"><ShieldCheck size={18} aria-hidden="true" /><span>{t.notHereNote}</span></div>
        <div className="sign-in-buttons">
          <button type="button" className={secondary} onClick={() => showing(false)}>{t.close}</button>
        </div>
      </>
    );
  } else if (consent || !launch) {
    body = (
      <>
        <p>{t.ask[harness]}</p>
        <p className="sign-in-how">{harness === "claude" ? t.how.claude(machineName, here, takesCode) : t.how.codex}</p>
        <details>
          <summary>{t.showCommand}</summary>
          <code>{COMMANDS[harness]}</code>
        </details>
        <div className="sign-in-buttons">
          <button type="button" className={secondary} onClick={() => showing(false)}>{t.cancel}</button>
          <button type="button" className={primary} disabled={busy} onClick={() => void start()}>
            {busy && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
            {t.authorize}
          </button>
        </div>
      </>
    );
  } else if (cliWaiting(launch)) {
    const waiting = launch.phase === "waiting";
    const mine = holds(launch.id);
    // Only from a Core that takes the code Anthropic's page shows.
    const page = launch.authorize;
    // On the Core host, once Core gave it, the link that comes back to the
    // CLI by itself comes first. Checked and not given: not from here.
    const returns = !!back;
    const checking = !!check && !back && !checked;
    const stuck = !!check && !back && checked && !page;
    const codeSteps = page && (
      <>
        <p>{t.linkStep}</p>
        <a className="sign-in-page sign-in-open" data-sign-in="claude-page" href={page.url} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={14} aria-hidden="true" />
          {t.openPage}
          <small translate="no">{pageHost(page.url)}</small>
        </a>
        <form className="sign-in-give" data-sign-in="claude-code" onSubmit={(event) => void give(event)}>
          <label htmlFor={`sign-in-code-${launch.id}`}>{t.codeStep(until)}</label>
          <div>
            <input id={`sign-in-code-${launch.id}`} value={code} placeholder={t.claudeCodeLabel} aria-label={t.claudeCodeLabel}
              autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} translate="no" enterKeyHint="done"
              disabled={busy} onChange={(event) => { setCode(event.target.value); setHint(""); }} />
            <button type="submit" className={primary} disabled={busy || !code.trim()}>
              {busy && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
              {t.finish}
            </button>
          </div>
          {(hint || launch.reason === "claudeCodeIncomplete") && (
            <p className="sign-in-result warn" data-sign-in="code-hint" role="alert">
              <CircleAlert size={16} aria-hidden="true" />{hint || t.askedAgain}
            </p>
          )}
        </form>
        <div className="sign-in-note"><ShieldCheck size={18} aria-hidden="true" />
          <span>{[t.codeKept(machineName), !here && t.noCodeThere].filter(Boolean).join(language.startsWith("zh") ? "" : " ")}</span>
        </div>
      </>
    );
    body = (
      <>
        {launch.phase === "starting" && <p role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> {t.starting}</p>}
        {launch.phase === "verifying" && <p role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> {t.verifying}</p>}
        {waiting && !mine && <p data-sign-in="elsewhere">{t.elsewhere}</p>}
        {waiting && mine && harness === "claude" && !page && !back && !check && (
          <p role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> {t.gettingLink}</p>
        )}
        {waiting && harness === "claude" && checking && (
          <p role="status" data-sign-in="reaching"><LoaderCircle size={14} className="spin" aria-hidden="true" /> {t.checkingReach}</p>
        )}
        {waiting && harness === "claude" && stuck && (
          <p className="sign-in-result warn" data-sign-in="unreachable" role="alert">
            <CircleAlert size={16} aria-hidden="true" />{t.unreachable(machineName)}
          </p>
        )}
        {waiting && harness === "claude" && back && returns && (
          <>
            <p>{t.returnStep(machineName)}</p>
            <a className="sign-in-page sign-in-open" data-sign-in="claude-return" href={back.url} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={14} aria-hidden="true" />
              {t.openPage}
              <small translate="no">{pageHost(back.url)}</small>
            </a>
            <div className="sign-in-note"><ShieldCheck size={18} aria-hidden="true" /><span>{t.returnNote(machineName)}</span></div>
            {codeSteps && (
              <details className="sign-in-instead" data-sign-in="claude-instead">
                <summary>{t.useCode}</summary>
                {codeSteps}
              </details>
            )}
          </>
        )}
        {waiting && harness === "claude" && !back && (!check || checked) && codeSteps}
        {waiting && harness === "codex" && launch.device && (
          <>
            <p>{t.waitingCodex(until)}</p>
            <a className="sign-in-page" href={launch.device.verificationUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={14} aria-hidden="true" />
              {launch.device.verificationUrl}
            </a>
            <div className="sign-in-code" data-sign-in="code">
              <span>{t.codeLabel}</span>
              <strong translate="no">{launch.device.userCode}</strong>
              <button type="button" className="quiet-button" onClick={() => void copy(launch.device!.userCode)}>
                <Copy size={13} aria-hidden="true" />{copied ? t.copied : t.copy}
              </button>
            </div>
            <p className="sign-in-how">{t.deviceNote}</p>
          </>
        )}
        {waiting && mine && harness === "codex" && !launch.device && <p role="status">{t.inProgress}</p>}
        <div className="sign-in-buttons">
          <button type="button" className={secondary} onClick={() => showing(false)}>{t.closeKeeps}</button>
          <button type="button" className={stuck ? primary : secondary} disabled={busy} onClick={() => void stop()}>{t.stop}</button>
        </div>
      </>
    );
  } else if (launch.phase === "signedIn") {
    title = t.doneTitle;
    const method = account?.method ?? "";
    const subscription = harness === "claude" ? method === "claude.ai" : method === "chatgpt";
    body = (
      <>
        <p className="sign-in-result ok"><BadgeCheck size={16} aria-hidden="true" />
          {harness === "claude" ? t.doneClaude(machineName, method) : t.doneCodex(machineName, account?.plan ?? "")}
        </p>
        {!subscription && method && (
          <p className="sign-in-result warn"><CircleAlert size={16} aria-hidden="true" />
            {harness === "claude" ? t.notSubscriptionClaude(method) : t.notSubscriptionCodex(method)}
          </p>
        )}
        {launch.endedAt ? launch.checked && <p className="sign-in-how">{t.checkedNote}</p>
          : <p className="sign-in-how" role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> {t.checkingNote}</p>}
        <div className="sign-in-buttons">
          <button type="button" className={primary} onClick={() => showing(false)}>{t.done}</button>
        </div>
      </>
    );
  } else if (launch.phase === "disabled") {
    title = t.disabledTitle;
    body = <><p>{t.disabled}</p>{words}{again}</>;
  } else if (launch.phase === "expired") {
    title = t.expiredTitle;
    body = <><p>{t.expired}</p>{words}{again}</>;
  } else if (launch.phase === "cancelled") {
    title = t.cancelledTitle;
    body = <><p>{t.cancelled}</p>{again}</>;
  } else if (launch.phase === "timedOut") {
    title = t.timedOutTitle;
    body = <><p>{launch.reason === "codexTimedOut" ? reasonText(launch, machineName, language) : t.timedOut}</p>{again}</>;
  } else {
    title = t.failedTitle;
    body = <><p>{reasonText(launch, machineName, language)}</p>{words}{again}</>;
  }
  return (
    <>
      {going ? (
        <span className="sign-in-going" data-sign-in="going">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          {t.inProgress}
          <button type="button" className="quiet-button" onClick={show}>{t.view}</button>
          <button type="button" className="quiet-button" disabled={busy} onClick={() => void stop()}>{t.cancel}</button>
        </span>
      ) : offer ? (
        <button type="button" className={ask === "signIn" ? "secondary-button" : "quiet-button"} data-sign-in="open" onClick={show}>
          <KeyRound size={14} aria-hidden="true" />
          {ask === "switch" ? t.switchAccount : ask === "anyway" ? t.signInAnyway : t.open[harness]}
        </button>
      ) : null}
      <Modal open={open} onOpenChange={showing} title={title} description={who} closeLabel={t.close} className="sign-in-dialog">
        <div data-sign-in="dialog" data-phase={consent || !launch ? "consent" : launch.phase}>
          {body}
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      </Modal>
    </>
  );
}

/** A machine's Codex login on its page, where its check found Codex, with
 * its details (New agent says it in its status, MachineStatus). What its
 * last check read (YN-283): how it is signed in, the plan and week of a
 * ChatGPT login, or why that is unknown; showing it starts nothing.
 * Contained machines run no Codex. Its button follows what was read
 * (YN-293): signed out at a check under an hour old, a sign-in; signed in,
 * another account; unknown, or signed out at an older check, a sign-in
 * anyway; not read, none. */
type CodexProps = {
  machine: WorkspaceMachine;
  language: Language;
  now?: number;
  onChanged?: () => void;
};

/** Whether a machine's last check reached it and found Codex there: only then is its Codex
 * login shown (`CodexSignIn`); until then New agent says only whose login an Agent uses there. */
export function codexSignInRead(machine: Pick<WorkspaceMachine, "lastCheck">) {
  const check = machine.lastCheck;
  const codex = check?.harnesses.find((h) => h.harness === "codex");
  return !!check?.reachable && !!codex?.found && !!codex.version;
}

export function CodexSignIn(props: CodexProps) {
  // Another machine starts closed, as its sign-in starts from nothing.
  return <CodexSection key={props.machine.id} {...props} />;
}

function CodexSection({ machine, language, now = Date.now(), onChanged }: CodexProps) {
  const t = launchWords(language);
  const w = codexWords(language);
  const [open, setOpen] = useState(false);
  const check = machine.lastCheck;
  const codex = check?.harnesses.find((h) => h.harness === "codex");
  if (!check || !codex || !codexSignInRead(machine)) return null;
  const who = [machine.name, check.host?.user].filter(Boolean).join(" · ");
  const view = codexView(check, machine.name, language, now);
  const fresh = !!view.checkedAt && now - Date.parse(view.checkedAt) <= STALE_AFTER_MS;
  const ask = view.signedOut ? (fresh ? "signIn" : "anyway") : view.state === "signedIn" ? "switch" : view.state === "unknown" ? "anyway" : null;
  return (
    <section className="claude-sign-in" data-sign-in="codex" data-codex-account={codex.account?.state ?? "unread"} aria-label={t.codexTitle}>
      <div className="claude-sign-in-summary">
        <div>
          <strong><KeyRound size={15} aria-hidden="true" /> {t.codexTitle}</strong>
          {!machine.contained && <span className={`claude-sign-in-label ${view.tone}`}>{view.label}</span>}
        </div>
        {!machine.contained && view.read && view.checkedAt && (
          <time className="claude-sign-in-seen" dateTime={view.checkedAt}>{w.checkedAt(moment(view.checkedAt, now))}</time>
        )}
      </div>
      {machine.contained ? <p>{t.codexContained}</p> : (
        <>
          <p>{view.line}</p>
          <div className="claude-sign-in-buttons">
            <SignInLaunch machineId={machine.id} machineName={machine.name} harness="codex" who={who} language={language}
              onSignedIn={onChanged} offer={!!ask} ask={ask ?? undefined} />
          </div>
          <button type="button" className="quiet-button claude-sign-in-more" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            {w.more}
          </button>
          {open && (
            <dl className="machine-facts claude-sign-in-facts">
              {view.facts.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <Tip content={<TipText value={value} />} size="wide" cut>
                    <dd>{value}</dd>
                  </Tip>
                </div>
              ))}
            </dl>
          )}
        </>
      )}
    </section>
  );
}
