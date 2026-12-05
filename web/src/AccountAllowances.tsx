import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Tip, TipText } from "./Tip";
import { strings, useLanguage, type Language } from "./i18n";
import {
  balanceText,
  listOpened,
  percentText,
  type Allowances,
  type Bit,
  type Week,
} from "./account-allowances";
import type { Unavailable } from "./routing-keys";
import type { Form } from "./statusbar-fit";
import "./account-allowances.css";

// The list's own words (YN-244). Key ids, Codex home labels and Core's
// reasons are shown as they came; Core's reasons in the language shown.
const words = strings({
  title: "Account allowances",
  from: "from Accounts & keys",
  direction: "Shares are what is left of the 7-day window; an Agent's details show what is used.",
  openList: "Open the list of every account",
  claude: "Claude plans · claude-swap",
  codex: "Codex plans",
  deepseek: "DeepSeek balance",
  weekColumn: "7-day window left · resets",
  balanceColumn: "Balance (granted · topped up)",
  account: (n: number) => `Account #${n}`,
  hostLogin: "host login",
  hostCodex: "This host's Codex login",
  unknown: "unknown",
  reset: "reset",
  resetSince: "Reset since this reading",
  resets: (when: string) => `resets ${when}`,
  staleAgo: (minutes: number) => `last reading · ${minutes} min ago`,
  notRead: "Not read yet",
  readingNow: "Reading…",
  opReadOnOpen: "Read when this list is open",
  noAccounts: "claude-swap lists no accounts",
  available: "available",
  unavailable: "balance too low for calls",
  granted: "granted",
  toppedUp: "topped up",
  keysShare: "Keys of one DeepSeek account show the same balance; nothing here adds them up.",
  noAllowance: "No allowance to read:",
  readAt: (when: string) => `Last read ${when}`,
  reading: "Core is reading now",
  cadence: "Core reads about every 5 minutes while a window shows this, one read for every window",
  failed: "The last read did not reach Core; this is the one before it.",
  open: "Open Accounts & keys",
}, {
  title: "账户额度",
  from: "来自 账号与密钥",
  direction: "百分比是 7 天窗口的剩余；Agent 详情里显示的是已用。",
  openList: "打开全部账户的列表",
  claude: "Claude 套餐 · claude-swap",
  codex: "Codex 套餐",
  deepseek: "DeepSeek 余额",
  weekColumn: "7 天窗口剩余 · 重置",
  balanceColumn: "余额（赠送 · 充值）",
  account: (n) => `账号 #${n}`,
  hostLogin: "本机登录",
  hostCodex: "本机 Codex 登录",
  unknown: "未知",
  reset: "已重置",
  resetSince: "这次读数之后已重置",
  resets: (when) => `${when} 重置`,
  staleAgo: (minutes) => `上次读数 · ${minutes} 分钟前`,
  notRead: "尚未读取",
  readingNow: "读取中…",
  opReadOnOpen: "打开此列表时读取",
  noAccounts: "claude-swap 没有账号",
  available: "可用",
  unavailable: "余额不足，不可调用",
  granted: "赠送",
  toppedUp: "充值",
  keysShare: "同一 DeepSeek 账户的多个密钥会显示同一余额；这里不相加。",
  noAllowance: "没有可查询的额度：",
  readAt: (when) => `最近读取 ${when}`,
  reading: "Core 正在读取",
  cadence: "有窗口显示时 Core 约每 5 分钟读一次，所有窗口共用一次读取",
  failed: "上次读取没有连上 Core；这里是再之前的结果。",
  open: "打开 账号与密钥",
});
const PROVIDER_NAMES = { anthropic: "Anthropic", openai: "OpenAI", deepseek: "DeepSeek" } as const;

/** What the bar says, coloured piece by piece, as one run of text. */
export function AllowanceBits({ bits }: { bits: Bit[] }) {
  return (
    <span className="allowance-text">
      {bits.map((bit, i) => (
        <span
          key={i}
          className={[bit.low && "allowance-low", bit.stale && "allowance-stale", bit.quiet && "allowance-quiet"].filter(Boolean).join(" ") || undefined}
        >
          {bit.text}
        </span>
      ))}
    </span>
  );
}

/**
 * The bar's allowances item: a button that opens the list of every account
 * in place, closed by Escape (focus back on it) or a press outside, as the
 * Core backlog and "⋯" are. Opening it reads now, and lets Core read the
 * 1Password keys.
 */
export function AllowancesButton({
  view,
  failed,
  form,
  title,
  attention,
  stale,
  onAccounts,
  children,
}: {
  view: Allowances;
  failed: boolean;
  form: Form;
  /** Everything the bar says, in full: the tip's title. */
  title: string;
  attention: boolean;
  stale: boolean;
  onAccounts: () => void;
  children: ReactNode;
}) {
  const t = words(useLanguage());
  const [open, setOpen] = useState(false);
  const id = useId();
  const box = useRef<HTMLSpanElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    listOpened(true);
    // Escape closes this list only, not the "⋯" list it may be in.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    const onDown = (event: PointerEvent) => {
      const at = event.target as Node | null;
      if (!at || box.current?.contains(at)) return;
      setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown);
    return () => {
      listOpened(false);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  return (
    <span className="account-allowances" ref={box}>
      <Tip content={<TipText title={title} body={t.openList} />} open={open ? false : undefined}>
        <button
          type="button"
          ref={button}
          className={`statusbar-item${attention ? " is-failed" : ""}${stale ? " is-stale" : ""}`}
          data-item="allowances"
          data-form={form}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen((was) => !was)}
        >
          {children}
        </button>
      </Tip>
      {open && (
        <AllowanceDetails
          id={id}
          view={view}
          failed={failed}
          onAccounts={() => {
            setOpen(false);
            onAccounts();
          }}
        />
      )}
    </span>
  );
}

const minutesAgo = (at: string, now: number) => Math.max(0, Math.round((now - Date.parse(at)) / 60_000));
const locale = (language: Language) => (language === "zh-Hans" ? "zh-CN" : "en");
const day = (at: string, language: Language) =>
  new Intl.DateTimeFormat(locale(language), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
const clock = (at: string, language: Language) =>
  new Intl.DateTimeFormat(locale(language), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
const said = (reason: Unavailable, language: Language) => (language === "zh-Hans" ? reason.messageZh : reason.message);

type Row = { key: string; name: ReactNode; value: ReactNode; note: ReactNode; low?: boolean; stale?: boolean };

/** The list of every account and key, grouped by provider (YN-244). */
export function AllowanceDetails({ id, view, failed, onAccounts }: { id: string; view: Allowances; failed: boolean; onAccounts: () => void }) {
  const language = useLanguage();
  const t = words(language);
  const now = Date.now();
  const staleNote = (at: string | undefined, stale: boolean | undefined) => (stale && at ? t.staleAgo(minutesAgo(at, now)) : null);
  const weekCells = (week: Week | undefined, unknown: Unavailable | undefined, at: string | undefined, stale: boolean | undefined) => {
    if (!at) return { value: "—", note: view.reading ? t.readingNow : t.notRead };
    if (!week || week.leftPct === null) return { value: t.unknown, note: unknown ? said(unknown, language) : null };
    if (week.resetsAt && Date.parse(week.resetsAt) <= now) return { value: t.reset, note: t.resetSince };
    const left = week.leftPct;
    return {
      value: (
        <>
          {percentText(left)}
          <span className="allowance-meter" aria-hidden="true">
            <i className={left <= 10 ? "is-low" : undefined} style={{ width: `${left}%` }} />
          </span>
        </>
      ),
      note: lines(week.resetsAt ? t.resets(day(week.resetsAt, language)) : null, staleNote(at, stale)),
      low: left <= 0,
      stale,
    };
  };

  const claude: Row[] = [];
  if (!view.claude) claude.push({ key: "none", name: "claude-swap", value: "—", note: view.reading ? t.readingNow : t.notRead });
  else {
    if (view.claude.unavailable) claude.push({ key: "why", name: "claude-swap", value: t.unknown, note: said(view.claude.unavailable, language) });
    else if (!view.claude.accounts.length) claude.push({ key: "empty", name: "claude-swap", value: "—", note: t.noAccounts });
    for (const a of view.claude.accounts)
      claude.push({
        key: `#${a.number}`,
        name: (
          <>
            {t.account(a.number)} <code>{a.fingerprint.slice(0, 8)}</code>
            {a.active && <span className="allowance-tag">{t.hostLogin}</span>}
          </>
        ),
        ...weekCells(a.week, a.unknown, view.claude.observedAt, view.claude.stale),
      });
  }
  const codex: Row[] = view.codex.map((c) => ({
    key: c.id,
    name: c.id === "login" ? t.hostCodex : (
      <>
        {c.label ?? c.id} <code>{c.id}</code>
      </>
    ),
    ...weekCells(c.week, c.unknown, c.observedAt, c.stale),
  }));
  const deepseek: Row[] = view.deepseek.map((d) => {
    const name = (
      <>
        <code className="allowance-key">{d.keyId}</code>
        {d.source === "1password" && <span className="allowance-tag">1Password</span>}
      </>
    );
    if (!d.observedAt)
      return { key: d.keyId, name, value: "—", note: view.reading ? t.readingNow : d.source === "1password" ? t.opReadOnOpen : t.notRead };
    if (d.unknown || !d.balances) return { key: d.keyId, name, value: "—", note: d.unknown ? said(d.unknown, language) : t.unknown };
    const parts = d.balances.map((b) => `${t.granted} ${b.granted ?? "—"} · ${t.toppedUp} ${b.toppedUp ?? "—"}`).join("; ");
    return {
      key: d.keyId,
      name,
      value: d.balances.length ? balanceText(d.balances) : "—",
      note: lines(
        d.available ? t.available : <span className="allowance-low">{t.unavailable}</span>,
        d.balances.length ? parts : null,
        staleNote(d.observedAt, d.stale),
      ),
      low: d.available === false,
      stale: d.stale,
    };
  });
  const times = [view.claude?.observedAt, ...view.codex.map((c) => c.observedAt), ...view.deepseek.map((d) => d.observedAt)]
    .filter((at): at is string => !!at)
    .sort();
  const latest = times.at(-1);
  return (
    <div id={id} className="allowance-details" role="region" aria-label={t.title}>
      <h3>
        {t.title} <small>{t.from}</small>
      </h3>
      <p className="allowance-why">{t.direction}</p>
      <Group title={t.claude} column={t.weekColumn} rows={claude} />
      <Group title={t.codex} column={t.weekColumn} rows={codex} />
      {deepseek.length > 0 && (
        <Group title={t.deepseek} column={t.balanceColumn} rows={deepseek}>
          {deepseek.length > 1 && <p className="allowance-why">{t.keysShare}</p>}
        </Group>
      )}
      {view.keysUnavailable && <p className="allowance-why">{said(view.keysUnavailable, language)}</p>}
      {view.noAllowance.length > 0 && (
        <p className="allowance-why">
          {t.noAllowance}{" "}
          {view.noAllowance.map((k, i) => (
            <span key={k.keyId}>
              {i > 0 && (language === "zh-Hans" ? "、" : ", ")}
              <code>{k.keyId}</code> ({PROVIDER_NAMES[k.provider]})
            </span>
          ))}
        </p>
      )}
      <footer>
        {failed && <span className="allowance-low">{t.failed}</span>}
        {latest && <span>{t.readAt(clock(latest, language))}</span>}
        <span>{view.reading ? t.reading : t.cadence}</span>
        <button type="button" className="inline-link" onClick={onAccounts}>
          {t.open}
        </button>
      </footer>
    </div>
  );
}

const lines = (...parts: ReactNode[]) => {
  const shown = parts.filter((part) => part !== null && part !== undefined && part !== false && part !== "");
  return shown.length ? shown.map((part, i) => <span key={i} className="allowance-line">{part}</span>) : null;
};

function Group({ title, column, rows, children }: { title: string; column: string; rows: Row[]; children?: ReactNode }) {
  return (
    <section className="allowance-group">
      <div className="allowance-group-head">
        <span>{title}</span>
        <span>{column}</span>
      </div>
      <table>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className={row.stale ? "allowance-stale" : undefined}>
              <th scope="row">{row.name}</th>
              <td className={`allowance-value${row.low ? " allowance-low" : ""}`}>{row.value}</td>
              <td className="allowance-note">{row.note}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {children}
    </section>
  );
}
