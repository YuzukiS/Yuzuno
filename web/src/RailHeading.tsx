import { Archive, ChevronLeft, ChevronRight, Plus, Search } from "lucide-react";
import { strings, useStrings } from "./i18n";
import { useShortcutKeys } from "./shortcut-keys";
import { Tip, TipText } from "./Tip";

const text = strings({
  heading: "YOUR AGENTS",
  closed: "Closed",
  showClosed: (count: number) => `Show closed agents (${count})`,
  back: "Back to active agents",
  search: "Search agents",
  create: "Create agent",
}, {
  heading: "你的 Agent",
  closed: "已关闭",
  showClosed: (count) => `显示已关闭的 Agent（${count}）`,
  back: "返回活跃的 Agent",
  search: "搜索 Agent",
  create: "新建 Agent",
});

export type AgentScope = "active" | "closed";

/**
 * The rail's heading, one line (R-58): its title, then its reconnect, search
 * and create buttons. While the rail lists closed Agents, the title is the
 * way back: "‹ Closed 341". The way in is ClosedEntry, at the list's end.
 */
export function RailHeading({
  scope,
  closed,
  shortcut,
  onScope,
  onSearch,
  onCreate,
  extra,
}: {
  scope: AgentScope;
  closed: number;
  /** The platform's shortcut modifier, as the buttons' tips show it. */
  shortcut: string;
  onScope: (scope: AgentScope) => void;
  onSearch: () => void;
  onCreate: () => void;
  /** Another action before search, such as reconnecting Agents (T-184). */
  extra?: React.ReactNode;
}) {
  const t = useStrings(text);
  const keys = useShortcutKeys();
  return (
    <div className="rail-heading">
      {scope === "closed" ? (
        <button type="button" className="rail-back" aria-label={t.back} onClick={() => onScope("active")}>
          <ChevronLeft size={15} aria-hidden="true" />
          {/* The narrowest rail keeps the arrow and the count, as it keeps the buttons over the title. */}
          <span className="rail-back-label">{t.closed}</span> <span className="rail-back-count">{closed}</span>
        </button>
      ) : (
        <span>{t.heading}</span>
      )}
      <div className="rail-actions">
        {extra}
        <Tip side="bottom" describe={false} content={<TipText title={t.search} kbd={`${shortcut} ${keys.find}`} />}>
          <button className="icon-button" aria-label={t.search} onClick={onSearch}>
            <Search size={16} />
          </button>
        </Tip>
        <Tip side="bottom" describe={false} content={<TipText title={t.create} kbd={`${shortcut} ${keys.newAgent}`} />}>
          <button className="icon-button" aria-label={t.create} onClick={onCreate}>
            <Plus size={16} />
          </button>
        </Tip>
      </div>
    </div>
  );
}

/** The way to the closed Agents, at the end of the active list (R-58). */
export function ClosedEntry({ count, onOpen }: { count: number; onOpen: () => void }) {
  const t = useStrings(text);
  return (
    <button type="button" className="closed-entry" aria-label={t.showClosed(count)} onClick={onOpen}>
      <Archive size={14} aria-hidden="true" />
      {t.closed} <span>{count}</span>
      <ChevronRight size={14} aria-hidden="true" />
    </button>
  );
}
