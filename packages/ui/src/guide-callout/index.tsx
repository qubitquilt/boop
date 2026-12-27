"use client";

import { useEffect, useState, type ReactNode } from "react";
import { CheckIcon, CompassIcon, XIcon } from "lucide-react";
import { Badge } from "../components/ui/badge";
import { cn } from "../lib/utils";

/**
 * Dismissible in-product orientation callout used on console surfaces
 * to explain how a workflow fits together (Active vs Needs setup vs Preview).
 * Dismissal is persisted in `localStorage` under `boop:guide:dismissed:<id>`.
 */
export type GuideStep = {
  label: string;
  detail?: string;
  href?: string;
  done?: boolean;
};

export type GuideCalloutProps = {
  id: string;
  title: string;
  description: string;
  badge?: {
    label: string;
    tone?: "active" | "setup" | "preview";
  };
  steps?: GuideStep[];
  actions?: ReactNode;
  dismissible?: boolean;
  className?: string;
};

function badgeClass(tone: "active" | "setup" | "preview"): string {
  switch (tone) {
    case "active":
      return "border-tier-optional-border bg-tier-optional-bg text-tier-optional";
    case "setup":
      return "border-tier-followup-border bg-tier-followup-bg text-tier-followup";
    case "preview":
      return "border-border bg-secondary text-secondary-foreground";
  }
}

export function GuideCallout({
  id,
  title,
  description,
  badge,
  steps,
  actions,
  dismissible = true,
  className,
}: GuideCalloutProps): ReactNode {
  const storageKey = `boop:guide:dismissed:${id}`;
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!dismissible) return;
    try {
      if (window.localStorage.getItem(storageKey) === "1") {
        setDismissed(true);
      }
    } catch {
      // Ignore storage errors in restricted browsing contexts.
    }
  }, [dismissible, storageKey]);

  if (dismissed) return null;

  function dismiss() {
    setDismissed(true);
    try {
      window.localStorage.setItem(storageKey, "1");
    } catch {
      // Non-fatal: still dismissed for this session.
    }
  }

  return (
    <aside
      data-testid={`guide-callout-${id}`}
      className={cn(
        "relative flex flex-col gap-3 rounded-lg border border-border bg-card p-4",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-secondary text-secondary-foreground">
              <CompassIcon size={13} aria-hidden />
            </span>
            <h3 className="m-0 text-sm font-semibold text-foreground">{title}</h3>
            {badge ? (
              <Badge
                variant="outline"
                className={badgeClass(badge.tone ?? "active")}
              >
                {badge.label}
              </Badge>
            ) : null}
          </div>
          <p className="m-0 max-w-3xl text-sm text-muted-foreground">
            {description}
          </p>
        </div>
        {dismissible ? (
          <button
            type="button"
            onClick={dismiss}
            aria-label={`Dismiss ${title}`}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
          >
            <XIcon size={14} aria-hidden />
          </button>
        ) : null}
      </div>

      {steps && steps.length > 0 ? (
        <ol className="m-0 grid list-none grid-cols-1 gap-2 p-0 sm:grid-cols-2 lg:grid-cols-3">
          {steps.map((step, i) => {
            const inner = (
              <span className="flex items-start gap-2.5">
                <span
                  className={cn(
                    "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-sm border text-xs font-medium",
                    step.done
                      ? "border-tier-optional-border bg-tier-optional-bg text-tier-optional"
                      : "border-border bg-muted text-muted-foreground",
                  )}
                >
                  {step.done ? <CheckIcon size={12} aria-hidden /> : i + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">
                    {step.label}
                  </span>
                  {step.detail ? (
                    <span className="block text-xs text-muted-foreground">
                      {step.detail}
                    </span>
                  ) : null}
                </span>
              </span>
            );
            return (
              <li key={step.label} className="min-w-0">
                {step.href ? (
                  <a
                    href={step.href}
                    className="block rounded-sm border border-border bg-muted/40 p-2.5 no-underline transition-colors hover:border-input hover:bg-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                  >
                    {inner}
                  </a>
                ) : (
                  <div className="rounded-sm border border-border bg-muted/40 p-2.5">
                    {inner}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}

      {actions ? (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </aside>
  );
}
