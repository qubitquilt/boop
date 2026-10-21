import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The full-bleed wrapper.
 *
 * A `Surface` pads its body by `--boop-surface-inset`, so a table
 * inside a card would sit in a second frame: the card's border, then
 * the table's own border, with the inset counted twice. A table
 * breaks out of that padding instead and carries the inset on its own
 * rows, which leaves the card as the only frame around the data.
 *
 * This is the one place the cancel is written, and it is a cancel
 * rather than a number: the margin is the inset the `Surface` applied,
 * so the two cannot drift. The `DataTable` bleeds itself; this wrapper
 * is for the lists that hand-roll their own grid.
 */
export type BleedProps = {
  children: ReactNode;
  className?: string;
  /** Anything else lands on the wrapper — `data-testid` among it. */
  [key: `data-${string}`]: string | undefined;
};

export function Bleed({ children, className, ...rest }: BleedProps): ReactNode {
  return (
    <div className={cn("-mx-inset", className)} {...rest}>
      {children}
    </div>
  );
}
