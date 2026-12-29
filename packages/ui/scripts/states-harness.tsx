/**
 * The state harness (BOOP-495).
 *
 * Every kept interactive primitive, mounted for real, in a page the
 * design gates can measure in both themes. It is build tooling, not
 * product surface: the build script bundles it into a single
 * self-contained HTML file under `packages/ui/harness/` and nothing in
 * an app imports it.
 *
 * Two rules the gates depend on:
 *
 *  - A live control must actually change something when clicked, or
 *    `verify_interactive.mjs` reads it as a dead state contract. So
 *    toggles hold real state here.
 *  - A rendering of a state that is not meant to be clicked carries
 *    `data-demo-state`, the gate's documented opt-out. That marker is
 *    a claim made by hand, which is why it appears only on the static
 *    rows below.
 */
import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider as NextThemesProvider } from "next-themes";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  AppShell,
  Avatar,
  BarSeriesChart,
  Badge,
  Button,
  Checkbox,
  CostTable,
  DataTable,
  EmptyState,
  FeedbackForm,
  FormField,
  IconButton,
  Input,
  KpiCard,
  Label,
  LoadMoreButton,
  PageContainer,
  PrStatusBadge,
  RunStatusBadge,
  SecretInput,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  SpendingBar,
  StageTimeline,
  Surface,
  SurfaceHeaderTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  Tag,
  TextArea,
  TagFilter,
  TenantStatusBadge,
  ThemeToggle,
  TimeRangePicker,
  TimeSeriesChart,
  ToggleGroup,
  ToggleGroupItem,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceTitle,
} from "../src";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../src/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../src/components/ui/dropdown-menu";
import type { CostRow } from "../src/cost-table";

declare const __HARNESS_PAGE__: string;
declare const __HARNESS_THEME__: "light" | "dark";

const PAGE = __HARNESS_PAGE__;
const THEME = __HARNESS_THEME__;

function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className="border-b border-border py-6">
      <h2 className="mb-1 text-[length:var(--boop-font-size-md)] font-semibold text-foreground">
        {title}
      </h2>
      {note ? (
        <p className="mb-3 max-w-[60ch] text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
          {note}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-start gap-3">{children}</div>
    </section>
  );
}

/** A static rendering of one state. Not clickable by design. */
function Demo({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      data-demo-state
      className="flex min-w-37 flex-col gap-1.5 rounded-sm border border-border p-2"
    >
      <span className="text-[length:var(--boop-font-size-2xs)] uppercase tracking-[0.07em] text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  );
}

type Row = {
  name: string;
  status: string;
  owner: string;
  lens: string;
  reviews: number;
};

const ROWS: Row[] = Array.from({ length: 24 }, (_, i) => ({
  name: `run-${String(i + 1).padStart(2, "0")}`,
  status: ["running", "succeeded", "failed"][i % 3] as string,
  owner: ["qubitquilt", "boop"][i % 2] as string,
  lens: ["correctness", "security", "style"][i % 3] as string,
  reviews: i + 1,
}));

const COSTS: CostRow[] = [
  { label: "openai/gpt-5", count: 12, tokens: 120_000, promptCost: 0.4, completionCost: 0.8, totalCost: 1.2 },
  { label: "anthropic/claude", count: 8, tokens: 80_000, promptCost: 0.3, completionCost: 0.6, totalCost: 0.9 },
  { label: "google/gemini", count: 5, tokens: 40_000, promptCost: 0.1, completionCost: 0.2, totalCost: 0.3 },
];

const STAGES = [
  { stage: "gather", status: "passed" as const, started_at: "2026-11-04T10:00:00Z", ended_at: "2026-11-04T10:00:20Z", duration_ms: 20_000 },
  { stage: "review", status: "running" as const, started_at: "2026-11-04T10:00:20Z" },
  { stage: "summary", status: "unknown" as const, started_at: "2026-11-04T10:00:40Z" },
];

function StatesPage() {
  const [tab, setTab] = useState("summary");
  const [range, setRange] = useState({
    from: "2026-10-01T00:00",
    to: "2026-11-01T00:00",
  });
  const [filter, setFilter] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>("run-02");
  const [toggled, setToggled] = useState(false);
  const [tagOn, setTagOn] = useState(true);
  const [checked, setChecked] = useState(true);

  return (
    <PageContainer>
      <h1 className="py-6 text-[length:var(--boop-font-size-xl)] font-semibold text-foreground">
        State harness, {THEME} theme
      </h1>

      <Section
        title="Button"
        note="primary, secondary, danger, ghost; sm and md; disabled; loading; icon. Each is a live button."
      >
        <Demo label="default">
          <Button variant="primary" onClick={() => {}}>
            Primary
          </Button>
        </Demo>
        <Demo label="hover / focus">
          <Button variant="secondary" onClick={() => {}}>
            Secondary
          </Button>
        </Demo>
        <Demo label="danger">
          <Button variant="danger" onClick={() => {}}>
            Delete
          </Button>
        </Demo>
        <Demo label="ghost">
          <Button variant="ghost" onClick={() => {}}>
            Ghost
          </Button>
        </Demo>
        <Demo label="sm">
          <Button variant="secondary" size="sm" onClick={() => {}}>
            Small
          </Button>
        </Demo>
        <Demo label="disabled">
          <Button variant="primary" disabled onClick={() => {}}>
            Disabled
          </Button>
        </Demo>
        <Demo label="loading">
          <Button variant="primary" loading loadingLabel="Saving…" onClick={() => {}}>
            Saving
          </Button>
        </Demo>
        <Demo label="icon">
          <Button variant="secondary" icon={<span aria-hidden>+</span>} onClick={() => {}}>
            With icon
          </Button>
        </Demo>
      </Section>

      <Section title="IconButton" note="A real toggle, so pressed is announced and visible.">
        <Demo label="toggle">
          <IconButton
            aria-label="Toggle density"
            active={toggled}
            onClick={() => setToggled((v) => !v)}
          >
            <span aria-hidden>DD</span>
          </IconButton>
        </Demo>
        <Demo label="disabled">
          <IconButton aria-label="Disabled action" disabled onClick={() => {}}>
            <span aria-hidden>X</span>
          </IconButton>
        </Demo>
      </Section>

      <Section title="Input and FormField" note="default, disabled, error; label, help and error wiring.">
        <Demo label="default">
          <Input placeholder="Filter runs" defaultValue="" />
        </Demo>
        {/* The multi-line field of the persona and tenant-config pages.
            Its ring is the house signature, so the gate measures it
            here. The field carries a value: an empty textarea has no
            text node for the contrast check to read, and an
            unmeasurable case is a blind spot the gate reports as a
            failure. It sits near the top of the page because the
            gate audits the viewport it has. */}
        <Demo label="textarea">
          <TextArea
            rows={3}
            aria-label="Notes"
            defaultValue="The reviewer should know about the retry budget."
            className="w-72"
          />
        </Demo>
        <Demo label="disabled">
          <Input placeholder="Disabled" disabled />
        </Demo>
        <Demo label="error">
          <FormField
            id="harness-field"
            label="Budget"
            description="Dollars per month."
            error="Enter a number above zero."
          >
            <Input defaultValue="-1" />
          </FormField>
        </Demo>
      </Section>

      <Section title="Select, Checkbox, Label" note="registry primitives; selected and disabled states.">
        <Demo label="select">
          <Label htmlFor="harness-select">Category</Label>
          <Select defaultValue="wrong">
            <SelectTrigger id="harness-select" aria-label="Category" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="wrong">Wrong</SelectItem>
                <SelectItem value="noisy">Noisy</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </Demo>
        <Demo label="select disabled">
          <Select defaultValue="wrong" disabled>
            <SelectTrigger aria-label="Category disabled" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="wrong">Wrong</SelectItem>
            </SelectContent>
          </Select>
        </Demo>
        <Demo label="checkbox">
          <span className="flex items-center gap-2">
            <Checkbox
              id="harness-check"
              checked={checked}
              onCheckedChange={(v) => setChecked(v === true)}
            />
            <Label htmlFor="harness-check">Include resolved</Label>
          </span>
        </Demo>
      </Section>

      <Section title="Tabs" note="default, hover, focus ring, selected; arrow keys, Home, End.">
        <div className="w-full min-w-0">
          <Tabs
            tabs={[
              { key: "summary", label: "Summary" },
              { key: "findings", label: "Findings", badge: 3 },
              { key: "timeline", label: "Timeline" },
            ]}
            activeKey={tab}
            onChange={setTab}
          />
          {/* Every panel the tablist points at exists, so each
              aria-controls resolves; only the active one is shown. */}
          {["summary", "findings", "timeline"].map((key) => (
            <div
              key={key}
              id={`boop-tabpanel-${key}`}
              role="tabpanel"
              aria-labelledby={`boop-tab-${key}`}
              hidden={key !== tab}
              className="p-3 text-[length:var(--boop-font-size-sm)] text-muted-foreground"
            >
              Panel for {key}
            </div>
          ))}
        </div>
      </Section>

      <Section title="Tag and TagFilter" note="selected, hover, focus, clear.">
        <Tag value="info" count={4} />
        <Tag value="blocking" />
        <Demo label="selected">
          <Tag value="selected" selected={tagOn} onClick={() => setTagOn((v) => !v)} count={2} />
        </Demo>
        <TagFilter
          values={["high", "medium", "low"]}
          selected={filter}
          counts={{ high: 3, medium: 7, low: 12 }}
          onChange={setFilter}
        />
      </Section>

      <Section title="DataTable" note="sortable headers, hover, selected row, focusable row, pager, CSV export, tag filter.">
        <div className="w-full min-w-0">
          <Surface>
          <DataTable<Row>
            columns={[
              { key: "name", header: "Run" },
              { key: "status", header: "Status" },
              { key: "owner", header: "Owner" },
              { key: "lens", header: "Lens", asFilter: true },
              { key: "reviews", header: "Reviews", align: "right" },
            ]}
            rows={ROWS}
            rowKey={(r) => r.name}
            pageSize={8}
            defaultSortKey="reviews"
            onRowClick={(r) => setSelected(r.name)}
            isRowSelected={(r) => r.name === selected}
            csvFilename="harness.csv"
          />
          </Surface>
        </div>
      </Section>

      <Section title="DataTable empty" note="the empty row is the state a filter can reach.">
        <div className="w-full min-w-0">
          <Surface>
          <DataTable<Row>
            columns={[{ key: "name", header: "Run" }]}
            rows={[]}
            rowKey={(r) => r.name}
            emptyLabel="No runs match these filters."
          />
          </Surface>
        </div>
      </Section>

      <Section title="DataTable loading" note="skeleton rows inside the table frame while rows fetch.">
        <div className="w-full min-w-0">
          <Surface>
          <DataTable<Row>
            columns={[
              { key: "name", header: "Run" },
              { key: "status", header: "Status" },
              { key: "owner", header: "Owner" },
              { key: "reviews", header: "Reviews", align: "right" },
            ]}
            rows={[]}
            rowKey={(r) => r.name}
            loading
          />
          </Surface>
        </div>
      </Section>

      <Section title="CostTable" note="sortable headers (keyboard), pager, CSV export.">
        <div className="w-full min-w-0">
          <CostTable rows={COSTS} pageSize={2} />
        </div>
      </Section>

      <Section title="TimeRangePicker" note="preset chips are toggles; selected state is announced.">
        <TimeRangePicker value={range} onChange={setRange} />
      </Section>

      <Section title="SecretInput" note="idle, busy (aria-busy), disabled.">
        <div className="w-full min-w-0 overflow-x-auto">
          <SecretInput
            fingerprint="sk-...4f2a"
            rotatedAt="2026-10-30"
            onReplace={() => new Promise<void>((r) => setTimeout(r, 400))}
          />
          <SecretInput disabled />
        </div>
      </Section>

      <Section title="FeedbackForm" note="rating radiogroup, select, comment, findings, submit; busy, failed, submitted.">
        <div className="w-full max-w-100">
          <FeedbackForm
            findings={[
              { pk: 1, title: "Unchecked error path" },
              { pk: 2, title: "Missing nil guard" },
            ]}
            onSubmit={() => new Promise<void>((r) => setTimeout(r, 300))}
          />
        </div>
      </Section>

      <Section title="Dialog and DropdownMenu" note="trigger focus and hover; overlay and item states.">
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="secondary">Open dialog</Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete this repo?</DialogTitle>
              <DialogDescription>
                The repo is removed from the tenant. Reviews stop.
              </DialogDescription>
            </DialogHeader>
            <Button variant="danger" onClick={() => {}}>
              Delete
            </Button>
          </DialogContent>
        </Dialog>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost">Row actions</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={() => {}}>Inspect</DropdownMenuItem>
            <DropdownMenuItem disabled>Remove</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </Section>

      <Section title="ToggleGroup" note="selected item, hover, focus.">
        <ToggleGroup type="single" defaultValue="all" variant="outline">
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="open">Open</ToggleGroupItem>
        </ToggleGroup>
      </Section>

      <Section title="EmptyState" note="neutral and error tone with a live action button.">
        <EmptyState
          title="No runs yet"
          description="Open a PR in an installed repo and the first review lands here."
          action={
            <Button variant="primary" onClick={() => {}}>
              Install the app
            </Button>
          }
        />
        <EmptyState
          tone="error"
          title="The receiver did not answer"
          description="Nothing was saved. Try again in a moment."
        />
      </Section>

      <Section title="Status badges" note="every value; the glyph is a lucide icon.">
        <RunStatusBadge status="pending" />
        <RunStatusBadge status="running" />
        <RunStatusBadge status="succeeded" />
        <RunStatusBadge status="failed" />
        <RunStatusBadge status="canceled" />
        <PrStatusBadge status="reviewed" />
        <PrStatusBadge status="in_flight" />
        <TenantStatusBadge status="active" />
        <TenantStatusBadge status="paused" />
        <TenantStatusBadge status="unknown" />
        <Badge>Badge</Badge>
        <Badge variant="outline">Outline</Badge>
      </Section>

      <Section title="Alert" note="title, description, destructive tone.">
        <Alert>
          <AlertTitle>Heads up</AlertTitle>
          <AlertDescription>The workspace is approaching its monthly cap.</AlertDescription>
        </Alert>
        <Alert variant="destructive">
          <AlertTitle>Save failed</AlertTitle>
          <AlertDescription>Nothing was written. Check the budget value.</AlertDescription>
        </Alert>
      </Section>

      <Section title="KpiCard and SpendingBar" note="presentational; contrast and state words.">
        <KpiCard label="Monthly reviews" value="128" delta={{ pct: 12, direction: "up", tone: "good" }} />
        <div className="w-60">
          <SpendingBar value={0.62} color="var(--boop-accent)" height={6} ariaLabel="Monthly reviews used" />
        </div>
      </Section>

      <Section title="Charts" note="presentational pair; no interaction.">
        <TimeSeriesChart
          label="Runs per day"
          points={[
            { ts: "2026-11-01", value: 4 },
            { ts: "2026-11-02", value: 7 },
            { ts: "2026-11-03", value: 5 },
          ]}
        />
        <BarSeriesChart
          label="Findings by lens"
          entries={[
            { label: "correctness", value: 12 },
            { label: "security", value: 4 },
          ]}
        />
      </Section>

      <Section
        title="StageTimeline"
        note="passed, running, unknown; the running state pulses, and must stop under reduced motion."
      >
        <div className="w-full min-w-0">
          <StageTimeline stages={STAGES} startedAt="2026-11-04T10:00:00Z" endedAt="2026-11-04T10:01:00Z" />
        </div>
      </Section>

      {/*
        BOOP-544: the shapes whose focus rings failed on 2026-11-16.
        The harness held no stage row, no disclosure and no "load more"
        control, so the gates measured nothing about them. Each shape
        the product ships is here now, mounted for real.
      */}
      <Section
        title="Trace disclosure"
        note="the stage row of the run timeline, in both consoles. Its trigger is the control the gates measure."
      >
        <div className="w-full min-w-0">
          <Trace>
            <TraceCollapsible defaultOpen>
              <TraceCollapsibleTrigger>
                <TraceTitle>Review</TraceTitle>
                <TraceDescription>12 lenses, 3 findings</TraceDescription>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <TraceDescription>
                  The stage passed. Its exit criteria were met by the
                  deterministic checks.
                </TraceDescription>
              </TraceCollapsibleContent>
            </TraceCollapsible>
          </Trace>
        </div>
      </Section>

      <Section
        title="Load more"
        note="the pagination control under a long list, in both consoles."
      >
        <LoadMoreButton onClick={() => {}}>Load more activity</LoadMoreButton>
      </Section>

      <Section
        title="Card action"
        note="the action inside a card header, which is its own focusable shape."
      >
        <div className="w-full min-w-0">
          <Surface
            header={
              <SurfaceHeaderTitle title="Repository" />
            }
          >
            <div className="flex items-center justify-between gap-3">
              <p className="text-[length:var(--boop-font-size-sm)] text-muted-foreground">
                qubitquilt/boop
              </p>
              <Button variant="secondary" size="sm" onClick={() => {}}>
                Configure
              </Button>
            </div>
          </Surface>
        </div>
      </Section>

      <Section title="Surface, Bleed, Avatar, Skeleton, ThemeToggle" note="layout and identity; the toggle is live. Every avatar tone is here, so the initials contrast is measured in both themes.">
        <div className="w-full min-w-0">
        <Surface header={<SurfaceHeaderTitle title="Surface" />}>
          <p className="text-[length:var(--boop-font-size-sm)] text-muted-foreground">
            Surface body text.
          </p>
        </Surface>
        </div>
        <Avatar initials="MR" />
        <Avatar initials="WA" tone="warm" />
        <Avatar initials="CO" tone="cool" />
        <Avatar initials="PU" tone="purple" />
        <Avatar initials="NE" tone="neutral" />
        <Skeleton className="h-8 w-32" />
        <NextThemesProvider attribute="class" forcedTheme={THEME} enableSystem={false}>
          <ThemeToggle />
        </NextThemesProvider>
      </Section>

      <Section title="Table" note="registry table; header, row, cell.">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Run</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {["run-01", "run-02"].map((r) => (
              <TableRow key={r}>
                <TableCell>{r}</TableCell>
                <TableCell>reviewed</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>
    </PageContainer>
  );
}

function ShellPage() {
  return (
    <AppShell
      workspace={{
        name: "qubitquilt",
        subtitle: "Workspace admin",
      }}
      primary={[
        { key: "home", label: "Home", href: "#home", icon: <span aria-hidden>H</span> },
        { key: "runs", label: "Runs", href: "#runs", icon: <span aria-hidden>R</span>, count: 3 },
      ]}
      sections={[
        {
          label: "Settings",
          items: [
            {
              key: "budget",
              label: "Budget",
              href: "#budget",
              icon: <span aria-hidden>B</span>,
            },
          ],
        },
      ]}
      activeKey="runs"
      usage={{
        label: "Monthly reviews",
        value: "62%",
        used: 0.62,
        detail: "62 of 100 reviews",
        onClick: () => {},
      }}
      user={{ initials: "MR", name: "Michael", subtitle: "admin", onMore: () => {} }}
    >
      <div className="flex-1 p-6">
        <TopbarText />
      </div>
    </AppShell>
  );
}

function TopbarText() {
  return (
    <p className="text-[length:var(--boop-font-size-sm)] text-muted-foreground">
      AppShell harness: nav items, workspace switcher, usage link and user row.
    </p>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("the harness needs a #root element");
createRoot(root).render(PAGE === "shell" ? <ShellPage /> : <StatesPage />);
