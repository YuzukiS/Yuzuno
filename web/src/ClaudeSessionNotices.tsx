import { useState } from "react";
import { TriangleAlert, X } from "lucide-react";
import { langTag, strings, useLanguage } from "./i18n";
import type { AgentDetail } from "./types";
import "./claude-session-notices.css";

type SessionNotice = { tag?: string; text: string };

const words = strings({
  lead: "Claude Code said for this session:",
  dismiss: "Hide this notice",
}, {
  lead: "Claude Code 对此会话的提示：",
  dismiss: "隐藏此提示",
});

/** Where a notice's own words may link: Claude Code's documentation only. */
const DOCS = /https:\/\/code\.claude\.com\/docs\/[^\s"'<>)]*/;

/** One notice's words as plain text, its link to Claude Code's documentation
 * the only part that is a link, opened in a new page. */
function NoticeText({ text }: { text: string }) {
  const found = DOCS.exec(text);
  if (!found) return <>{text}</>;
  const url = found[0].replace(/[.,;:]+$/, "");
  const at = found.index;
  return <>
    {text.slice(0, at)}
    <a href={url} target="_blank" rel="noreferrer">{url}</a>
    {text.slice(at + url.length)}
  </>;
}

/**
 * Warnings Claude Code showed for an Agent's session (YN-267), such as auto
 * mode's check not reaching its server, in Claude Code's own words. Core
 * keeps the newest of each kind for the session (claude_permissions.rs).
 * Yuzuno infers nothing more from them: no proxy, gateway or cause.
 */
export function ClaudeSessionNotices({ notices, lead }: { notices: readonly SessionNotice[]; lead?: string }) {
  const t = words(useLanguage());
  return (
    <div className="claude-session-notices" role="note">
      <span className="claude-session-notices-lead">{lead ?? t.lead}</span>
      {notices.map((notice) => (
        <p key={notice.tag ?? notice.text} lang="en"><NoticeText text={notice.text} /></p>
      ))}
    </div>
  );
}

/**
 * The same warnings above a Claude Agent's composer while it is in auto
 * mode, where they bear on what is sent next. Hidden for the rest of this
 * visit once the user hides it; a new warning shows again.
 */
export function ClaudeSessionNotice({ detail }: { detail: AgentDetail }) {
  const language = useLanguage();
  const t = words(language);
  const [hidden, setHidden] = useState<string | null>(null);
  const notices = detail.claudeRuntime?.notices ?? [];
  const auto = (detail.agent.settings?.permissionMode ?? detail.claudeRuntime?.permissionMode) === "auto";
  const key = notices.map((notice) => notice.text).join("\n");
  if (!auto || !notices.length || hidden === key) return null;
  return (
    <div className="claude-session-notice" lang={langTag(language)}>
      <TriangleAlert size={14} aria-hidden="true" />
      <ClaudeSessionNotices notices={notices} />
      <button type="button" className="icon-button" aria-label={t.dismiss} onClick={() => setHidden(key)}>
        <X size={13} />
      </button>
    </div>
  );
}
