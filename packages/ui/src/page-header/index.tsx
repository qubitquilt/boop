import type { ReactNode } from "react";
import { ArrowLeftIcon } from "lucide-react";
import { cn } from "../lib/utils";

/**
 * Standardized page header for console views. Gives every screen the
 * same 22px title, optional back link, eyebrow, subtitle, status badge,
 * and right-aligned action bar without repeating ad-hoc `<header>` markup.
 */
export type PageHeaderProps = {
  title: string;
  subtitle?: string;
  eyebrow?: ReactNode;
  backHref?: string;
  backLabel?: string;
  badge?: ReactNode;
  actions?: ReactNode;
  /** Defaults to h2 when Topbar owns the page h1; set to h1 on standalone views. */
  headingLevel?: "h1" | "h2";
  className?: string;
};

export function PageHeader({
  title,
  subtitle,
  eyebrow,
  backHref,
  backLabel = "Back",
  badge,
  actions,
  headingLevel = "h2",
  className,
}: PageHeaderProps): ReactNode {
  const Heading = headingLevel;
  return (
    <header
      data-testid="boop-page-header"
      className={cn("flex min-w-0 flex-col gap-2", className)}
    >
      {backHref ? (
        <div>
          <a
            href={backHref}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-link underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
          >
            <ArrowLeftIcon size={14} aria-hidden />
            {backLabel}
          </a>
        </div>
      ) : null}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 flex-1 basis-[240px]">
          {eyebrow ? (
            <div className="mb-1 text-xs font-medium text-muted-foreground">
              {eyebrow}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2.5">
            <Heading className="m-0 break-words text-[length:var(--boop-font-size-2xl)] font-[570] leading-tight tracking-[-0.025em] text-foreground">
              {title}
            </Heading>
            {badge}
          </div>
          {subtitle ? (
            <p className="mt-1 mb-0 max-w-3xl text-sm text-muted-foreground">
              {subtitle}
            </p>
          ) : null}
        </div>
        {actions ? (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
    </header>
  );
}
