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
 */
export type SurfaceProps = {
  children: ReactNode;
  /** Header content. */
  header?: ReactNode;
  /** Right-side actions. */
  actions?: ReactNode;
  /** Pad the body. Default: the spacing token. */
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
        <CardHeader className="min-h-16 flex-row items-center justify-between gap-3 border-b py-0 px-4">
          <div className="flex min-w-0 flex-col gap-1">{header}</div>
          {actions ? <div className="flex gap-1.5">{actions}</div> : null}
        </CardHeader>
      ) : actions ? (
        <div className="flex justify-end gap-1.5 px-4 pt-3">{actions}</div>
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
