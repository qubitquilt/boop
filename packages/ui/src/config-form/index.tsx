"use client";

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { z } from "zod";

// Server error shape, same as BoopApiError.param in @boop/api-client — the
// screens rethrow that error into onSave and the form surfaces it (278d).
export type ServerFieldError = { field: string; message: string };

export type ConfigFormProps<T> = {
  schema: z.ZodType<T>;
  value: T;
  onSave(doc: T, reason?: string): Promise<void>;
  /** Admin override path: require a reason string (spec: AdminOverrideRequest). */
  reasonRequired?: boolean;
  preview?: ReactNode;
  disabled?: boolean;
  serverError?: ServerFieldError | null;
};

const field: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  marginBottom: 12,
};
const errorStyle: CSSProperties = {
  color: "var(--boop-status-failed-fg)",
  fontSize: "var(--boop-font-size-sm)",
};

type ZodIssue = { path: (string | number)[]; message: string };

function controlFor(
  value: unknown,
  onChange: (v: unknown) => void,
  disabled?: boolean,
): ReactNode {
  if (typeof value === "boolean") {
    return (
      <input
        type="checkbox"
        checked={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    );
  }
  if (typeof value === "number") {
    return (
      <input
        type="number"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    );
  }
  return (
    <textarea
      value={String(value ?? "")}
      disabled={disabled}
      rows={4}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

// Generic doc editor: string → textarea, number → input, boolean → checkbox
// per the ticket. Enum fields are rendered as selects by the screens that
// supply an options list via the value being str, screens may swap controls —
// the zod schema stays the single source of validation truth.
export function ConfigForm<T extends Record<string, unknown>>({
  schema,
  value,
  onSave,
  reasonRequired = false,
  preview,
  disabled = false,
  serverError = null,
}: ConfigFormProps<T>) {
  const [doc, setDoc] = useState<Record<string, unknown>>(value);
  const [reason, setReason] = useState("");
  const [issues, setIssues] = useState<ZodIssue[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDoc(value);
  }, [value]);

  const validate = (): T | null => {
    const result = schema.safeParse(doc);
    if (!result.success) {
      setIssues(result.error.issues as ZodIssue[]);
      return null;
    }
    setIssues([]);
    return result.data;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = validate();
    if (!parsed || disabled || saving) return;
    if (reasonRequired && !reason.trim()) return;
    setSaving(true);
    try {
      await onSave(parsed, reasonRequired ? reason.trim() : undefined);
    } finally {
      setSaving(false);
    }
  };

  const issuesFor = (k: string) =>
    issues.filter((i) => String(i.path[0]) === k);
  const mergedError = (k: string) => {
    const local = issuesFor(k).map((i) => i.message);
    if (serverError && serverError.field === k) local.push(serverError.message);
    return local;
  };

  return (
    <form
      onSubmit={handleSubmit}
      style={{ display: "flex", gap: "var(--boop-spacing-md)" }}
    >
      <div style={{ flex: 1 }}>
        {Object.entries(doc).map(([k, v]) => {
          const errs = mergedError(k);
          return (
            <label key={k} style={field} data-field={k}>
              <span>{k}</span>
              {controlFor(
                v,
                (nv) => setDoc((d) => ({ ...d, [k]: nv })),
                disabled,
              )}
              {errs.length ? (
                <span style={errorStyle}>
                  {errs.map((m, i) => (
                    <div key={i}>⚠ {m}</div>
                  ))}
                </span>
              ) : null}
            </label>
          );
        })}
        {reasonRequired ? (
          <label style={field}>
            <span>Reason (required for admin overrides)</span>
            <input
              type="text"
              value={reason}
              disabled={disabled}
              onChange={(e) => setReason(e.target.value)}
            />
            {reasonRequired && !reason.trim() ? (
              <span style={errorStyle}>
                ⚠ A reason is required to submit an override.
              </span>
            ) : null}
          </label>
        ) : null}
        {serverError && !mergedError(serverError.field).length ? (
          <div style={errorStyle}>⚠ {serverError.message}</div>
        ) : null}
        <button
          type="submit"
          disabled={disabled || saving || (reasonRequired && !reason.trim())}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
      {preview ? (
        <div
          style={{
            flex: 1,
            borderLeft: "2px solid var(--boop-color-border)",
            paddingLeft: "var(--boop-spacing-md)",
          }}
        >
          {preview}
        </div>
      ) : null}
    </form>
  );
}
