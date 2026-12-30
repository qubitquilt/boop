import { Fragment, type MouseEvent, type ReactNode } from "react";
import { LoaderCircleIcon } from "lucide-react";

import { cn } from "../lib/utils";
import { buttonVariants } from "../components/ui/button";

/**
 * The BoopPr button.
 *
 * The class string comes from the shadcn registry's `buttonVariants`,
 * so the button is the same component the shadcn set uses — only the
 * variant names and the two extra props are Boop's.
 *
 *  - `primary`   — the one primary action per screen
 *  - `secondary` — the quiet workhorse
 *  - `danger`    — destructive
 *  - `ghost`     — no chrome, just text and icon
 *
 * Icons: pass any `ReactNode` and it renders before the label.
 *
 * `onClick` receives the DOM event, so a Button inside a form can call
 * `preventDefault()` / `stopPropagation()` — the common case is a
 * submit-adjacent button that must not submit. `aria-label` and
 * `title` pass through for icon-only / tooltip use.
 *
 * `loading` is the async state (BOOP-495 / #843). Loading is not
 * disabled: the control keeps its full strength, announces `aria-busy`,
 * suppresses repeat activations, and absorbs the click (preventDefault +
 * stopPropagation) so an ancestor such as a clickable table row does not
 * fire. It swaps its label for `loadingLabel` when the caller provides a
 * non-empty one. The caller's icon stays beside an added spinner, so the
 * action remains named. The spinner stops under `prefers-reduced-motion`.
 *
 * There is no "use client" here, so the button renders inside a Server
 * Component. A caller that needs `onClick` lives in a client component
 * already — the same rule the old inline-styled button had.
 */
export type ButtonProps = {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "sm" | "md";
  /** Kept beside the spinner while `loading` is true. */
  icon?: ReactNode;
  children: ReactNode;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  /** The async state: full-strength control with a spinner and `aria-busy`. */
  loading?: boolean;
  /** Label that replaces `children` while `loading` is true. */
  loadingLabel?: ReactNode;
  type?: "button" | "submit" | "reset";
  fullWidth?: boolean;
  title?: string;
  "aria-label"?: string;
  className?: string;
  /** Override the default `boop-button-<variant>` test id. */
  testId?: string;
};

/** The Boop variant names mapped onto the shadcn ones. */
const VARIANT: Record<NonNullable<ButtonProps["variant"]>, string> = {
  primary: "default",
  secondary: "secondary",
  danger: "destructive",
  ghost: "ghost",
};

/**
 * A contentless `loadingLabel` (undefined, null, booleans, whitespace-only
 * strings, empty arrays, empty fragments, and DOM elements whose `children`
 * carry no text or accessible-name attribute) would leave the button without
 * an accessible name, so fall back to `children` in that case. Elements that
 * name themselves via `aria-label`/`alt`/`title` or render their own content
 * (custom components) are kept even without a `children` prop.
 */
function isNonEmpty(node: ReactNode): boolean {
  if (node === undefined || node === null || typeof node === "boolean")
    return false;
  if (typeof node === "string") return node.trim() !== "";
  if (typeof node === "number" || typeof node === "bigint") return true;
  if (Array.isArray(node)) {
    return node.some(isNonEmpty);
  }
  if (typeof node === "object") {
    const element = node as { type?: unknown; props?: Record<string, unknown> };
    const props = element.props ?? {};
    if (element.type === Fragment || "children" in props) {
      return isNonEmpty(props.children as ReactNode);
    }
    // A component element renders its own content; a DOM element with no
    // children still carries an accessible name if it has aria-label/alt/title.
    if (typeof element.type !== "string") return true;
    return ["aria-label", "alt", "title"].some(
      (key) => typeof props[key] === "string" && (props[key] as string).trim() !== "",
    );
  }
  return true;
}

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  children,
  onClick,
  disabled = false,
  loading = false,
  loadingLabel,
  type = "button",
  fullWidth = false,
  title,
  "aria-label": ariaLabel,
  className,
  testId,
}: ButtonProps): ReactNode {
  return (
    <button
      type={type}
      onClick={
        loading
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
            }
          : onClick
      }
      disabled={disabled}
      aria-busy={loading || undefined}
      data-testid={testId ?? `boop-button-${variant}`}
      title={title}
      aria-label={ariaLabel}
      className={cn(
        buttonVariants({
          variant: VARIANT[variant] as "default",
          size: size === "sm" ? "sm" : "default",
        }),
        fullWidth && "w-full",
        loading && "cursor-progress",
        className,
      )}
    >
      {icon}
      {loading ? (
        <LoaderCircleIcon
          aria-hidden
          className="size-4 animate-spin motion-reduce:animate-none"
        />
      ) : null}
      {loading && isNonEmpty(loadingLabel) ? loadingLabel : children}
    </button>
  );
}
