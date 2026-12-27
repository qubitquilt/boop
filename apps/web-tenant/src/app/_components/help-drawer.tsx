"use client";

import { useState } from "react";
import Link from "next/link";
import {
  Badge,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Tabs,
} from "@boop/ui";

type HelpTab = "overview" | "knowledge" | "tickets" | "plans" | "settings";

const HELP_TABS: { key: HelpTab; label: string }[] = [
  { key: "overview", label: "Overview" },
  { key: "knowledge", label: "Knowledge" },
  { key: "tickets", label: "Tickets & Goals" },
  { key: "plans", label: "Plans" },
  { key: "settings", label: "Settings" },
];

/**
 * Persistent slide-over product guide opened via the topbar `?` icon
 * or the Command Palette. Explains how Boop's review loop, knowledge
 * layers, goals/tickets/plans, and settings precedence fit together.
 */
export function HelpDrawer({
  slug,
  open,
  onOpenChange,
}: {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [tab, setTab] = useState<HelpTab>("overview");
  const base = `/t/${encodeURIComponent(slug)}`;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex max-w-xl flex-col gap-4 overflow-y-auto"
        data-testid="help-drawer"
      >
        <SheetHeader>
          <SheetTitle>How Boop works</SheetTitle>
          <SheetDescription>
            A quick guide to PR reviews, knowledge, goals, plans, and
            configuration in this workspace.
          </SheetDescription>
        </SheetHeader>

        <Tabs
          tabs={HELP_TABS}
          activeKey={tab}
          onChange={(k) => setTab(k as HelpTab)}
        />

        {tab === "overview" ? (
          <div className="flex flex-col gap-4 text-sm text-muted-foreground">
            <div className="rounded-md border border-border bg-muted/40 p-3">
              <div className="mb-1 flex items-center gap-2 font-medium text-foreground">
                PR Reviews <Badge variant="outline">Active today</Badge>
              </div>
              <p className="m-0">
                Open a PR in a connected repository or click{" "}
                <strong className="text-foreground">Review now</strong> on the{" "}
                <Link
                  href={`${base}/prs`}
                  onClick={() => onOpenChange(false)}
                  className="text-link underline underline-offset-4"
                >
                  Pull requests
                </Link>{" "}
                page. Boop posts a status checklist, summary, and up to 8 inline
                findings.
              </p>
            </div>
            <div className="rounded-md border border-border bg-muted/40 p-3">
              <div className="mb-1 flex items-center gap-2 font-medium text-foreground">
                Build (Goals, Tickets, Plans, Knowledge){" "}
                <Badge variant="secondary">Preview / Rolling out</Badge>
              </div>
              <p className="m-0">
                Organize product areas under{" "}
                <strong className="text-foreground">Knowledge</strong>, capture
                work as <strong className="text-foreground">Tickets</strong>,
                define acceptance criteria in{" "}
                <strong className="text-foreground">Goals</strong>, and group
                execution into durable{" "}
                <strong className="text-foreground">Plans</strong>.
              </p>
            </div>
            <p className="m-0 text-xs">
              Tip: press{" "}
              <kbd className="rounded-sm border border-border bg-muted px-1 font-mono">
                ⌘K
              </kbd>{" "}
              (or Ctrl+K) anywhere to jump quickly across pages and settings.
            </p>
          </div>
        ) : null}

        {tab === "knowledge" ? (
          <div className="flex flex-col gap-3 text-sm text-muted-foreground">
            <p className="m-0">
              The{" "}
              <Link
                href={`${base}/knowledge`}
                onClick={() => onOpenChange(false)}
                className="text-link underline underline-offset-4"
              >
                Knowledge hub
              </Link>{" "}
              brings together four distinct layers:
            </p>
            <ul className="m-0 flex list-disc flex-col gap-2 pl-5">
              <li>
                <strong className="text-foreground">Product Themes:</strong>{" "}
                Areas of your product used to group plan items and future
                learnings. Proposals wait for your confirmation.
              </li>
              <li>
                <strong className="text-foreground">Repo Learnings:</strong>{" "}
                Rolling per-repository markdown notes curated automatically by
                reviews (when enabled) and editable by admins.
              </li>
              <li>
                <strong className="text-foreground">Learned Rules:</strong>{" "}
                Candidate review rules mined from applied fixes. Approved rules
                apply to future reviews across your workspace.
              </li>
              <li>
                <strong className="text-foreground">Risk Areas:</strong> File
                ranges where past bugs were fixed so future reviews pay closer
                attention when changes touch them.
              </li>
            </ul>
          </div>
        ) : null}

        {tab === "tickets" ? (
          <div className="flex flex-col gap-3 text-sm text-muted-foreground">
            <p className="m-0">
              <Link
                href={`${base}/tickets`}
                onClick={() => onOpenChange(false)}
                className="text-link underline underline-offset-4"
              >
                Tickets
              </Link>{" "}
              are work items from GitHub Issues webhooks or authored directly in
              Boop.
            </p>
            <ol className="m-0 flex list-decimal flex-col gap-2 pl-5">
              <li>
                Create a{" "}
                <Link
                  href={`${base}/goals`}
                  onClick={() => onOpenChange(false)}
                  className="text-link underline underline-offset-4"
                >
                  Goal
                </Link>{" "}
                with machine-checkable acceptance criteria (for example,
                ticket completion and code correctness).
              </li>
              <li>
                Open a ticket and choose{" "}
                <strong className="text-foreground">Link to goal</strong> (plus
                an optional product theme).
              </li>
              <li>
                Unlinked tickets surface on Overview under{" "}
                <strong className="text-foreground">Waiting on you</strong> so
                nothing gets lost.
              </li>
            </ol>
          </div>
        ) : null}

        {tab === "plans" ? (
          <div className="flex flex-col gap-3 text-sm text-muted-foreground">
            <p className="m-0">
              A <strong className="text-foreground">Plan</strong> turns a Goal
              and its linked tickets into theme-grouped work items with scope
              and definition of done.
            </p>
            <ol className="m-0 flex list-decimal flex-col gap-2 pl-5">
              <li>Define acceptance criteria on the Goal.</li>
              <li>Link at least one Ticket to the Goal.</li>
              <li>
                Confirm relevant product Themes in{" "}
                <Link
                  href={`${base}/knowledge`}
                  onClick={() => onOpenChange(false)}
                  className="text-link underline underline-offset-4"
                >
                  Knowledge
                </Link>
                .
              </li>
              <li>
                Open the Goal&apos;s{" "}
                <strong className="text-foreground">Plan</strong> tab and click{" "}
                <strong className="text-foreground">Generate plan</strong>.
              </li>
            </ol>
            <p className="m-0 text-xs">
              Note: If the planning orchestrator is not yet enabled on the
              cluster, the Plan tab will tell you clearly instead of failing
              silently.
            </p>
          </div>
        ) : null}

        {tab === "settings" ? (
          <div className="flex flex-col gap-3 text-sm text-muted-foreground">
            <p className="m-0">
              LLM credential precedence for every run (highest to lowest):
            </p>
            <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5">
              <li>
                <Link
                  href={`${base}/settings/providers`}
                  onClick={() => onOpenChange(false)}
                  className="text-link underline underline-offset-4"
                >
                  Providers &amp; keys
                </Link>{" "}
                (review profile)
              </li>
              <li>
                <Link
                  href={`${base}/settings/secrets`}
                  onClick={() => onOpenChange(false)}
                  className="text-link underline underline-offset-4"
                >
                  Legacy OpenRouter secret
                </Link>
              </li>
              <li>Platform default key</li>
            </ol>
            <p className="m-0">
              Per-stage overrides in{" "}
              <Link
                href={`${base}/settings/models`}
                onClick={() => onOpenChange(false)}
                className="text-link underline underline-offset-4"
              >
                Stage models
              </Link>{" "}
              override the review model for specific pipeline stages. Event
              triggers and runner profiles live in{" "}
              <Link
                href={`${base}/settings/runner`}
                onClick={() => onOpenChange(false)}
                className="text-link underline underline-offset-4"
              >
                Runners &amp; routing
              </Link>
              .
            </p>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
