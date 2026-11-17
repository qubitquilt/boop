"use client";

import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CheckIcon, CircleIcon, LoaderCircleIcon } from "lucide-react";

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";

/**
 * FeedbackForm — the run-feedback primitive (BOOP-35 278h).
 *
 * The shape of the finding rows and the submit payload is
 * deliberately generic so the package stays free of api-client
 * coupling; the caller is expected to map. The form takes
 * `findings` as a list of `{ pk, title, path? }` and on submit
 * emits the api-client's `FeedbackRequest` shape
 * (`{ rating, category, comment, finding_pks }`).
 *
 * Card: rating (5 dots, fills in --boop-accent), category
 * select, comment textarea, finding multi-select. Submit
 * posts; the new row appears in the list above without a
 * page reload.
 *
 * BOOP-475: `onSubmit` is the only thing that knows whether the
 * write landed, so a rejection is a failure here too. The form
 * keeps what the reader typed, says it was not submitted, and
 * never renders the success line — a caller that swallows its
 * own error (the old FeedbackTab did) cannot make this form
 * claim a save that did not happen.
 */

const CATEGORIES = [
  "wrong",
  "noisy",
  "missed",
  "outdated",
  "other",
] as const;
type Category = (typeof CATEGORIES)[number];

const CATEGORY_LABEL: Record<Category, string> = {
  wrong: "Wrong",
  noisy: "Noisy",
  missed: "Missed",
  outdated: "Outdated",
  other: "Other",
};

export type FeedbackFinding = {
  /** Stable id (used as the multi-select key). The caller maps to finding_pks on submit. */
  pk: number | string;
  title?: string;
  path?: string;
  line?: number;
};

export type FeedbackPayload = {
  rating: number;
  category: Category;
  comment?: string;
  /** Picked finding pks — the caller is responsible for any final shape conversion. */
  finding_pks?: Array<number | string>;
};

export type FeedbackFormProps = {
  findings?: FeedbackFinding[];
  /**
   * The write. A rejection means the feedback was not saved: the form
   * keeps the pending input and reports the failure instead of the
   * success line. Do not swallow the error — rethrow it after recording
   * your own message.
   */
  onSubmit(payload: FeedbackPayload): Promise<void> | void;
  disabled?: boolean;
};

const inputBase: CSSProperties = {
  background: "var(--boop-surface-3)",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm)",
  color: "var(--boop-fg)",
  padding: "6px 10px",
  fontSize: "var(--boop-font-size-sm)",
  width: "100%",
  boxSizing: "border-box",
  fontFamily: "inherit",
};

export function FeedbackForm({
  findings = [],
  onSubmit,
  disabled = false,
}: FeedbackFormProps): ReactNode {
  const [rating, setRating] = useState(0);
  const ratingRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [category, setCategory] = useState<Category>("wrong");
  const [comment, setComment] = useState("");
  const [picked, setPicked] = useState<Set<number | string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [failed, setFailed] = useState(false);

  const togglePick = (pk: number | string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(pk)) next.delete(pk);
      else next.add(pk);
      return next;
    });
  };

  const submit = async () => {
    setBusy(true);
    setSubmitted(false);
    setFailed(false);
    try {
      await onSubmit({
        rating,
        category,
        comment: comment || undefined,
        finding_pks: [...picked],
      });
      setSubmitted(true);
      setRating(0);
      setCategory("wrong");
      setComment("");
      setPicked(new Set());
    } catch {
      // The caller owns the reason (it has the receiver's message);
      // this form owns the outcome. Fields stay as typed so a retry
      // does not ask the reader to re-enter anything.
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        border: "1px solid var(--boop-border)",
        borderRadius: "var(--boop-radius-md)",
        background: "var(--boop-surface)",
        padding: "var(--boop-spacing-lg)",
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-md)",
      }}
      data-testid="feedback-form"
    >
      <div
        role="radiogroup"
        aria-label="Rating"
        style={{ display: "flex", gap: 4, alignItems: "center" }}
      >
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            ref={(el) => { ratingRefs.current[n - 1] = el; }}
            type="button"
            role="radio"
            onClick={() => setRating(n)}
            onKeyDown={(e) => {
              const next =
                e.key === "ArrowRight" || e.key === "ArrowUp"
                  ? Math.min(5, n + 1)
                  : e.key === "ArrowLeft" || e.key === "ArrowDown"
                    ? Math.max(1, n - 1)
                    : e.key === "Home"
                      ? 1
                      : e.key === "End"
                        ? 5
                        : null;
              if (next == null) return;
              e.preventDefault();
              setRating(next);
              ratingRefs.current[next - 1]?.focus();
            }}
            aria-label={`Rate ${n}`}
            aria-checked={n === rating}
            tabIndex={n === (rating || 1) ? 0 : -1}
            disabled={disabled}
            // A 28px square keeps the dot legible while giving the
            // pointer a real target; the 18px glyph alone sits under
            // the app's 28px minimum for interactive elements.
            // Interaction raises contrast instead of dimming the dot.
            className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 transition-colors focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 ${
              n <= rating
                ? "text-primary hover:text-primary/90"
                : "text-text-disabled hover:text-muted-foreground active:text-foreground"
            }`}
          >
            {/* The glyph is a lucide circle, not a bullet character: the UI font has no
                geometric-shape glyphs and drew a tofu box (BOOP-473). */}
            <CircleIcon
              aria-hidden
              className="size-4"
              fill={n <= rating ? "currentColor" : "none"}
            />
          </button>
        ))}
        <span
          aria-live="polite"
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-2xs)",
            marginLeft: 6,
          }}
        >
          {rating === 0 ? "Select a rating" : `${rating} / 5`}
        </span>
      </div>

      {/* BOOP-478: the Radix Select — the queues already use it — so the
          category is operable with the same keyboard contract as every
          other dropdown and no native control ships. */}
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span
          style={{
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-sm)",
            fontWeight: 540,
          }}
        >
          Category
        </span>
        <Select
          value={category}
          disabled={disabled}
          onValueChange={(v) => {
            if (v in CATEGORY_LABEL) setCategory(v as Category);
          }}
        >
          <SelectTrigger aria-label="Category" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {CATEGORIES.map((c) => (
                <SelectItem key={c} value={c}>
                  {CATEGORY_LABEL[c]}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span
          style={{
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-sm)",
            fontWeight: 540,
          }}
        >
          Comment
        </span>
        {/* The placeholder wears the house placeholder token, the same
            colour the shared Input uses. The browser's own placeholder
            colour is half transparent, and against this field it
            measured 3.38:1 in the light theme, under the 4.5:1 that
            WCAG 1.4.3 wants (BOOP-544). */}
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="What could be better?"
          style={{ ...inputBase, minHeight: 80, resize: "vertical" }}
          disabled={disabled}
          className="placeholder:text-text-faint focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
        />
      </label>

      {findings.length > 0 ? (
        <fieldset
          style={{
            border: "1px solid var(--boop-border-soft)",
            borderRadius: "var(--boop-radius-sm)",
            padding: "var(--boop-spacing-sm) var(--boop-spacing-md)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <legend
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-2xs)",
              padding: "0 4px",
            }}
          >
            Findings
          </legend>
          {findings.map((f) => {
            const on = picked.has(f.pk);
            const label = f.title ?? f.path ?? `Finding ${f.pk}`;
            return (
              <label
                key={f.pk}
                style={{
                  display: "flex",
                  gap: 8,
                  alignItems: "center",
                  color: "var(--boop-fg-soft)",
                  fontSize: "var(--boop-font-size-xs)",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={on}
                  disabled={disabled}
                  onChange={() => togglePick(f.pk)}
                  style={{ accentColor: "var(--boop-accent)" }}
                  className="size-3.5 focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                />
                <span style={{ flex: 1 }}>{label}</span>
              </label>
            );
          })}
        </fieldset>
      ) : null}

      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          gap: "var(--boop-spacing-sm)",
          alignItems: "center",
        }}
      >
        {submitted ? (
          <span
            data-testid="feedback-submitted"
            className="inline-flex items-center gap-1 text-[length:var(--boop-font-size-xs)] text-tier-optional"
          >
            <CheckIcon aria-hidden className="size-3.5" />
            Submitted
          </span>
        ) : null}
        {failed ? (
          // No role="alert": the caller already announces the reason in
          // its own live region, and this line states the outcome only.
          <span
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-xs)",
            }}
            data-testid="feedback-not-submitted"
          >
            Not submitted. Nothing was saved.
          </span>
        ) : null}
        <button
          type="button"
          onClick={submit}
          disabled={disabled || busy || rating === 0}
          style={{
            background: "var(--boop-gradient-button)",
            border: "1px solid var(--boop-accent-strong)",
            color: "var(--boop-accent-ink)",
            borderRadius: "var(--boop-radius)",
            padding: "6px 14px",
            fontSize: "var(--boop-font-size-sm)",
            fontWeight: 550,
            cursor:
              disabled || busy || rating === 0 ? "default" : "pointer",
            opacity: disabled || busy || rating === 0 ? 0.6 : 1,
            boxShadow:
              "var(--boop-shadow-sm), inset 0 1px rgba(255,255,255,0.14)",
            fontFamily: "inherit",
          }}
          aria-busy={busy || undefined}
          className="inline-flex items-center gap-1.5 transition-[filter] hover:brightness-105 active:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:hover:brightness-100"
        >
          {busy ? (
            <LoaderCircleIcon
              aria-hidden
              className="size-3.5 animate-spin motion-reduce:animate-none"
            />
          ) : null}
          {busy ? "Submitting…" : "Submit feedback"}
        </button>
      </div>
    </div>
  );
}
