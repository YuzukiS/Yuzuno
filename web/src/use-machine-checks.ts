/** New agent's checks of its machines (YN-293 §3). Opening the form and
 * choosing a machine check it by itself (Core's /auto-check), at most once a
 * machine per opening and never beside one already running; Check again is
 * the user's own check (/check), as on the Machines page. Each check is of a
 * machine as listed (`checkKey`): its answer goes back to that machine only,
 * and is dropped once the machine is removed or changed, or when Core says
 * it was meanwhile. A failure is said, never retried by itself, and an older
 * Core's missing route is never answered with a check of the user's own.
 *
 * A check outlives the form: closing it cancels nothing, and opening it again
 * while one runs waits for that one instead of making another. Nothing here
 * reacts to the Workspace's change events, so a check's own change notice
 * never starts another. */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { errorText, HttpError } from "./api";
import { asMachineCheck, runAutoCheck, runMachineCheck, type MachineCheck } from "./machine-checks";
import { checkKey, mergeCheck, type Outcome, type Trigger } from "./machine-status";
import type { WorkspaceMachine } from "./RemoteCreateAgent";

/** A check made here, by its machine and start: the page's or the user's. */
const madeKey = (check: MachineCheck) => `${check.machineId}\n${check.startedAt}`;

export function useMachineChecks({
  open,
  active,
  selected,
  setMachines,
  onRefused,
}: {
  open: boolean;
  /** Whether the chosen machine is checked by itself now: the form shown and
   * enabled, its machines read in this opening, none being added. */
  active: boolean;
  selected: WorkspaceMachine;
  setMachines: (update: (list: WorkspaceMachine[]) => WorkspaceMachine[]) => void;
  /** Core refused an answer for a machine changed or removed meanwhile: the
   * list is out of date, to be read again. */
  onRefused: () => void;
}) {
  // Across openings: the checks running, by machine as listed.
  const runs = useRef(new Map<string, { trigger: Trigger }>());
  const made = useRef(new Map<string, Trigger>());
  // This opening's: what it checked by itself, and how its requests ended.
  const autoDone = useRef(new Set<string>());
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const isOpen = useRef(open);
  isOpen.current = open;
  const refused = useRef(onRefused);
  refused.current = onRefused;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // A check still running from an earlier opening is this one's too: waited for, not made again.
  useEffect(() => {
    if (!open) return;
    autoDone.current = new Set(runs.current.keys());
    setOutcomes({});
  }, [open]);

  const start = useCallback(
    (machine: WorkspaceMachine, trigger: Trigger) => {
      const key = checkKey(machine);
      const run = { trigger };
      runs.current.set(key, run);
      autoDone.current.add(key);
      rerender();
      void (async () => {
        let outcome: Outcome | null;
        try {
          const answer = trigger === "auto" ? await runAutoCheck(machine.id) : await runMachineCheck(machine.id);
          if ("unsupported" in answer) outcome = { kind: "unsupported" };
          else {
            const check = asMachineCheck(answer);
            made.current.set(madeKey(check), trigger);
            setMachines((list) =>
              list.map((m) => (checkKey(m) === key ? { ...m, lastCheck: mergeCheck(m.lastCheck, check) } : m)),
            );
            outcome = { kind: "ok" };
          }
        } catch (error) {
          if (error instanceof HttpError && (error.code === "machine_changed" || error.code === "machine_removed")) {
            // Not this machine as listed any more: nothing to show, the list to read again.
            outcome = null;
            if (live.current) refused.current();
          } else outcome = { kind: "failed", error: errorText(error) };
        }
        if (runs.current.get(key) === run) runs.current.delete(key);
        if (!live.current) return;
        if (outcome && isOpen.current) {
          const ended = outcome;
          setOutcomes((current) => ({ ...current, [key]: ended }));
        }
        rerender();
      })();
    },
    [setMachines],
  );

  const key = checkKey(selected);
  useEffect(() => {
    if (!active || autoDone.current.has(key)) return;
    if (runs.current.has(key)) {
      autoDone.current.add(key);
      return;
    }
    start(selected, "auto");
    // The key names all a check is of; another render of the same machine is no new choice.
  }, [active, key]);

  /** The user's own check of a machine, unless one of it runs. */
  const recheck = useCallback(
    (machine: WorkspaceMachine) => {
      if (!runs.current.has(checkKey(machine))) start(machine, "manual");
    },
    [start],
  );

  return {
    running: (machine: WorkspaceMachine) => runs.current.has(checkKey(machine)),
    outcome: (machine: WorkspaceMachine): Outcome | undefined => outcomes[checkKey(machine)],
    /** How a check shown was made, when this page made it. */
    trigger: (check?: MachineCheck | null): Trigger | undefined => (check ? made.current.get(madeKey(check)) : undefined),
    recheck,
  };
}
