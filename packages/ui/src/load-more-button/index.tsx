import type { MouseEvent, ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The "load more" control (BOOP-543, BOOP-544).
 *
 * Both consoles render one under a long list: the execution-event
 * pagination in the stage timeline, and the activity pagination in the
 * tenant run detail. Both are the same control, so they are one
 * component here. Two copies of the same markup is how a focus ring
 * ends up painted at 50% alpha in one surface and full opacity in the
 * other, which is the defect BOOP-543 had to fix in six places.
 *
 * The ring is the house signature: `--ring` at full opacity, 3px, the
 * width the styleguide documents. `packages/ui/scripts/check-focus-contrast.ts`
 * measures this control in both themes, so a change that weakens the
 * ring fails the a11y gate instead of shipping.
 */
export type LoadMoreButtonProps = {
  children: ReactNode;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  /** Extra classes, for the caller's own spacing. */
  className?: string;
  /** Override the default `boop-load-more` test id. */
  testId?: string;
};

export function LoadMoreButton({
  children,
  onClick,
  className,
  testId,
}: LoadMoreButtonProps): ReactNode {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId ?? "boop-load-more"}
      className={cn(
        "w-fit rounded-md border border-input px-3 py-2 text-sm focus-visible:ring-3 focus-visible:ring-ring",
        className,
      )}
    >
      {children}
    </button>
  );
}
