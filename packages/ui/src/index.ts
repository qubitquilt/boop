// Pre-redesign primitives — public APIs preserved, visuals aligned to
// the dark + lavender system (BOOP-35 / BOOP-36 D7 / BOOP-42 D2).
export * from "./kpi-card";
export * from "./hydration-signal";
export * from "./run-status-badge";
export * from "./pr-status-badge";
export * from "./cost-table";
export * from "./config-form";
export * from "./secret-input";
export * from "./time-range-picker";
export * from "./role-gate";
export * from "./feedback-form";
export * from "./data-table";
export * from "./tag";
export * from "./csv";
export * from "./charts";

// New primitives — added in BOOP-35 revision 3, the October 2026
// redesign. All three surfaces are ported onto these.
export * from "./button";
export * from "./icon-button";
export * from "./toggle";
export * from "./surface";
export * from "./status-dot";
export * from "./avatar";
export * from "./lang-dot";
export * from "./tabs";
export * from "./filter-pills";
export * from "./empty-state";
export * from "./toast";
export * from "./finding-row";
export * from "./review-row";
export * from "./member-row";
export * from "./repo-card";
export * from "./health-row";
export * from "./spending-bar";
export * from "./bar-chart";
export * from "./donut-large";
export * from "./topbar";
export * from "./input";
export * from "./app-shell";
// BOOP-374 / BOOP-375: the stage timeline. Both consoles render a
// run's stages with it, so the two surfaces match by construction.
export * from "./stage-timeline";

// BOOP-419: the theme layer and the class utility.
//
// `ThemeProvider` is the next-themes wrapper every root layout mounts.
// `ThemeToggle` is the control that flips it. `cn` is the shadcn
// class utility — clsx plus tailwind-merge, so a `className` prop
// beats the component's own classes instead of competing with them.
export * from "./theme";
export * from "./theme-toggle";
export * from "./lib/utils";
export { swatches, type Swatch } from "./brand/palette";

/**
 * Chart surface guide — two pairs ship, one per job:
 *
 *   - `TimeSeriesChart` / `BarSeriesChart` / `DonutChart` (./charts)
 *     are the DATA-DRIVEN reports pair. They take already-bucketed
 *     series and lay them out on a fixed viewBox; the reports page
 *     and the admin metrics deep-dives consume them.
 *
 *   - `BarChart` / `DonutLarge` (./bar-chart, ./donut-large) are the
 *     presentational pair — gradient fills, grid lines, center-label
 *     donut — for the tenant home / insights surfaces.
 *
 * A page picks by job, not by preference: data plots use the charts
 * pair; a styled summary visual uses the presentational pair. If a
 * future change unifies them, delete this comment with the merge.
 */
