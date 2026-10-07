// Existing primitives — public APIs preserved, visuals aligned to the
// dark prototype (BOOP-278 / BOOP-279 D7 / BOOP-285 D2).
export * from "./kpi-card";
export * from "./run-status-badge";
export * from "./pr-status-badge";
export * from "./cost-table";
export * from "./config-form";
export * from "./secret-input";
export * from "./time-range-picker";
export * from "./role-gate";
export * from "./feedback-form";
export * from "./data-table";
export * from "./csv";
export * from "./charts";

// New primitives — added in BOOP-278 revision 3 (the prototype bootstrap).
// Apps migrate to these as the per-page ports land in PRs 2–5.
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
export * from "./app-shell";
