/** A machine's Claude Code login where Yuzuno shows it (YN-283): a line in
 * the Machines list, a section on a machine's page and in New agent, and a
 * card in place of a Turn's error when Claude Code couldn't sign in. One
 * view (claude-sign-in.ts) for all of them, so they never disagree.
 *
 * Nothing here sends or retries: checking again is the machine check the
 * Machines page runs, and putting the failed message back only adds its text
 * to the composer, after what is already there. Signing in is the user's own
 * consent in SignInLaunch's dialog, offered where a login is needed. */
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, CircleAlert, KeyRound, LoaderCircle, RotateCcw, Wifi } from "lucide-react";
import { api, errorText } from "./api";
import { runMachineCheck } from "./machine-checks";
import { Tip, TipText } from "./Tip";
import {
  failedScope,
  moment,
  scopeName,
  signInView,
  signInWords,
  claudeAuthOf,
  type SignInError,
} from "./claude-sign-in";
import type { Language } from "./i18n";
import type { WorkspaceMachine } from "./RemoteCreateAgent";
import type { Agent, NativeTurn } from "./types";
import { SignInLaunch } from "./SignInLaunch";
import "./claude-sign-in.css";

/** Whether the machine's last check reached its Claude Code CLI, and who a
 * sign-in there runs as: the machine, its system user and the CLI's folder. */
export function claudeTarget(machine: WorkspaceMachine) {
  const check = machine.lastCheck;
  const claude = check?.harnesses.find((h) => h.harness === "claude");
  const there = !!check?.reachable && !!claude?.version;
  const who = [machine.name, check?.host?.user, claude?.signIn?.folder].filter(Boolean).join(" · ");
  return { there, who };
}

/** The Machines list's line, or nothing where its last check says nothing of Claude Code. */
export function ClaudeSignInRow({ machine, language, now = Date.now() }: { machine: WorkspaceMachine; language: Language; now?: number }) {
  const view = signInView(machine, language, now);
  if (!view.row) return null;
  return (
    <span className={`claude-sign-in-row ${view.tone}`} data-claude-sign-in="row">
      <i aria-hidden="true" />
      {view.row}
    </span>
  );
}

/** A machine's Claude Code login: on its page with its details, in New agent without. */
export function ClaudeSignInSection({
  machine,
  place,
  language,
  now = Date.now(),
  onChanged,
}: {
  machine: WorkspaceMachine;
  place: "detail" | "create";
  language: Language;
  now?: number;
  /** Told once a sign-in started here ended signed in. */
  onChanged?: () => void;
}) {
  const t = signInWords(language);
  const view = signInView(machine, language, now);
  const target = claudeTarget(machine);
  const [open, setOpen] = useState(false);
  return (
    <section className="claude-sign-in" data-claude-sign-in={place} aria-label={t.title}>
      <div className="claude-sign-in-summary">
        <div>
          <strong><KeyRound size={15} aria-hidden="true" /> {t.title}</strong>
          <span className={`claude-sign-in-label ${view.tone}`}>{view.method}</span>
        </div>
        {view.checkedAt && (
          <time className="claude-sign-in-seen" dateTime={view.checkedAt}>{t.checkedAt(moment(view.checkedAt, now))}</time>
        )}
      </div>
      <p>{view.state} · {place === "create" ? machine.name : view.source}</p>
      {/* Core's words for a signed-out login: here, once, not also under the check. */}
      {view.hint && <p className="claude-sign-in-hint">{view.hint}</p>}
      {view.needsSignIn && target.there && (
        <div className="claude-sign-in-buttons">
          <SignInLaunch machineId={machine.id} machineName={machine.name} harness="claude" who={target.who} language={language} onSignedIn={onChanged} />
        </div>
      )}
      {place === "detail" && (
        <>
          <button type="button" className="quiet-button claude-sign-in-more" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            {t.more}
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
          {view.others.length > 0 && (
            <div className="claude-sign-in-others">
              <h5>{t.othersTitle}</h5>
              <ul>
                {view.others.map((other) => (
                  <li key={other.scope} className={other.failed ? "warn" : undefined}>
                    <span>{other.name}</span>
                    {other.line && <span> · {other.line}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// One read of the machines for the cards shown together, not one each.
let reading: { at: number; machines: Promise<WorkspaceMachine[]> } | null = null;
function readMachines(again = false) {
  if (again || !reading || Date.now() - reading.at > 5_000) {
    const machines = api<{ machines: WorkspaceMachine[] }>("/machines").then((r) => r.machines || []);
    reading = { at: Date.now(), machines };
    machines.catch(() => { if (reading?.machines === machines) reading = null; });
  }
  return reading.machines;
}

/** When the Turn ended, as Core saw it, in milliseconds; null when it didn't say. */
const endedAt = (turn: NativeTurn) =>
  typeof turn._yuzunoCompletedAt === "number" ? turn._yuzunoCompletedAt
    : typeof turn.completedAt === "number" ? turn.completedAt * 1000 : null;

/**
 * In place of a Turn's error when Claude Code couldn't use its login: its
 * words once, which machine, and on the latest Turn what can be done: check
 * the machine again, and once a check after the failure found a login, put
 * the message that failed back in the composer. Nothing is sent again.
 */
export function ClaudeSignInCard({
  agent,
  turn,
  error,
  latest,
  text,
  hasFiles,
  onDraft,
  language,
}: {
  agent: Agent;
  turn: NativeTurn;
  error: SignInError;
  /** The Agent's latest Turn: only it offers checking and putting back. */
  latest: boolean;
  /** Your message the Turn started with, when it was yours. */
  text?: string;
  hasFiles?: boolean;
  onDraft?: (agentId: string, text: string, origin?: string) => unknown;
  language: Language;
}) {
  const t = signInWords(language);
  const [machine, setMachine] = useState<WorkspaceMachine | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState("");
  const [checked, setChecked] = useState(false);
  const [putBack, setPutBack] = useState(false);
  useEffect(() => {
    if (!latest) return;
    let live = true;
    readMachines().then((list) => { if (live) setMachine(list.find((m) => m.id === error.machineId) ?? null); }, () => {});
    return () => { live = false; };
  }, [latest, error.machineId]);
  const name = error.machineId === "local" ? t.thisPc : agent.remote?.machine.name || machine?.name || error.machineId;
  const auth = claudeAuthOf(machine?.claudeAuth);
  // The login this Turn failed in, while Core still holds its failure; a
  // Turn of the machine's own login when it doesn't (cleared, or older).
  const scope = failedScope(auth, turn.id);
  const ownLogin = !scope || scope.scope === auth?.scope;
  const view = machine ? signInView(machine, language) : null;
  const target = machine ? claudeTarget(machine) : null;
  const check = machine?.lastCheck;
  const failedAt = endedAt(turn) ?? (scope?.failure ? Date.parse(scope.failure.at) : NaN);
  const claude = check?.harnesses.find((h) => h.harness === "claude");
  // A check after this Turn that found a login for the machine's own scope.
  const found = ownLogin && !!check?.reachable && claude?.signIn?.state === "signedIn"
    && !Number.isNaN(failedAt) && Date.parse(check.checkedAt) > failedAt;
  // A sign-in from this card ended signed in: the machine was checked again.
  async function signedIn() {
    try {
      const list = await readMachines(true);
      setMachine(list.find((m) => m.id === error.machineId) ?? null);
      setChecked(true);
    } catch (e) {
      setCheckError(errorText(e));
    }
  }
  async function checkAgain() {
    if (checking) return;
    setChecking(true);
    setCheckError("");
    try {
      await runMachineCheck(error.machineId);
      const list = await readMachines(true);
      setMachine(list.find((m) => m.id === error.machineId) ?? null);
      setChecked(true);
    } catch (e) {
      setCheckError(errorText(e));
    } finally {
      setChecking(false);
    }
  }
  return (
    <section className="claude-sign-in claude-sign-in-failed" data-claude-sign-in="chat" role="alert">
      <div className="claude-sign-in-summary">
        <div>
          <strong><CircleAlert size={15} aria-hidden="true" /> {t.chatTitle}</strong>
          {latest && view && <span className={`claude-sign-in-label ${view.tone}`}>{view.method}</span>}
        </div>
        <span className="claude-sign-in-seen">{name}</span>
      </div>
      <p className="claude-sign-in-words">{error.message}</p>
      {latest && (
        <>
          {!ownLogin && scope && <p>{t.notMachineLogin(scopeName(scope, language))}</p>}
          {found && <p>{t.foundNow}</p>}
          {checked && !found && ownLogin && <p>{t.stillOut}</p>}
          {checked && !found && ownLogin && claude?.error && <p className="claude-sign-in-hint">{claude.error}</p>}
          {checkError && <p className="inline-error">{checkError}</p>}
          <div className="claude-sign-in-buttons">
            {ownLogin && !found && (
              <button type="button" className="secondary-button" disabled={checking} onClick={() => void checkAgain()}>
                {checking ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Wifi size={14} aria-hidden="true" />}
                {checking ? t.checking : t.checkAgain}
              </button>
            )}
            {ownLogin && !found && machine && target?.there && (
              <SignInLaunch machineId={machine.id} machineName={name} harness="claude" who={target.who} language={language} onSignedIn={() => void signedIn()} />
            )}
            {(found || !ownLogin) && text && onDraft && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => { if (onDraft(agent.id, text, `claude-sign-in:${turn.id}`) !== false) setPutBack(true); }}
              >
                <RotateCcw size={14} aria-hidden="true" />
                {t.putBack}
              </button>
            )}
          </div>
          {(found || !ownLogin) && text && hasFiles && <p className="claude-sign-in-note">{t.putBackFiles}</p>}
          {putBack && <p className="claude-sign-in-note" role="status">{t.putBackDone}</p>}
        </>
      )}
    </section>
  );
}
