import type { KeyboardEvent } from "react";

/**
 * Keyboard activation for a row that is also a click target.
 *
 * Keydown bubbles: pressing Enter on a link inside the row reaches the
 * row's handler too. Without the target guard the row action runs and
 * `preventDefault` cancels the link's own activation, so the link
 * becomes unreachable by keyboard. The guard makes activation apply to
 * the row itself only.
 *
 * `space` is on for rows that act like buttons (DataTable's selectable
 * rows) and off for rows that act like links (the tenant runs grid),
 * where Enter is the only correct activation key.
 */
export function rowActivationProps(
  onActivate: () => void,
  options: { space?: boolean } = {},
): { onKeyDown: (e: KeyboardEvent<HTMLElement>) => void } {
  const space = options.space ?? true;
  return {
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || (space && e.key === " ")) {
        e.preventDefault();
        onActivate();
      }
    },
  };
}
