/** The chosen machine's status in New agent (YN-293): its tool and name, when
 * it was checked with Check again beside it, one line of what that check
 * found for the harness chosen, the sign-in when it is needed or running, and
 * every layer under Details. The same for the Core host and SSH machines.
 * Reasons are visible text, never only a tooltip. */
import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, LoaderCircle, RotateCw } from "lucide-react";
import type { Language } from "./i18n";
import type { MachineStatusView } from "./machine-status";
import { newAgentText } from "./new-agent-text";
import { SignInLaunch } from "./SignInLaunch";
import { Tip, TipText } from "./Tip";
import "./machines.css";

/** Now, again every minute while `active`: how long ago a check was moves on; nothing is checked for it. */
export function useMinute(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function MachineStatus({
  view,
  machineId,
  disabled,
  language,
  onRecheck,
  onSignedIn,
}: {
  view: MachineStatusView;
  machineId: string;
  /** The read-only preview: nothing is checked or signed in from here. */
  disabled: boolean;
  language: Language;
  onRecheck: () => void;
  /** A sign-in started here ended signed in (Core checked the machine again then). */
  onSignedIn: () => void;
}) {
  const t = newAgentText(language).status;
  const [details, setDetails] = useState(false);
  const factsId = useId();
  return (
    <section
      className="create-status"
      data-tone={view.tone}
      data-status={view.state}
      data-checking={(view.checking && !view.first) || undefined}
      aria-label={`${view.tool} · ${view.machine}`}
    >
      <div className="create-status-head">
        {/* The dot stays on the title's first line however long the machine's name
            and large the text; the check running turns beside its words ("Checking…"),
            the first one too: one spinner. */}
        <span className="create-status-who">
          <span className="create-status-mark" aria-hidden="true">
            <span className="create-status-dot" />
          </span>
          <span className="create-status-title">
            {view.tool} <small>· {view.machine}</small>
          </span>
        </span>
        <span className="create-status-side">
          {view.checking ? (
            <span className="create-status-time checking">
              <LoaderCircle size={12} className="spin" aria-hidden="true" /> {t.checking}
            </span>
          ) : (
            view.time && (
              <>
                <Tip content={<TipText title={view.time.full} />}>
                  <time className="create-status-time" dateTime={view.time.at}>
                    {view.time.label}
                  </time>
                </Tip>
                {view.time.stale && <span className="create-status-stale">{t.stale}</span>}
              </>
            )
          )}
          <button
            type="button"
            className="quiet-button create-status-recheck"
            disabled={disabled || view.checking}
            onClick={onRecheck}
          >
            <RotateCw size={13} aria-hidden="true" />
            {t.checkAgain}
          </button>
        </span>
      </div>
      <div className="create-status-body">
        <div className="create-status-lines" role="status">
          {view.lines.map((line, i) => (
            <p key={i} className="create-status-line">
              {line.strong && <strong>{line.strong}</strong>}
              {line.text}
            </p>
          ))}
          {view.reasons.map((reason, i) => (
            <p key={`reason-${i}`} className="create-status-reason">
              {reason}
            </p>
          ))}
          {view.note && <p className="create-status-error">{view.note}</p>}
        </div>
        {/* Mounted for the harness chosen, so a sign-in already running always shows. */}
        {view.signIn && !disabled && (
          <div className="create-status-actions">
            <SignInLaunch
              machineId={machineId}
              machineName={view.machine}
              harness={view.signIn}
              who={view.who}
              language={language}
              offer={view.offerSignIn}
              onSignedIn={onSignedIn}
            />
          </div>
        )}
        {view.facts && (
          <>
            <button
              type="button"
              className="quiet-button create-status-more"
              aria-expanded={details}
              aria-controls={factsId}
              onClick={() => setDetails((open) => !open)}
            >
              {details ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              {details ? t.hideDetails : t.details}
            </button>
            {details && (
              <dl id={factsId} className="create-status-facts">
                {view.facts.map((fact) => (
                  <div key={fact.label}>
                    <dt>{fact.label}</dt>
                    <dd>
                      <span>{fact.value}</span>
                      {fact.reason && <span className="create-status-reason">{fact.reason}</span>}
                      {fact.chips && fact.chips.length > 0 && (
                        <span className="create-status-chips">
                          <span>{t.also}</span>
                          {fact.chips.map((chip) => (
                            <Tip key={chip.label} content={chip.tip ? <TipText body={chip.tip} /> : null}>
                              <span className={`harness-chip ${chip.state}`}>{chip.label}</span>
                            </Tip>
                          ))}
                        </span>
                      )}
                      {fact.note && <span className="create-status-note">{fact.note}</span>}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </>
        )}
      </div>
    </section>
  );
}
