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
 * The body is padded by `--boop-spacing-lg` (16px). A surface that
 * holds a table passes `padding={0}`: the table runs full-bleed, the
 * card is the only frame around it, and the rows carry their own 16px
 * inset so the text still lines up with the header above it.
 */
export type SurfaceProps = {
  children: ReactNode;
  /** Header content. */
  header?: ReactNode;
  /** Right-side actions. */
  actions?: ReactNode;
  /** Pad the body. Default: the spacing token. `0` for a full-bleed table. */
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
        <CardHeader className="flex items-center justify-between gap-3 border-b px-4 py-3">
          <div className="flex min-w-0 flex-col gap-1">{header}</div>
          {actions ? <div className="flex shrink-0 gap-1.5">{actions}</div> : null}
        </CardHeader>
      ) : actions ? (
        <div className="flex justify-end gap-1.5 border-b px-4 py-3">{actions}</div>
      ) : null}
      <CardContent
        className="min-w-0"
        style={
          padding === undefined
            ? { padding: "var(--boop-spacing-lg)" }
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
 */
export function SurfaceHeaderTitle({
  title,
  subtitle,
  tone = "default",
}: {
  title: string;
  subtitle?: string;
  tone?: "default" | "danger";
}) {
  return (
    <>
      <CardTitle
        className={cn(
          "text-[length:var(--boop-font-size-md)]",
          tone === "danger" ? "text-destructive" : "text-foreground",
        )}
      >
        {title}
      </CardTitle>
      {subtitle ? <CardDescription>{subtitle}</CardDescription> : null}
    </>
  );
}
