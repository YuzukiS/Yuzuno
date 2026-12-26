/**
 * Settings → Home widgets (YN-296, design §9, lead comments 15581 and 15781):
 * the keys background widgets send, written only, and the limits that hold
 * for every widget.
 *
 * - A key is bound to one host and written into its own request; Core lists
 *   slots, hosts, key versions and times, never a key. Setting one again gives
 *   it a new key version: a widget enabled with the earlier one doesn't read
 *   with it, and nothing here resumes or enables a widget. The user enables it
 *   again on Home, choosing the key there is now.
 * - The limits save whole against the version read; a conflict shows Core's
 *   current values. A lower limit stops nothing already on.
 * - A chain's run limits (design r2 §6.4, 2-1w) are Core's apart from these,
 *   with a version of their own (`/api/widgets/run-limits`): their own group
 *   and their own part of the save bar, so saving one never writes the other.
 *   A field a later Core keeps beside them is sent back as read, and a Core
 *   without them (an older release) shows no such group.
 * - A Core that runs code (PR 2-4, design r2 §6.4) keeps beside them whether
 *   code runs at all (`transforms`) and what it may use. They are shown only
 *   when Core names every one of them, and saved the same way: each field as
 *   read, with the user's changes, against the version read, so a field
 *   changed elsewhere meanwhile is a conflict, never overwritten. Where code
 *   doesn't run on this platform (`capabilities.transforms` `unsupported`),
 *   the group says the switch changes nothing yet. Turning it off pauses each
 *   widget that runs code; turning it on resumes none.
 */
import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { errorText } from "./api";
import { useLanguage, strings } from "./i18n";
import { useSaveBarPart } from "./SettingsSaveBar";
import { SettingsSlider } from "./SettingsSlider";
import { useTimeDisplay } from "./time-preferences";
import { absolute } from "./home/format";
import {
  CODE_LIMIT_NAMES,
  CODE_LIMIT_RANGES,
  codeLimits,
  grantKeys,
  LIMIT_NAMES,
  LIMIT_RANGES,
  putKey,
  readKeys,
  readLimits,
  readRunLimits,
  readWidgetList,
  removeKey,
  RUN_LIMIT_NAMES,
  RUN_LIMIT_RANGES,
  saveLimits,
  saveRunLimits,
  WidgetRefused,
  WidgetsUnsupported,
  type BackgroundWidget,
  type CodeLimitName,
  type KeySlot,
  type LimitName,
  type RunLimitName,
  type RunLimits,
  type WidgetLimits,
} from "./home/widgets/widget-api";
import { KeyField } from "./home/widgets/WidgetReview";
import { widgetText } from "./home/widgets/widget-text";
import "./home/widgets/widgets.css";

const text = strings(
  {
    section: "Home widgets",
    title: "Home widgets",
    intro: "Widgets Core reads in the background, with no model and no Turn: the keys they send and the limits for every one. Widgets are drafted, tried and enabled on Home.",
    unsupported: "This Core has no Home widgets yet: they come with a newer Core release.",
    loading: "Loading…",
    keys: "Keys",
    keysHelp: "Each key is bound to one host and sent only there. It is never shown again once saved. Setting one again resumes nothing: a widget enabled with the earlier key waits until you enable it again on Home.",
    noKeys: "No key yet. A widget's review on Home asks for the keys it needs.",
    keyMeta: (host: string, at: string, version: string) => `→ ${host} · set ${at} · key ${version}`,
    usedBy: (titles: string) => `Enabled with this key: ${titles}`,
    usedEarlier: (titles: string) => `Enabled with an earlier key, so not reading with this one: ${titles}`,
    unused: "No enabled widget uses it.",
    replace: "Replace",
    remove: "Remove",
    removeConfirm: (slot: string) => `Remove the key in ${slot}? Widgets that send it stop reading until you set one and enable them again.`,
    removeYes: "Remove key",
    keep: "Keep",
    removed: (slot: string) => `Removed the key in ${slot}.`,
    addKey: "Add a key",
    slot: "Slot",
    slotHelp: "As the widget's definition names it: lowercase letters, digits and -.",
    host: "Host",
    hostHelp: "The one host it may be sent to, such as api.example.com.",
    next: "Next",
    limits: "Limits",
    limitsHelp: "They hold for every widget. Lowering one stops nothing already on: it applies to the next enable and the next read.",
    save: "Save limits",
    saving: "Saving…",
    saved: "Saved.",
    conflict: "The limits changed meanwhile and were read again. Save again to apply yours.",
    label: {
      minIntervalMinutes: "Shortest interval",
      maxActive: "Widgets on at once",
      concurrency: "Reads at once",
      perHostConcurrency: "Reads of one host at once",
      requestTimeoutSeconds: "Read timeout",
      maxResponseKiB: "Largest answer",
      refreshCooldownSeconds: "Refresh cooldown",
      maxBackoffMinutes: "Longest backoff",
      pauseAfterFailures: "Failures before pausing",
      historyPoints: "History kept",
    } as Record<LimitName, string>,
    help: {
      minIntervalMinutes: "A widget is enabled to read no more often than this. A usage widget shows what Core already reads every 5 minutes.",
      maxActive: "At most this many widgets are on at once; one more is refused when enabled.",
      concurrency: "Reads running together; the rest wait their turn within the minute.",
      perHostConcurrency: "Reads of the same host together. One keeps a source's rate limit at bay.",
      requestTimeoutSeconds: "The whole read: connecting, the answer and its body.",
      maxResponseKiB: "A larger answer fails the read. Only the values shown are kept.",
      refreshCooldownSeconds: "A refresh within this long of a good read shows that read; a second trial of a version waits this long.",
      maxBackoffMinutes: "A failing source is read less and less often, never less than this.",
      pauseAfterFailures: "After this many failures in a row that would fail again, Core pauses the widget and says why.",
      historyPoints: "Values a widget's history keeps: 288 is a day at 5 minutes.",
    } as Record<LimitName, string>,
    unit: {
      minIntervalMinutes: "min", maxActive: "widgets", concurrency: "reads", perHostConcurrency: "reads", requestTimeoutSeconds: "s",
      maxResponseKiB: "KiB", refreshCooldownSeconds: "s", maxBackoffMinutes: "min", pauseAfterFailures: "times", historyPoints: "values",
    } as Record<LimitName, string>,
    runLimits: "Limits for reads in steps",
    runLimitsHelp: "They hold for each run and each trial of a widget that reads in steps. Lowering one stops nothing already on: a run that goes past it fails and says why.",
    runSave: "Save step limits",
    runConflict: "The step limits changed meanwhile and were read again. Save again to apply yours.",
    runUnreadable: "The saved step limits couldn't be read, so widgets' code is off and the defaults are shown. Check them and save to keep them. Widgets paused meanwhile stay paused: resume each on Home.",
    runLabel: { maxSteps: "Steps in a run", runTimeoutSeconds: "Run timeout", maxRunKiB: "Answers in a run" } as Record<RunLimitName, string>,
    runHelp: {
      maxSteps: "Requests one run makes at most, its source included. A version with more steps fails without sending any.",
      runTimeoutSeconds: "A whole run: every step's wait and read.",
      maxRunKiB: "Every step's answer together. More fails the run.",
    } as Record<RunLimitName, string>,
    runUnit: { maxSteps: "steps", runTimeoutSeconds: "s", maxRunKiB: "KiB" } as Record<RunLimitName, string>,
    codeSwitch: "Run widgets' code",
    codeSwitchHelp: "A version that runs code on what it reads runs it only where this Core's release opens code, and only while this is on. Turning it off pauses each widget that runs code at once, keeping its last data; widgets that only read go on. Turning it on resumes none: resume each on Home.",
    codeUnsupported: "Code doesn't run on this platform yet: this switch changes nothing until a Core release opens it.",
    codeLabel: { transformMemoryMiB: "Code memory", transformDeadlineMs: "Code time limit", transformInputKiB: "Code input", transformOutputKiB: "Code output" } as Record<CodeLimitName, string>,
    codeHelp: {
      transformMemoryMiB: "Memory one run of a widget's code may use. More stops it.",
      transformDeadlineMs: "How long one run of a widget's code may take.",
      transformInputKiB: "What a widget's code is given at most: the fields it takes, as JSON.",
      transformOutputKiB: "What a widget's code may return at most.",
    } as Record<CodeLimitName, string>,
    codeUnit: { transformMemoryMiB: "MiB", transformDeadlineMs: "ms", transformInputKiB: "KiB", transformOutputKiB: "KiB" } as Record<CodeLimitName, string>,
  },
  {
    section: "Home 组件",
    title: "Home 组件",
    intro: "Core 在后台读取的组件，不调用模型、不起 Turn：它们发送的密钥，以及对每个组件生效的上限。组件在 Home 上起草、试读和启用。",
    unsupported: "这个 Core 还没有 Home 组件：要等更新的 Core 版本。",
    loading: "正在加载…",
    keys: "密钥",
    keysHelp: "每把密钥绑定一个主机，只发往那里；保存后不再显示。重新设置不会恢复任何组件：用旧密钥启用的组件会等你在 Home 上重新启用。",
    noKeys: "还没有密钥。组件在 Home 上审阅时会提示它需要的密钥。",
    keyMeta: (host, at, version) => `→ ${host} · ${at} 设置 · 密钥 ${version}`,
    usedBy: (titles) => `用这把密钥启用：${titles}`,
    usedEarlier: (titles) => `用旧密钥启用，所以不会用这把读取：${titles}`,
    unused: "没有已启用的组件在用。",
    replace: "替换",
    remove: "删除",
    removeConfirm: (slot) => `删除 ${slot} 的密钥？发送它的组件会停止读取，直到你重新设置并再次启用。`,
    removeYes: "删除密钥",
    keep: "保留",
    removed: (slot) => `已删除 ${slot} 的密钥。`,
    addKey: "添加密钥",
    slot: "槽名",
    slotHelp: "与组件定义里的名字一致：小写字母、数字和 -。",
    host: "主机",
    hostHelp: "它唯一能发往的主机，例如 api.example.com。",
    next: "下一步",
    limits: "上限",
    limitsHelp: "对每个组件生效。调低不会停掉已经开启的，只用于下一次启用和下一次读取。",
    save: "保存上限",
    saving: "正在保存…",
    saved: "已保存。",
    conflict: "上限已被更改，已重新读取。再次保存以应用你的值。",
    label: {
      minIntervalMinutes: "最短间隔",
      maxActive: "同时启用的组件",
      concurrency: "同时读取",
      perHostConcurrency: "同一主机同时读取",
      requestTimeoutSeconds: "读取超时",
      maxResponseKiB: "回答大小上限",
      refreshCooldownSeconds: "刷新冷却",
      maxBackoffMinutes: "最长退避",
      pauseAfterFailures: "连续失败几次暂停",
      historyPoints: "保留的历史",
    },
    help: {
      minIntervalMinutes: "组件启用后读取不会比这更频繁。用量组件显示 Core 本来每 5 分钟读一次的用量。",
      maxActive: "最多同时开启这么多组件；再启用一个会被拒绝。",
      concurrency: "同时进行的读取，其余在这一分钟内排队。",
      perHostConcurrency: "同一主机同时进行的读取。设为 1 不容易被数据源限流。",
      requestTimeoutSeconds: "整次读取：连接、回答和正文。",
      maxResponseKiB: "回答超过它就算读取失败。只保存要显示的值。",
      refreshCooldownSeconds: "上次成功读取后这么久内的刷新，显示那次读取；同一版本再次试读也要等这么久。",
      maxBackoffMinutes: "数据源一直失败时读取越来越稀，最长隔这么久。",
      pauseAfterFailures: "连续这么多次、再试也会失败的读取后，Core 暂停组件并说明原因。",
      historyPoints: "组件保留的历史值：288 是 5 分钟间隔一天。",
    },
    unit: {
      minIntervalMinutes: "分钟", maxActive: "个", concurrency: "次", perHostConcurrency: "次", requestTimeoutSeconds: "秒",
      maxResponseKiB: "KiB", refreshCooldownSeconds: "秒", maxBackoffMinutes: "分钟", pauseAfterFailures: "次", historyPoints: "个",
    },
    runLimits: "多步取数上限",
    runLimitsHelp: "对分步读取的组件每次运行和试读生效。调低不会停掉已经开启的：超出上限的那次运行会失败并说明原因。",
    runSave: "保存多步上限",
    runConflict: "多步上限已被更改，已重新读取。再次保存以应用你的值。",
    runUnreadable: "保存的多步上限无法读取，所以组件代码已关闭，这里显示的是默认值。检查后保存即可保留。期间暂停的组件仍保持暂停：请在 Home 上逐个恢复。",
    runLabel: { maxSteps: "每次运行的步骤", runTimeoutSeconds: "单次运行超时", maxRunKiB: "单次运行的回答总量" },
    runHelp: {
      maxSteps: "一次运行最多发出的请求数，含最后的数据源。步骤更多的版本不发任何请求就失败。",
      runTimeoutSeconds: "整次运行：每一步的等待和读取。",
      maxRunKiB: "各步骤的回答合计，超过即本次运行失败。",
    },
    runUnit: { maxSteps: "步", runTimeoutSeconds: "秒", maxRunKiB: "KiB" },
    codeSwitch: "运行组件代码",
    codeSwitchHelp: "要对读到的数据运行代码的版本，只在 Core 版本开放代码的平台上、且这里打开时才运行。关闭后，运行代码的组件立即暂停并保留上次的数据；只读取数据的组件照常运行。重新打开不会恢复任何组件：请在 Home 上逐个恢复。",
    codeUnsupported: "这个平台还不能运行代码：在 Core 版本开放之前，这个开关不起作用。",
    codeLabel: { transformMemoryMiB: "代码内存", transformDeadlineMs: "代码运行时限", transformInputKiB: "代码输入上限", transformOutputKiB: "代码输出上限" },
    codeHelp: {
      transformMemoryMiB: "组件代码每次运行可用的内存，超过即停止。",
      transformDeadlineMs: "组件代码每次运行最长的时间。",
      transformInputKiB: "组件代码最多能拿到的输入：它读取的字段，按 JSON 计。",
      transformOutputKiB: "组件代码最多能返回的内容。",
    },
    codeUnit: { transformMemoryMiB: "MiB", transformDeadlineMs: "毫秒", transformInputKiB: "KiB", transformOutputKiB: "KiB" },
  },
);

type Read =
  | { status: "reading" }
  | { status: "unsupported" }
  | { status: "failed"; error: string }
  | { status: "ready"; keys: KeySlot[]; widgets: BackgroundWidget[]; limits: WidgetLimits; transforms: string | null };

const sameLimits = (a: WidgetLimits, b: WidgetLimits) => LIMIT_NAMES.every((name) => a[name] === b[name]);
const refusal = (error: unknown, words: ReturnType<typeof widgetText>) =>
  error instanceof WidgetRefused ? `${words.errorPrefix}${words.reason(error.code)}` : errorText(error);

export function WidgetSettings({ active = true }: { active?: boolean }) {
  const language = useLanguage();
  const t = text(language);
  const w = widgetText(language);
  const time = useTimeDisplay();
  const [read, setRead] = useState<Read>({ status: "reading" });
  const [reads, setReads] = useState(0);
  const [draft, setDraft] = useState<WidgetLimits | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ slot: string; host: string; ready: boolean } | null>(null);
  const [rowError, setRowError] = useState("");

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([readKeys(signal), readWidgetList(signal), readLimits(signal)]).then(
      ([keys, list, limits]) => {
        if (signal.aborted) return;
        setRead({ status: "ready", keys, widgets: list.widgets, limits, transforms: list.capabilities?.transforms ?? null });
        setDraft((old) => old ?? limits);
      },
      (failure) => {
        if (signal.aborted) return;
        setRead(failure instanceof WidgetsUnsupported ? { status: "unsupported" } : { status: "failed", error: errorText(failure) });
      },
    );
    return () => controller.abort();
  }, [active, reads]);

  const ready = read.status === "ready" ? read : null;
  const limits = ready?.limits;
  const changed = !!limits && !!draft && !sameLimits(draft, limits);
  const valid = !!draft && LIMIT_NAMES.every((name) => draft[name] >= LIMIT_RANGES[name][0] && draft[name] <= LIMIT_RANGES[name][1]);

  async function save(): Promise<boolean> {
    if (!limits || !draft || !valid) return false;
    setSaving(true);
    setError("");
    try {
      const saved = await saveLimits({ ...draft, version: limits.version });
      setRead((old) => (old.status === "ready" ? { ...old, limits: saved } : old));
      setDraft(saved);
      setDone(true);
      return true;
    } catch (failure) {
      if (failure instanceof WidgetRefused && failure.code === "version_conflict") {
        // Core's values as they are now, with the ones the user changed kept to save again.
        setError(t.conflict);
        try {
          const current = await readLimits();
          const mine = LIMIT_NAMES.filter((name) => draft[name] !== limits[name]);
          setRead((old) => (old.status === "ready" ? { ...old, limits: current } : old));
          setDraft({ ...current, ...Object.fromEntries(mine.map((name) => [name, draft[name]])) });
        } catch {
          setReads((n) => n + 1);
        }
      } else setError(refusal(failure, w));
      return false;
    } finally {
      setSaving(false);
    }
  }

  const inBar = useSaveBarPart("widget-limits", changed && !saving ? {
    ready: valid,
    save,
    discard: () => {
      setError("");
      setDraft(limits ?? null);
    },
  } : null);

  const users = (slot: string, version: string) => {
    const enabled = (ready?.widgets ?? []).filter((widget) => grantKeys(widget.enabled).has(slot));
    const name = (widget: BackgroundWidget) => widget.title || widget.id;
    return {
      now: enabled.filter((widget) => grantKeys(widget.enabled).get(slot) === version).map(name),
      earlier: enabled.filter((widget) => grantKeys(widget.enabled).get(slot) !== version).map(name),
    };
  };

  async function remove(slot: string) {
    setRowError("");
    try {
      await removeKey(slot);
      setNote(t.removed(slot));
      setRemoving(null);
      setReads((n) => n + 1);
    } catch (failure) {
      setRowError(refusal(failure, w));
    }
  }

  return (
    <section className="settings-section widget-settings" aria-label={t.section}>
      <header className="settings-section-heading">
        <div>
          <h3>{t.title}</h3>
          <p>{t.intro}</p>
        </div>
      </header>
      {read.status === "reading" && <p className="settings-row-help" role="status">{t.loading}</p>}
      {read.status === "unsupported" && <p className="settings-row-help" role="status">{t.unsupported}</p>}
      {read.status === "failed" && <p className="inline-error" role="alert">{read.error}</p>}
      {ready && (
        <div className="settings-group widget-keys">
          <div className="settings-row">
            <span className="settings-row-main">
              <span className="settings-row-title">{t.keys}</span>
              <span className="settings-row-help">{t.keysHelp}</span>
            </span>
          </div>
          {ready.keys.length === 0 && (
            <div className="settings-row">
              <span className="settings-row-help">{t.noKeys}</span>
            </div>
          )}
          {ready.keys.map((key) => {
            const used = users(key.slot, key.keyVersion);
            return (
              <div className="settings-row widget-key-row" key={key.slot} data-slot={key.slot}>
                <span className="settings-row-main">
                  <span className="settings-row-title">{key.slot}</span>
                  <span className="settings-row-help">{t.keyMeta(key.host, absolute(key.setAt, time), key.keyVersion.slice(0, 8))}</span>
                  <span className="settings-row-help">
                    {used.now.length ? t.usedBy(used.now.join(", ")) : !used.earlier.length ? t.unused : null}
                  </span>
                  {used.earlier.length > 0 && <span className="settings-row-help widget-key-earlier">{t.usedEarlier(used.earlier.join(", "))}</span>}
                  {replacing === key.slot && (
                    <KeyField
                      slot={key.slot}
                      host={key.host}
                      set={false}
                      onSaved={() => {
                        setReplacing(null);
                        setNote(w.keySaved(key.slot));
                        setReads((n) => n + 1);
                      }}
                    />
                  )}
                  {removing === key.slot && (
                    <span className="widget-key-confirm" role="group" aria-label={t.removeConfirm(key.slot)}>
                      <span>{t.removeConfirm(key.slot)}</span>
                      <button type="button" className="quiet-button" onClick={() => setRemoving(null)}>{t.keep}</button>
                      <button type="button" className="secondary-button danger-button" onClick={() => void remove(key.slot)}>{t.removeYes}</button>
                    </span>
                  )}
                </span>
                <span className="settings-row-action">
                  <button type="button" className="quiet-button" aria-expanded={replacing === key.slot}
                    onClick={() => { setRemoving(null); setReplacing(replacing === key.slot ? null : key.slot); }}>
                    {t.replace}
                  </button>
                  <button type="button" className="quiet-button danger-button" onClick={() => { setReplacing(null); setRemoving(key.slot); }}>
                    {t.remove}
                  </button>
                </span>
              </div>
            );
          })}
          <div className="settings-row widget-key-add">
            <span className="settings-row-main">
              {!adding ? (
                <button type="button" className="secondary-button" onClick={() => setAdding({ slot: "", host: "", ready: false })}>
                  {t.addKey}
                </button>
              ) : !adding.ready ? (
                <form
                  className="widget-key-new"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (/^[a-z0-9-]{1,48}$/.test(adding.slot) && adding.host.trim()) setAdding({ ...adding, host: adding.host.trim(), ready: true });
                  }}
                >
                  <label>
                    <span>{t.slot}</span>
                    <input value={adding.slot} pattern="[a-z0-9\-]{1,48}" required spellCheck={false} autoComplete="off"
                      onChange={(event) => setAdding({ ...adding, slot: event.target.value })} />
                    <small className="settings-row-help">{t.slotHelp}</small>
                  </label>
                  <label>
                    <span>{t.host}</span>
                    <input value={adding.host} required spellCheck={false} autoComplete="off" inputMode="url"
                      onChange={(event) => setAdding({ ...adding, host: event.target.value })} />
                    <small className="settings-row-help">{t.hostHelp}</small>
                  </label>
                  <span className="widget-key-new-actions">
                    <button type="button" className="quiet-button" onClick={() => setAdding(null)}>{w.cancel}</button>
                    <button type="submit" className="secondary-button">{t.next}</button>
                  </span>
                </form>
              ) : (
                <KeyField
                  slot={adding.slot}
                  host={adding.host}
                  set={false}
                  onSaved={() => {
                    setNote(w.keySaved(adding.slot));
                    setAdding(null);
                    setReads((n) => n + 1);
                  }}
                />
              )}
            </span>
          </div>
          {(note || rowError) && (
            <div className="settings-row">
              {note && <span className="field-hint" role="status">{note}</span>}
              {rowError && <span className="inline-error" role="alert">{rowError}</span>}
            </div>
          )}
        </div>
      )}
      {ready && limits && draft && (
        <div className="settings-group widget-limits">
          <div className="settings-row">
            <span className="settings-row-main">
              <span className="settings-row-title">{t.limits}</span>
              <span className="settings-row-help">{t.limitsHelp}</span>
            </span>
          </div>
          {LIMIT_NAMES.map((name) => (
            <div className="settings-row" key={name}>
              <span className="settings-row-main">
                <SettingsSlider name={`widget-${name}`} label={t.label[name]} value={draft[name]}
                  min={LIMIT_RANGES[name][0]} max={LIMIT_RANGES[name][1]} unit={t.unit[name]} disabled={saving}
                  onChange={(value) => { setDone(false); setDraft({ ...draft, [name]: value }); }} />
                <span className="settings-row-help">{t.help[name]}</span>
              </span>
            </div>
          ))}
          {!inBar && (
            <div className="settings-row settings-row-end">
              <div className="settings-row-action">
                <button type="button" className="secondary-button" disabled={saving || !changed || !valid} onClick={() => void save()}>
                  {saving && <LoaderCircle size={13} className="spin" />} {saving ? t.saving : t.save}
                </button>
                {done && !changed && <span className="field-hint" role="status">{t.saved}</span>}
              </div>
            </div>
          )}
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      )}
      {ready && <RunLimitsGroup active={active} reads={reads} t={t} w={w} transforms={ready.transforms} />}
    </section>
  );
}

type RunRead = { status: "reading" } | { status: "unsupported" } | { status: "failed"; error: string } | { status: "ready"; limits: RunLimits };
/** The run limits this page sets: a chain's, and code's where Core names all of them (`codeLimits`). */
const setNames = (limits: RunLimits | null): string[] =>
  codeLimits(limits) ? [...RUN_LIMIT_NAMES, ...CODE_LIMIT_NAMES, "transforms"] : RUN_LIMIT_NAMES;
const sameRunLimits = (a: RunLimits, b: RunLimits) => setNames(b).every((name) => a[name] === b[name]);
const inRange = (value: unknown, [min, max]: [number, number]) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** A chain's run limits, read and saved apart from the widget limits, against their own version. */
function RunLimitsGroup({ active, reads, t, w, transforms }: { active: boolean; reads: number; t: ReturnType<typeof text>;
  w: ReturnType<typeof widgetText>; transforms: string | null }) {
  const [read, setRead] = useState<RunRead>({ status: "reading" });
  const [draft, setDraft] = useState<RunLimits | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  // Each save that failed: its reason is said again (read out anew) and brought into view.
  const [failures, setFailures] = useState(0);
  const errorLine = useRef<HTMLParagraphElement>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    const line = errorLine.current;
    if (!failures || !line) return;
    // The page's save bar sits over the foot of the page: the reason is brought above it, never left under it.
    const bar = [...document.querySelectorAll<HTMLElement>(".settings-savebar:not([hidden])")].find((el) => el.parentElement?.contains(line));
    line.style.scrollMarginBottom = `${(bar?.offsetHeight ?? 0) + 12}px`;
    line.scrollIntoView?.({ block: "nearest" });
  }, [failures]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    readRunLimits(controller.signal).then(
      (limits) => {
        if (controller.signal.aborted) return;
        setRead({ status: "ready", limits });
        setDraft((old) => old ?? limits);
      },
      (failure) => {
        if (controller.signal.aborted) return;
        setRead(failure instanceof WidgetsUnsupported ? { status: "unsupported" } : { status: "failed", error: errorText(failure) });
      },
    );
    return () => controller.abort();
  }, [active, reads, again]);

  const limits = read.status === "ready" ? read.limits : null;
  // Saved ones Core couldn't read (limits.rs `read_run_limits`): the defaults, code off, until saved as they are or changed.
  const unreadable = limits?.unreadable === true;
  const changed = !!limits && !!draft && (unreadable || !sameRunLimits(draft, limits));
  const code = codeLimits(limits);
  const valid = !!draft && RUN_LIMIT_NAMES.every((name) => inRange(draft[name], RUN_LIMIT_RANGES[name]))
    && (!code || (CODE_LIMIT_NAMES.every((name) => inRange(draft[name], CODE_LIMIT_RANGES[name]))
      && (draft.transforms === "on" || draft.transforms === "off")));

  async function save(): Promise<boolean> {
    if (!limits || !draft || !valid) return false;
    setSaving(true);
    setError("");
    try {
      // Every field as read, a later Core's included, with the user's values and the version they were read at; not
      // whether Core could read them.
      const { unreadable: _unreadable, ...fields } = limits;
      const saved = await saveRunLimits({ ...fields, ...Object.fromEntries(setNames(limits).map((name) => [name, draft[name]])), version: limits.version });
      setRead({ status: "ready", limits: saved });
      setDraft(saved);
      setDone(true);
      return true;
    } catch (failure) {
      if (failure instanceof WidgetRefused && failure.code === "version_conflict") {
        // Core's values as they are now, with the ones the user changed kept to save again.
        setError(t.runConflict);
        try {
          const current = await readRunLimits();
          const mine = setNames(limits).filter((name) => draft[name] !== limits[name]);
          setRead({ status: "ready", limits: current });
          setDraft({ ...current, ...Object.fromEntries(mine.map((name) => [name, draft[name]])) });
        } catch {
          setAgain((n) => n + 1);
        }
      } else setError(refusal(failure, w));
      setFailures((n) => n + 1);
      return false;
    } finally {
      setSaving(false);
    }
  }

  const inBar = useSaveBarPart("widget-run-limits", changed && !saving ? {
    ready: valid,
    save,
    discard: () => {
      setError("");
      setDraft(limits);
    },
  } : null);

  // A Core without run limits reads no chain: nothing to set here.
  if (read.status === "unsupported" || read.status === "reading") return null;
  if (read.status === "failed")
    return (
      <div className="settings-group widget-run-limits">
        <p className="inline-error" role="alert">{read.error}</p>
      </div>
    );
  if (!limits || !draft) return null;
  return (
    <div className="settings-group widget-run-limits">
      <div className="settings-row">
        <span className="settings-row-main">
          <span className="settings-row-title">{t.runLimits}</span>
          <span className="settings-row-help">{t.runLimitsHelp}</span>
        </span>
      </div>
      {/* Why code is off: the saved limits couldn't be read. Said without what was saved, until a save. */}
      {unreadable && <p className="inline-error widget-run-unreadable" role="status">{t.runUnreadable}</p>}
      {/* Why the last save didn't take, under the group's name: in view after Save, wherever it was pressed. Each change
          below is made to the draft as it is then, so two made before the page draws again both stand. */}
      {error && <p key={failures} ref={errorLine} className="inline-error widget-run-error" role="alert">{error}</p>}
      {RUN_LIMIT_NAMES.map((name) => (
        <div className="settings-row" key={name}>
          <span className="settings-row-main">
            <SettingsSlider name={`widget-run-${name}`} label={t.runLabel[name]} value={draft[name]}
              min={RUN_LIMIT_RANGES[name][0]} max={RUN_LIMIT_RANGES[name][1]} unit={t.runUnit[name]} disabled={saving}
              onChange={(value) => { setDone(false); setDraft((old) => old && { ...old, [name]: value }); }} />
            <span className="settings-row-help">{t.runHelp[name]}</span>
          </span>
        </div>
      ))}
      {code && (
        <>
          <div className="settings-row widget-code-switch" data-transforms={transforms ?? undefined}>
            <span className="settings-row-main">
              <span className="settings-row-title" id="widget-run-transforms-label">{t.codeSwitch}</span>
              <span className="settings-row-help">{t.codeSwitchHelp}</span>
              {transforms === "unsupported" && <span className="settings-row-help widget-code-unsupported">{t.codeUnsupported}</span>}
            </span>
            <button
              type="button"
              role="switch"
              className="settings-switch"
              name="widget-run-transforms"
              aria-checked={draft.transforms === "on"}
              aria-labelledby="widget-run-transforms-label"
              disabled={saving}
              onClick={() => { setDone(false); setDraft((old) => old && { ...old, transforms: old.transforms === "on" ? "off" : "on" }); }}
            />
          </div>
          {CODE_LIMIT_NAMES.map((name) => (
            <div className="settings-row" key={name}>
              <span className="settings-row-main">
                <SettingsSlider name={`widget-run-${name}`} label={t.codeLabel[name]} value={draft[name] as number}
                  min={CODE_LIMIT_RANGES[name][0]} max={CODE_LIMIT_RANGES[name][1]} unit={t.codeUnit[name]} disabled={saving}
                  onChange={(value) => { setDone(false); setDraft((old) => old && { ...old, [name]: value }); }} />
                <span className="settings-row-help">{t.codeHelp[name]}</span>
              </span>
            </div>
          ))}
        </>
      )}
      {!inBar && (
        <div className="settings-row settings-row-end">
          <div className="settings-row-action">
            <button type="button" className="secondary-button" disabled={saving || !changed || !valid} onClick={() => void save()}>
              {saving && <LoaderCircle size={13} className="spin" />} {saving ? t.saving : t.runSave}
            </button>
            {done && !changed && <span className="field-hint" role="status">{t.saved}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
