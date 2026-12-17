/** Signing a machine's Claude Code or Codex in, on the user's consent
 * (YN-283): a button where the machine's login is shown, and the dialog it
 * opens. Consent first, with the fixed command; then what the CLI asks of
 * the user (a browser on the machine, or OpenAI's page and a device code);
 * then the result as the CLI reported it. Closing the dialog doesn't cancel:
 * the button says the sign-in goes on and opens it again. Nothing here is a
 * field for a code, password or token. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BadgeCheck, CircleAlert, Copy, ExternalLink, KeyRound, LoaderCircle, ShieldCheck } from "lucide-react";
import { errorText } from "./api";
import { Modal } from "./components";
import type { Language } from "./i18n";
import type { WorkspaceMachine } from "./RemoteCreateAgent";
import {
  cancelLaunch,
  COMMANDS,
  launchWords,
  readLaunch,
  reasonText,
  running,
  startLaunch,
  untilText,
  waiting as cliWaiting,
  type Launch,
  type SignInHarness,
} from "./sign-in-launch";
import "./claude-sign-in.css";

type Held = { subject: string; launch: Launch | null; error: string };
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
  const [held, setHeld] = useState<Held>(() => ({ subject, launch: null, error: "" }));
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
      : { ...(was.subject === ticket.subject ? was : { launch: null, error: "" }), ...change, subject: ticket.subject });
    return true;
  }, []);
  const refresh = useCallback(async (id?: string) => {
    const mine = ticket();
    try {
      const next = await readLaunch(machineId, harness, id);
      return put(mine, { launch: next, error: "" }) ? next : null;
    } catch (e) {
      put(mine, { error: errorText(e) });
      return null;
    }
  }, [machineId, harness, ticket, put]);
  useEffect(() => { void refresh(); }, [refresh]);
  const shown = held.subject === subject;
  const launch = shown ? held.launch : null;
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
  return { launch, error, setError, refresh, ticket, put };
}

type LaunchProps = {
  machineId: string;
  machineName: string;
  harness: SignInHarness;
  who: string;
  language: Language;
  onSignedIn?: () => void;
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

function MachineSignIn({ machineId, machineName, harness, who, language, onSignedIn }: LaunchProps) {
  const t = launchWords(language);
  const { launch, error, setError, refresh, ticket, put } = useLaunch(machineId, harness);
  const [open, setOpen] = useState(false);
  const [consent, setConsent] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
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
  const words = launch?.message && <p className="sign-in-cli-words"><span>{t.cliWords}: </span>{launch.message}</p>;
  const again = (
    <div className="sign-in-buttons">
      <button type="button" className={secondary} onClick={() => setOpen(false)}>{t.close}</button>
      <button type="button" className={primary} onClick={() => { setConsent(true); setError(""); }}>{t.restart}</button>
    </div>
  );
  let title = t.title[harness](machineName);
  let body: ReactNode;
  if (consent || !launch) {
    body = (
      <>
        <p>{t.ask[harness]}</p>
        <p className="sign-in-how">{harness === "claude" ? t.how.claude(machineName) : t.how.codex}</p>
        <details>
          <summary>{t.showCommand}</summary>
          <code>{COMMANDS[harness]}</code>
        </details>
        <div className="sign-in-buttons">
          <button type="button" className={secondary} onClick={() => setOpen(false)}>{t.cancel}</button>
          <button type="button" className={primary} disabled={busy} onClick={() => void start()}>
            {busy && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
            {t.authorize}
          </button>
        </div>
      </>
    );
  } else if (cliWaiting(launch)) {
    const waiting = launch.phase === "waiting";
    body = (
      <>
        {launch.phase === "starting" && <p role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> {t.starting}</p>}
        {launch.phase === "verifying" && <p role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> {t.verifying}</p>}
        {waiting && harness === "claude" && (
          <>
            <p>{t.waitingClaude(machineName, until)}</p>
            <div className="sign-in-note"><ShieldCheck size={18} aria-hidden="true" /><span>{t.browserNote(machineName)}</span></div>
          </>
        )}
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
        {waiting && harness === "codex" && !launch.device && <p role="status">{t.inProgress}</p>}
        <div className="sign-in-buttons">
          <button type="button" className={secondary} onClick={() => setOpen(false)}>{t.closeKeeps}</button>
          <button type="button" className={secondary} disabled={busy} onClick={() => void stop()}>{t.stop}</button>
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
          <button type="button" className={primary} onClick={() => setOpen(false)}>{t.done}</button>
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
      ) : (
        <button type="button" className="secondary-button" data-sign-in="open" onClick={show}>
          <KeyRound size={14} aria-hidden="true" />
          {t.open[harness]}
        </button>
      )}
      <Modal open={open} onOpenChange={setOpen} title={title} description={who} closeLabel={t.close} className="sign-in-dialog">
        <div data-sign-in="dialog" data-phase={consent || !launch ? "consent" : launch.phase}>
          {body}
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      </Modal>
    </>
  );
}

/** A machine's Codex sign-in, where its check found Codex: on the machine's
 * page and in New agent for Codex. Contained machines run no Codex. */
export function CodexSignIn({ machine, language, onChanged }: { machine: WorkspaceMachine; language: Language; onChanged?: () => void }) {
  const t = launchWords(language);
  const check = machine.lastCheck;
  const codex = check?.harnesses.find((h) => h.harness === "codex");
  if (!check?.reachable || !codex?.found || !codex.version) return null;
  const who = [machine.name, check.host?.user].filter(Boolean).join(" · ");
  return (
    <section className="claude-sign-in" data-sign-in="codex" aria-label={t.codexTitle}>
      <div className="claude-sign-in-summary">
        <div><strong><KeyRound size={15} aria-hidden="true" /> {t.codexTitle}</strong></div>
      </div>
      {machine.contained ? <p>{t.codexContained}</p> : (
        <>
          <p>{t.codexLine(codex.version)}</p>
          <div className="claude-sign-in-buttons">
            <SignInLaunch machineId={machine.id} machineName={machine.name} harness="codex" who={who} language={language} onSignedIn={onChanged} />
          </div>
        </>
      )}
    </section>
  );
}
