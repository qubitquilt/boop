"use client";

import { useEffect, useState, use } from "react";
import { personaAddendumSchema, type PersonaAddendumDoc } from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Input,
  Label,
  PageContainer,
  XIcon,
} from "@boop/ui";
import { cn } from "@boop/ui/lib/utils";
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
    <PageContainer gap="gap-6">
      <section>
        <h3 className="text-lg font-semibold text-foreground">Persona</h3>
        <p className="mb-4 mt-1 text-sm text-muted-foreground">
          The voice every review runs under. Options are filtered to your {picker.plan} plan.
        </p>
        {loadError ? (
          <Alert variant="destructive">
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        ) : null}
        <div role="radiogroup" aria-label="Persona" className="flex flex-col gap-2">
          {picker.personas.map((p) => {
            const selected = personaId === p.id;
            return (
              <label
                key={p.id}
                className={cn(
                  "block cursor-pointer rounded-md border p-3 transition-colors",
                  selected ? "border-primary bg-accent/40" : "border-border hover:bg-accent/20",
                )}
              >
                <span className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="persona"
                    value={p.id}
                    checked={selected}
                    onChange={() => {
                      setPersonaId(p.id);
                      setSaved(false);
                    }}
                    className="mt-1"
                    style={{ accentColor: "var(--primary)" }}
                  />
                  <span className="min-w-0">
                    <strong className="text-sm font-medium text-foreground">{p.display_name}</strong>
                    <span className="mt-1 block text-sm text-muted-foreground">{p.description}</span>
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </section>

      <section>
        <h3 className="text-lg font-semibold text-foreground">Addendum</h3>
        <p className="mb-4 mt-1 text-sm text-muted-foreground">
          Organization-specific guidance layered on top. The persona honors only the slots it declares; the hard rules are never overridden.
        </p>

        <fieldset className="mb-3 rounded-md border p-3">
          <legend className="px-1 text-sm font-medium">Vocabulary overrides</legend>
          {(addendum.vocabulary_overrides ?? []).map((v, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2 py-1 text-sm">
              <span>
                use <code className="font-mono text-foreground">{v.to}</code> instead of{" "}
                <code className="font-mono text-foreground">{v.from}</code>
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  patchAddendum({
                    vocabulary_overrides: (addendum.vocabulary_overrides ?? []).filter(
                      (_, j) => j !== i,
                    ),
                  })
                }
              >
                remove
              </Button>
            </div>
          ))}
          <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <div className="flex flex-col gap-1">
              <Label htmlFor="vocab-from" className="text-xs text-muted-foreground">
                From
              </Label>
              <Input
                id="vocab-from"
                placeholder="from"
                aria-label="Term to replace (from)"
                value={vocabFrom}
                onChange={(e) => setVocabFrom(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="vocab-to" className="text-xs text-muted-foreground">
                To
              </Label>
              <Input
                id="vocab-to"
                placeholder="to"
                aria-label="Replacement word (to)"
                value={vocabTo}
                onChange={(e) => setVocabTo(e.target.value)}
              />
            </div>
            <Button variant="secondary" size="sm" onClick={addVocabPair}>
              add
            </Button>
          </div>
        </fieldset>

        <fieldset className="mb-3 rounded-md border p-3">
          <legend className="px-1 text-sm font-medium">Forbidden terms</legend>
          <div className="mb-2 flex flex-wrap gap-1.5">
            {(addendum.forbidden_terms ?? []).map((t) => (
              <Badge key={t} variant="outline" className="gap-1 pr-1">
                {t}
                <button
                  type="button"
                  aria-label={`remove ${t}`}
                  onClick={() => removeTerm(t)}
                  className="rounded-sm p-0.5 hover:bg-accent hover:text-accent-foreground"
                >
                  <XIcon aria-hidden />
                </button>
              </Badge>
            ))}
          </div>
          <Input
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

        <fieldset className="mb-3 rounded-md border p-3">
          <legend className="px-1 text-sm font-medium">Tone sliders</legend>
          {TONE_SLIDERS.map((s) => {
            const current = addendum.tone_sliders?.[s.key] ?? 0;
            const min = s.key === "humor" ? 0 : -2;
            return (
              <label key={s.key} className="mb-2 block text-sm">
                <span className="text-muted-foreground">{s.label}:</span>{" "}
                <strong className="font-medium text-foreground">
                  {s.levels[current] ?? current}
                </strong>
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
                  className="mt-1 w-full"
                  style={{ accentColor: "var(--primary)" }}
                />
              </label>
            );
          })}
        </fieldset>

        <fieldset className="mb-3 rounded-md border p-3">
          <legend className="px-1 text-sm font-medium">Naming conventions</legend>
          <Input
            value={addendum.naming_conventions ?? ""}
            onChange={(e) => patchAddendum({ naming_conventions: e.target.value })}
            placeholder="e.g. use camelCase for test helpers"
            aria-label="Naming conventions"
          />
        </fieldset>

        <fieldset className="mb-3 rounded-md border p-3">
          <legend className="px-1 text-sm font-medium">
            Notes <span className={cn("float-right text-xs", notesOver ? "text-destructive" : "text-muted-foreground")}>{notesLen}/{MAX_NOTES}</span>
          </legend>
          <textarea
            value={addendum.notes ?? ""}
            onChange={(e) => patchAddendum({ notes: e.target.value })}
            rows={4}
            aria-label="Notes"
            className="w-full rounded-md border bg-muted p-2 text-sm text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
        </fieldset>

        {serverError ? (
          <Alert variant="destructive" className="mb-3">
            <AlertDescription>{serverError}</AlertDescription>
          </Alert>
        ) : null}
        {saved ? (
          <p className="mb-3 text-sm text-status-succeeded-fg">
            Saved — the next runner Job picks it up.
          </p>
        ) : null}
        <Button variant="primary" onClick={save} disabled={notesOver}>
          Save persona
        </Button>
      </section>
    </PageContainer>
  );
}
