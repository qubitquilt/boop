import type { CustomLensDoc } from "./config-schemas";

/**
 * BOOP-341: the raw text of one custom lens's override boxes.
 *
 * These are strings, never numbers. The first cut round-tripped a
 * number on every keystroke, which made a decimal separator
 * untypeable — "0.7" rendered "0" after the separator and the next
 * digit read as "07" — and silently turned a non-numeric entry into
 * "inherit" while the row still reported itself dirty. The string is
 * what the user sees; the number is derived once, at save.
 */
export type LensDraft = { model: string; temperature: string };

/** The stored lens rendered into the shape the boxes hold. */
export function renderedDraft(lens: CustomLensDoc): LensDraft {
  return {
    model: lens.model ?? "",
    temperature: typeof lens.temperature === "number" ? String(lens.temperature) : "",
  };
}

/**
 * Builds the lens a draft describes.
 *
 * Blank means "inherit", so the key is omitted rather than sent as
 * "". A temperature that is present but not a number is an ERROR, not
 * a silent omit: dropping it would report a successful save for a
 * setting that never applied, which is the same saved-but-never-
 * applied shape the required-prompt rule closes on the receiver.
 *
 * On error the returned lens is the partial result and is not to be
 * saved; callers surface `error` and stop.
 */
export function lensFromDraft(
  lens: CustomLensDoc,
  draft: LensDraft,
): { lens: CustomLensDoc; error: string | null } {
  const next: CustomLensDoc = { name: lens.name, prompt: lens.prompt };
  const model = draft.model.trim();
  if (model !== "") next.model = model;

  const temperature = draft.temperature.trim();
  if (temperature !== "") {
    const t = Number(temperature);
    if (!Number.isFinite(t)) {
      return { lens: next, error: `${lens.name}: temperature must be a number between 0 and 2` };
    }
    next.temperature = t;
  }
  return { lens: next, error: null };
}

/**
 * Whether the draft holds anything the stored lens does not. Compared
 * as text so a half-typed value (or an unparseable one) still counts
 * as a pending edit — otherwise the Save button would vanish on
 * exactly the input that needs correcting.
 */
export function isDraftDirty(lens: CustomLensDoc, draft: LensDraft): boolean {
  const rendered = renderedDraft(lens);
  return draft.model !== rendered.model || draft.temperature !== rendered.temperature;
}
