import { createContext, useContext } from "react";
import type { Section } from "../types";

/** Opens a section's report over Home (T-18), from the control that asked:
 * Back returns focus there. Null where Home offers no report. A target may be
 * only a key and a version, as a decision names the report it rests on (R-107). */
export type ReportOpener = (projectId: string, section: ReportTarget, from: HTMLElement) => void;
export type ReportTarget = Pick<Section, "key" | "version"> & { id?: Section["id"] };
export const ReportOpen = createContext<ReportOpener | null>(null);
export const useReportOpen = () => useContext(ReportOpen);
