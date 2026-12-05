import { useState } from "react";
import { LoaderCircle, Send } from "lucide-react";
import { errorText } from "../api";
import { strings, useLanguage } from "../i18n";
import { relative } from "./format";
import { confirmRequest } from "./project-talk-api";
import { resultLine } from "./request-accept";
import { StateMark } from "./RequestProgress";
import type { HomeData, NeedsYouItem, NeedsYouResult } from "./types";
import "./request-blocks.css";

const text = strings(
  {
    untitled: (hint: string) => `Waiting for a title · ${hint}`,
    open: (n: number, title: string) => `Open R-${n} “${title}” on its project’s page`,
    kinds: { report: "Report", answer: "Answer", pr: "PR", release: "Release", note: "Answer" } as Record<NeedsYouResult["kind"], string>,
    none: "Its tasks have all ended: open it to see what they delivered.",
    confirm: "Confirm done",
    follow: "Follow up",
    action: (action: string, n: number) => `${action}: R-${n}`,
    failed: (error: string) => `Not confirmed: ${error}`,
  },
  {
    untitled: (hint) => `等待标题 · ${hint}`,
    open: (n, title) => `在项目页打开 R-${n}「${title}」`,
    kinds: { report: "报告", answer: "答复", pr: "PR", release: "发布", note: "答复" },
    none: "它的任务都已结束：打开看交付了什么。",
    confirm: "确认完成",
    follow: "继续跟进",
    action: (action, n) => `${action}：R-${n}`,
    failed: (error) => `没能确认：${error}`,
  },
);

/**
 * A request that waits for the user to accept it, in Home's Needs you (YN-241): its number, its title and what it
 * delivered in a line, with the same two ways as its block on its project's page: Confirm done, here, and Follow up,
 * which opens it there with the composer following it up. Its title opens it there too.
 */
export function RequestAccept({
  item,
  data,
  workspaceId,
  readOnly,
  onOpen,
  onChanged,
}: {
  item: NeedsYouItem;
  data: HomeData | null;
  workspaceId: string;
  readOnly: boolean;
  /** Its block on its project's page; `follow`: with the composer following it up. */
  onOpen: (n: number, follow?: boolean) => void;
  onChanged: () => void;
}) {
  const language = useLanguage();
  const t = text(language);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const n = item.n ?? 0;
  const title = item.untitled ? t.untitled(item.title) : item.title;
  const line = resultLine(item.result, data, item.projectId);
  async function confirm() {
    if (!item.projectId) return;
    setBusy(true);
    setError(null);
    try {
      await confirmRequest(item.projectId, n, workspaceId, item.deliveredAt);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="home-request-accept" data-request-accept={n}>
      <header className="home-request-accept-head">
        <span className="request-block-n">R-{n}</span>
        <button type="button" className="home-request-accept-title" data-untitled={item.untitled ? "" : undefined} aria-label={t.open(n, title)}
          onClick={() => onOpen(n)}>
          {title}
        </button>
        <StateMark state="accept" />
        <span className="home-request-accept-time">{relative(item.since, language)}</span>
      </header>
      <p className="home-request-accept-result">
        {line && item.result ? (
          <>
            <span className="home-request-accept-kind">{t.kinds[item.result.kind]}</span>
            <span className="home-request-accept-line">{line}</span>
          </>
        ) : (
          <span className="home-request-accept-line">{t.none}</span>
        )}
      </p>
      {!readOnly && (
        <div className="request-block-actions home-request-accept-actions">
          <button type="button" className="request-block-action is-primary" data-action="confirm" aria-label={t.action(t.confirm, n)} disabled={busy}
            onClick={() => void confirm()}>
            {busy ? <LoaderCircle size={12} className="spin" aria-hidden="true" /> : null}
            {t.confirm}
          </button>
          <button type="button" className="request-block-action" data-action="follow" aria-label={t.action(t.follow, n)} disabled={busy}
            onClick={() => onOpen(n, true)}>
            <Send size={12} aria-hidden="true" />
            {t.follow}
          </button>
        </div>
      )}
      {error && (
        <p className="inline-error home-request-accept-error" role="alert">
          {t.failed(error)}
        </p>
      )}
    </article>
  );
}
