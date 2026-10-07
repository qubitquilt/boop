"use client";

import { useState, type CSSProperties, type ReactNode } from "react";

/**
 * Generic zod-driven form: per-key field stack of <label>s with one
 * auto control (checkbox for boolean, number input for number,
 * textarea for string). Field error messages in --boop-blocking
 * under the field. Optional `reason` field for admin overrides.
 * Save button at the bottom. Optional `preview` slot on the right.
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
  /** Field name for the "override reason" textarea (BOOP-279 D5). */
  reasonFieldName?: string;
  /** Per-field errors (server). */
  serverErrors?: ServerFieldError[];
  submitLabel?: string;
  /** Optional right-hand preview pane. */
  preview?: ReactNode;
  disabled?: boolean;
};

function AutoControl({
  value,
  onChange,
  hasError,
}: {
  value: unknown;
  onChange(v: unknown): void;
  hasError: boolean;
}) {
  const inputBase: CSSProperties = {
    background: "var(--boop-surface-3)",
    border: `1px solid ${hasError ? "var(--boop-blocking)" : "var(--boop-border)"}`,
    borderRadius: "var(--boop-radius-sm)",
    color: "var(--boop-fg)",
    padding: "6px 10px",
    fontSize: "var(--boop-font-size-sm)",
    width: "100%",
    boxSizing: "border-box",
    fontFamily: "inherit",
  };

  if (typeof value === "boolean") {
    return (
      <input
        type="checkbox"
        checked={value}
        onChange={(e) => onChange(e.target.checked)}
        style={{ width: 16, height: 16, accentColor: "var(--boop-accent)" }}
      />
    );
  }
  if (typeof value === "number") {
    return (
      <input
        type="number"
        value={value}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        style={inputBase}
      />
    );
  }
  // string
  return (
    <textarea
      value={value == null ? "" : String(value)}
      onChange={(e) => onChange(e.target.value)}
      style={{
        ...inputBase,
        minHeight: 70,
        resize: "vertical",
        fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
      }}
    />
  );
}

/**
 * ConfigForm — the BOOP-279 D5 primitive. Stacked fields, server-validates,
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

  const handleSubmit = async () => {
    setBusy(true);
    setErrors([]);
    try {
      await onSubmit(values, reason.trim() || null);
    } catch (e) {
      // Caller is expected to throw ServerFieldError[]; surface them.
      if (Array.isArray(e)) setErrors(e as ServerFieldError[]);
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
      <div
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
          return (
            <label
              key={f.key}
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
                {f.label}
              </span>
              <AutoControl
                value={values[f.key]}
                onChange={(v) =>
                  setValues((prev) => ({ ...prev, [f.key]: v }))
                }
                hasError={Boolean(err)}
              />
              {f.help ? (
                <span
                  style={{
                    color: "var(--boop-fg-faint)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {f.help}
                </span>
              ) : null}
              {err ? (
                <span
                  style={{
                    color: "var(--boop-blocking)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  ⚠ {err.message}
                </span>
              ) : null}
            </label>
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
              }}
            />
          </label>
        ) : null}
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: "var(--boop-spacing-sm)",
          }}
        >
          <button
            type="button"
            onClick={handleSubmit}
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
            }}
          >
            {submitLabel}
          </button>
        </div>
      </div>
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
