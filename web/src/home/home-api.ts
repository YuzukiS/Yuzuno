/**
 * Home's reads and writes (interfaces.md §3). Core owns every fact here; the
 * client only sends what the user explicitly did, with the versions it showed.
 */
import { api, errorText, HttpError, post, remove, requestScope, requestScopeVersion } from "../api";
import { readSnapshot } from "../snapshot-request";
import type { MessageReceipt } from "../types";
import type { HomeData, MachineLive, MachineLoad, NeedsYouItem, RefreshCadence, Section, SectionRefresh } from "./types";
import { COMPACT_HOME_HEADERS, indexRows } from "./history-bodies";
import type { HomeFile } from "./home-files";
import { randomId } from "../random-id";
import type { FirstRunItem } from "../machine-first-run";

const project = (id: string) => `/projects/${encodeURIComponent(id)}/brief`;

/** A section version exactly as it was displayed when the user marked it. */
export type SeenMark = { key: string; version: number };

export type HomeReplyInput = {
  /** The section replied to; absent for a project-level reply. */
  key?: string;
  agentId: string;
  text: string;
  clientMessageId: string;
  /** The id of the option or approach the user picked, when they picked one. */
  choice?: string;
  /** A reply to a report or status card (T-174): the version of `key` on
   * screen when the user began it, and its title there. Core binds the reply
   * to exactly that version or sends nothing. */
  version?: number;
  title?: string;
  /** A reply to an ask (T-9): the version of the ask the user answered and
   * the Workspace that page showed. Core sends it only while that version is
   * the live, unresolved ask, and marks only that version replied. Never
   * `version`, which is a card's. */
  askVersion?: number;
  workspaceId?: string;
  /** The version of the ask on screen when the user confirmed this reply (R-107): always `askVersion` from this page,
   * which never sends a reply to a version the user did not confirm. Core refuses a reply without it to a check or a
   * decision, and one where the two differ. */
  shownVersion?: number;
  /** A check's or a decision's report (R-107): the version of it the user saw. Core sends nothing once it changed. */
  aboutVersion?: number;
  /** A form's answers (T-9), beside `text`, which must say exactly them
   * (AskReply's formText): Core checks both against that version's form and
   * keeps the answers by label, or sends nothing. */
  form?: { formId: string; answers: Record<string, string | string[]> };
  /** Images the user attached on Home (YN-134), by their IDs in the
   * Project's images: Core copies them to whoever the reply goes to. Only
   * sent with any, so a reply without goes to an older Core as before. */
  images?: string[];
  /** Files the user attached on Home (YN-145), as the Project's files saved
   * them: Core copies them to whoever the reply goes to. Only sent with any. */
  files?: HomeFile[];
  /** A note on an ask (YN-213, "Wait, what?"): the user's words and what
   * they attached, answering nothing. Core sends it with no choice or form,
   * and the ask stays as it was. Only sent for a note: an older Core refuses
   * the field, and nothing is sent. */
  intent?: "note";
  /** The user's own words beside a form's answers (YN-213), sent after them
   * in the same message. Only with a form, and only with words. */
  note?: string;
};

export type LinkedRepositories = {
  repositories: {
    id: number;
    fullName: string;
    url: string;
    syncedAt: string | null;
    error: string | null;
  }[];
  links: import("../GitHubLinks").GitHubLink[];
};

/** A fresh compact snapshot for callers outside the Home refresh queue. An
 * older Core ignores the compact header and supplies its usual index. */
export async function readHome(signal = new AbortController().signal, pins?: [string, string][]) {
  const scope = requestScope();
  const generation = requestScopeVersion();
  const headers = pins?.length ? { ...COMPACT_HOME_HEADERS, "X-Yuzuno-Home-Pins": JSON.stringify(pins) } : COMPACT_HOME_HEADERS;
  const result = await readSnapshot<HomeData & { workspaceId?: string }>("/home", signal, headers);
  if (generation !== requestScopeVersion() || (scope && result.workspaceId && result.workspaceId !== scope))
    throw new DOMException("Workspace changed", "AbortError");
  return indexRows(result);
}

export const readHomeSnapshot = readHome;

/** Needs you alone (YN-221 S1), for the open Asks' count away from Home. */
export const readNeedsSnapshot = (signal: AbortSignal) =>
  readSnapshot<{ generatedAt: string; needsYou: NeedsYouItem[] }>("/home/needs", signal);

/**
 * The section under `key` as Core has it now (YN-38): the live one, else the
 * newest entry History keeps under it, else null. Read only after Core
 * refused a reply because the version on screen is no longer the latest, so
 * the reply can go to the latest. Include the newest history row under that key.
 */
export async function latestSection(projectId: string, key: string): Promise<Section | null> {
  const home = await readHome(undefined, [[projectId, key]]);
  const panel = home.projects.find((entry) => entry.project.id === projectId);
  if (!panel) return null;
  const live = [...panel.brief.sections, ...(panel.brief.teamSections ?? [])].find((section) => section.key === key);
  return live ?? panel.brief.history.find((section) => section.key === key) ?? null;
}

/** Project Priority: only the display order changes. */
export const saveHomeOrder = (projectIds: string[]) =>
  post<unknown>("/home/order", { projectIds });

export const markSeen = (projectId: string, sections: SeenMark[]) =>
  post<unknown>(`${project(projectId)}/seen`, { sections });

/**
 * A live report shown whole on its page (YN-86): the Workspace whose Home
 * showed it, the section's id and key there, and the version shown. Core
 * records exactly that or nothing; it is never a Seen mark.
 */
export type OpenedReceipt = { workspaceId: string; sectionId: number; key: string; version: number };
export type OpenedRecord = { projectId: string; sectionId: number; key: string; version: number; at: string; recorded: boolean };

export const markOpened = (projectId: string, receipt: OpenedReceipt) =>
  post<OpenedRecord>(`${project(projectId)}/opened`, receipt);

export const deferSection = (projectId: string, key: string, until: string) =>
  post<unknown>(`${project(projectId)}/defer`, { key, until });

export const postReply = (projectId: string, input: HomeReplyInput) =>
  post<MessageReceipt>(`${project(projectId)}/reply`, input);

export const readMachineLoad = (signal?: AbortSignal) =>
  api<MachineLoad>("/machine-load", { signal });

/**
 * The other machines' live sessions (YN-83 S1). The GET itself records this
 * page's interest and may start SSH sessions: read it only while the machine
 * card is expanded and the page is visible, and abort when either stops.
 * `api()` carries the one `X-Yuzuno-Client: desktop` header it needs.
 */
export const readMachineLive = (signal?: AbortSignal) =>
  api<MachineLive>("/machine-live", { signal });

/** Each machine's last stored check, as the Machines page lists it: for the
 * first-run line under each machine (YN-280). A read only; it runs no check. */
export const readMachineChecks = (signal?: AbortSignal) =>
  api<{ machines: { id: string; lastCheck?: { firstRun?: FirstRunItem[] } | null }[] }>("/machines", { signal });

/** The repositories linked to a Project (a list read; it starts no GitHub sync). */
export const readLinkedRepositories = (projectId: string, signal?: AbortSignal) =>
  api<LinkedRepositories>("/collaboration/github_repositories", {
    method: "POST",
    body: JSON.stringify({ projectId }),
    signal,
  });

/** A user's change of a card's refresh schedule (YN-113 §6.3): only what they changed, against the version the
 * page read; Core answers with the schedule as it is now, or refuses with a version conflict. */
export type RefreshChangeInput = {
  version: number;
  cadence?: RefreshCadence;
  zone?: string;
  instruction?: string;
  enabled?: boolean;
};

export const changeRefresh = (projectId: string, identity: number, input: RefreshChangeInput) =>
  api<SectionRefresh>(`${project(projectId)}/refreshes/${identity}`, { method: "PUT", body: JSON.stringify(input) });

/** Removes a card's schedule; the card stays as a report that does not refresh itself. */
export const removeRefresh = (projectId: string, identity: number) =>
  remove<{ projectId: string; identity: number; removed: boolean }>(`${project(projectId)}/refreshes/${identity}`);

/** Refreshes once now, outside the cadence; the same requestId again changes nothing. */
export const refreshNow = (projectId: string, identity: number, requestId: string) =>
  post<SectionRefresh>(`${project(projectId)}/refreshes/${identity}/now`, { requestId });

/** One issue Core keeps of a refreshed card, without its body. */
export type RefreshIssue = {
  version: number;
  at: string;
  title: string;
  /** The issue's conclusion in one line, at most 200 characters. */
  lead: string | null;
  live: boolean;
  historyReason?: string;
};

export const readRefreshIssues = (projectId: string, identity: number, signal?: AbortSignal) =>
  api<{ projectId: string; identity: number; key: string; versions: RefreshIssue[] }>(
    `${project(projectId)}/refreshes/${identity}/versions`,
    { signal },
  );

/** One past issue whole, as Home shows a section; its attachments are read by version. */
export const readRefreshIssue = (projectId: string, identity: number, version: number, signal?: AbortSignal) =>
  api<Section>(`${project(projectId)}/refreshes/${identity}/versions/${version}`, { signal });

// Replies keep their client id until Core gives a final answer, including
// across a reload, as the composer's outbox does (useConversationSend.ts).
// Core never delivers one client id twice.
const OUTBOX = "yuzuno.home-outbox.v1";
type Outbound = Omit<HomeReplyInput, "key"> & {
  /** Kept here only, never sent (T-9): what this window showed as sent, and
   * when it was sent, so an unconfirmed reply is shown as it went. */
  shown?: string;
  sentAt?: string;
};
// What this window last wrote while this browser would not keep it (private
// browsing, a full store): read from here until a save succeeds, so a retry
// in this window keeps its client id. A reload cannot.
let unsaved: Record<string, Outbound> | null = null;
function loadOutbox(): Record<string, Outbound> {
  if (unsaved) return { ...unsaved };
  try {
    const value = JSON.parse(localStorage.getItem(OUTBOX) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
function saveOutbox(value: Record<string, Outbound>) {
  try {
    if (Object.keys(value).length) localStorage.setItem(OUTBOX, JSON.stringify(value));
    else localStorage.removeItem(OUTBOX);
    unsaved = null;
  } catch {
    unsaved = { ...value };
  }
}
/** A card reply has its own slot: the same key may also hold an ask's reply. */
export const outboxKey = (workspaceId: string, projectId: string, key?: string, card = false) =>
  JSON.stringify(card ? [workspaceId, projectId, key ?? "", "card"] : [workspaceId, projectId, key ?? ""]);

/** A reply whose delivery is not confirmed yet, kept for its retry. */
export function pendingReply(slot: string): Outbound | undefined {
  return loadOutbox()[slot];
}

/** Forgets an unconfirmed reply: one Core refused before reading it (never
 * submitted), or one the user discarded here (it may have been delivered). */
export function dropPendingReply(slot: string) {
  const outbox = loadOutbox();
  delete outbox[slot];
  saveOutbox(outbox);
}

/** Why a send failed: Core's reason, or that this Core is too old, worded
 * when shown so it follows the interface language (T-189). */
export const OLDER_CORE = Symbol("older Core");

/** A Core from before card replies refuses the reply's version: nothing was sent. */
export const olderCore = (error: unknown) =>
  error instanceof HttpError && /unknown field `(version|title)`/.test(errorText(error));

/** A Core from before Home's images (YN-134) refuses a reply or a request that has any: nothing was sent. */
export const olderCoreImages = (error: unknown) =>
  error instanceof HttpError && /unknown field `images`/.test(errorText(error));

/** A Core from before Home's files (YN-145) refuses a reply or a request that has any: nothing was sent. */
export const olderCoreFiles = (error: unknown) =>
  error instanceof HttpError && /unknown field `files`/.test(errorText(error));

/**
 * A Core from before report versions on follow-ups (YN-269, R-82) refuses a follow-up's `about` as it reads the body,
 * before anything is kept or sent: only this explicit refusal (4xx, "unknown field `about`") lets the page send the
 * same follow-up again without it. A timeout, a lost answer, a 5xx or any other refusal is not this.
 */
export const olderCoreAbout = (error: unknown) =>
  error instanceof HttpError && error.status >= 400 && error.status < 500 && /unknown field `about`/.test(errorText(error));

/** A Core from before notes on an ask and a form's own words (YN-213) refuses a reply that has
 * either, or a form's answers with images or files: nothing was sent, and it is never sent as
 * something else, such as an answer. */
export const olderCoreNotes = (error: unknown) =>
  error instanceof HttpError && (/unknown field `(intent|note)`/.test(errorText(error)) || /^form_(images|files):/.test(errorText(error)));

/** Core's reason without its code, or that an older Core refused the reply. */
export function explain(error: unknown) {
  if (olderCore(error)) return OLDER_CORE;
  return errorText(error).replace(/^(section_changed|section_removed):\s*/, "");
}

export const sentStatus = (receipt: MessageReceipt) =>
  receipt.status === "accepted" || receipt.status === "queued";

/**
 * Sends one reply. Retrying the same text to the same Agent (and, for a card
 * or an ask, the same version) reuses the client id; anything else is a new
 * message. Throws when it was not delivered.
 */
export async function sendReply(
  slot: string,
  projectId: string,
  reply: {
    key?: string; agentId: string; text: string; choice?: string; version?: number; title?: string;
    askVersion?: number; workspaceId?: string; form?: HomeReplyInput["form"]; shown?: string;
    shownVersion?: number; aboutVersion?: number;
    /** Images the user attached (YN-134), by their IDs in the Project's images. */
    images?: string[];
    /** Files the user attached (YN-145), as the Project's files saved them. */
    files?: HomeFile[];
    intent?: HomeReplyInput["intent"];
    note?: string;
  },
): Promise<MessageReceipt> {
  const outbox = loadOutbox();
  const kept = outbox[slot];
  const same =
    kept &&
    kept.agentId === reply.agentId &&
    kept.text === reply.text &&
    (kept.choice ?? null) === (reply.choice ?? null) &&
    (kept.version ?? null) === (reply.version ?? null) &&
    (kept.title ?? null) === (reply.title ?? null) &&
    (kept.askVersion ?? null) === (reply.askVersion ?? null) &&
    (kept.workspaceId ?? null) === (reply.workspaceId ?? null) &&
    (kept.shownVersion ?? null) === (reply.shownVersion ?? null) &&
    (kept.aboutVersion ?? null) === (reply.aboutVersion ?? null) &&
    JSON.stringify(kept.form ?? null) === JSON.stringify(reply.form ?? null) &&
    JSON.stringify(kept.images ?? []) === JSON.stringify(reply.images ?? []) &&
    JSON.stringify(kept.files ?? []) === JSON.stringify(reply.files ?? []) &&
    (kept.intent ?? null) === (reply.intent ?? null) &&
    (kept.note ?? null) === (reply.note ?? null);
  const input: Outbound = same
    ? kept
    : {
        agentId: reply.agentId,
        text: reply.text,
        clientMessageId: randomId(),
        ...(reply.choice ? { choice: reply.choice } : {}),
        ...(reply.version !== undefined ? { version: reply.version, title: reply.title ?? "" } : {}),
        ...(reply.askVersion !== undefined ? { askVersion: reply.askVersion, workspaceId: reply.workspaceId ?? "" } : {}),
        // The versions the user confirmed it on (R-107): only to an ask, so a card's reply goes as before.
        ...(reply.shownVersion !== undefined ? { shownVersion: reply.shownVersion } : {}),
        ...(reply.aboutVersion !== undefined ? { aboutVersion: reply.aboutVersion } : {}),
        ...(reply.form ? { form: reply.form } : {}),
        // Only with images or files: a reply without goes to an older Core as before.
        ...(reply.images?.length ? { images: reply.images } : {}),
        ...(reply.files?.length ? { files: reply.files } : {}),
        // Only for a note, and a form's words: anything else goes to an older Core as before (YN-213).
        ...(reply.intent ? { intent: reply.intent } : {}),
        ...(reply.note ? { note: reply.note } : {}),
        shown: reply.shown ?? reply.text,
        sentAt: new Date().toISOString(),
      };
  return postOutbound(slot, projectId, reply.key, input);
}

/**
 * Sends again exactly what an unconfirmed reply sent (T-9): the same body,
 * version and client id, whatever the screen shows now. Core then returns
 * its receipt if it was delivered, or refuses it and sends nothing.
 */
export async function resendReply(slot: string, projectId: string, key?: string): Promise<MessageReceipt> {
  const kept = loadOutbox()[slot];
  if (!kept) throw new Error("No unconfirmed reply here to send again.");
  return postOutbound(slot, projectId, key, kept);
}

/** Sends one outbox record and settles it as Core answers. */
async function postOutbound(slot: string, projectId: string, key: string | undefined, input: Outbound): Promise<MessageReceipt> {
  saveOutbox({ ...loadOutbox(), [slot]: input });
  const settle = () => {
    const current = loadOutbox();
    if (current[slot]?.clientMessageId === input.clientMessageId) {
      delete current[slot];
      saveOutbox(current);
    }
  };
  // What Core gets: the record without what is kept here only.
  const body: Outbound = { ...input };
  delete body.shown;
  delete body.sentAt;
  let receipt: MessageReceipt;
  try {
    receipt = await postReply(projectId, {
      ...(key ? { key } : {}),
      ...body,
    });
  } catch (error) {
    // Core says nothing was submitted: sending again is a new message.
    if (error instanceof HttpError && error.code === "message_not_submitted") settle();
    throw error;
  }
  const sent = sentStatus(receipt);
  // Rejected and unknown are final, as in the composer.
  if (sent || receipt.status === "rejected" || receipt.status === "unknown") settle();
  if (!sent)
    throw new Error(
      receipt.error ||
        "Delivery is not confirmed. Check the conversation; this reply will not be sent twice.",
    );
  return receipt;
}
