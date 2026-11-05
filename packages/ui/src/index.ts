// Pre-redesign primitives — public APIs preserved, visuals aligned to
// the dark + lavender system (BOOP-35 / BOOP-36 D7 / BOOP-42 D2).
export * from "./kpi-card";
export * from "./budget-usage";
export * from "./hydration-signal";
export * from "./run-status-badge";
export * from "./pr-status-badge";
export * from "./tenant-status-badge";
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
export * from "./bleed";
export * from "./page-container";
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
export * from "./form-field";
export * from "./app-shell";
// BOOP-374 / BOOP-375: the stage timeline. Both consoles render a
// run's stages with it, so the two surfaces match by construction.
export * from "./stage-timeline";
export * from "./stage-timeline/live";
export * from "./stage-timeline/use-execution-events";
export * from "./stage-timeline/execution-trace";

// BOOP-419: the theme layer and the class utility.
//
// `AppProviders` is what every root layout mounts: the next-themes
// wrapper plus shadcn's tooltip provider. `ThemeToggle` is the
// control that flips the theme. `cn` is the shadcn class utility —
// it merges conflicting Tailwind classes, so a `className` prop
// beats the component's own classes instead of competing with them.
export * from "./theme";
export * from "./theme-toggle";
export * from "./providers";
export * from "./lib/utils";
// The registry Badge is the building block the status badges compose
// from; the consoles need it directly for the states that have no
// status-badge primitive (tenant active/paused, finding posted state).
export { Badge, badgeVariants } from "./components/ui/badge";

// The shadcn registry primitives the consoles compose with. These were
// vendored but not on the barrel, so pages reached for native inputs
// or hand-rolled markup instead. Exporting them is what makes the
// convention usable from `@boop/ui`.
export {
  Alert,
  AlertTitle,
  AlertDescription,
} from "./components/ui/alert";
export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
} from "./components/ui/card";
export { Checkbox } from "./components/ui/checkbox";
export { CodeBlock, CodeBlockContent } from "./components/ui/code-block";
export {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
} from "./components/ui/trace";
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from "./components/ui/dialog";
export { Label } from "./components/ui/label";
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select";
export { Separator } from "./components/ui/separator";
export { Skeleton } from "./components/ui/skeleton";
export { Switch } from "./components/ui/switch";
export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
} from "./components/ui/table";
export {
  ToggleGroup,
  ToggleGroupItem,
} from "./components/ui/toggle-group";

// The icon library is lucide (the shadcn project's iconLibrary). The
// apps read icons from here rather than adding a second dependency or
// drawing another one-off SVG.
export {
  ActivityIcon,
  ChartLineIcon,
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  ContainerIcon,
  CpuIcon,
  CreditCardIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FolderGit2Icon,
  GitPullRequestIcon,
  HomeIcon,
  KeyRoundIcon,
  MinusIcon,
  ScrollTextIcon,
  SettingsIcon,
  SparklesIcon,
  UserRoundIcon,
  UsersIcon,
  WalletIcon,
  XIcon,
} from "lucide-react";

export { swatches, type Swatch } from "./brand/palette";
export { BoopMascot, type MascotProps, type MascotVariant } from "./brand/mascot";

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
