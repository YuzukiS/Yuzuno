import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { LoaderCircle, MessageSquareReply, Send, Trash2, X } from "lucide-react";
import { errorText, HttpError, shortcutModifier } from "../api";
import { CopyButton } from "../components";
import { useStrings } from "../i18n";
import { useSurfaceIn } from "../surface";
import { returnSends, useDevicePreferences } from "../device-preferences";
import { touchKeyboard } from "../touch-input";
import type { Agent } from "../types";
import { TargetPicker } from "./AskReply";
import { dropPendingReply, explain, latestSection, OLDER_CORE, olderCore, olderCoreFiles, olderCoreImages, outboxKey, pendingReply, resendReply, sendReply } from "./home-api";
import { replyRecipient } from "./card-responsible";
import { useHistoryPages } from "./history-pages";
import { homeText } from "./home-text";
import { draftStore } from "./reply-drafts";
import { ReplyLength, replyTooLong } from "./reply-limit";
import { HomeComposer } from "./HomeComposer";
import { ImageAttachments } from "../ImageAttachments";
import { FileAttachments } from "../FileAttachments";
import { homeImageUrl, takesImages, validHomeImages, type HomeImage } from "./home-images";
import { agentTakesFiles, homeFileUrl, sameFiles, validHomeFiles, type HomeFile } from "./home-files";
import type { ComposerHandle } from "../PastedTextComposer";
import type { TextBlock } from "../message-content";
import type { ProjectPanel, Section } from "./types";
import { Tip, TipText } from "../Tip";

/**
 * Replies to report and status cards (T-174). A reply goes to the card's
 * author, or to an Agent the user picks when the author can't take it, as one
 * user message through Core. It names the card's key, and the version and
 * title it goes to: always the card's latest (YN-38), the one on screen when
 * it is sent. Should Core have a newer one by then, Core refuses that version
 * and the reply goes to the newer one, as Home reads it then. It changes no
 * ask, task or Seen mark.
 *
 * A card can show in several places at once (its project, a pinned widget,
 * History): every place shows the same reply, one per card, so the text and
 * a send in progress are shared, and a send started in one place blocks
 * another anywhere. Drafts are kept across reloads until sent or discarded,
 * also after their card has left Home.
 */

export type CardDraft = {
  key: string;
  /** The whole reply, as it is sent. */
  text: string;
  /** Where its paste blocks are in `text` (YN-91, HomeComposer). */
  blocks?: TextBlock[];
  /** The images attached (YN-134), saved to the Project's images. */
  images?: HomeImage[];
  /** The files attached (YN-145), saved to the Project's files. */
  files?: HomeFile[];
  /** The card's title when last written in, said if the card leaves Home. */
  title: string;
  agentId: string;
  at: string;
  /** Drafts from before YN-38: the version they were begun on, not used. */
  version?: number;
};

/** Core refused the version a card reply named: the card has a newer one,
 * or another section is under its key now. Nothing was sent. */
const movedOn = (error: unknown) =>
  error instanceof HttpError && error.code === "message_not_submitted" && /^section_changed:/.test(errorText(error));

/** The card as Core has it now takes a reply: live and not an ask, or the
 * newest report History keeps under its key, marked seen (referableHistory). */
const takesReply = (section: Section) =>
  section.kind !== "ask" && (!section.history || (section.kind === "report" && section.historyReason === "seen"));

const drafts = draftStore<CardDraft>("yuzuno.home-card-drafts.v1");

/** `to` is null when the Agent had no name to show: worded when shown. */
type Sent = { status: string; to: string | null; version: number; images: number; files: number };
/** A Core from before Home's images refused them (YN-134): worded when shown, as OLDER_CORE is. */
const OLDER_IMAGES = Symbol("older Core, images");
/** A Core from before Home's files refused them (YN-145): worded when shown. */
const OLDER_FILES = Symbol("older Core, files");
/** One card's reply, shared by every place the card shows. */
type ReplyState = { draft: CardDraft | null; busy: boolean; error: string | typeof OLDER_CORE | typeof OLDER_IMAGES | typeof OLDER_FILES; sent: Sent | null };

/** A kept draft as read back: images and files that are not what this page keeps are left out. */
function checked(draft: CardDraft | null): CardDraft | null {
  if (!draft) return draft;
  let kept = draft;
  if (kept.images !== undefined && !validHomeImages(kept.images)) {
    const { images: _dropped, ...rest } = kept;
    kept = rest;
  }
  if (kept.files !== undefined && !validHomeFiles(kept.files)) {
    const { files: _dropped, ...rest } = kept;
    kept = rest;
  }
  return kept;
}
/** Worth keeping: words, images or files. */
const worthKeeping = (draft: CardDraft | null | undefined) => !!draft?.text.trim() || !!draft?.images?.length || !!draft?.files?.length;
const replies = new Map<string, ReplyState>();
const listeners = new Map<string, Set<() => void>>();

function replyState(slot: string): ReplyState {
  let state = replies.get(slot);
  if (!state) {
    state = { draft: checked(drafts.load()[slot] ?? null), busy: false, error: "", sent: null };
    replies.set(slot, state);
  }
  return state;
}

/** Only text worth keeping is stored; the rest lives as long as this window. */
function update(slot: string, change: Partial<ReplyState>) {
  const next = { ...replyState(slot), ...change };
  replies.set(slot, next);
  if ("draft" in change) drafts.save(slot, worthKeeping(next.draft) ? next.draft : null);
  listeners.get(slot)?.forEach((listener) => listener());
}

function useReplyState(slot: string) {
  const subscribe = useCallback(
    (listener: () => void) => {
      const set = listeners.get(slot) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(slot, set);
      return () => void set.delete(listener);
    },
    [slot],
  );
  return useSyncExternalStore(subscribe, () => replyState(slot));
}

export const cardReplySlot = (workspaceId: string, projectId: string, key: string) =>
  outboxKey(workspaceId, projectId, key, true);

/** A reply here that is being written, or whose sending is not confirmed. */
export const hasCardReply = (slot: string) => worthKeeping(replyState(slot).draft) || !!pendingReply(slot);

/** This project's kept drafts, by slot. */
export function projectCardDrafts(workspaceId: string, projectId: string): [string, CardDraft][] {
  return Object.entries(drafts.load()).filter(([slot, draft]) => slot === cardReplySlot(workspaceId, projectId, draft.key));
}

/**
 * The History entries a reply can still refer to: each key's newest report
 * the user marked seen, while no section under its key is live. Removed,
 * resolved and expired entries, asks, and older versions never take one.
 */
export function referableHistory(history: Section[], liveKeys: string[]) {
  const seen = new Set<string>();
  return history.filter((section) => {
    if (seen.has(section.key)) return false;
    seen.add(section.key);
    return section.kind === "report" && section.historyReason === "seen" && !liveKeys.includes(section.key);
  });
}

/**
 * Whether a card takes a reply where it shows (T-174): a live report or
 * status, or a History entry its project's referableHistory keeps (a pinned
 * report, or the report page, after the user marked it seen). Never an ask.
 */
export function replyableIn(panel: ProjectPanel | undefined, section: Section) {
  if (section.kind === "ask") return false;
  if (!section.history) return true;
  if (!panel) return false;
  const live = [...panel.brief.sections, ...(panel.brief.teamSections ?? [])].map((s) => s.key);
  return referableHistory(panel.brief.history, live).includes(section);
}


export function CardReply({
  section,
  projectId,
  workspaceId,
  agents,
  opened = false,
  onClose,
}: {
  /** The card as this place shows it: live, or a report in History. */
  section: Section;
  projectId: string;
  workspaceId: string;
  /** The Project's open Agents. */
  agents: Agent[];
  /** The user has opened it here (T-19 HM:S7): it fades in and its text takes
   * focus, brought into view. A reply kept from before shows as it is. */
  opened?: boolean;
  /** Absent where the reply is the place's whole content (kept replies). */
  onClose?: () => void;
}) {
  const t = useStrings(homeText);
  const { sendKey } = useDevicePreferences();
  const slot = cardReplySlot(workspaceId, projectId, section.key);
  const { draft, busy, error, sent } = useReplyState(slot);
  // This place's images being saved: nothing goes until they are (YN-134).
  const [uploading, setUploading] = useState(false);
  // A card bound to a task goes to whoever answers for it (YN-86 §3.3), while they are open in the Project; else
  // to its author. The user can pick another all the same.
  const recipient = replyRecipient(section, agents);
  // The card as this place shows it now, read when sent.
  const onScreen = useRef(section);
  onScreen.current = section;
  // Begun here when no place has one, with an unconfirmed send's words.
  useEffect(() => {
    if (replyState(slot).draft) return;
    const kept = pendingReply(slot);
    update(slot, {
      draft: {
        key: section.key,
        text: kept?.text ?? "",
        title: section.title,
        agentId: kept?.agentId ?? recipient,
        at: new Date().toISOString(),
      },
    });
  });
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<ComposerHandle>(null);
  const shown = !!draft;
  useSurfaceIn(root, shown, "small", opened);
  useLayoutEffect(() => {
    if (!shown || !opened) return;
    root.current?.scrollIntoView?.({ block: "nearest" });
    field.current?.focus();
    // Only as it comes in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);
  if (!draft) return null;
  // On the reply as it is now: another place, or a change not drawn yet, may
  // have moved it on since this render.
  const change = (patch: Partial<CardDraft>) =>
    update(slot, { draft: { ...(replyState(slot).draft ?? draft), title: onScreen.current.title, ...patch, at: new Date().toISOString() } });
  const target = agents.some((a) => a.id === draft.agentId) ? draft.agentId : "";
  const named = agents.find((a) => a.id === target)?.name || null;
  const name = named ?? t.theAgent;
  const images = draft.images ?? [];
  const files = draft.files ?? [];
  // Who it goes to is known here: one that takes no images or files is said before Core would refuse it.
  const chosen = agents.find((a) => a.id === target);
  const refusal = chosen && !takesImages(chosen.harness) ? t.cantTakeImages(chosen.name) : null;
  const filesRefusal = chosen && !agentTakesFiles(chosen) ? t.cantTakeFiles(chosen.name) : null;
  const held = uploading || (images.length > 0 && !!refusal) || (files.length > 0 && !!filesRefusal);
  // An attempt Core has not answered: the same words go again as it was.
  const unconfirmed = !busy && !!pendingReply(slot);
  async function send() {
    // Read now, not from this render: another place may be sending.
    const current = replyState(slot);
    const reply = current.draft;
    const value = reply?.text.trim();
    if (!reply || !value || !target || current.busy || held || replyTooLong(value)) return;
    const ids = (reply.images ?? []).map((image) => image.id);
    const attached = reply.files ?? [];
    const shown = onScreen.current;
    update(slot, { busy: true, error: "", sent: null });
    try {
      // The same words to the same Agent, not confirmed: that attempt again,
      // exactly as it was, so Core never delivers them twice; anything else
      // goes to the version on screen.
      const was = pendingReply(slot);
      const retry = !!was && was.text === value && was.agentId === target && was.version !== undefined &&
        JSON.stringify(was.images ?? []) === JSON.stringify(ids) && sameFiles(was.files, attached);
      let to = retry ? { version: was!.version!, title: was!.title ?? "" } : { version: shown.version, title: shown.title };
      let attempt = () =>
        retry
          ? resendReply(slot, projectId, reply.key)
          : sendReply(slot, projectId, { key: reply.key, agentId: target, text: value, images: ids, ...(attached.length ? { files: attached } : {}), ...to });
      let receipt;
      // Refused because the card moved on: to its latest version, as Core has it (YN-38).
      for (let tries = 0; ; tries += 1) {
        try {
          receipt = await attempt();
          break;
        } catch (e) {
          if (tries >= 2 || !movedOn(e)) throw e;
          const now = await latestSection(projectId, reply.key).catch(() => null);
          if (!now || !takesReply(now) || (now.version === to.version && now.title === to.title)) throw e;
          to = { version: now.version, title: now.title };
          attempt = () =>
            sendReply(slot, projectId, { key: reply.key, agentId: target, text: value, images: ids, ...(attached.length ? { files: attached } : {}), ...to });
        }
      }
      // The next reply here begins afresh; the box stays where it is.
      const { version: _begun, ...rest } = reply;
      update(slot, {
        busy: false,
        sent: { status: receipt.status, to: named, version: to.version, images: ids.length, files: attached.length },
        draft: { ...rest, text: "", blocks: undefined, images: undefined, files: undefined, title: to.title || shown.title, at: new Date().toISOString() },
      });
    } catch (e) {
      // Refused before it was read, so never submitted: no retry record.
      if (olderCore(e) || olderCoreImages(e) || olderCoreFiles(e)) dropPendingReply(slot);
      update(slot, { busy: false, error: olderCoreImages(e) ? OLDER_IMAGES : olderCoreFiles(e) ? OLDER_FILES : explain(e) });
    }
  }
  return (
    <div className="home-card-reply" role="group" aria-label={t.replyLabel(section.title)} ref={root}>
      <div className="home-card-reply-head">
        <MessageSquareReply size={13} aria-hidden="true" />
        <span>
          {t.replyTo} <strong>“{section.title}”</strong> · {t.version(section.version)}
        </span>
        {onClose && (
          <Tip content={<TipText title={t.closeReply} />} describe={false}>
            <button type="button" className="icon-button" aria-label={t.closeReplyLabel} onClick={onClose}>
              <X size={13} />
            </button>
          </Tip>
        )}
      </div>
      <TargetPicker agents={agents} value={target} onChange={(agentId) => change({ agentId })} disabled={busy} label={t.to} />
      {!recipient && (
        <p className="home-note">
          {t.chooseCardRecipient(section.owner.name, section.owner.state === "active" ? t.notInProject : t.ownerAway[section.owner.state])}
        </p>
      )}
      {unconfirmed && (
        <p className="home-note">{t.notConfirmedHere}</p>
      )}
      <form
        className="home-text-reply"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {/* Return sends as it does from the conversation's composer (YN-3), whose field this is (YN-91). */}
        <HomeComposer
          ref={field}
          slot={slot}
          label={t.replyField(section.title)}
          placeholder={t.replyFor(name)}
          words={{ text: draft.text, blocks: draft.blocks, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) }}
          onWords={(words) => change({ text: words.text, blocks: words.blocks, images: words.images, files: words.files })}
          onSubmit={() => void send()}
          onEscape={onClose}
          attach={{ projectId, refusal, files: { refusal: filesRefusal } }}
          onUploading={setUploading}
        />
        <Tip content={<TipText title={t.send} kbd={returnSends(sendKey, touchKeyboard()) ? "↵" : `${shortcutModifier} ↵`} />} describe={false}>
          <button type="submit" className="primary-button" disabled={busy || held || !target || !draft.text.trim() || replyTooLong(draft.text)}>
            {busy ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />}
            {t.send}
          </button>
        </Tip>
      </form>
      <ReplyLength text={draft.text} />
      {busy && <p className="home-note" role="status">{t.sending}</p>}
      {sent && (
        <p className="home-note" role="status">
          {sent.status === "queued" ? t.queuedFor(sent.to ?? t.theAgent, sent.version) : t.sentTo(sent.to ?? t.theAgent, sent.version)}
          {sent.images > 0 && ` ${t.sentImages(sent.images)}`}
          {sent.files > 0 && ` ${t.sentFiles(sent.files)}`}
        </p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error === OLDER_CORE ? t.olderCore : error === OLDER_IMAGES ? t.olderCoreImages : error === OLDER_FILES ? t.olderCoreFiles : error}
        </p>
      )}
    </div>
  );
}

/**
 * Replies begun on cards no longer live on Home. One whose card is a report
 * still in History, marked seen, can be sent from here; any other (removed,
 * now an ask, hidden) is kept with its text and never sent to another card.
 */
export function KeptCardReplies({
  projectId,
  workspaceId,
  agents,
  cardKeys,
  referable,
  historyRevision,
  liveKeys = cardKeys,
  visible,
}: {
  projectId: string;
  workspaceId: string;
  agents: Agent[];
  /** Keys of the live report and status cards this project shows. */
  cardKeys: string[];
  /** History entries a reply may still refer to (referableHistory). */
  referable: Section[];
  historyRevision?: string;
  liveKeys?: string[];
  visible?: boolean;
}) {
  const t = useStrings(homeText);
  const [, redraw] = useState(0);
  const kept = projectCardDrafts(workspaceId, projectId).filter(([, draft]) => !cardKeys.includes(draft.key));
  if (!kept.length) return null;
  return (
    <div className="home-kept-replies" role="list" aria-label={t.repliesNotSent}>
      {kept.map(([slot, draft]) => <KeptReply key={slot} draft={draft} workspaceId={workspaceId} projectId={projectId} agents={agents}
        known={referable.find((section) => section.key === draft.key)} revision={liveKeys.includes(draft.key) ? undefined : historyRevision} visible={visible}
        discard={() => { update(slot, { draft: null }); redraw((n) => n + 1); }} />)}
    </div>
  );
}

function KeptReply({ draft, workspaceId, projectId, agents, known, revision, visible, discard }: {
  draft: CardDraft; workspaceId: string; projectId: string; agents: Agent[]; known?: Section;
  revision?: string; visible?: boolean; discard: () => void;
}) {
  const t = useStrings(homeText);
  // A draft's original card might be outside the loaded history page. Only the newest section under
  // its key may receive the reply. Checking it is a GET; sending still requires the user's button.
  const query = revision ? new URLSearchParams({ key: draft.key, limit: "1" }).toString() : null;
  const lookup = useHistoryPages(workspaceId, projectId, revision ?? "", query, false, visible);
  const inHistory = query ? referableHistory(lookup.entries, [])[0] : known;
  return (
    <div role="listitem" className="home-kept-reply">
      {lookup.reading ? <p role="status">{t.reading}</p> : lookup.failed ? (
        <p role="alert">{t.historyPageFailed} <button type="button" className="quiet-button" onClick={lookup.retry}>{t.historyBody.retry}</button></p>
      ) : inHistory ? (
        <>
          <p className="home-note">{t.keptInHistory(draft.title)}</p>
          <CardReply section={inHistory} projectId={projectId} workspaceId={workspaceId} agents={agents} />
        </>
      ) : (
        <>
          <p className="home-note">{t.keptNotSent(draft.title)}</p>
          <blockquote>{draft.text}</blockquote>
          {/* Its images and files, kept with it, never sent from here. */}
          <ImageAttachments images={draft.images ?? []} imageUrl={(id, thumb) => homeImageUrl(projectId, id, thumb)} />
          <FileAttachments files={draft.files ?? []} href={(file) => homeFileUrl(projectId, file.id, file.name)} projectId={projectId} />
        </>
      )}
      <span className="home-kept-reply-actions">
        {!inHistory && <CopyButton text={draft.text} label={t.copyText} />}
        <button type="button" className="quiet-button" onClick={discard}>
          <Trash2 size={13} /> {t.discard}
        </button>
      </span>
    </div>
  );
}
