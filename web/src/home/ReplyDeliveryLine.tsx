import { useState } from "react";
import { CircleAlert, Clock, LoaderCircle, MessagesSquare, RotateCcw, Send } from "lucide-react";
import { errorText } from "../api";
import { strings, useLanguage, useStrings } from "../i18n";
import type { Agent } from "../types";
import { outboxKey, sendReply } from "./home-api";
import { useHomeNavigation } from "./home-navigation";
import type { Section } from "./types";
import { answeredByChoice } from "./DesignationProposal";

export const deliveryText = strings(
  {
    queued: (agent: string) => `Queued for ${agent}`,
    delivered: (agent: string) => `Delivered to ${agent}`,
    unknown: (agent: string) => `Not confirmed delivered to ${agent}`,
    failed: (agent: string) => `Not delivered to ${agent}`,
    unknownNote: "It may have arrived. Sending again sends the same reply as a new message.",
    failedNote: "This reply did not arrive. Send it again, or look in the conversation.",
    formNote: "To send a form's answers again, use Reply again.",
    goneNote: (agent: string) => `${agent} is no longer in this Project; reply again to choose who gets it.`,
    view: "View in conversation",
    viewLabel: (agent: string) => `View the conversation with ${agent}`,
    sendAgain: "Send again",
    sending: "Sending…",
    /** Its recipient is not its owner (R-107 §2.8): the owner marks it handled, once the recipient has acted on it. */
    ownerResolves: (owner: string) => `${owner} marks it handled`,
  },
  {
    queued: (agent) => `已排队，等 ${agent} 接收`,
    delivered: (agent) => `已送达 ${agent}`,
    unknown: (agent) => `未确认送达 ${agent}`,
    failed: (agent) => `没有送达 ${agent}`,
    unknownNote: "可能已经送到。再发一次会把同样的答复作为一条新消息发出。",
    failedNote: "这条答复没有送到。可以再发一次，或在对话里查看。",
    formNote: "表单答复请用「补充回复」重新填写后发送。",
    goneNote: (agent) => `${agent} 已不在这个项目中；请用「补充回复」选择接收者。`,
    view: "在对话中查看",
    viewLabel: (agent) => `查看与 ${agent} 的对话`,
    sendAgain: "再发一次",
    sending: "正在发送…",
    ownerResolves: (owner) => `由 ${owner} 标记已处理`,
  },
);

/**
 * Whether the reply an answered Ask shows reached its Agent (R-84 ②), as the receipt of its message says now: queued,
 * delivered, not confirmed or not delivered. Delivered says only that the Agent's runtime took it, never that anything
 * was done: what the Agent does is its card's and its task's to say. Where Core could not confirm it, or it failed,
 * the conversation it went to is one press away, and the same reply can be sent again, by the user only, as a new
 * message to the same Agent; a form's answers are given again through Reply again. Nothing is sent on its own.
 */
export function ReplyDeliveryLine({
  section,
  projectId,
  workspaceId,
  agents,
  readOnly,
  onChanged,
}: {
  section: Section;
  projectId: string;
  workspaceId: string;
  /** The Project's open Agents. */
  agents: Agent[];
  readOnly: boolean;
  onChanged: () => void;
}) {
  const t = useStrings(deliveryText);
  const language = useLanguage();
  const navigate = useHomeNavigation();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const ask = section.ask;
  const delivery = ask?.state === "replied" && !section.history ? ask.delivery : undefined;
  if (!ask || !delivery) return null;
  const to = agents.find((agent) => agent.id === delivery.agentId);
  const name = to?.name ?? (delivery.agentId === section.owner.agentId ? section.owner.name : delivery.agentId);
  const trouble = delivery.status === "unknown" || delivery.status === "failed";
  // A designation's choice said by its id, in Core's meaning (R-112 M9): what this window shows as sent.
  const snapshot = answeredByChoice(ask, language).replySnapshot;
  // The same reply again: the option it chose and the user's words, with what it took; a form's answers are given
  // again through Reply again.
  const again = trouble && !readOnly && !!to && !!snapshot && !snapshot.form && (!!snapshot.choice || !!snapshot.text?.trim());
  const sendAgain = async () => {
    if (!snapshot || sending) return;
    const text = snapshot.text?.trim() ?? "";
    const label = snapshot.choice?.label;
    setSending(true);
    setError("");
    try {
      await sendReply(outboxKey(workspaceId, projectId, section.key), projectId, {
        key: section.key,
        agentId: delivery.agentId,
        text,
        ...(snapshot.choice ? { choice: snapshot.choice.id } : {}),
        shown: label ? (text ? `${label}\n\n${text}` : label) : text,
        askVersion: section.version,
        // The versions the user answered (R-107): Core sends nothing once either moved on.
        shownVersion: section.version,
        ...(ask.check ? { aboutVersion: section.version } : ask.about ? { aboutVersion: ask.about.version } : {}),
        workspaceId,
        ...(ask.replyImages?.length ? { images: ask.replyImages } : {}),
        ...(ask.replyFiles?.length ? { files: ask.replyFiles } : {}),
      });
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
    }
  };
  const Icon = trouble ? CircleAlert : delivery.status === "queued" ? Clock : Send;
  return (
    <div className="home-reply-delivery" data-delivery={delivery.status} role="status">
      <p className="home-reply-delivery-state">
        <Icon size={13} aria-hidden="true" />
        <span>{t[delivery.status](name)}</span>
        {delivery.agentId !== section.owner.agentId && <span className="home-reply-delivery-owner"> · {t.ownerResolves(section.owner.name)}</span>}
      </p>
      {trouble && (
        <>
          <p className="home-note">
            {!to ? t.goneNote(name) : snapshot?.form ? t.formNote : delivery.status === "unknown" ? t.unknownNote : t.failedNote}
          </p>
          <div className="home-reply-delivery-actions">
            <button type="button" className="quiet-button" aria-label={t.viewLabel(name)}
              onClick={() => navigate({ kind: "agent", agentId: delivery.agentId })}>
              <MessagesSquare size={13} aria-hidden="true" />
              {t.view}
            </button>
            {again && (
              <button type="button" className="secondary-button" disabled={sending} onClick={() => void sendAgain()}>
                {sending ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <RotateCcw size={13} aria-hidden="true" />}
                {sending ? t.sending : t.sendAgain}
              </button>
            )}
          </div>
          {error && <p className="inline-error" role="alert">{error}</p>}
        </>
      )}
    </div>
  );
}
