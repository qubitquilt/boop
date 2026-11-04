import { cloneElement, type AriaAttributes, type ReactElement, type ReactNode } from "react";

import { Label } from "../components/ui/label";
import { cn } from "../lib/utils";

/**
 * The labeled-field wrapper for the settings forms: a persistent
 * <Label> over the control, an optional help line, and an optional
 * field error. The error wiring is the point (BOOP-478) — `aria-invalid`
 * on the control plus `aria-describedby` naming the help and error ids —
 * so a failed save is announced at the field instead of only tinted.
 *
 * `id` is the caller's and must be stable: the description and error ids
 * derive from it (`<id>-description`, `<id>-error`). Deriving instead of
 * generating keeps the component usable from Server Components — no
 * hooks.
 *
 * The single child control receives the id, `aria-invalid`, and
 * `aria-describedby` by clone, so it can be any control — an Input, a
 * textarea, a Select trigger.
 */
type ControlElement = ReactElement<{
  id?: string;
  "aria-invalid"?: AriaAttributes["aria-invalid"];
  "aria-describedby"?: AriaAttributes["aria-describedby"];
}>;

export type FormFieldProps = {
  /** The control id; `*-description` and `*-error` derive from it. */
  id: string;
  label: string;
  /** Help text rendered under the control in the muted voice. */
  description?: string;
  /** Field error. Sets `aria-invalid` on the control and renders under it. */
  error?: string;
  /** The one control. */
  children: ControlElement;
  /** Override the wrapper style. */
  className?: string;
};

export function FormField({
  id,
  label,
  description,
  error,
  children,
  className,
}: FormFieldProps): ReactNode {
  const descriptionId = description ? `${id}-description` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, descriptionId].filter(Boolean).join(" ");
  const control = cloneElement(children, {
    id,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy || undefined,
  });
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      {control}
      {description ? (
        <span id={descriptionId} className="text-xs text-muted-foreground">
          {description}
        </span>
      ) : null}
      {error ? (
        <span id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}
