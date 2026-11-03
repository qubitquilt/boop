"use client";

import { useEffect, useState, use } from "react";
import {
  customLensListSchema,
  MAX_CUSTOM_LENSES,
  type CustomLens,
  type CustomLensDoc,
} from "@/lib/config-schemas";
import {
  isDraftDirty,
  lensWriteRefusal,
  mergeLensDraft,
  renderedDraft,
  type LensDraft,
} from "@/lib/lens-draft";
import { BoopApiError, tenantApi } from "@/lib/client-api";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-39 / D4: the skills screen. The ticket's "lenses /
 * default_lens_set / custom_lenses" wording predates the
 * skills rename — the spec's names are default_skill_set +
 * custom_skills (D1). Catalog rows come from /api/skills
 * (the same source the runner's ConfigMap mounts render
 * from); toggling PATCHes default_skill_set. Custom skills
 * are the tenant-authored lenses of BOOP-341: {name, prompt}
 * plus an optional per-lens model / temperature.
 */

const list: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 220px), 1fr))",
  gap: "0.5rem",
};
const item: React.CSSProperties = {
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "0.5rem 0.7rem",
  display: "flex",
  gap: "0.5rem",
  alignItems: "center",
  fontSize: "0.875rem",
};
const input: React.CSSProperties = {
  padding: "0.3rem 0.5rem",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-bg)",
  color: "var(--boop-fg)",
  width: "100%",
  boxSizing: "border-box",
  fontFamily: "ui-monospace, monospace",
  fontSize: "0.875rem",
};
type Skill = {
  name: string;
  display_name: string;
  description: string;
  tier_min: string;
  enabled: boolean;
};

export default function SkillsSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  // BOOP-49 D8: the resolved skill list — tier-filtered +
  // capped, with the ceiling surfaced in the header.
  const [resolved, setResolved] = useState<Skill[]>([]);
  const [eligible, setEligible] = useState(0);
  const [plan, setPlan] = useState("solo");
  const [quota, setQuota] = useState(0);
  const [allowList, setAllowList] = useState<string[] | null>(null);
  const [customs, setCustoms] = useState<CustomLensDoc>([]);
  // BOOP-341: every write on this screen PATCHes a bare array, and the
  // receiver merge-patches — which, per RFC 7396, REPLACES an array
  // target wholesale rather than merging it. So a write issued from
  // unloaded state is not an edit, it is a delete: `customs` defaults
  // to [] and only the successful fetch replaces it, so one Add after
  // a failed load would overwrite every authored lens with a
  // one-element array and report success. Writes are gated on the load
  // having actually completed, and that gate is the only thing
  // standing between a transient fetch error and silent data loss.
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const canEdit = loadState === "ready";
  // BOOP-341: the add form and the per-row editors hold their pending
  // input in the SAME shape (LensDraft — raw text, not parsed
  // numbers) so a new override field lands in one place rather than
  // two. `newName` / `newPrompt` are the identity of the lens being
  // authored; the overrides live in `newDraft`.
  //
  // Raw text is load-bearing, not cosmetic: a numeric round-trip on
  // every keystroke cannot hold a decimal point (typing "0.7" would
  // render "0", then read the next digit as "07"). The string is what
  // the user sees; the number is derived once, at save.
  const [newName, setNewName] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [newDraft, setNewDraft] = useState<LensDraft>({
    model: "",
    temperature: "",
  });
  // Per-lens edit buffer, keyed by lens name. Absent = no pending edit.
  const [drafts, setDrafts] = useState<Record<string, LensDraft>>({});
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // BOOP-475: one config write at a time. Both save paths PATCH a whole
  // field, so two clicks racing each other do not just duplicate a
  // request — the later response decides what the status line says,
  // even when the earlier one is the failure.
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoadState("loading");
    setLoadError(null);
    (async () => {
      try {
        const [list, config] = await Promise.all([
          tenantApi().tenantSkills(slug),
          tenantApi().tenantConfig(slug),
        ]);
        if (!alive) return;
        setResolved(list.skills ?? []);
        setEligible(list.eligible_count ?? 0);
        setPlan(list.plan ?? "solo");
        setQuota(list.quota ?? 0);
        setAllowList(config.default_skill_set ?? null);
        // A present-but-not-an-array `custom_skills` breaks the shape
        // the receiver enforces. Guessing [] and then letting a write
        // follow is exactly the erase path, so refuse the screen
        // instead of defaulting it.
        //
        // An array is still parsed, not cast: `ready` is the state
        // that makes writes safe, so it has to hold something the
        // schema accepts. A cast would let a document that fails
        // `customLensListSchema` reach `ready`, and the first write
        // would then fail with a whole-document error naming no row —
        // whereas a refused load says exactly what could not be read.
        if (
          config.custom_skills === undefined ||
          config.custom_skills === null
        ) {
          setCustoms([]);
        } else if (Array.isArray(config.custom_skills)) {
          const parsed = customLensListSchema.safeParse(
            config.custom_skills as unknown as unknown[],
          );
          if (!parsed.success) {
            setLoadError(
              `saved lenses could not be read (${parsed.error.issues[0]?.message ?? "invalid shape"})`,
            );
            setLoadState("failed");
            return;
          }
          setCustoms(parsed.data);
        } else {
          setLoadError("custom lenses could not be read");
          setLoadState("failed");
          return;
        }
        setLoadState("ready");
      } catch (e) {
        if (!alive) return;
        setLoadError(
          e instanceof BoopApiError && e.status === 403
            ? "You no longer have permission to manage review skills. Ask a workspace admin to check your role."
            : "We could not load the saved review skills. Reload before editing.",
        );
        setLoadState("failed");
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  // The refusal every write shares, decided in lib/lens-draft so the
  // gate is testable without a browser. Parameterized by the at-risk
  // artifact: two different stored things sit behind this guard, and a
  // message naming lenses would be wrong on the skill-set path.
  const refuseUnloaded = (artifact: string) => {
    const refusal = lensWriteRefusal(loadState, artifact);
    if (refusal === null) return null;
    setStatus({ kind: "err", text: refusal });
    return refusal;
  };

  async function patchSkillSet(next: string[]): Promise<boolean> {
    if (!canEdit) {
      refuseUnloaded("Your saved skill set");
      return false;
    }
    if (saving) return false;
    setStatus(null);
    setSaving(true);
    try {
      await tenantApi().patchTenantConfigField(slug, "default_skill_set", next);
      setStatus({ kind: "ok", text: "Saved." });
      return true;
    } catch (e) {
      setStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not save the selected skills. Try again.",
      });
      return false;
    } finally {
      setSaving(false);
    }
  }

  // BOOP-49 D8: toggling PATCHes default_skill_set with
  // skill names. A null allow-list means "the classifier
  // decides"; the first toggle materializes the full
  // eligible set minus the toggled one.
  //
  // State moves only on success, matching the lens paths: `toggle`
  // used to set `allowList` before the guard could refuse, which left
  // the checkbox moved with no write behind it.
  async function toggle(name: string) {
    const current = allowList ?? resolved.map((s) => s.name);
    const next = new Set(current);
    if (next.has(name)) {
      next.delete(name);
    } else {
      next.add(name);
    }
    const nextList = [...next].sort();
    if (await patchSkillSet(nextList)) setAllowList(nextList);
  }

  // BOOP-341: a lens is {name, prompt} plus an optional model /
  // temperature. The model and temperature boxes hold raw strings;
  // blank means "inherit", so the key is omitted rather than sent
  // as "". A non-numeric temperature is an ERROR, not a silent
  // omit — this is B1/F1 from the review, pinned in lib/lens-draft.
  //
  // One PATCH path for every write below: validate the whole array
  // (a PATCH replaces it wholesale, so a bad row anywhere fails the
  // whole save) and only then update local state.
  //
  // The `canEdit` guard is the load gate, not a UI nicety: this
  // function is what releases a wholesale-replace PATCH, so running it
  // against a `customs` that was never loaded erases the stored array.
  async function saveLenses(doc: CustomLensDoc, okText: string) {
    if (!canEdit) {
      refuseUnloaded("Your saved lenses");
      return false;
    }
    if (saving) return false;
    const parsed = customLensListSchema.safeParse(doc);
    if (!parsed.success) {
      setStatus({
        kind: "err",
        text: parsed.error.issues.map((i) => i.message).join("; "),
      });
      return false;
    }
    setStatus(null);
    setSaving(true);
    try {
      await tenantApi().patchTenantConfigField(
        slug,
        "custom_skills",
        parsed.data,
      );
      setCustoms(parsed.data);
      setStatus({ kind: "ok", text: okText });
      return true;
    } catch (e) {
      setStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not save the custom lens. Try again.",
      });
      return false;
    } finally {
      setSaving(false);
    }
  }

  const draftFor = (lens: CustomLens): LensDraft =>
    drafts[lens.name] ?? renderedDraft(lens);
  const isDirty = (lens: CustomLens): boolean =>
    isDraftDirty(lens, draftFor(lens));

  const setDraft = (name: string, patch: Partial<LensDraft>) => {
    setDrafts((prev) => {
      const current = prev[name];
      if (current) return { ...prev, [name]: { ...current, ...patch } };
      const lens = customs.find((c) => c.name === name);
      if (!lens) return prev;
      return { ...prev, [name]: { ...renderedDraft(lens), ...patch } };
    });
  };

  const clearDraft = (name: string) =>
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });

  async function addCustom() {
    const built = mergeLensDraft(
      { name: newName.trim(), prompt: newPrompt },
      newDraft,
    );
    if (built.error) {
      setStatus({ kind: "err", text: built.error });
      return;
    }
    const ok = await saveLenses([...customs, built.lens], "Lens saved.");
    if (!ok) return;
    setNewName("");
    setNewPrompt("");
    setNewDraft({ model: "", temperature: "" });
  }

  async function removeCustom(name: string) {
    // The boolean matters: clearing the draft before knowing the save
    // happened threw away edit text for a lens that still existed when
    // the save was refused or failed.
    const ok = await saveLenses(
      customs.filter((c) => c.name !== name),
      `Removed ${name}.`,
    );
    if (!ok) return;
    clearDraft(name);
  }

  async function saveEdit(lens: CustomLens) {
    const built = mergeLensDraft(lens, draftFor(lens));
    if (built.error) {
      setStatus({ kind: "err", text: built.error });
      return;
    }
    const next = customs.map((c) => (c.name === lens.name ? built.lens : c));
    if (await saveLenses(next, `Saved ${lens.name}.`)) {
      clearDraft(lens.name);
    }
  }

  const activeCount = allowList === null ? resolved.length : allowList.length;
  const isEnabled = (name: string) =>
    allowList === null ? true : allowList.includes(name);
  // BOOP-341: authored lenses share the tenant's dispatch quota with
  // the catalog panel. The runner applies that in one place —
  // `dispatchSubStage` in `apps/runner/src/lib/workflow.ts` caps the
  // merged panel at `dispatchCeiling()` — so this boolean and the
  // warning below are a restatement of that policy, not its source.
  // If the dispatch order or the cap changes, change it there first
  // and re-check this copy. Named for what it measures (the authored
  // count reaching or passing the ceiling) rather than for the
  // ambiguous "near", which would read as "approaching but under".
  const lensesAtOrPastCeiling = quota > 0 && customs.length >= quota;

  return (
    <PageContainer gap="gap-6" maxWidth={760}>
      {loadState === "loading" ? (
        <Skeleton
          className="h-72 w-full"
          aria-busy="true"
          aria-label="Loading review skills"
        />
      ) : null}
      {loadState === "failed" ? (
        <Alert variant="destructive">
          <AlertTitle>Saved review skills could not be loaded</AlertTitle>
          <AlertDescription>
            {loadError}. Editing is disabled so a save cannot overwrite the
            stored skill set or lenses.
          </AlertDescription>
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
                title="Review skills"
                subtitle={`${activeCount} of ${eligible} enabled · limit ${quota} on the ${plan} plan`}
              />
            }
          >
            <div className="flex flex-col gap-3">
              <p className="m-0 text-sm text-muted-foreground">
                These skills form the panel new reviews can draw from. Disabled
                skills are skipped; the plan limit caps how many run.
              </p>
              <div
                style={{
                  ...list,
                  gridTemplateColumns:
                    "repeat(auto-fill, minmax(min(100%, 280px), 1fr))",
                }}
              >
                {resolved.map((s) => (
                  <label key={s.name} style={item}>
                    <input
                      type="checkbox"
                      checked={isEnabled(s.name)}
                      disabled={!canEdit || saving}
                      onChange={() => void toggle(s.name)}
                    />
                    <span>
                      <strong>{s.display_name}</strong>{" "}
                      {s.tier_min !== "solo" ? (
                        <span className="rounded-sm border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
                          {s.tier_min}+
                        </span>
                      ) : null}
                      <div className="text-sm text-muted-foreground">
                        {s.description}
                      </div>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </Surface>

          <Surface
            header={
              <SurfaceHeaderTitle
                title="Custom lenses"
                subtitle="Add a focused checklist that runs alongside the built-in skills."
              />
            }
          >
            <div className="flex flex-col gap-3">
              <p className="m-0 text-sm text-muted-foreground">
                Each lens needs a name and prompt. A blank model or temperature
                uses the runner default.
              </p>
              {lensesAtOrPastCeiling ? (
                <Alert className="mb-3">
                  <AlertTitle>Review skill limit reached</AlertTitle>
                  <AlertDescription>
                    Your custom lenses share the {quota}-skill limit with the
                    built-in skills above. Some may be skipped. Keep the custom
                    list short or disable built-in skills you do not need.
                  </AlertDescription>
                </Alert>
              ) : null}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.5rem",
                  maxWidth: 720,
                }}
              >
                {customs.map((c) => {
                  const draft = draftFor(c);
                  const dirty = isDirty(c);
                  return (
                    <div
                      key={c.name}
                      style={{
                        ...item,
                        flexDirection: "column",
                        alignItems: "stretch",
                        gap: "0.4rem",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "baseline",
                          gap: "0.5rem",
                        }}
                      >
                        <span>
                          <strong>{c.name}</strong>
                          <div className="text-sm text-muted-foreground">
                            {c.prompt.slice(0, 120)}
                            {c.prompt.length > 120 ? "…" : ""}
                          </div>
                        </span>
                        <div
                          style={{
                            display: "flex",
                            gap: "0.35rem",
                            flexShrink: 0,
                          }}
                        >
                          {dirty ? (
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={!canEdit || saving}
                              onClick={() => void saveEdit(c)}
                            >
                              Save
                            </Button>
                          ) : null}
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={!canEdit || saving}
                            onClick={() => void removeCustom(c.name)}
                          >
                            Remove
                          </Button>
                        </div>
                      </div>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns:
                            "repeat(auto-fit, minmax(min(100%, 180px), 1fr))",
                          gap: "0.5rem",
                        }}
                      >
                        <input
                          style={input}
                          aria-label={`model for ${c.name}`}
                          placeholder="model (blank = inherit)"
                          value={draft.model}
                          disabled={!canEdit || saving}
                          onChange={(e) =>
                            setDraft(c.name, { model: e.target.value })
                          }
                        />
                        <input
                          style={input}
                          aria-label={`temperature for ${c.name}`}
                          inputMode="decimal"
                          placeholder="temp 0–2"
                          value={draft.temperature}
                          disabled={!canEdit || saving}
                          onChange={(e) =>
                            setDraft(c.name, { temperature: e.target.value })
                          }
                        />
                      </div>
                    </div>
                  );
                })}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns:
                      "repeat(auto-fit, minmax(min(100%, 180px), 1fr))",
                    gap: "0.5rem",
                  }}
                >
                  <input
                    style={input}
                    aria-label="New lens name"
                    placeholder="lens name"
                    value={newName}
                    disabled={!canEdit || saving}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                  <input
                    style={input}
                    aria-label="New lens prompt"
                    placeholder="prompt (required)"
                    value={newPrompt}
                    disabled={!canEdit || saving}
                    onChange={(e) => setNewPrompt(e.target.value)}
                  />
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns:
                      "repeat(auto-fit, minmax(min(100%, 180px), 1fr))",
                    gap: "0.5rem",
                  }}
                >
                  <input
                    style={input}
                    aria-label="model for the new lens"
                    placeholder="model (blank = inherit)"
                    value={newDraft.model}
                    disabled={!canEdit || saving}
                    onChange={(e) =>
                      setNewDraft((d) => ({ ...d, model: e.target.value }))
                    }
                  />
                  <input
                    style={input}
                    aria-label="temperature for the new lens"
                    inputMode="decimal"
                    placeholder="temp 0–2"
                    value={newDraft.temperature}
                    disabled={!canEdit || saving}
                    onChange={(e) =>
                      setNewDraft((d) => ({
                        ...d,
                        temperature: e.target.value,
                      }))
                    }
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!canEdit || saving}
                    onClick={() => void addCustom()}
                  >
                    {saving ? "Saving…" : "Add"}
                  </Button>
                </div>
                <p className="m-0 text-sm text-muted-foreground">
                  {customs.length} of {MAX_CUSTOM_LENSES} lenses authored.
                </p>
              </div>
            </div>
          </Surface>

          {status ? (
            <p
              role={status.kind === "err" ? "alert" : "status"}
              className={
                status.kind === "ok"
                  ? "text-sm text-status-succeeded-fg"
                  : "text-sm text-destructive"
              }
            >
              {status.text}
            </p>
          ) : null}
        </>
      ) : null}
    </PageContainer>
  );
}
