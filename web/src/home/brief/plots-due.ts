import { createContext } from "react";

/**
 * Whether a body's charts may draw their plots now (R-126 M-04): false only while the report page they are on enters
 * (report-entrance.tsx), which lets them draw as it ends. Everywhere else, Home's cards and a conversation included,
 * they draw at once.
 */
export const PlotsDue = createContext(true);
