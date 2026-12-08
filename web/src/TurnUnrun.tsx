import { useState, type ReactNode } from "react";
import { CircleSlash, LoaderCircle } from "lucide-react";
import { errorText, post } from "./api";
import { parseMessageLink, useMessageLinks } from "./deep-link";
import { langTag, useLanguage } from "./i18n";
import type { Agent, NativeTurn } from "./types";
import { byAutoMode, callTarget, finalReply, unrunCalls, unrunHeading, unrunSource, unrunWords } from "./unrun-calls";
import "./turn-unrun.css";

/**
 * The calls of an ended Turn that did not run (YN-267), below its reply:
 * "Replied · N actions not run" beside a reply Core marked final, else just
 * how many. It says this Turn's reply only, never that the user's request,
 * a task or a delivery is done, nor that a call ran. Each call is listed
 * with who decided and why, as text, and links to its row; the reply has
 * its own link. Where auto mode decided and the Agent is still in auto mode,
 * the user may switch it to Ask before actions with the same request Agent
 * settings sends: nothing is run, retried or approved by it.
 */
export function TurnUnrun({ agent, turn }: { agent: Agent; turn: NativeTurn }) {
  const language = useLanguage();
  const t = unrunWords(language);
  const links = useMessageLinks();
  const [switching, setSwitching] = useState(false);
  const [switched, setSwitched] = useState(false);
  const [error, setError] = useState("");
  const calls = unrunCalls(turn);
  if (!calls.length || /inProgress|running/.test(turn.status)) return null;
  const reply = turn.status !== "interrupted" ? finalReply(turn) : undefined;
  const link = (itemId: string, label: string, children: ReactNode) => {
    const href = links?.href(agent, turn.id, itemId);
    if (!href) return children;
    return (
      <a href={href} className="turn-unrun-link" aria-label={label} onClick={(event) => {
        const parsed = links && parseMessageLink(href);
        if (!parsed) return;
        event.preventDefault();
        links.open(parsed);
      }}>{children}</a>
    );
  };
  const offerAsk = agent.harness === "claude" && !agent.closedAt && agent.settings?.permissionMode === "auto"
    && calls.some(({ call }) => byAutoMode(call));
  async function askBefore() {
    if (switching) return;
    setSwitching(true);
    setError("");
    try {
      // As Agent settings saves it: the model as it is, the saved effort
      // kept, and the mode chosen. Core applies it to the live session.
      await post(`/agents/${encodeURIComponent(agent.id)}/settings`, { model: agent.model, permissionMode: "default" });
      setSwitched(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSwitching(false);
    }
  }
  const headingId = `turn-unrun-${turn.id}`;
  return (
    <section className="turn-unrun" aria-labelledby={headingId} lang={langTag(language)}>
      <h3 id={headingId} className="turn-unrun-heading">
        <CircleSlash size={14} aria-hidden="true" />
        {unrunHeading(turn, calls.length, language)}
      </h3>
      <p className="turn-unrun-note">{reply ? t.repliedNote : t.stoppedNote}</p>
      {reply && <p className="turn-unrun-reply">{link(reply.id, t.finalReply, t.finalReply)}</p>}
      <ul className="turn-unrun-list" aria-label={t.list}>
        {calls.map(({ call, item }) => {
          const name = call.name || (typeof item?.name === "string" ? item.name : "") || "Tool";
          const target = callTarget(item);
          return (
            <li key={call.toolUseId}>
              {link(call.toolUseId, t.showCall(name), (
                <span className="turn-unrun-call">
                  <strong lang="">{name}</strong>
                  {target && <code lang="">{target}</code>}
                </span>
              ))}
              <span className="turn-unrun-why">{unrunSource(call, t)}</span>
            </li>
          );
        })}
      </ul>
      {switched ? <p className="turn-unrun-note" role="status">{t.switched}</p> : offerAsk && (
        <div className="turn-unrun-ask">
          <p className="turn-unrun-note">{t.switchHint}</p>
          <button type="button" className="secondary-button" disabled={switching} onClick={() => void askBefore()}>
            {switching && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
            {switching ? t.switching : t.switchToAsk}
          </button>
        </div>
      )}
      {error && <p role="alert" className="inline-error">{error}</p>}
    </section>
  );
}
