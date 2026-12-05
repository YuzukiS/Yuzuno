import { useContext, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Forward, MessageSquareReply, MessagesSquare, MoreHorizontal } from "lucide-react";
import { useLanguage } from "../i18n";
import { Tip, TipText } from "../Tip";
import type { Agent } from "../types";
import { CardAgents, replyRecipient, shownResponsible, taskEnded } from "./card-responsible";
import { CardSource } from "./CardSource";
import { ReassignCard } from "./ReassignCard";
import { talkText } from "./talk-text";
import { homeText } from "./home-text";
import { useHomeNavigation } from "./home-navigation";
import type { CardBinding, Section } from "./types";
import "./card-responsible.css";

/** Opens a task in the task window, as a Live Reference to it does (LiveRefs.tsx). */
export const openTask = (taskId: string) =>
  window.dispatchEvent(new CustomEvent("yuzuno:open-task-review", { detail: { taskId } }));

/**
 * The foot of a card bound to a task (YN-86 §3.2, the user's A): who answers
 * for it, in what state, as the rail says it; its task's key, which opens the
 * task; and Reply (to them, by default), Open session and Reassign. It takes
 * the place of the author's byline: who wrote this version follows, the
 * author Core records for it (YN-212 C1), else its owner, with the owner in
 * its tip when that is someone else. Above it, where the card came from
 * (CardSource, §4.3). Reassign
 * gives the card to another Agent of the Project or a new executor (§3.3,
 * §4.3), or opens its task; once the task is over there is nothing to
 * reassign. Reply's tip names whom the reply goes to by default, as the
 * reply itself chooses (replyRecipient).
 *
 * `compact`, in a request's own block (R-55, design A §4 rule 2, §6.4): its
 * task's line above already says the task, who answers for it and in what
 * state, and the block is the request, so the foot says who wrote this version
 * only where that is someone else, and every action of the card is under its
 * one "More actions" button, the request's own row being its ways in: these,
 * and the card's own (`more`: Pin, Copy report), each on its usual condition.
 * No source line, which would name the request it is in. The reply and the
 * reassign dialog give the focus back to that button when they close; the
 * list closes once the focus leaves it, without taking the focus back.
 */
export function CardResponsible({
  section,
  card,
  readOnly,
  reply,
  place,
  compact = false,
  more,
}: {
  section: Section;
  card: CardBinding;
  readOnly: boolean;
  /** The card's Project, its Workspace and the Project's open Agents: where Reply and Reassign go. */
  place?: { projectId: string; workspaceId: string; agents: Agent[] };
  /** The card's Reply, where it takes one (a report or status, live): open or not, and its toggle. */
  reply?: { open: boolean; onToggle: () => void; button: RefObject<HTMLButtonElement | null> } | null;
  /** In a request's own block: its actions, and its writer only when not who answers for it. */
  compact?: boolean;
  /** Compact, the card's own actions (Pin, Copy report), after these in its one menu; `anchor`, the menu's button. */
  more?: (anchor: RefObject<HTMLButtonElement | null>) => ReactNode;
}) {
  const language = useLanguage();
  const t = homeText(language);
  const navigate = useHomeNavigation();
  const all = useContext(CardAgents);
  const who = shownResponsible(card, all, language);
  const [reassigning, setReassigning] = useState(false);
  const [done, setDone] = useState("");
  const reassignButton = useRef<HTMLButtonElement | null>(null);
  // Compact, its actions' menu: open or not, and its button, where the focus comes back to.
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  useEffect(() => {
    if (!menuOpen) return;
    const away = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menuOpen]);
  // An action chosen from the menu closes it, the focus on its button until the action takes it (the reply's field,
  // the dialog), and back there after.
  const chosen = (act: () => void) => () => {
    if (compact) {
      setMenuOpen(false);
      trigger.current?.focus();
    }
    act();
  };
  // Whom Reply sends to: Core's responsible Agent while open here, else the author; not a released executor.
  const recipient = place ? replyRecipient(section, place.agents) : who?.agentId ?? section.owner.agentId;
  const replyTo = (place?.agents.find((agent) => agent.id === recipient) ?? all.get(recipient))?.name
    ?? (recipient === section.owner.agentId ? section.owner.name : who?.name ?? section.owner.name);
  const ended = taskEnded(card);
  const task = card.task.id;
  // Who wrote this version (YN-212 C1; an older Core's owner wrote every version), and whose card it is when not theirs.
  const writer = section.author ?? section.owner;
  const kept = writer.agentId !== section.owner.agentId ? t.keptBy(section.owner.name) : null;
  const wrote = <span className="home-card-author">{t.writtenBy(writer.name)}</span>;
  const canReassign = !!place && section.id !== undefined;
  const name = (
    <span className="home-card-responsible-name">
      <span className={`status-dot${who?.dot ? ` ${who.dot}` : ""}`} aria-hidden="true" />
      <strong>{who?.name}</strong>
    </span>
  );
  // The card a request was routed to: its topic's own section, not each sub-section bound to the same task.
  const source = card.handoffs && place && !compact && !section.key.includes("/") ? card.handoffs : null;
  // Who wrote it, unless, in a request's block, that is who answers for it (said once, by its task's line).
  const byline = !compact || writer.agentId !== who?.agentId;
  // Reply (to them, by default), Open session and Reassign; compact, in its menu, where the reply and the dialog give
  // the focus back to the menu's button.
  const actions: ReactNode[] = [];
  if (reply)
    actions.push(
      <Tip key="reply" content={<TipText title={t.replyTitle(replyTo)} />} describe={false}>
        <button
          type="button"
          className="quiet-button home-reply-open"
          ref={compact ? undefined : reply.button}
          aria-expanded={reply.open}
          aria-label={t.replyLabel(section.title)}
          onClick={chosen(reply.onToggle)}
        >
          <MessageSquareReply size={13} aria-hidden="true" />
          {t.reply}
        </button>
      </Tip>,
    );
  if (who)
    actions.push(
      <button
        key="session"
        type="button"
        className="quiet-button home-card-session"
        aria-label={t.openSessionLabel(who.name)}
        onClick={chosen(() => navigate({ kind: "agent", agentId: who.agentId }))}
      >
        <MessagesSquare size={13} aria-hidden="true" />
        {t.openSession}
      </button>,
    );
  if (!readOnly && !ended)
    actions.push(
      <Tip key="reassign" content={<TipText title={canReassign ? talkText(language).reassignTip : t.reassignTitle(task)} />} describe={false}>
        <button
          type="button"
          className="quiet-button home-card-reassign"
          ref={compact ? undefined : reassignButton}
          aria-haspopup={canReassign ? "dialog" : undefined}
          onClick={chosen(() => (canReassign ? setReassigning(true) : openTask(task)))}
        >
          <Forward size={13} aria-hidden="true" />
          {t.reassign}
        </button>
      </Tip>,
    );
  return (
    <>
    {source && place && <CardSource section={section} handoffs={source} projectId={place.projectId} />}
    <div className={`home-card-responsible${compact ? " is-compact" : ""}`} role="group" aria-label={t.responsibleLabel(section.title)}
      data-responsible={who?.agentId ?? ""}>
      <span className="home-card-responsible-who">
        {!compact && (
          <>
            <span className="home-card-responsible-label">{t.responsible}</span>
            {who ? (
              <>
                {name}
                {/* Its whole state, when the line cuts it. */}
                <Tip content={<TipText title={who.state} />} cut>
                  <span className="home-card-responsible-state" data-dot={who.dot || undefined}>{who.state}</span>
                </Tip>
              </>
            ) : (
              <span className="home-card-responsible-none">{t.noResponsible}</span>
            )}
            <Tip content={<TipText title={card.task.title || t.openTask(task)} />} describe={false}>
              <button type="button" className="home-card-task" aria-label={t.openTask(task)} onClick={() => openTask(task)}>
                {task}
              </button>
            </Tip>
          </>
        )}
        {byline && (kept ? <Tip content={<TipText title={kept} />}>{wrote}</Tip> : wrote)}
      </span>
      {actions.length > 0 && !compact && <span className="home-card-responsible-actions">{actions}</span>}
      {(actions.length > 0 || more) && compact && (
        <span
          ref={menu}
          className="home-summary-more home-card-responsible-actions home-card-more"
          onKeyDown={(event) => {
            if (event.key === "Escape" && menuOpen) {
              event.preventDefault();
              event.stopPropagation();
              setMenuOpen(false);
              trigger.current?.focus();
            }
          }}
          // Tabbed past (review b021789d): closed where the focus went, which it keeps. A focus going nowhere (a click a
          // browser does not focus) is the pointer's, which closes the list itself.
          onBlur={(event) => {
            const to = event.relatedTarget;
            if (menuOpen && to instanceof Node && !event.currentTarget.contains(to)) setMenuOpen(false);
          }}
        >
          <Tip content={menuOpen ? null : <TipText title={t.moreActions} />} describe={false}>
            <button
              ref={(button) => {
                trigger.current = button;
                reassignButton.current = button;
                if (reply) reply.button.current = button;
              }}
              type="button"
              className="icon-button home-card-more-open"
              aria-expanded={menuOpen}
              aria-controls={menuId}
              aria-label={t.moreActionsLabel(section.title)}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>
          </Tip>
          <span id={menuId} className="home-summary-more-list" role="group" aria-label={t.moreActions} hidden={!menuOpen}>
            {actions}
            {more?.(trigger)}
          </span>
        </span>
      )}
    </div>
    {done && (
      <p className="home-note home-card-reassigned" role="status">
        {done}
      </p>
    )}
    {canReassign && place && (
      <ReassignCard
        open={reassigning}
        onOpenChange={(open) => {
          setReassigning(open);
          if (!open) requestAnimationFrame(() => reassignButton.current?.focus());
        }}
        section={section}
        sectionId={section.id!}
        projectId={place.projectId}
        workspaceId={place.workspaceId}
        members={place.agents}
        responsible={who && !who.former ? { agentId: who.agentId, name: who.name } : null}
        task={task}
        onOpenTask={() => {
          setReassigning(false);
          openTask(task);
        }}
        onDone={setDone}
      />
    )}
    </>
  );
}
