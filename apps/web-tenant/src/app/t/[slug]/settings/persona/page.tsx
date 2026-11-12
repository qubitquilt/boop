"use client";

import { useEffect, useState, use } from "react";
import {
  personaAddendumSchema,
  type PersonaAddendumDoc,
} from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Input,
  Label,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  XIcon,
} from "@boop/ui";
import { cn } from "@boop/ui/lib/utils";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-48 D7: the persona screen rework. The legacy
 * freeform blob editor is gone (the v21 data migration
 * folded it into persona_addendum.notes); the page is now
 * the persona picker (tier-filtered, description under each
 * option) plus the structured addendum editor: vocabulary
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

const TONE_SLIDERS: {
  key: "humor" | "formality" | "verbosity";
  label: string;
  levels: Record<number, string>;
}[] = [
  { key: "humor", label: "Humor", levels: { 0: "off", 1: "light", 2: "on" } },
  {
    key: "formality",
    label: "Formality",
    levels: {
      [-2]: "very casual",
      [-1]: "casual",
      0: "neutral",
      1: "formal",
      2: "very formal",
    },
  },
  {
    key: "verbosity",
    label: "Verbosity",
    levels: {
      [-2]: "terse",
      [-1]: "concise",
      0: "standard",
      1: "detailed",
      2: "very detailed",
    },
  },
];

const MAX_NOTES = 2000;

export default function PersonaSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [picker, setPicker] = useState<PickerState>({
    personas: [],
    plan: "solo",
  });
  const [personaId, setPersonaId] = useState<string>("");
  const [addendum, setAddendum] = useState<PersonaAddendumDoc>({});
  const [vocabFrom, setVocabFrom] = useState("");
  const [vocabTo, setVocabTo] = useState("");
  const [chipDraft, setChipDraft] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [pickerData, config] = await Promise.all([
          tenantApi().tenantPersonas(slug),
          tenantApi().tenantConfig(slug),
        ]);
        if (!alive) return;
        setPicker({
          personas: pickerData.personas ?? [],
          plan: pickerData.plan ?? "solo",
        });
        setPersonaId((config as { persona_id?: string }).persona_id ?? "");
        const raw = (config as { persona_addendum?: unknown }).persona_addendum;
        if (raw && typeof raw === "object") {
          setAddendum(raw as PersonaAddendumDoc);
        }
        setLoadState("ready");
      } catch {
        if (alive) {
          setLoadError(
            "We could not load the saved persona settings. Reload before editing.",
          );
          setLoadState("failed");
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  function patchAddendum(patch: Partial<PersonaAddendumDoc>) {
    setAddendum((prev) => ({ ...prev, ...patch }));
    setSaved(false);
    setServerError(null);
  }

  function addVocabPair() {
    if (!vocabFrom.trim() || !vocabTo.trim()) return;
    patchAddendum({
      vocabulary_overrides: [
        ...(addendum.vocabulary_overrides ?? []),
        { from: vocabFrom.trim(), to: vocabTo.trim() },
      ],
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
    patchAddendum({
      forbidden_terms: (addendum.forbidden_terms ?? []).filter(
        (t) => t !== term,
      ),
    });
  }

  const notesLen = (addendum.notes ?? "").length;
  const notesOver = notesLen > MAX_NOTES;

  async function save() {
    if (loadState !== "ready" || saving) return;
    setServerError(null);
    setSaved(false);
    const parsed = personaAddendumSchema.safeParse(addendum);
    if (!parsed.success) {
      setServerError(
        parsed.error.issues[0]?.message ?? "addendum is not valid",
      );
      return;
    }
    setSaving(true);
    try {
      await tenantApi().patchTenantConfigField(slug, "persona", {
        persona_id: personaId || null,
        persona_addendum: addendum,
      });
      setSaved(true);
    } catch (err) {
      if (err instanceof BoopApiError) {
        setServerError(
          err.param?.message ??
            "We could not save the persona settings. Try again.",
        );
      } else {
        setServerError("We could not save the persona settings. Try again.");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <PageContainer gap="gap-6">
      {loadState === "loading" ? <Skeleton className="h-72 w-full" /> : null}
      {loadState === "failed" ? (
        <Alert variant="destructive">
          <AlertTitle>Saved persona settings could not be loaded</AlertTitle>
          <AlertDescription>{loadError}</AlertDescription>
          <Button
            variant="secondary"
            size="sm"
            className="col-start-2 mt-2 w-fit"
            onClick={() => window.location.reload()}
          >
            Reload settings
          </Button>
        </Alert>
      ) : null}
      {loadState === "ready" ? (
        <>
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Review persona"
                subtitle={`Choose the review voice available on your ${picker.plan} plan.`}
              />
            }
          >
            <div
              role="radiogroup"
              aria-label="Persona"
              className="grid grid-cols-1 gap-2 lg:grid-cols-2"
            >
              {picker.personas.map((p) => {
                const selected = personaId === p.id;
                return (
                  <label
                    key={p.id}
                    aria-label={p.display_name}
                    className={cn(
                      "block cursor-pointer rounded-sm border p-3 transition-colors",
                      selected
                        ? "border-primary bg-accent/40"
                        : "border-border hover:bg-accent/20",
                    )}
                  >
                    <span className="flex items-start gap-2.5">
                      <input
                        type="radio"
                        name="persona"
                        value={p.id}
                        checked={selected}
                        onChange={() => {
                          setPersonaId(p.id);
                          setSaved(false);
                          setServerError(null);
                        }}
                        className="mt-1 accent-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring"
                      />
                      <span className="min-w-0">
                        <strong className="text-sm font-medium text-foreground">
                          {p.display_name}
                        </strong>
                        <span className="mt-1 block text-sm leading-relaxed text-muted-foreground">
                          {p.description}
                        </span>
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </Surface>

          <Surface
            header={
              <SurfaceHeaderTitle
                title="Team-specific guidance"
                subtitle="Add vocabulary, tone, and constraints on top of the selected persona."
              />
            }
          >
            <fieldset className="mb-3 rounded-md border p-3">
              <legend className="px-1 text-sm font-medium">
                Vocabulary overrides
              </legend>
              {(addendum.vocabulary_overrides ?? []).map((v, i) => (
                <div
                  key={i}
                  className="flex flex-wrap items-center gap-2 py-1 text-sm"
                >
                  <span>
                    use{" "}
                    <code className="font-mono text-foreground">{v.to}</code>{" "}
                    instead of{" "}
                    <code className="font-mono text-foreground">{v.from}</code>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      patchAddendum({
                        vocabulary_overrides: (
                          addendum.vocabulary_overrides ?? []
                        ).filter((_, j) => j !== i),
                      })
                    }
                  >
                    remove
                  </Button>
                </div>
              ))}
              <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                <div className="flex flex-col gap-1">
                  <Label
                    htmlFor="vocab-from"
                    className="text-xs text-muted-foreground"
                  >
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
                  <Label
                    htmlFor="vocab-to"
                    className="text-xs text-muted-foreground"
                  >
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
              <legend className="px-1 text-sm font-medium">
                Forbidden terms
              </legend>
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
                          tone_sliders: {
                            ...(addendum.tone_sliders ?? {}),
                            [s.key]: Number(e.target.value),
                          },
                        })
                      }
                      className="mt-1 w-full accent-primary"
                    />
                  </label>
                );
              })}
            </fieldset>

            <fieldset className="mb-3 rounded-md border p-3">
              <legend className="px-1 text-sm font-medium">
                Naming conventions
              </legend>
              <Input
                value={addendum.naming_conventions ?? ""}
                onChange={(e) =>
                  patchAddendum({ naming_conventions: e.target.value })
                }
                placeholder="e.g. use camelCase for test helpers"
                aria-label="Naming conventions"
              />
            </fieldset>

            <fieldset className="mb-3 rounded-md border p-3">
              <legend className="px-1 text-sm font-medium">
                Notes{" "}
                <span
                  className={cn(
                    "float-right text-xs",
                    notesOver ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {notesLen}/{MAX_NOTES}
                </span>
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
              <p
                role="status"
                className="mb-3 text-sm text-status-succeeded-fg"
              >
                Saved. New review jobs will use this persona.
              </p>
            ) : null}
            <Button
              variant="primary"
              onClick={save}
              disabled={notesOver || saving}
            >
              {saving ? "Saving…" : "Save persona"}
            </Button>
          </Surface>
        </>
      ) : null}
    </PageContainer>
  );
}
