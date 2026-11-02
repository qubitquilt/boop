"use client";

import { useState, type CSSProperties } from "react";

export type SecretInputProps = {
  /** Caller-supplied hint, e.g. last 4 of the key. The stored secret is never echoed. */
  fingerprint?: string;
  /** Rotation stamp, ISO. */
  rotatedAt?: string;
  onReplace?(value: string): Promise<void>;
  disabled?: boolean;
};

const box: CSSProperties = {
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius)",
  padding: "var(--boop-spacing-sm)",
  display: "inline-flex",
  flexDirection: "column",
  gap: 6,
  minWidth: 280,
  background: "var(--boop-surface-2)",
};

/** Write-only secret field: blur clears the input, typing enables replace (278e). */
export function SecretInput({
  fingerprint,
  rotatedAt,
  onReplace,
  disabled = false,
}: SecretInputProps) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const canReplace = !disabled && !busy && value.length > 0 && !!onReplace;

  const handleBlur = () => setValue("");

  const handleReplace = async () => {
    if (!onReplace || !value) return;
    setBusy(true);
    try {
      await onReplace(value);
      setValue("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={box} data-testid="secret-input">
      <div
        style={{
          display: "flex",
          gap: "var(--boop-spacing-sm)",
          alignItems: "center",
        }}
      >
        <input
          type="password"
          aria-label="New secret value"
          placeholder="••••"
          autoComplete="off"
          value={value}
          disabled={disabled || busy}
          onChange={(e) => setValue(e.target.value)}
          onBlur={handleBlur}
          style={{
            flex: 1,
            background: "var(--boop-surface-3)",
            border: "1px solid var(--boop-border)",
            borderRadius: "var(--boop-radius-sm)",
            color: "var(--boop-fg)",
            padding: "5px 9px",
            fontSize: "var(--boop-font-size-sm)",
          }}
        />
        <button
          type="button"
          disabled={!canReplace}
          // Keep focus in the field: without this, mousedown blurs the
          // input first, onBlur clears the value, and the click handler
          // sees an empty string — the Replace button can never fire.
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleReplace}
          style={{
            background: "transparent",
            border: "1px solid var(--boop-border-strong)",
            color: canReplace ? "var(--boop-fg)" : "var(--boop-fg-faint)",
            borderRadius: "var(--boop-radius-sm)",
            padding: "5px 11px",
            fontSize: "var(--boop-font-size-xs)",
            cursor: canReplace ? "pointer" : "default",
          }}
        >
          Replace
        </button>
      </div>
      <div
        style={{
          fontSize: "var(--boop-font-size-2xs)",
          color: "var(--boop-fg-faint)",
        }}
      >
        {fingerprint ? <div>fingerprint: {fingerprint}</div> : null}
        {rotatedAt ? <div>rotated at: {rotatedAt}</div> : null}
      </div>
    </div>
  );
}
