import { useSyncExternalStore } from "react";
import {
  clearDeviceValue,
  deviceValueState,
  onDeviceValueChange,
  readDeviceValue,
  saveDeviceValue,
  type DeviceValueState,
  type SaveOutcome,
} from "./device-storage.ts";

export type ThemePreference = "light" | "dark" | "system";
/** Text size in px, any whole number from MIN_FONT_SIZE to MAX_FONT_SIZE. */
export type FontSize = number;
export const MIN_FONT_SIZE = 10;
export const MAX_FONT_SIZE = 24;
/** Labels and controls stop shrinking at this size so they stay legible;
 * the conversation and request cards use the reading size directly. */
const SMALLEST_CONTROLS = 14;
export const palettes = [
  "garden",
  "yuzu",
  "graphite",
  "pine",
  "sunroom",
] as const;
export type Palette = (typeof palettes)[number];
/** The Agent list in the left rail: each Agent's latest report or update
 * under its name, or the name and status only. */
export type AgentListDensity = "detailed" | "compact";
/** The order of the Agent list (T-42): as the Agents were added, or who
 * needs the user first (attention.ts: waiting on the user, a Turn end not
 * seen here, working, at rest, offline). A word, so a shared preset carries
 * it as it does the others. */
export const agentOrders = ["list", "attention"] as const;
export type AgentOrder = (typeof agentOrders)[number];
/** How the Agent list sets projects apart when it shows All projects. */
export const projectGroupStyles = ["headers", "cards", "bands", "none"] as const;
export type ProjectGroupStyle = (typeof projectGroupStyles)[number];
/** The most of each kind the conversation's left dock shows; 0 hides that
 * group there (the Jobs panel and the conversation still list them all). */
export type DockLimits = { jobs: number; actions: number; reviews: number; subAgents: number };
export const MAX_DOCK_LIMIT = 10;
/** The conversation's right dock: how many Turns show their number (0 hides
 * the dock) and how many shorter bars lead on to further Turns each side. */
export type TurnDock = { numbers: number; bars: number };
export const MAX_TURN_NUMBERS = 12;
export const MAX_TURN_BARS = 10;
export type Appearance = {
  theme: ThemePreference;
  fontSize: FontSize;
  palette: Palette;
  agentList: AgentListDensity;
  agentOrder: AgentOrder;
  projectGroups: ProjectGroupStyle;
  dock: DockLimits;
  turnDock: TurnDock;
};

const STORAGE_KEY = "yuzuno.appearance";
export const defaultAppearance: Appearance = {
  theme: "light",
  fontSize: 16,
  palette: "garden",
  agentList: "detailed",
  agentOrder: "list",
  projectGroups: "headers",
  dock: { jobs: 5, actions: 2, reviews: 2, subAgents: 5 },
  turnDock: { numbers: 5, bars: 5 },
};
/** A saved count from 0 to `max`, or the default when it is anything else. */
const count = (value: unknown, max: number, fallback: number) =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max
    ? (value as number)
    : fallback;
const dockLimit = (value: unknown, fallback: number) =>
  count(value, MAX_DOCK_LIMIT, fallback);

export function readAppearance(): Appearance {
  try {
    return appearanceFrom(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"));
  } catch {
    return defaultAppearance;
  }
}

/** Appearance as this device reads a saved value: each field it accepts,
 * the default for any other. An imported file is checked the same way. */
export function appearanceFrom(saved: any): Appearance {
  return {
    palette: palettes.includes(saved?.palette)
      ? saved.palette
      : defaultAppearance.palette,
    theme: ["light", "dark", "system"].includes(saved?.theme)
      ? saved.theme
      : defaultAppearance.theme,
    fontSize:
      Number.isInteger(saved?.fontSize) &&
      saved.fontSize >= MIN_FONT_SIZE &&
      saved.fontSize <= MAX_FONT_SIZE
        ? saved.fontSize
        : defaultAppearance.fontSize,
    agentList: ["detailed", "compact"].includes(saved?.agentList)
      ? saved.agentList
      : defaultAppearance.agentList,
    // Added in T-42: an Appearance saved before it keeps the list's order.
    agentOrder: agentOrders.includes(saved?.agentOrder) ? saved.agentOrder : defaultAppearance.agentOrder,
    projectGroups: projectGroupStyles.includes(saved?.projectGroups)
      ? saved.projectGroups
      : defaultAppearance.projectGroups,
    dock: {
      jobs: dockLimit(saved?.dock?.jobs, defaultAppearance.dock.jobs),
      actions: dockLimit(saved?.dock?.actions, defaultAppearance.dock.actions),
      // PR reviews (T-25); an Appearance saved before them shows two.
      reviews: dockLimit(saved?.dock?.reviews, defaultAppearance.dock.reviews),
      subAgents: dockLimit(
        saved?.dock?.subAgents,
        defaultAppearance.dock.subAgents,
      ),
    },
    turnDock: {
      numbers: count(
        saved?.turnDock?.numbers,
        MAX_TURN_NUMBERS,
        defaultAppearance.turnDock.numbers,
      ),
      bars: count(
        saved?.turnDock?.bars,
        MAX_TURN_BARS,
        defaultAppearance.turnDock.bars,
      ),
    },
  };
}

// The applies in flight: only the latest one turns transitions back on.
let applying = 0;

export function applyAppearance(appearance: Appearance) {
  // Every colour takes the new theme in the same frame (T-19): transitions are
  // off for two frames, so no control fades in from the old colours on its own.
  const root = document.documentElement;
  const frame = window.requestAnimationFrame?.bind(window);
  if (frame) {
    const mine = ++applying;
    root.dataset.themeApplying = "";
    frame(() =>
      frame(() => {
        if (mine === applying) delete root.dataset.themeApplying;
      }),
    );
  }
  const theme =
    appearance.theme === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : appearance.theme;
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.palette = appearance.palette;
  document.documentElement.dataset.themePreference = appearance.theme;
  document.documentElement.dataset.fontSize = String(appearance.fontSize);
  document.documentElement.dataset.agentList = appearance.agentList;
  document.documentElement.dataset.projectGroups = appearance.projectGroups;
  // Controls grow with the text, by the same number of pixels. They are
  // sized as an offset from it, so below 14 px they would become unreadable
  // long before the conversation does: there they keep their 14 px size.
  document.documentElement.style.setProperty(
    "--font-adjust",
    `${Math.max(appearance.fontSize, SMALLEST_CONTROLS) - 13}px`,
  );
  document.documentElement.style.setProperty(
    "--reading-size",
    `${appearance.fontSize}px`,
  );
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute(
      "content",
      getComputedStyle(document.documentElement)
        .getPropertyValue("--cream")
        .trim() || (theme === "dark" ? "#252c26" : "#f5f4ed"),
    );
  const native = (
    window as Window & {
      __TAURI__?: {
        core?: {
          invoke?: (
            command: string,
            args: { theme: string },
          ) => Promise<unknown>;
        };
      };
    }
  ).__TAURI__?.core?.invoke;
  if (native)
    void native("set_appearance", { theme }).catch(() => {
      // The web UI also works with older desktop shells that lack this command.
    });
}

// The choice in effect for React views that change what they render with
// it, not only how it looks: read once, then again whenever it is chosen
// here or saved in another window. A choice this device refused to save is
// still the one in effect here, until this window closes (T-187).
const listeners = new Set<() => void>();
let current: Appearance | null = null;
/** What this visit's last write of Appearance did: a save or a reset. */
/** Which write it was is a new number each time, also when the outcome is
 * the same as the last one's. */
export type AppearanceWrite = { outcome: SaveOutcome; action: "save" | "reset"; attempt: number };
// Null before one.
let lastSave: AppearanceWrite | null = null;
let attempts = 0;
function changed() {
  current = null;
  // Another window saved: what is in effect here is what is saved now.
  lastSave = null;
  listeners.forEach((listener) => listener());
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
// A change the user made in this window: a choice, a reset or an import
// (T-194). A device that follows the Workspace's shared preset stops on
// one; that following's own apply is not one, nor is another window's save.
const edits = new Set<() => void>();
const edited = () => edits.forEach((listener) => listener());
export function onAppearanceEdit(listener: () => void): () => void {
  edits.add(listener);
  return () => {
    edits.delete(listener);
  };
}
export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribe, () => (current ??= readAppearance()));
}
/** The Appearance in effect in this window now, as `useAppearance` gives it. */
export function appearanceInEffect(): Appearance {
  return (current ??= readAppearance());
}

/** What this visit's last save or reset of Appearance did, or null. */
export function useAppearanceSave(): AppearanceWrite | null {
  return useSyncExternalStore(subscribe, () => lastSave);
}

/** What this device holds for Appearance, read now: a saved choice, none
 * (the defaults), one it can't read (not an object; the defaults apply), or
 * storage it can't read at all. */
export function appearanceStored(): DeviceValueState {
  const state = deviceValueState(STORAGE_KEY);
  if (state !== "saved") return state;
  const value = readDeviceValue(STORAGE_KEY);
  return value && typeof value === "object" && !Array.isArray(value) ? "saved" : "invalid";
}

/** Applies `appearance` and saves it on this device. A refused write is
 * reported, not hidden: the choice still applies in this window. */
export function saveAppearance(appearance: Appearance): SaveOutcome {
  applyAppearance(appearance);
  const outcome = saveDeviceValue(STORAGE_KEY, appearance);
  current = appearance;
  lastSave = { outcome, action: "save", attempt: ++attempts };
  listeners.forEach((listener) => listener());
  edited();
  return outcome;
}

/** Tries this visit's last write of Appearance again, as it was: a save of
 * the choice in effect, or a reset that removes this device's choice (not a
 * save of the defaults). */
export function retryAppearanceWrite(): SaveOutcome {
  return lastSave?.action === "reset"
    ? restoreDefaultAppearance()
    : saveAppearance(current ?? readAppearance());
}

/** Saves an imported `appearance` on this device and only then applies it
 * (T-194): unlike a choice made here, a refused write changes nothing, in
 * storage or in what is in effect. `followed` is the shared preset this
 * device follows, applied by that following rather than by the user. */
export function importAppearance(appearance: Appearance, { followed = false } = {}): SaveOutcome {
  const outcome = saveDeviceValue(STORAGE_KEY, appearance);
  if (!outcome.saved) return outcome;
  applyAppearance(appearance);
  current = appearance;
  lastSave = { outcome, action: "save", attempt: ++attempts };
  listeners.forEach((listener) => listener());
  if (!followed) edited();
  return outcome;
}

/** Back to the defaults on this device: its saved choice is removed. */
export function restoreDefaultAppearance(): SaveOutcome {
  applyAppearance(defaultAppearance);
  const outcome = clearDeviceValue(STORAGE_KEY);
  current = defaultAppearance;
  lastSave = { outcome, action: "reset", attempt: ++attempts };
  listeners.forEach((listener) => listener());
  edited();
  return outcome;
}

/** Runs before React mounts, so the workspace appears with its saved settings. */
export function initializeAppearance() {
  applyAppearance(readAppearance());
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  system.addEventListener("change", () => {
    // The choice in effect in this window, which may be one this device
    // refused to save; not what is stored (T-187).
    const appearance = current ?? readAppearance();
    if (appearance.theme === "system") applyAppearance(appearance);
  });
  onDeviceValueChange(STORAGE_KEY, () => {
    applyAppearance(readAppearance());
    changed();
  });
}
