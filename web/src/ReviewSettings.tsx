import { useEffect, useState } from "react";
import { api, errorText } from "./api";
import { ChoiceChips } from "./ChoiceChips";
import { nameOf } from "./executor-routing-text";
import { strings, useStrings } from "./i18n";
import { deleteReviewOrder, draftOf, itemPlace as itemPlaceOf, readReviewOrder, reviewerWords, sameDraft, type OrderDraft } from "./review-order";
import { OrderEditor, OrderNotices, unsavable, useOrderState } from "./ReviewOrder";
import { useSaveBarPart } from "./SettingsSaveBar";
import type { Model } from "./types";
import "./pr-reviews.css";
import { Tip, TipText } from "./Tip";

/** How a project's new reviews choose their reviewer (YN-291): what the Workspace says, its own fixed reviewer, or
 * an order of its own. */
type Mode = "inherit" | "fixed" | "order";

type Reviewer = { harness: "codex" | "claude"; model: string };
type Source = "project" | "workspace" | "builtin";
type Settings = Reviewer & {
  /** Where the reviewer comes from (T-190); older Cores don't say. */
  source?: Source;
  builtIn?: Reviewer;
  /** For a project: its own choice (none: it inherits), and what it inherits. */
  saved?: Reviewer | null;
  inherited?: Reviewer & { source: Source };
};
const reviewerName = (s: { harness: string; model: string }, label?: string) =>
  `${s.harness === "claude" ? "Claude Code" : "Codex"} · ${
    s.harness === "codex" && s.model === "gpt-6.1-sol" ? "GPT-6.1 Sol" : label || s.model
  }`;
// The page's own words (T-189). Harness and model names, a model's own
// description and Core's errors are shown as they come.
const text = strings({
  section: "Code review settings",
  title: "Code review",
  intro: "Choose the reviewer for new PR reviews requested from tasks or by Agents. Running reviews keep their original settings.",
  source: (source: Source, builtIn: string | null) =>
    `${source === "project" ? "Set for this project" : source === "workspace" ? "Set for this Workspace" : "Built in"}${builtIn ? `. Built in: ${builtIn}.` : "."}`,
  projectSection: "Code review for this project",
  projectIntro: "The reviewer for new reviews of this project’s tasks, whoever asks for them. With no choice here they use the Workspace’s reviewer, or the built-in one. Reviews already started keep theirs.",
  inherits: (reviewer: string, source: Source) =>
    `Inherits ${reviewer} (${source === "workspace" ? "set for this Workspace" : "built in"}).`,
  inherit: "Inherit",
  inUse: "In use now",
  harness: "Harness",
  harnessHelp: "The runtime that reads the PR.",
  harnessLabel: "Review Harness",
  model: "Model",
  loadingModels: "Loading native Claude models…",
  modelHelp: "Used for every new review.",
  modelLabel: "Review model",
  chooseModel: "Choose a model",
  isDefault: " · default",
  useBuiltIn: "Use built-in",
  saving: "Saving…",
  save: "Save review settings",
  // YN-291: a project's choice, and the Workspace's review order when it is on.
  projectHow: "New reviews of this project",
  modeInherit: "Inherit the Workspace's",
  modeFixed: "A fixed reviewer (this project)",
  modeOrder: "An order (this project)",
  inheritsOrder: (names: string, source: Source) => `Inherits the review order ${source === "workspace" ? "set for this Workspace" : "built in"}: ${names || "no candidate is on"}.`,
  ownOrder: "This project chooses its reviewer by its own review order.",
  byOrder: "By order",
  orderSep: " → ",
  workspaceOrder: "New reviews follow the Workspace's review order (Executor routing → Reviews). This reviewer is used again when the order is off.",
  orderKept: (to: "fixed" | "inherit", cause: string) =>
    `${to === "fixed" ? "The fixed reviewer was saved" : "This project's own reviewer was cleared"}, but its review order wasn't removed${cause ? ` (${cause})` : ""}, so new reviews of this project still follow that order. Save again to remove it.`,
  orderUnread: (to: "fixed" | "inherit", cause: string) =>
    `${to === "fixed" ? "The fixed reviewer was saved" : "This project's own reviewer was cleared"}, but whether its review order was removed is unknown${cause ? ` (${cause})` : ""}: Core couldn't be read to check, so new reviews of this project may still follow that order. Save again to retry.`,
}, {
  section: "代码审查设置",
  title: "代码审查",
  intro: "为从任务或由 Agent 请求的新 PR 审查选择审查者。进行中的审查保留原来的设置。",
  source: (source, builtIn) =>
    `${source === "project" ? "已为此项目设置" : source === "workspace" ? "已为此 Workspace 设置" : "内置"}${builtIn ? `。内置：${builtIn}。` : "。"}`,
  projectSection: "此项目的代码审查",
  projectIntro: "此项目中任务的新审查所用的审查者，无论由谁发起。这里没有选择时，使用 Workspace 的审查者或内置审查者。已开始的审查保留原来的审查者。",
  inherits: (reviewer, source) => `继承 ${reviewer}（${source === "workspace" ? "为此 Workspace 设置" : "内置"}）。`,
  inherit: "继承",
  inUse: "当前使用",
  harness: "Harness",
  harnessHelp: "读取 PR 的运行环境。",
  harnessLabel: "审查 Harness",
  model: "模型",
  loadingModels: "正在加载原生 Claude 模型…",
  modelHelp: "用于每一次新的审查。",
  modelLabel: "审查模型",
  chooseModel: "选择一个模型",
  isDefault: " · 默认",
  useBuiltIn: "使用内置",
  saving: "正在保存…",
  save: "保存审查设置",
  projectHow: "此项目的新审查",
  modeInherit: "继承 Workspace",
  modeFixed: "固定审查者（本项目）",
  modeOrder: "按顺序（本项目）",
  inheritsOrder: (names, source) => `继承${source === "workspace" ? "为此 Workspace 设置的" : "内置的"}审查顺序：${names || "没有开着的候选"}。`,
  ownOrder: "此项目按它自己的审查顺序选审查者。",
  byOrder: "按顺序",
  orderSep: " → ",
  workspaceOrder: "新审查现在按 Workspace 的审查顺序选审查者（执行者路由 → 审查）。关掉顺序后，才会再用这里的审查者。",
  orderKept: (to, cause) =>
    `${to === "fixed" ? "固定审查者已保存" : "已清除此项目自己的审查者"}，但它的审查顺序没有删除${cause ? `（${cause}）` : ""}，此项目的新审查仍按这个顺序选审查者。再保存一次即可删除顺序。`,
  orderUnread: (to, cause) =>
    `${to === "fixed" ? "固定审查者已保存" : "已清除此项目自己的审查者"}，但不清楚审查顺序是否已删除${cause ? `（${cause}）` : ""}：读不到 Core 来核对，此项目的新审查可能仍按这个顺序选审查者。再保存一次即可重试。`,
});

/**
 * The reviewer for new PR reviews (T-190): the Workspace's, or with
 * `projectId` a project's own, which new reviews of its tasks use; with no
 * choice a project inherits the Workspace's (or the built-in) reviewer.
 * Harness and model are chosen together. Reviews already started keep theirs.
 */
export function ReviewSettings({ active, projectId, disabled = false }: { active: boolean; projectId?: string; disabled?: boolean }) {
  const t = useStrings(text);
  const path = projectId ? `/projects/${encodeURIComponent(projectId)}/review-settings` : "/pr-reviews/settings";
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // YN-291: this scope's review order, as Core keeps it; no view on a Core without one, which shows this block as before.
  const order = useOrderState(projectId, active);
  const orderView = order.view;
  const [mode, setMode] = useState<Mode | null>(null);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setError("");
    void api<Settings>(path, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          setSaved(value);
          setDraft(value);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorText(e));
      });
    return () => controller.abort();
  }, [active, path]);
  useEffect(() => {
    if (!active || draft?.harness !== "claude") return;
    const controller = new AbortController();
    setLoading(true);
    setModels([]);
    void api<{ models: Model[] }>("/models?harness=claude", {
      signal: controller.signal,
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        setModels(value.models);
        setDraft((old) =>
          old && !old.model
            ? {
                ...old,
                model:
                  (value.models.find((m) => m.isDefault) || value.models[0])
                    ?.model || "",
              }
            : old,
        );
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorText(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [active, draft?.harness]);
  async function save(): Promise<boolean> {
    if (!draft || saving) return false;
    setSaving(true);
    setError("");
    try {
      setSaved(
        await api<Settings>(path, {
          method: "POST",
          body: JSON.stringify({ harness: draft.harness, model: draft.model }),
        }),
      );
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setSaving(false);
    }
  }
  /** Deletes this Workspace's (or project's) choice: new reviews use the
   * built-in reviewer (or, for a project, what it inherits). */
  async function useBuiltIn(): Promise<boolean> {
    if (saving) return false;
    setSaving(true);
    setError("");
    try {
      const value = await api<Settings>(path, { method: "DELETE" });
      setSaved(value);
      setDraft(value);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setSaving(false);
    }
  }
  const selected = models.find((m) => m.model === draft?.model);
  const changed =
    !!draft && (draft.harness !== saved?.harness || draft.model !== saved?.model);
  // What can be cleared: this Workspace's choice, or the project's own.
  const own = projectId ? !!saved?.saved : saved?.source === "workspace";
  const locked = saving || disabled;
  const modelReady = !!draft?.model && !(draft?.harness === "claude" && (loading || !selected));
  // A project's choice of how (YN-291), once Core keeps review orders: inherit, its own fixed reviewer, or its own
  // order. Saved as one change: inherit deletes the project's reviewer and then its order, a fixed reviewer is saved
  // and then its order deleted, an order is saved on.
  const choosing = !!projectId && !!orderView;
  const savedMode: Mode = orderView?.order?.enabled ? "order" : saved?.saved ? "fixed" : "inherit";
  const shown: Mode = mode ?? savedMode;
  const orderDraft: OrderDraft | null = order.draft ? { ...order.draft, enabled: true } : null;
  const orderChanged = !!orderView && !!orderDraft && (!orderView.order?.enabled || !sameDraft(orderDraft, draftOf(orderView.order)));
  const projectChanged = choosing && (shown === "inherit" ? savedMode !== "inherit" : shown === "fixed" ? savedMode !== "fixed" || changed : orderChanged);
  const projectReady = shown === "fixed" ? modelReady
    : shown === "order" ? !!orderView && !!orderDraft && !order.conflict && orderDraft.items.length > 0 && !unsavable(orderDraft, orderView).length : true;
  async function saveProject(): Promise<boolean> {
    if (shown === "order") {
      const ok = await order.save(orderDraft);
      if (ok) setMode(null);
      return ok;
    }
    setError("");
    // The project's order, while on, decides before its own reviewer (settings.rs `resolve_scope`): the reviewer is
    // saved, or cleared to inherit, first, under the order, and the order removed last. A first step that fails
    // leaves the order deciding as before; a removal that fails, or whose answer is lost, is read again and said,
    // never shown as saved nor sent again unasked.
    if (!(await (shown === "inherit" ? useBuiltIn() : save()))) return false;
    if (shown !== "inherit" && !orderView?.order) {
      setMode(null);
      return true;
    }
    setSaving(true);
    try {
      let cause = "";
      try {
        order.adopt(await deleteReviewOrder(projectId));
        setMode(null);
        return true;
      } catch (e) {
        cause = errorText(e);
      }
      const now = await readReviewOrder(projectId).catch(() => null);
      if (now) order.adopt(now);
      if (now && !now.order?.enabled) {
        setMode(null);
        return true;
      }
      setError(now ? t.orderKept(shown, cause) : t.orderUnread(shown, cause));
      return false;
    } finally {
      setSaving(false);
    }
  }
  const discard = () => {
    setError("");
    setDraft(saved);
    setMode(null);
    if (orderView) order.adopt(orderView);
  };
  // On a page with a save bar (YN-8) the change joins it, once a model is
  // there to save; elsewhere this block has its own Save. Back to the
  // inherited reviewer stays a command here.
  const inBar = useSaveBarPart(`review:${projectId ?? "workspace"}`, (choosing ? projectChanged : changed) && draft && saved && !disabled ? {
    ready: choosing ? projectReady : modelReady,
    save: choosing ? saveProject : save,
    discard,
  } : null);
  const candidateName = (id: string) => {
    const c = orderView?.candidates.find((x) => x.id === id);
    return c ? nameOf(c) : id;
  };
  const inherited = orderView?.inherited;
  const inheritsWords = inherited?.mode === "order"
    ? t.inheritsOrder((inherited.order?.items ?? []).filter((i) => i.enabled).map((i) => candidateName(i.id)).join(t.orderSep), inherited.source)
    : inherited?.fixed ? t.inherits(reviewerWords(inherited.fixed.harness, inherited.fixed.model), inherited.fixed.source === "workspace" || inherited.source === "workspace" ? "workspace" : "builtin")
    : saved?.inherited ? t.inherits(reviewerName(saved.inherited), saved.inherited.source) : "";
  const byOrder = orderView?.effective.mode === "order";
  const reviewerRows = draft && (
    <>
      <label className="settings-row">
        <span className="settings-row-main">
          <span className="settings-row-title">{t.harness}</span>
          <span className="settings-row-help">{t.harnessHelp}</span>
        </span>
        <select
          className="settings-select"
          aria-label={t.harnessLabel}
          value={draft.harness}
          disabled={locked}
          onChange={(e) => {
            const harness = e.target.value as Settings["harness"];
            setError("");
            setDraft({
              harness,
              model:
                harness === "codex"
                  ? "gpt-6.1-sol"
                  : saved?.harness === "claude"
                    ? saved.model
                    : "",
            });
          }}
        >
          <option value="codex">Codex</option>
          <option value="claude">Claude Code</option>
        </select>
      </label>
      <label className="settings-row">
        <span className="settings-row-main">
          <span className="settings-row-title">{t.model}</span>
          {draft.harness === "claude" && loading ? (
            <span className="settings-row-help" role="status">
              {t.loadingModels}
            </span>
          ) : (
            <span className="settings-row-help">
              {(draft.harness === "claude" && selected?.description) || t.modelHelp}
            </span>
          )}
        </span>
        <select
          className="settings-select"
          aria-label={t.modelLabel}
          value={draft.model}
          disabled={locked || (draft.harness === "claude" && loading)}
          onChange={(e) => setDraft({ ...draft, model: e.target.value })}
        >
          {draft.harness === "codex" ? (
            <option value="gpt-6.1-sol">GPT-6.1 Sol</option>
          ) : (
            <>
              {!selected && (
                <option value={draft.model}>
                  {draft.model || t.chooseModel}
                </option>
              )}
              {models.map((m) => (
                <option key={m.id} value={m.model}>
                  {m.displayName}
                  {m.isDefault ? t.isDefault : ""}
                </option>
              ))}
            </>
          )}
        </select>
      </label>
    </>
  );
  return (
    <section
      id={projectId ? undefined : "settings-review"}
      className="settings-section review-settings"
      aria-label={projectId ? t.projectSection : t.section}
    >
      <header className="settings-section-heading">
        <div>
          <h3>{t.title}</h3>
          <p>{projectId ? t.projectIntro : t.intro}</p>
          {choosing ? (
            <p className="settings-row-help review-settings-source" data-source={orderView.effective.source}>
              {savedMode === "order" ? t.ownOrder
                : savedMode === "fixed" ? t.source("project", saved?.builtIn ? reviewerName(saved.builtIn) : null)
                : inheritsWords}
            </p>
          ) : saved?.source && (
            <p className="settings-row-help review-settings-source" data-source={saved.source}>
              {projectId && saved.inherited && !saved.saved
                ? t.inherits(reviewerName(saved.inherited), saved.inherited.source)
                : t.source(saved.source, saved.builtIn && saved.source !== "builtin" ? reviewerName(saved.builtIn) : null)}
            </p>
          )}
          {!projectId && byOrder && <p className="settings-row-help review-settings-order-note">{t.workspaceOrder}</p>}
        </div>
        {saved && (
          <Tip content={<TipText title={t.inUse} />}>
            <span className="settings-current">
              {byOrder ? t.byOrder : <>
                {saved.harness === "claude" ? "Claude Code" : "Codex"} ·{" "}
                {saved.harness === "codex" && saved.model === "gpt-6.1-sol"
                  ? "GPT-6.1 Sol"
                  : models.find((m) => m.model === saved.model)?.displayName || saved.model}
              </>}
            </span>
          </Tip>
        )}
      </header>
      {choosing && <OrderNotices state={order} />}
      {draft && choosing && (
        <div className="settings-group">
          <div className="settings-row">
            <div className="settings-row-main">
              <ChoiceChips className="review-mode" label={t.projectHow} value={shown} disabled={locked}
                choices={[{ value: "inherit", label: t.modeInherit }, { value: "fixed", label: t.modeFixed }, { value: "order", label: t.modeOrder }]}
                onChange={(value) => { setError(""); setMode(value as Mode); }} />
              {shown === "inherit" && <p className="settings-row-help review-settings-inherits">{inheritsWords}</p>}
            </div>
          </div>
          {shown === "fixed" && reviewerRows}
          {!inBar && (projectChanged || saving) && (
            <div className="settings-row settings-row-end">
              <div className="settings-row-action">
                <button type="button" className="primary-button" disabled={locked || !projectReady} onClick={() => void saveProject()}>
                  {saving ? t.saving : t.save}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {choosing && shown === "order" && orderDraft && (
        <OrderEditor view={orderView} draft={orderDraft} edit={order.edit} active={active} changed={projectChanged} projectId={projectId}
          refusedAt={itemPlaceOf(order.refused?.path)} disabled={locked} />
      )}
      {draft && !choosing && (
        <div className="settings-group">
          {reviewerRows}
          {/* Saving is offered only once something has changed. */}
          {(own || (!inBar && (changed || saving))) && (
            <div className="settings-row settings-row-end">
              <div className="settings-row-action">
                {own && (
                  <button type="button" className="secondary-button" disabled={locked} onClick={() => void useBuiltIn()}>
                    {projectId ? t.inherit : t.useBuiltIn}
                  </button>
                )}
                {!inBar && (changed || saving) && (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={locked || !modelReady}
                    onClick={() => void save()}
                  >
                    {saving ? t.saving : t.save}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {error && (
        <p className="updates-error github-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
