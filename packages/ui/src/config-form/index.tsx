"use client";

import {
  useRef,
  useState,
  useId,
  type AriaAttributes,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";

import { FormField } from "../form-field";

/**
 * Generic server-validated form: per-key field stack composed from
 * FormField (persistent label, help line, error wiring) with one auto
 * control per value shape (checkbox for boolean, number input for
 * number, textarea for string). A form-level message sits under the
 * button row for non-field rejections. Optional `reason` field for
 * admin overrides. Save button at the bottom. Optional `preview` slot
 * on the right.
 *
 * Validation is entirely server-side (BOOP-36 D5): the caller's
 * onSubmit receives the raw values and throws on rejection.
 *
 * Rejection contract: throw ServerFieldError[] to render per-field
 * errors. Throw anything else — Error, string, a rejected response
 * object — and the form renders it as a form-level message; a
 * rejection is never swallowed silently.
 *
 * BOOP-478: a field error wires the control to its message —
 * `aria-invalid` plus `aria-describedby` — and focus moves to the
 * first invalid field, so the failure is announced at the field, not
 * only tinted.
 *
 * The fields render inside a real <form>, so Enter in a text input
 * submits (type="submit" button).
 */
export type ServerFieldError = { field: string; message: string };

export type ConfigFormField<T> = {
  key: keyof T & string;
  label: string;
  /** Optional help text rendered below the control in --boop-fg-muted. */
  help?: string;
};

export type ConfigFormProps<T> = {
  values: T;
  fields: ConfigFormField<T>[];
  onSubmit(values: T, reason: string | null): Promise<void> | void;
  /** Field name for the "override reason" textarea (BOOP-36 D5). */
  reasonFieldName?: string;
  /** Per-field errors (server). */
  serverErrors?: ServerFieldError[];
  submitLabel?: string;
  /** Optional right-hand preview pane. */
  preview?: ReactNode;
  /** Disables every control and the submit button. */
  disabled?: boolean;
};

/**
 * The one control ConfigForm renders per field. It takes the label and
 * error wiring from `FormField` as props (id, aria-invalid,
 * aria-describedby) and puts them on the focusable element — the
 * forwarding FormField's contract requires.
 */
type AutoControlProps = {
  value: unknown;
  onChange(v: unknown): void;
  disabled: boolean;
  controlRef(el: HTMLElement | null): void;
  id?: string;
  /**
   * Boolean, not the full ARIA union: FormField is the only producer
   * and it sets `true` for an invalid field. Narrowing keeps the border
   * test and the type saying the same thing.
   */
  "aria-invalid"?: boolean;
  "aria-describedby"?: AriaAttributes["aria-describedby"];
};

function AutoControl({
  value,
  onChange,
  disabled,
  controlRef,
  id,
  "aria-invalid": ariaInvalid,
  "aria-describedby": describedBy,
}: AutoControlProps) {
  const invalid = ariaInvalid === true;
  const inputBase: CSSProperties = {
    background: "var(--boop-surface-3)",
    border: `1px solid ${invalid ? "var(--boop-blocking)" : "var(--boop-border)"}`,
    borderRadius: "var(--boop-radius-sm)",
    color: "var(--boop-fg)",
    padding: "6px 10px",
    fontSize: "var(--boop-font-size-sm)",
    width: "100%",
    boxSizing: "border-box",
    fontFamily: "inherit",
    opacity: disabled ? 0.55 : 1,
    cursor: disabled ? "default" : undefined,
  };

  if (typeof value === "boolean") {
    return (
      <input
        type="checkbox"
        id={id}
        ref={controlRef}
        checked={value}
        disabled={disabled}
        aria-invalid={ariaInvalid}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.checked)}
        style={{ width: 16, height: 16, accentColor: "var(--boop-accent)" }}
      />
    );
  }
  if (typeof value === "number") {
    return (
      <input
        type="number"
        id={id}
        ref={controlRef}
        value={value}
        disabled={disabled}
        aria-invalid={ariaInvalid}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        style={inputBase}
      />
    );
  }
  // string
  return (
    <textarea
      id={id}
      ref={controlRef}
      value={value == null ? "" : String(value)}
      disabled={disabled}
      aria-invalid={ariaInvalid}
      aria-describedby={describedBy}
      onChange={(e) => onChange(e.target.value)}
      style={{
        ...inputBase,
        minHeight: 70,
        resize: disabled ? "none" : "vertical",
        fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
      }}
    />
  );
}

/** Flattens any rejection into { fieldErrors, formError }. */
function toErrors(e: unknown): { fieldErrors: ServerFieldError[]; formError: string | null } {
  if (Array.isArray(e)) {
    return { fieldErrors: e as ServerFieldError[], formError: null };
  }
  if (e instanceof Error) {
    return { fieldErrors: [], formError: e.message };
  }
  if (typeof e === "string" && e.trim()) {
    return { fieldErrors: [], formError: e };
  }
  return { fieldErrors: [], formError: "The save failed. Try again — if it keeps failing, check the receiver logs." };
}

/**
 * ConfigForm — the BOOP-36 D5 primitive. Stacked fields, server-validates,
 * renders per-field errors, optional reason field, optional preview pane.
 */
export function ConfigForm<T extends Record<string, unknown>>({
  values: initialValues,
  fields,
  onSubmit,
  reasonFieldName = "override_reason",
  serverErrors = [],
  submitLabel = "Save",
  preview,
  disabled = false,
}: ConfigFormProps<T>) {
  const [values, setValues] = useState<T>(initialValues);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<ServerFieldError[]>(serverErrors);
  const [formError, setFormError] = useState<string | null>(null);
  // BOOP-478: stable per-field ids for the help + error text, so the
  // control's aria-describedby names the message a failed save put
  // under it.
  const idPrefix = useId();
  const controlRefs = useRef(new Map<string, HTMLElement | null>());

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (disabled || busy) return;
    setBusy(true);
    setErrors([]);
    setFormError(null);
    try {
      await onSubmit(values, reason.trim() || null);
    } catch (err) {
      const { fieldErrors, formError: msg } = toErrors(err);
      setErrors(fieldErrors);
      setFormError(msg);
      // A field error moves focus to the first invalid control —
      // screen readers announce the field with its message instead of
      // leaving the reader on the button that just failed.
      const firstInvalid = fields.find((f) =>
        fieldErrors.some((e) => e.field === f.key),
      );
      if (firstInvalid) controlRefs.current.get(firstInvalid.key)?.focus();
    } finally {
      setBusy(false);
    }
  };

  const reasonUsed = reasonFieldName !== null && reasonFieldName !== undefined;

  return (
    <div
      style={{
        display: preview ? "grid" : "block",
        gridTemplateColumns: preview ? "minmax(0, 1fr) 280px" : undefined,
        gap: preview ? "var(--boop-spacing-xl)" : undefined,
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          border: "1px solid var(--boop-border)",
          borderRadius: "var(--boop-radius-md)",
          background: "var(--boop-surface)",
          padding: "var(--boop-spacing-lg)",
          display: "flex",
          flexDirection: "column",
          gap: "var(--boop-spacing-lg)",
        }}
      >
        {fields.map((f) => {
          const err = errors.find((e) => e.field === f.key);
          // FormField owns the label, the help line, the error, and the
          // aria wiring; AutoControl forwards what it hands over.
          return (
            <FormField
              key={f.key}
              id={`${idPrefix}-${f.key}`}
              label={f.label}
              description={f.help}
              error={err?.message}
            >
              <AutoControl
                value={values[f.key]}
                onChange={(v) =>
                  setValues((prev) => ({ ...prev, [f.key]: v }))
                }
                disabled={disabled}
                controlRef={(el) => {
                  controlRefs.current.set(f.key, el);
                }}
              />
            </FormField>
          );
        })}
        {reasonUsed ? (
          <label
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--boop-spacing-xs)",
            }}
          >
            <span
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
                fontWeight: 540,
              }}
            >
              Override reason
            </span>
            <textarea
              value={reason}
              disabled={disabled}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why are you overriding this value?"
              style={{
                background: "var(--boop-surface-3)",
                border: "1px solid var(--boop-border)",
                borderRadius: "var(--boop-radius-sm)",
                color: "var(--boop-fg)",
                padding: "6px 10px",
                fontSize: "var(--boop-font-size-sm)",
                minHeight: 60,
                resize: "vertical",
                fontFamily: "inherit",
                opacity: disabled ? 0.55 : 1,
              }}
            />
          </label>
        ) : null}
        {formError ? (
          <p
            role="alert"
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: 0,
            }}
          >
            ⚠ {formError}
          </p>
        ) : null}
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: "var(--boop-spacing-sm)",
          }}
        >
          <button
            type="submit"
            disabled={disabled || busy}
            style={{
              background: "var(--boop-gradient-button)",
              border: "1px solid var(--boop-accent-strong)",
              color: "var(--boop-accent-ink)",
              borderRadius: "var(--boop-radius)",
              padding: "6px 14px",
              fontSize: "var(--boop-font-size-sm)",
              fontWeight: 550,
              cursor: disabled || busy ? "default" : "pointer",
              opacity: disabled || busy ? 0.6 : 1,
              boxShadow: "var(--boop-shadow-sm), inset 0 1px rgba(255,255,255,0.14)",
              fontFamily: "inherit",
            }}
          >
            {submitLabel}
          </button>
        </div>
      </form>
      {preview ? (
        <aside
          style={{
            borderLeft: preview ? "1px solid var(--boop-border)" : undefined,
            paddingLeft: preview ? "var(--boop-spacing-lg)" : undefined,
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {preview}
        </aside>
      ) : null}
    </div>
  );
}
