import type { CSSProperties, ReactNode } from "react";

import { cn } from "../lib/utils";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card";

/**
 * The standard card. The shadcn `Card`, with the two slots the
 * consoles use: a header bar and a body.
 *
 * `header` renders in a bar with a divider; `actions` renders on the
 * right of that bar, or in a slim right-aligned bar above the body
 * when there is no header — the controls are never silently dropped.
 *
 * The header is one flex row: the title block on the left, the
 * actions on the right, both centered on the same line. It used to be
 * a two-row grid, so the title sat against the card's top edge with
 * no padding above it, the leftover height of the bar fell below the
 * title, and the actions dropped to a second line underneath instead
 * of beside it.
 *
 * The body is padded by `--boop-surface-inset` (16px). A table
 * inside the card breaks out of that padding with `Bleed` and
 * carries the inset on its own rows, so the card is the only frame
 * around the data and the table's left edge is the header's.
 */
export type SurfaceProps = {
  children: ReactNode;
  /** Header content. */
  header?: ReactNode;
  /** Right-side actions. */
  actions?: ReactNode;
  /** Pad the body. Default: the surface inset. */
  padding?: number | string;
  /** Override the wrapper style. */
  style?: CSSProperties;
  className?: string;
  /** Anything else lands on the card element — `data-testid` among it. */
  [key: `data-${string}`]: string | undefined;
};

export function Surface({
  children,
  header,
  actions,
  padding,
  style,
  className,
  ...rest
}: SurfaceProps): ReactNode {
  return (
    <Card
      data-testid="boop-surface"
      className={cn("gap-0 py-0 overflow-hidden", className)}
      style={style}
      {...rest}
    >
      {header ? (
        <CardHeader className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
          <div className="flex min-w-0 flex-1 basis-[180px] flex-col gap-1">{header}</div>
          {actions ? <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">{actions}</div> : null}
        </CardHeader>
      ) : actions ? (
        <div className="flex flex-wrap justify-end gap-1.5 border-b px-4 py-3">{actions}</div>
      ) : null}
      <CardContent
        className="min-w-0"
        style={
          padding === undefined
            ? { padding: "var(--boop-surface-inset)" }
            : { padding }
        }
      >
        {children}
      </CardContent>
    </Card>
  );
}

/**
 * The two-line header used inside a <Surface header={…}>. The
 * strong is the title; the trailing span is the secondary line.
 * `tone="danger"` tints the title for destructive surfaces.
 *
 * BOOP-478: the title renders as a real heading — `headingLevel`
 * selects the tag, defaulting to h2 — so "Review queue", "Runs",
 * "Plan", "Invoices" and the rest join the heading outline under the
 * topbar's single h1. The shadcn `CardTitle` is a div, so the tag is
 * rendered through its `asChild`.
 *
 * This changes the accessibility tree of every Surface at once, on
 * purpose: a card title that only looks like a title is invisible to
 * heading navigation. The default is h2 because a Surface is a page
 * section. A Surface nested inside another Surface's body is one level
 * deeper — the tag lives on the header, not on Surface:
 *
 *   header={<SurfaceHeaderTitle headingLevel="h3" title="…" />}
 *
 * No current call site nests (checked across both consoles); axe's
 * heading-order pass on the tenant and admin routes guards the outline.
 */
export function SurfaceHeaderTitle({
  title,
  subtitle,
  tone = "default",
  headingLevel = "h2",
}: {
  title: string;
  subtitle?: string;
  tone?: "default" | "danger";
  headingLevel?: "h2" | "h3" | "h4";
}) {
  const Heading = headingLevel;
  return (
    <>
      <CardTitle asChild>
        <Heading
          className={cn(
            "break-words text-[length:var(--boop-font-size-md)]",
            tone === "danger" ? "text-destructive" : "text-foreground",
          )}
        >
          {title}
        </Heading>
      </CardTitle>
      {subtitle ? <CardDescription>{subtitle}</CardDescription> : null}
    </>
  );
}
