import type { CustomLens } from "./config-schemas";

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

/**
 * The write gate for a screen whose saves replace a stored value
 * wholesale.
 *
 * `ready` is the only state a write may run from. Every other state
 * returns the refusal to show, parameterized by the at-risk artifact:
 * the lens array and the skill set are different stored things behind
 * the same gate, and a message naming lenses would be wrong on the
 * second path.
 *
 * Pure, so the decision is testable without a browser. The call sites
 * in the skills page delegate to it; see the e2e spec for what that
 * does and does not pin.
 */
export type LensLoadState = "loading" | "ready" | "failed";

export function lensWriteRefusal(
  state: LensLoadState,
  artifact: string,
): string | null {
  if (state === "ready") return null;
  return `${artifact} could not be loaded, so saving is disabled to avoid overwriting it. Reload the page to try again.`;
}

/** The stored lens rendered into the shape the boxes hold. */
export function renderedDraft(lens: CustomLens): LensDraft {
  return {
    model: lens.model ?? "",
    temperature: typeof lens.temperature === "number" ? String(lens.temperature) : "",
  };
}

/**
 * Builds the lens a draft describes: the base lens plus whatever the
 * draft overrides. Named for the merge rather than for a construction
 * from the draft alone — the identity (`name`, `prompt`) and any unset
 * override come from `lens`, and only the boxes the user touched come
 * from `draft`. `mergeLensDraft(lens, draft)` reads the way that
 * actually works; the earlier `lensFromDraft` suggested the draft was
 * the sole input.
 *
 * Blank means "inherit", so the key is omitted rather than sent as
 * "". A temperature that is present but not a usable number in `[0, 2]`
 * is an ERROR, not a silent omit: dropping it would report a successful
 * save for a setting that never applied, which is the same saved-but-
 * never-applied shape the required-prompt rule closes on the receiver.
 *
 * The band is enforced here as well as in `customLensSchema`, so the
 * message is true of this function rather than a promise about a later
 * gate. The receiver rejects out-of-band values too; a direct API
 * client gets its 422 there.
 *
 * On error the returned lens is the ORIGINAL, untouched, not the
 * partial merge. Both callers check `error`, but a future caller that
 * skips it would otherwise save a lens with the temperature silently
 * dropped — a misuse that should be a no-op, not a partial write.
 */
export function mergeLensDraft(
  lens: CustomLens,
  draft: LensDraft,
): { lens: CustomLens; error: string | null } {
  const next: CustomLens = { name: lens.name, prompt: lens.prompt };
  const model = draft.model.trim();
  if (model !== "") next.model = model;

  const temperature = draft.temperature.trim();
  if (temperature !== "") {
    const t = Number(temperature);
    if (!Number.isFinite(t) || t < 0 || t > 2) {
      return { lens, error: `${lens.name}: temperature must be a number between 0 and 2` };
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
export function isDraftDirty(lens: CustomLens, draft: LensDraft): boolean {
  const rendered = renderedDraft(lens);
  return draft.model !== rendered.model || draft.temperature !== rendered.temperature;
}
