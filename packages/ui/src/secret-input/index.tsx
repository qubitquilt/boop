"use client";

import { useState, type CSSProperties } from "react";
import { LoaderCircleIcon } from "lucide-react";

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

// The field and the Replace button carry their states in classes: the
// write is async, so the busy state is a real state, not a label swap
// (BOOP-495). Inline colour would beat `hover:` and the states would
// never paint.
//
// The placeholder wears the house placeholder token, the same colour
// the shared Input uses. The browser's own placeholder colour is half
// transparent, and against this field it measured 3.38:1 in the light
// theme, under the 4.5:1 that WCAG 1.4.3 wants (BOOP-544).
const field =
  "flex-1 rounded-sm border border-input bg-muted px-2 py-1 text-[length:var(--boop-font-size-sm)] text-foreground " +
  "placeholder:text-text-faint " +
  "focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none " +
  "disabled:cursor-not-allowed disabled:opacity-50";

const replaceButton =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-sm border border-input bg-transparent px-3 py-1 " +
  "text-[length:var(--boop-font-size-xs)] text-foreground transition-colors " +
  "hover:bg-accent hover:text-accent-foreground active:bg-accent/70 " +
  "focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none " +
  "disabled:cursor-not-allowed disabled:opacity-50";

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
    <div style={box} data-testid="secret-input" aria-busy={busy || undefined}>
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
          className={field}
        />
        <button
          type="button"
          disabled={!canReplace}
          // Keep focus in the field: without this, mousedown blurs the
          // input first, onBlur clears the value, and the click handler
          // sees an empty string — the Replace button can never fire.
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleReplace}
          className={replaceButton}
        >
          {busy ? (
            <LoaderCircleIcon
              aria-hidden
              className="size-3.5 animate-spin motion-reduce:animate-none"
            />
          ) : null}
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
