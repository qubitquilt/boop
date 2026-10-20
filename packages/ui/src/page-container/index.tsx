import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The page container.
 *
 * Every console page sits in one: the gutter, a column, and a gap
 * between the sections. The gutter stays a token because it is
 * responsive — 24px on the desktop, 20px on the tablet, 14px on the
 * phone — and a fixed padding would lose that.
 *
 * The column is left-aligned by default. The consoles favor the left
 * edge: the sidebar already anchors it, so a centred column leaves a
 * dead gap between the nav and the first column. See
 * docs/design/README.md, design principle 5.
 */
export type PageContainerProps = {
  children: ReactNode;
  /**
   * The column's max width. The consoles are full-bleed by default;
   * the settings pages cap it so a form does not stretch across a
   * wide monitor.
   */
  maxWidth?: number | string;
  /** The gap between the page's sections. */
  gap?: "gap-3" | "gap-4" | "gap-6" | "gap-8";
  className?: string;
};

export function PageContainer({
  children,
  maxWidth,
  gap = "gap-6",
  className,
}: PageContainerProps): ReactNode {
  return (
    <div
      className={cn("flex flex-col", gap, className)}
      style={{ padding: "var(--boop-gutter)", maxWidth }}
    >
      {children}
    </div>
  );
}
