import { forwardRef, type InputHTMLAttributes } from "react";

import { cn } from "../lib/utils";
import { Input as ShadcnInput } from "../components/ui/input";

// A plain text input that matches the surface. The form primitives
// (TimeRangePicker, SecretInput, FeedbackForm) use their own inputs;
// this one is for free-form page inputs like the audit-page filter
// form and the settings persona text fields.
//
// The focus ring is the shadcn one — a border colour change plus a
// soft ring — so it clears 3:1 against the surface in both themes.
//
// The `boop-input` class stays on the element: the CSS rule for the
// focus ring lives in tokens.css, and the e2e suite and the form
// primitives both reach for it. It also means this component has no
// "use client", so it renders inside a Server Component — an injected
// event handler makes React throw "Event handlers cannot be passed to
// Client Component props" and takes the whole page down. Found by
// e2e/20-admin.spec.ts on /audit.

export type InputProps = InputHTMLAttributes<HTMLInputElement>;

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, ...rest },
  ref,
) {
  return (
    <ShadcnInput
      ref={ref}
      className={cn("boop-input h-8 bg-muted text-sm", className)}
      {...rest}
    />
  );
});
