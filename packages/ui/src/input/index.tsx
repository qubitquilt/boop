import { forwardRef, type CSSProperties, type InputHTMLAttributes } from "react";

// A plain text input that matches the dark surface. The form
// primitives (ConfigForm, TimeRangePicker, SecretInput) use
// their own inline-styled inputs; this one is for free-form
// page inputs like the audit-page filter form and the
// settings persona text fields.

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
  { style, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      style={{ ...baseStyle, ...style }}
      onFocus={(e) => {
        (e.currentTarget as HTMLElement).style.borderColor =
          "var(--boop-accent)";
        rest.onFocus?.(e);
      }}
      onBlur={(e) => {
        (e.currentTarget as HTMLElement).style.borderColor =
          "var(--boop-border)";
        rest.onBlur?.(e);
      }}
      {...rest}
    />
  );
});
