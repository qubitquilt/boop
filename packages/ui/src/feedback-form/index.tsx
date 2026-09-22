"use client";

import { useState, type CSSProperties } from "react";
import type { components } from "@boop/api-client";

type FeedbackRequest = components["schemas"]["FeedbackRequest"];
import { z } from "zod";

export type FeedbackFinding = {
  pk: number;
  path: string;
  line?: number;
  title: string;
};

export type FeedbackFormProps = {
  /** Multi-select source rows for finding_pks. */
  findings?: FeedbackFinding[];
  onSubmit(payload: FeedbackRequest): Promise<void>;
  disabled?: boolean;
};

const CATEGORIES = ["wrong", "noisy", "missed", "outdated", "other"] as const;

const schema = z.object({
  rating: z.number().int().min(1).max(5),
  category: z.enum(CATEGORIES),
  comment: z.string().optional(),
  finding_pks: z.array(z.number()).optional(),
});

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

/** Run feedback form: rating 1–5, category enum, comment + finding multi-select, zod-validated client-side (278h). */
export function FeedbackForm({
  findings,
  onSubmit,
  disabled = false,
}: FeedbackFormProps) {
  const [rating, setRating] = useState<number | null>(null);
  const [category, setCategory] = useState<string>("");
  const [comment, setComment] = useState("");
  const [picked, setPicked] = useState<number[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (disabled || busy) return;
    const parsed = schema.safeParse({
      rating,
      category: category || undefined,
      comment: comment || undefined,
      finding_pks: picked.length ? picked : undefined,
    });
    if (!parsed.success) {
      setErrors(
        parsed.error.issues.map((i) => `${String(i.path[0])}: ${i.message}`),
      );
      return;
    }
    setErrors([]);
    setBusy(true);
    try {
      await onSubmit(parsed.data);
      setSubmitted(true);
      setRating(null);
      setCategory("");
      setComment("");
      setPicked([]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} data-testid="feedback-form">
      <label style={field}>
        <span>Rating (1–5)</span>
        <select
          value={rating ?? ""}
          disabled={disabled || busy}
          onChange={(e) =>
            setRating(e.target.value ? Number(e.target.value) : null)
          }
        >
          <option value="">Select…</option>
          {[1, 2, 3, 4, 5].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <label style={field}>
        <span>Category</span>
        <select
          value={category}
          disabled={disabled || busy}
          onChange={(e) => setCategory(e.target.value)}
        >
          <option value="">Select…</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <label style={field}>
        <span>Comment (optional)</span>
        <textarea
          rows={3}
          value={comment}
          disabled={disabled || busy}
          onChange={(e) => setComment(e.target.value)}
        />
      </label>
      {findings?.length ? (
        <fieldset style={{ ...field, border: "none", padding: 0 }}>
          <span>Affected findings (optional)</span>
          {findings.map((f) => (
            <label
              key={f.pk}
              style={{ display: "flex", gap: 6, alignItems: "center" }}
            >
              <input
                type="checkbox"
                checked={picked.includes(f.pk)}
                disabled={disabled || busy}
                onChange={(e) =>
                  setPicked((p) =>
                    e.target.checked
                      ? [...p, f.pk]
                      : p.filter((x) => x !== f.pk),
                  )
                }
              />
              <span>
                {f.path}
                {f.line ? `:${f.line}` : ""} — {f.title}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {errors.length ? (
        <div style={errorStyle}>
          {errors.map((m) => (
            <div key={m}>⚠ {m}</div>
          ))}
        </div>
      ) : null}
      {submitted ? (
        <div style={{ color: "var(--boop-status-succeeded-fg)" }}>
          Feedback submitted.
        </div>
      ) : null}
      <button type="submit" disabled={disabled || busy}>
        Submit feedback
      </button>
    </form>
  );
}
