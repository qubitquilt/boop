"use client";

import { useEffect, useState, use } from "react";
import { personaAddendumSchema, type PersonaAddendumDoc } from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";
import { PageContainer } from "@boop/ui";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-48 D7: the persona screen rework. The legacy
 * freeform blob editor is gone (the v21 data migration
 * folded it into persona_addendum.notes); the page is now
 * the persona picker (tier-filtered, description under each
 * option) plus the structured addendum editor — vocabulary
 * pairs, forbidden-terms chips, tone sliders, and the 2kB
 * notes textarea with a live count. Saving PATCHes
 * config/persona with the combined
 * {persona_id, persona_addendum} body.
 */

type Persona = {
  id: string;
  display_name: string;
  description: string;
  tier_min: string;
};

type PickerState = {
  personas: Persona[];
  plan: string;
};

const TONE_SLIDERS: { key: "humor" | "formality" | "verbosity"; label: string; levels: Record<number, string> }[] = [
  { key: "humor", label: "Humor", levels: { 0: "off", 1: "light", 2: "on" } },
  { key: "formality", label: "Formality", levels: { [-2]: "very casual", [-1]: "casual", 0: "neutral", 1: "formal", 2: "very formal" } },
  { key: "verbosity", label: "Verbosity", levels: { [-2]: "terse", [-1]: "concise", 0: "standard", 1: "detailed", 2: "very detailed" } },
];

const MAX_NOTES = 2000;

export default function PersonaSettingsPage(props: { params: Promise<{ slug: string }> }) {
  // Next.js 15: params is a Promise (adopted from main's
  // 4547f7c during the merge).
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [picker, setPicker] = useState<PickerState>({ personas: [], plan: "solo" });
  const [personaId, setPersonaId] = useState<string>("");
  const [addendum, setAddendum] = useState<PersonaAddendumDoc>({});
  const [vocabFrom, setVocabFrom] = useState("");
  const [vocabTo, setVocabTo] = useState("");
  const [chipDraft, setChipDraft] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [pickerData, config] = await Promise.all([
          tenantApi().tenantPersonas(slug),
          tenantApi().tenantConfig(slug),
        ]);
        if (!alive) return;
        setPicker({ personas: pickerData.personas ?? [], plan: pickerData.plan ?? "solo" });
        setPersonaId((config as { persona_id?: string }).persona_id ?? "");
        const raw = (config as { persona_addendum?: unknown }).persona_addendum;
        if (raw && typeof raw === "object") {
          setAddendum(raw as PersonaAddendumDoc);
        }
      } catch (err) {
        if (alive) setLoadError(err instanceof BoopApiError ? `load failed (${err.status})` : String(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  function patchAddendum(patch: Partial<PersonaAddendumDoc>) {
    setAddendum((prev) => ({ ...prev, ...patch }));
    setSaved(false);
  }

  function addVocabPair() {
    if (!vocabFrom.trim() || !vocabTo.trim()) return;
    patchAddendum({
      vocabulary_overrides: [...(addendum.vocabulary_overrides ?? []), { from: vocabFrom.trim(), to: vocabTo.trim() }],
    });
    setVocabFrom("");
    setVocabTo("");
  }

  function addTerm() {
    const term = chipDraft.trim();
    if (!term) return;
    const existing = addendum.forbidden_terms ?? [];
    if (existing.includes(term)) return;
    patchAddendum({ forbidden_terms: [...existing, term] });
    setChipDraft("");
  }

  function removeTerm(term: string) {
    patchAddendum({ forbidden_terms: (addendum.forbidden_terms ?? []).filter((t) => t !== term) });
  }

  const notesLen = (addendum.notes ?? "").length;
  const notesOver = notesLen > MAX_NOTES;

  async function save() {
    setServerError(null);
    setSaved(false);
    const parsed = personaAddendumSchema.safeParse(addendum);
    if (!parsed.success) {
      setServerError(parsed.error.issues[0]?.message ?? "addendum is not valid");
      return;
    }
    try {
      await tenantApi().patchTenantConfigField(slug, "persona", {
        persona_id: personaId || null,
        persona_addendum: addendum,
      });
      setSaved(true);
    } catch (err) {
      if (err instanceof BoopApiError) {
        setServerError(err.param?.message ?? `save failed (${err.status})`);
      } else {
        setServerError(String(err));
      }
    }
  }

  return (
    // auto-fit, not two fixed tracks: the live preview sits beside
  // the form on desktop and stacks under it once the pane narrows,
  // with no breakpoint to keep in sync.
  <PageContainer gap="gap-6">
      <section>
        <h3 style={{ margin: "0 0 0.5rem" }}>Persona</h3>
        <p style={{ margin: "0 0 1rem", fontSize: "0.875rem", color: "var(--boop-fg-muted)" }}>
          The voice every review runs under. Options are filtered to your {picker.plan} plan.
        </p>
        {loadError ? <p role="alert">{loadError}</p> : null}
        <div role="radiogroup" aria-label="Persona">
          {picker.personas.map((p) => (
            <label
              key={p.id}
              style={{
                display: "block",
                border: personaId === p.id ? "2px solid var(--boop-accent)" : "1px solid var(--boop-border)",
                borderRadius: "var(--boop-radius-md, 8px)",
                padding: "0.75rem",
                marginBottom: "0.5rem",
                cursor: "pointer",
              }}
            >
              <input
                type="radio"
                name="persona"
                value={p.id}
                checked={personaId === p.id}
                onChange={() => {
                  setPersonaId(p.id);
                  setSaved(false);
                }}
              />{" "}
              <strong>{p.display_name}</strong>
              <div style={{ fontSize: "0.875rem", color: "var(--boop-fg-muted)", marginTop: "0.25rem" }}>
                {p.description}
              </div>
            </label>
          ))}
        </div>
      </section>

      <section>
        <h3 style={{ margin: "0 0 0.5rem" }}>Addendum</h3>
        <p style={{ margin: "0 0 1rem", fontSize: "0.875rem", color: "var(--boop-fg-muted)" }}>
          Organization-specific guidance layered on top. The persona honors only the slots it declares; the hard rules are never overridden.
        </p>

        <fieldset style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius)", marginBottom: "0.75rem" }}>
          <legend>Vocabulary overrides</legend>
          {(addendum.vocabulary_overrides ?? []).map((v, i) => (
            <div key={i} style={{ margin: "0.25rem 0" }}>
              use <code>{v.to}</code> instead of <code>{v.from}</code>{" "}
              <button type="button" onClick={() => patchAddendum({ vocabulary_overrides: (addendum.vocabulary_overrides ?? []).filter((_, j) => j !== i) })}>
                remove
              </button>
            </div>
          ))}
          <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.5rem" }}>
            <input
              placeholder="from"
              aria-label="Term to replace (from)"
              value={vocabFrom}
              onChange={(e) => setVocabFrom(e.target.value)}
              style={{ flex: 1 }}
            />
            <input
              placeholder="to"
              aria-label="Replacement word (to)"
              value={vocabTo}
              onChange={(e) => setVocabTo(e.target.value)}
              style={{ flex: 1 }}
            />
            <button type="button" onClick={addVocabPair}>
              add
            </button>
          </div>
        </fieldset>

        <fieldset style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius)", marginBottom: "0.75rem" }}>
          <legend>Forbidden terms</legend>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.25rem", marginBottom: "0.5rem" }}>
            {(addendum.forbidden_terms ?? []).map((t) => (
              <span key={t} style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius-sm)", padding: "0.1rem 0.5rem", fontSize: "0.875rem" }}>
                {t}{" "}
                <button type="button" aria-label={`remove ${t}`} onClick={() => removeTerm(t)}>
                  ×
                </button>
              </span>
            ))}
          </div>
          <input
            placeholder="add a term…"
            aria-label="Add a forbidden term"
            value={chipDraft}
            onChange={(e) => setChipDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addTerm();
              }
            }}
          />
        </fieldset>

        <fieldset style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius)", marginBottom: "0.75rem" }}>
          <legend>Tone sliders</legend>
          {TONE_SLIDERS.map((s) => {
            const current = addendum.tone_sliders?.[s.key] ?? 0;
            const min = s.key === "humor" ? 0 : -2;
            return (
              <label key={s.key} style={{ display: "block", margin: "0.4rem 0" }}>
                {s.label}: <strong>{s.levels[current] ?? current}</strong>
                <input
                  type="range"
                  min={min}
                  max={2}
                  step={1}
                  value={current}
                  onChange={(e) =>
                    patchAddendum({
                      tone_sliders: { ...(addendum.tone_sliders ?? {}), [s.key]: Number(e.target.value) },
                    })
                  }
                  style={{ width: "100%" }}
                />
              </label>
            );
          })}
        </fieldset>

        <fieldset style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius)", marginBottom: "0.75rem" }}>
          <legend>Naming conventions</legend>
          <input
            value={addendum.naming_conventions ?? ""}
            onChange={(e) => patchAddendum({ naming_conventions: e.target.value })}
            style={{ width: "100%" }}
            placeholder="e.g. use camelCase for test helpers"
            aria-label="Naming conventions"
          />
        </fieldset>

        <fieldset style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius)", marginBottom: "0.75rem" }}>
          <legend>
            Notes{" "}
            <span style={{ float: "right", color: notesOver ? "var(--boop-blocking)" : "inherit" }}>
              {notesLen}/{MAX_NOTES}
            </span>
          </legend>
          <textarea
            value={addendum.notes ?? ""}
            onChange={(e) => patchAddendum({ notes: e.target.value })}
            rows={4}
            style={{ width: "100%" }}
            aria-label="Notes"
          />
        </fieldset>

        {serverError ? (
          <p role="alert" style={{ color: "#c00" }}>
            {serverError}
          </p>
        ) : null}
        {saved ? <p style={{ color: "var(--boop-status-succeeded-fg, #1a6b3c)" }}>Saved — the next runner Job picks it up.</p> : null}
        <button type="button" onClick={save} disabled={notesOver}>
          Save persona
        </button>
      </section>
    </PageContainer>
  );
}
