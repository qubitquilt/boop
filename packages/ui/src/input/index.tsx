import { forwardRef, type CSSProperties, type InputHTMLAttributes } from "react";

// A plain text input that matches the dark surface. The form
// primitives (ConfigForm, TimeRangePicker, SecretInput) use
// their own inline-styled inputs; this one is for free-form
// page inputs like the audit-page filter form and the
// settings persona text fields.
//
// The focus ring is a CSS rule (.boop-input:focus in tokens.css),
// NOT an injected onFocus handler. This component has no "use
// client", so it renders inside Server Components — an injected
// event handler makes React throw "Event handlers cannot be
// passed to Client Component props" and takes the whole page
// down. Found by e2e/20-admin.spec.ts on /audit.

const baseStyle: CSSProperties = {
  background: "var(--boop-surface-3)",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm)",
  color: "var(--boop-fg)",
  padding: "6px 10px",
  fontSize: "var(--boop-font-size-sm)",
  fontFamily: "inherit",
  outline: "none",
  width: "100%",
  boxSizing: "border-box",
};

export type InputProps = InputHTMLAttributes<HTMLInputElement>;

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { style, className, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      className={["boop-input", className].filter(Boolean).join(" ")}
      style={{ ...baseStyle, ...style }}
      {...rest}
    />
  );
});
