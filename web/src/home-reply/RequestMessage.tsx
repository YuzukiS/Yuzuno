import { createContext, useContext, useId, useState, type ReactNode } from "react";
import { Check, ChevronRight, ClipboardCopy, Copy, House, LoaderCircle, SquareArrowOutUpRight } from "lucide-react";
import { MessageContent } from "../MessageContent";
import { strings, useStrings } from "../i18n";
import { userText } from "../message-content";
import { usePhone } from "../phone-layout";
import type { NativeItem, ProjectRequestMark } from "../types";
import { homeReplyText, useCopy, useSentText } from "./HomeReply";
import { foldSource, messagePreview } from "./home-reply-model";
import { requestWords } from "./request-message-model";
import "./home-reply.css";

export { requestMarkOf } from "./request-message-model";

export const requestMessageText = strings({
  label: "Request from Home",
  fromHome: "From Home",
  request: "New request",
  followUp: (m: number) => `Follow-up #${m}`,
  handOff: (task: string | undefined) => task ? `Handed to ${task}` : "Handed to you",
  splitFrom: (n: number, m: number) => `Opened from follow-up #${m} of R-${n}`,
  proposal: (n: number) => `From a proposal under R-${n}`,
  copyWords: "Copy words",
  open: (n: number) => `Open R-${n}`,
  partial: "Only the start of this long message is shown.",
  showWhole: "Show the whole message",
  elsewhere: "The request's words aren't in this message; Original message shows what it says.",
  otherWorkspace: "This request was sent from another Workspace's Home. Open the Yuzuno that holds that Workspace.",
}, {
  label: "来自 Home 的请求",
  fromHome: "来自 Home",
  request: "新请求",
  followUp: (m: number) => `追问 #${m}`,
  handOff: (task: string | undefined) => task ? `转交 ${task}` : "转交给你",
  splitFrom: (n: number, m: number) => `从 R-${n} 的追问 #${m} 另开`,
  proposal: (n: number) => `来自 R-${n} 的提议`,
  copyWords: "复制原话",
  open: (n: number) => `打开 R-${n}`,
  partial: "这条消息很长，只显示了开头。",
  showWhole: "显示完整消息",
  elsewhere: "这条消息不含请求原话；原始消息里有它的全文。",
  otherWorkspace: "这条请求来自另一个工作区的 Home。请打开包含该工作区的 Yuzuno。",
});

/** Where a request card's "Open R-n" goes, given by the app; none where Home can't be opened. */
export interface RequestLinksApi {
  open(mark: ProjectRequestMark): void;
}
export const RequestLinks = createContext<RequestLinksApi | null>(null);

/** The request a message is, as one short line: its number and kind. */
export function requestTitle(mark: ProjectRequestMark, t: ReturnType<typeof requestMessageText>): string {
  const kind = mark.kind === "followUp" ? t.followUp(mark.followUp!)
    : mark.kind === "handOff" ? t.handOff(mark.task)
      : mark.opened?.from === "split" ? t.splitFrom(mark.opened.request, mark.opened.followUp)
        : mark.opened?.from === "proposal" ? t.proposal(mark.opened.request)
          : t.request;
  return `R-${mark.request} · ${kind}`;
}

/**
 * A message Core sent for a request to a Project (R-73): its message to the
 * front desk, a follow-up's, or a route's hand-off to whoever answers for a
 * card. Drawn as a reply from Home is: where it came from on one small
 * line (the Project, the request's number and kind), the user's words at
 * the message's own size, and the message exactly as sent behind Original
 * message. All of it is placed by Core's mark (`_yuzunoRequest`), never read
 * from the text; a text the mark does not fit is shown as it is
 * (`requestWords` null, the caller's fallback). The Turn's lists, its pin,
 * Copy turn and "Send to Agent" give the user's words too (`requestOwnWords`);
 * Original message shows and copies the message as sent.
 */
export function RequestMessage({ mark, item, agentId, turnId, fallback }: {
  mark: ProjectRequestMark; item: NativeItem; agentId: string; turnId: string; fallback: () => ReactNode;
}) {
  const t = useStrings(requestMessageText);
  const r = useStrings(homeReplyText);
  const phone = usePhone();
  const links = useContext(RequestLinks);
  const id = useId();
  const preview = messagePreview(item);
  const [originalOpen, setOriginalOpen] = useState(false);
  const [wholeWanted, setWholeWanted] = useState(false);
  const [wordsCopy, copyWords] = useCopy();
  const [originalCopy, copyOriginal] = useCopy();
  // The message as sent: a preview's whole is read on demand (YN-201).
  const sent = useSentText(agentId, turnId, item, originalOpen || wholeWanted);
  // A preview's whole, once read: drawn whole when asked for, never folded
  // away again behind a Long text of its own.
  const read = preview && sent.text ? requestWords(mark, sent.text, wholeWanted ? [] : undefined, false) : null;
  const shown = read ?? requestWords(mark, preview ? item.text ?? "" : userText(item), preview ? undefined : item._yuzunoTextBlocks, preview);
  if (!shown) return <>{fallback()}</>;
  const wordsOf = (text: string) => {
    const words = requestWords(mark, text, undefined, false);
    if (words?.kind !== "words") throw new Error("The words aren't in this message.");
    return words.words;
  };
  const copy = shown.kind === "words" ? (
    <button
      key="copy"
      type="button"
      className={`home-reply-action${wordsCopy === "copied" ? " done" : ""}`}
      onClick={() => copyWords(shown.partial ? sent.whole().then(wordsOf) : shown.words)}
    >
      {wordsCopy === "copied" ? <Check size={15} aria-hidden="true" /> : <ClipboardCopy size={15} aria-hidden="true" />}
      {wordsCopy === "copied" ? r.copied : wordsCopy === "error" ? r.copyFailed : t.copyWords}
    </button>
  ) : null;
  const original = (
    <button
      key="original"
      type="button"
      className={`home-reply-action${phone ? " second" : ""}`}
      aria-expanded={originalOpen}
      aria-controls={`${id}-original`}
      onClick={() => setOriginalOpen(!originalOpen)}
    >
      <ChevronRight size={15} className="chev" aria-hidden="true" />
      {r.original}
    </button>
  );
  const open = links && (
    <button key="open" type="button" className="home-reply-action home" onClick={() => links.open(mark)}>
      {t.open(mark.request)}
      <SquareArrowOutUpRight size={14} aria-hidden="true" />
    </button>
  );
  // On a phone, in the order the rows show: Copy words and Open, then Original message.
  const actions = phone ? [copy, open, original] : [copy, original, open];
  return (
    <section className="home-reply request-message" data-layout={phone ? "phone" : undefined} data-kind={mark.kind} aria-label={t.label}>
      <div className="home-reply-source">
        <House size={13} aria-hidden="true" />
        <span>{t.fromHome}</span>
        <span aria-hidden="true">·</span>
        <span className="home-reply-title">{requestTitle(mark, t)}</span>
        {mark.projectName && (
          <>
            <span aria-hidden="true">·</span>
            <span>{mark.projectName}</span>
          </>
        )}
      </div>
      {shown.kind === "words" ? (
        <>
          {/* The user's words as they wrote them, in no language of the page's. */}
          {shown.words && (
            <div className="request-message-words" lang="">
              {/* A preview's start, bounded as Home bounds folded words, and
                  never a Long text that would open only that start. */}
              {shown.partial ? <MessageContent text={foldSource(shown.words)} blocks={[]} /> : <MessageContent text={shown.words} blocks={shown.blocks} />}
            </div>
          )}
          {shown.partial && (
            <p className="request-message-note" role={sent.error ? "alert" : undefined}>
              {sent.loading && wholeWanted ? (
                <><LoaderCircle size={12} className="spin" aria-hidden="true" /> {r.loadingOriginal}</>
              ) : sent.error && wholeWanted ? (
                <>{r.originalFailed(sent.error)}{" "}<button type="button" className="inline-link" onClick={sent.retry}>{r.tryAgain}</button></>
              ) : (
                <>{t.partial}{" "}<button type="button" className="inline-link" onClick={() => setWholeWanted(true)}>{t.showWhole}</button></>
              )}
            </p>
          )}
        </>
      ) : (
        <p className="request-message-note">{t.elsewhere}</p>
      )}
      <footer>{actions}</footer>
      {originalOpen && (
        <div className="home-reply-original" id={`${id}-original`} role="region" aria-label={r.original}>
          {sent.loading && <p role="status"><LoaderCircle size={12} className="spin" aria-hidden="true" /> {r.loadingOriginal}</p>}
          {sent.error && (
            <p role="alert">
              {r.originalFailed(sent.error)}{" "}
              <button type="button" className="inline-link" onClick={sent.retry}>{r.tryAgain}</button>
            </p>
          )}
          {/* The message as it came, in no language of the page's. */}
          <pre tabIndex={0} lang="">{sent.text}</pre>
          <button
            type="button"
            className={`home-reply-action${originalCopy === "copied" ? " done" : ""}`}
            onClick={() => copyOriginal(sent.whole())}
          >
            {originalCopy === "copied" ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
            {originalCopy === "copied" ? r.copied : originalCopy === "error" ? r.copyFailed : r.copyOriginal}
          </button>
        </div>
      )}
    </section>
  );
}
