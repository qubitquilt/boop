import { forwardRef, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";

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

// A multi-line text field (BOOP-543).
//
// Three pages in two consoles render a textarea, and each of them
// wrote its own class string. That is how the focus ring ended up
// translucent in one of them and not in the others: the ring is the
// house signature, `--ring` at full opacity, 3px, and it has to be
// written once.
//
// The shape is here so the accessibility gate can measure it. The
// state harness carries a `TextArea`, so
// `packages/ui/scripts/check-focus-contrast.ts` reads the ring of the
// control the product actually ships, in both themes.
export type TextAreaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;

export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(
  function TextArea({ className, ...rest }, ref) {
    return (
      <textarea
        ref={ref}
        className={cn(
          "boop-input resize-y rounded-sm border bg-muted text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring",
          className,
        )}
        {...rest}
      />
    );
  },
);
