// Pre-redesign primitives — public APIs preserved, visuals aligned to
// the dark + lavender system (BOOP-35 / BOOP-36 D7 / BOOP-42 D2).
export * from "./kpi-card";
export * from "./budget-usage";
export * from "./hydration-signal";
export * from "./run-status-badge";
export * from "./profile-badge";
export * from "./pr-status-badge";
export * from "./tenant-status-badge";
export * from "./cost-table";
export * from "./secret-input";
export * from "./time-range-picker";
export * from "./feedback-form";
export * from "./data-table";
export * from "./tag";
export * from "./csv";
export * from "./charts";

// New primitives — added in BOOP-35 revision 3, the October 2026
// redesign. All three surfaces are ported onto these.
export * from "./button";
export * from "./icon-button";
export * from "./surface";
export * from "./bleed";
export * from "./page-container";
export * from "./avatar";
export * from "./tabs";
export * from "./empty-state";
export * from "./spending-bar";
export * from "./topbar";
export * from "./page-header";
export * from "./guide-callout";
export * from "./command-palette";
export * from "./progress";
export * from "./sheet";
export * from "./input";
export * from "./form-field";
export * from "./app-shell";
// BOOP-374 / BOOP-375: the stage timeline. Both consoles render a
// run's stages with it, so the two surfaces match by construction.
export * from "./stage-timeline";
export * from "./stage-timeline/lifecycle-strip";
export * from "./stage-timeline/live";
export * from "./stage-timeline/live-state";
export * from "./stage-timeline/live-toggle";
export * from "./stage-timeline/use-execution-events";
export * from "./stage-timeline/use-run-lifecycle";
export * from "./stage-timeline/use-run-status-polling";
export * from "./stage-timeline/execution-trace";
// BOOP-543: the "load more" control both consoles render under a long
// list. One component, so its focus ring cannot drift between them.
export * from "./load-more-button";
// BOOP-552: the acceptance strip. Both consoles render a goal's
// criteria with it, so the threshold a result was measured against is
// shown the same way on both.
export * from "./acceptance-strip";
// BOOP-563: tenant threshold and routing override bounds shared with
// the receiver store and OpenAPI schema.
export * from "./bounds";
// BOOP-553: the theme list. Both consoles render a tenant's themes
// with it, so the "Needs confirmation" band is the same band.
export * from "./theme-list";
// #1065: knowledge entries with their provenance.
export * from "./knowledge-entry";
// BOOP-554: the durable plan board. Both consoles render the foreman's
// plan with themes as groups and plan items as touch-ready rows.
export * from "./plan-board";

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
export * from "./pwa";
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
export {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "./components/ui/code-block";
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
export {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from "./components/ui/collapsible";
export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuGroup,
} from "./components/ui/dropdown-menu";
export {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from "./components/ui/tooltip";
export { Toggle, toggleVariants } from "./components/ui/toggle";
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
export { Skeleton } from "./components/ui/skeleton";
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
  AlertTriangleIcon,
  ArrowRightIcon,
  BookOpenIcon,
  Building2Icon,
  ChartLineIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleIcon,
  ClockIcon,
  CompassIcon,
  ContainerIcon,
  CpuIcon,
  CreditCardIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FlagIcon,
  FolderGit2Icon,
  GaugeIcon,
  GitPullRequestIcon,
  HeartPulseIcon,
  HelpCircleIcon,
  HistoryIcon,
  HomeIcon,
  KeyRoundIcon,
  LayersIcon,
  LoaderCircleIcon,
  LogOutIcon,
  MenuIcon,
  MinusIcon,
  PaletteIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ScrollTextIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  SmartphoneIcon,
  SparklesIcon,
  UserRoundIcon,
  UsersIcon,
  WalletIcon,
  WifiOffIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";

export { swatches, type Swatch } from "./brand/palette";
export { BoopMascot, type MascotProps, type MascotVariant } from "./brand/mascot";

/**
 * Chart surface guide. One pair ships, by job:
 *
 *   - `TimeSeriesChart` / `BarSeriesChart` (./charts) take
 *     already-bucketed series and lay them out on a fixed viewBox;
 *     the reports page and the admin metrics deep-dives consume them.
 *
 * The presentational pair (`BarChart` / `DonutLarge`) and the unused
 * `DonutChart` were deleted by BOOP-495: no page reached them, and the
 * reports pair already covers the data plots. A styled summary visual
 * that needs one again should be built on the charts pair rather than
 * a second generation of the same picture.
 */
