import type { Section } from "../types";
import { readVersion } from "../brief-layout";
import { isBriefSpec, type BriefElement } from "./brief-catalog";

/** How a block differs from the version the user last read (marked seen, or a report opened whole: YN-86); or
 * (R-107) that it changed since the user began answering a check or a decision on it (`since`), or that a decision
 * rests on it (`evidence`). */
export type BlockChange = "new" | "updated" | "since" | "evidence";
export type BlockChanges = ReadonlyMap<string, BlockChange>;

/** What this device saw of a section: each block's fingerprint at the seen version. */
type Baseline = { version: number; blocks: Record<string, string> };

// Layout only: their own change is where their blocks sit, which each block
// shows for itself.
const LAYOUT = new Set(["BriefBody", "Columns", "Tabs"]);

export const blockMemoryKey = (workspaceId: string, projectId: string, section: Section) =>
  `yuzuno.home-seen-blocks.v1:${JSON.stringify([workspaceId, projectId, section.key, section.id ?? null])}`;

/** JSON with object keys sorted, so the same block always prints the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** FNV-1a, 32 bits: enough to tell one version of a block from the next. */
function hash(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

function strings(value: unknown, into: Set<string>) {
  if (typeof value === "string") into.add(value);
  else if (Array.isArray(value)) value.forEach((item) => strings(item, into));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => strings(item, into));
}

/**
 * A block's type and props, without its children, which are blocks of their
 * own. An attachment it names counts as part of it, by what Core sends of
 * the file (its time of copy changes with every write, so it is left out).
 */
function fingerprint(element: BriefElement, section: Section, content = false) {
  const named = new Set<string>();
  strings(element.props, named);
  const files = (section.attachments ?? [])
    .filter((file) => named.has(file.name))
    .map(({ name, kind, mime, size, caption, url, path, contentId }) => ({
      name, kind, mime, size, caption, url, path,
      // What a kept file holds (R-107), for a reply's comparison only: a seen mark keeps its fingerprints as before.
      ...(content ? { contentId: contentId ?? null } : {}),
    }));
  return hash(canonical({ type: element.type, props: element.props, files }));
}

/** The blocks the section shows: those reached from its root. One a body
 * holds but does not show was never seen, and counts as new once shown. */
function fingerprints(section: Section, content = false): Record<string, string> | null {
  if (!isBriefSpec(section.body)) return null;
  const elements = section.body.elements;
  const shown: Record<string, string> = {};
  const walk = (id: string) => {
    const element = elements[id];
    if (!element || id in shown) return;
    shown[id] = fingerprint(element, section, content);
    (element.children ?? []).forEach(walk);
  };
  walk(section.body.root);
  return shown;
}

/** What a version of a section shows, for a reply begun on it (R-107): its blocks, each with what the files it names
 * hold. */
export type BlocksSeen = { version: number; blocks: Record<string, string> };

export function blocksSeen(section: Section): BlocksSeen {
  return { version: section.version, blocks: fingerprints(section, true) ?? {} };
}

/** The files a block names that Core kept no copy of (R-107): whether they changed can't be told. */
function referencesIn(element: BriefElement, section: Section) {
  const named = new Set<string>();
  strings(element.props, named);
  return (section.attachments ?? []).some((file) => named.has(file.name) && (!file.snapshot || !file.contentId));
}

/**
 * The blocks that changed since a reply to the section was begun on `seen` (R-107), marked `since`; a block naming a
 * file Core kept no copy of counts as changed, as whether it did can't be told. Null when the version is the same.
 * `unconfirmed` says whether any block was marked only for such a file.
 */
export function changedSince(seen: BlocksSeen, section: Section): { changes: Map<string, BlockChange>; unconfirmed: boolean } | null {
  if (seen.version === section.version || !isBriefSpec(section.body)) return null;
  const now = fingerprints(section, true) ?? {};
  const elements = section.body.elements;
  const changes = new Map<string, BlockChange>();
  let unconfirmed = false;
  const visited = new Set<string>();
  const walk = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const element = elements[id];
    if (!element) return;
    if (!LAYOUT.has(element.type)) {
      if (seen.blocks[id] !== now[id]) {
        changes.set(id, "since");
        return;
      }
      if (referencesIn(element, section)) {
        changes.set(id, "since");
        unconfirmed = true;
        return;
      }
    }
    (element.children ?? []).forEach(walk);
  };
  walk(section.body.root);
  return { changes, unconfirmed };
}

/** Marks merged (R-107): a change since the reply was begun first, then what was read, then what a decision rests on. */
export function mergedChanges(...all: (BlockChanges | null | undefined)[]): BlockChanges | null {
  const rank: Record<BlockChange, number> = { since: 0, new: 1, updated: 2, evidence: 3 };
  const merged = new Map<string, BlockChange>();
  for (const changes of all)
    for (const [id, change] of changes ?? [])
      if (!merged.has(id) || rank[change] < rank[merged.get(id)!]) merged.set(id, change);
  return merged.size || all.some((changes) => changes) ? merged : null;
}

function readBaseline(key: string): Baseline | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    return value && typeof value.version === "number" && value.blocks && typeof value.blocks === "object"
      ? value
      : null;
  } catch {
    return null;
  }
}

/**
 * Keeps what the section shows now as the user's read version: when they
 * mark it seen here or Core recorded the report opened whole (seenVersion),
 * and whenever the version shown is the one they last read (readVersion).
 * Only that very version is kept, never a newer one. Core keeps only a
 * section's live version, so the comparison is made from what this device
 * showed.
 */
export function rememberSeenBlocks(
  workspaceId: string,
  projectId: string,
  section: Section,
  seenVersion = readVersion(section),
) {
  if (!workspaceId || seenVersion !== section.version) return;
  const key = blockMemoryKey(workspaceId, projectId, section);
  if (readBaseline(key)?.version === section.version) return;
  const blocks = fingerprints(section);
  if (!blocks) return;
  try {
    localStorage.setItem(key, JSON.stringify({ version: section.version, blocks } satisfies Baseline));
  } catch {
    /* Private storage can be unavailable: only the card's own mark shows. */
  }
}

/**
 * The blocks a newer version added or changed, compared with what this
 * device showed of the version the user last read (readVersion). Null when
 * that is not known here (never read, or read elsewhere at a version not
 * shown here): then only the card says it changed. A block under a new one
 * is not marked again.
 */
export function changedBlocks(workspaceId: string, projectId: string, section: Section): BlockChanges | null {
  const seen = readVersion(section);
  if (!workspaceId || seen === undefined || seen >= section.version || !isBriefSpec(section.body)) return null;
  const baseline = readBaseline(blockMemoryKey(workspaceId, projectId, section));
  if (!baseline || baseline.version !== seen) return null;
  const now = fingerprints(section) ?? {};
  const elements = section.body.elements;
  const changes = new Map<string, BlockChange>();
  const visited = new Set<string>();
  const walk = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const element = elements[id];
    if (!element) return;
    const before = baseline.blocks[id];
    if (!LAYOUT.has(element.type)) {
      if (before === undefined) {
        changes.set(id, "new");
        return;
      }
      if (before !== now[id]) changes.set(id, "updated");
    }
    (element.children ?? []).forEach(walk);
  };
  walk(section.body.root);
  return changes;
}
