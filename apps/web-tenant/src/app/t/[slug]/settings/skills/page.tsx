"use client";

import { useEffect, useState, use } from "react";
import {
  customSkillsSchema,
  MAX_CUSTOM_LENSES,
  type CustomLensDoc,
  type CustomSkillsDoc,
} from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";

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

const page: React.CSSProperties = { padding: "var(--boop-gutter)", display: "flex", flexDirection: "column", gap: "1.5rem", maxWidth: 760 };
const list: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 220px), 1fr))", gap: "0.5rem" };
const item: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "0.5rem 0.7rem",
  display: "flex",
  gap: "0.5rem",
  alignItems: "center",
  fontSize: "0.875rem",
};
const button: React.CSSProperties = {
  padding: "0.3rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
};
const buttonPrimary: React.CSSProperties = { ...button, background: "var(--boop-color-fg)", color: "var(--boop-color-bg, #fff)" };
const input: React.CSSProperties = {
  padding: "0.3rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  width: "100%",
  boxSizing: "border-box",
  fontFamily: "ui-monospace, monospace",
  fontSize: "0.875rem",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.875rem" };
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.875rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.875rem" };
const warn: React.CSSProperties = {
  color: "var(--boop-status-failed-fg, #a02020)",
  fontSize: "0.875rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  padding: "0.5rem 0.7rem",
};

type Skill = {
  name: string;
  display_name: string;
  description: string;
  tier_min: string;
  enabled: boolean;
};

/**
 * BOOP-341: the raw text of one lens's override boxes. Kept as
 * strings so a decimal point survives the keystroke that types it;
 * the number is derived once at save.
 */
type LensDraft = { model: string; temperature: string };

export default function SkillsSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  // BOOP-49 D8: the resolved skill list — tier-filtered +
  // capped, with the ceiling surfaced in the header.
  const [resolved, setResolved] = useState<Skill[]>([]);
  const [eligible, setEligible] = useState(0);
  const [plan, setPlan] = useState("solo");
  const [quota, setQuota] = useState(0);
  const [allowList, setAllowList] = useState<string[] | null>(null);
  const [customs, setCustoms] = useState<CustomSkillsDoc>([]);  const [newName, setNewName] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  // BOOP-341: blank means "inherit" — the lens falls back to the
  // tenant's models document and then the runner default.
  const [newModel, setNewModel] = useState("");
  const [newTemperature, setNewTemperature] = useState("");
  // Per-lens edit buffer, keyed by lens name. Absent = no pending
  // edit. These hold the RAW text of each box, never a parsed
  // number: a numeric round-trip on every keystroke cannot hold a
  // decimal point (typing "0.7" would render "0", then read the
  // next digit as "07"), so the string is what the user sees and
  // the number is derived once, at save.
  const [drafts, setDrafts] = useState<Record<string, LensDraft>>({});
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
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
        if (Array.isArray(config.custom_skills)) setCustoms(config.custom_skills as unknown as CustomSkillsDoc);
      } catch (e) {
        if (alive) setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  async function patchSkillSet(next: string[]) {
    setStatus(null);
    try {
      await tenantApi().patchTenantConfigField(slug, "default_skill_set", next);
      setStatus({ kind: "ok", text: "Saved." });
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `save failed (${e.status})` : String(e) });
    }
  }

  // BOOP-49 D8: toggling PATCHes default_skill_set with
  // skill names. A null allow-list means "the classifier
  // decides"; the first toggle materializes the full
  // eligible set minus the toggled one.
  async function toggle(name: string) {
    const current = allowList ?? resolved.map((s) => s.name);
    const next = new Set(current);
    if (next.has(name)) {
      next.delete(name);
    } else {
      next.add(name);
    }
    const nextList = [...next].sort();
    setAllowList(nextList);
    await patchSkillSet(nextList);
  }

  // BOOP-341: a lens is {name, prompt} plus an optional model /
  // temperature. The model and temperature boxes hold raw strings;
  // blank means "inherit", so the key is omitted rather than sent
  // as "". A non-numeric temperature is an ERROR, not a silent
  // omit — the add path used to drop it and still report a save,
  // which is the same saved-but-never-applied shape the required
  // prompt rule closes on the receiver.
  const lensFromDraft = (
    lens: CustomLensDoc,
    draft: LensDraft,
  ): { lens: CustomLensDoc; error: string | null } => {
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
  };

  // One PATCH path for every write below: validate the whole array
  // (a PATCH replaces it wholesale, so a bad row anywhere fails the
  // whole save) and only then update local state.
  async function saveLenses(doc: CustomSkillsDoc, okText: string) {
    const parsed = customSkillsSchema.safeParse(doc);
    if (!parsed.success) {
      setStatus({ kind: "err", text: parsed.error.issues.map((i) => i.message).join("; ") });
      return false;
    }
    setStatus(null);
    try {
      await tenantApi().patchTenantConfigField(slug, "custom_skills", parsed.data);
      setCustoms(parsed.data);
      setStatus({ kind: "ok", text: okText });
      return true;
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `save failed (${e.status})` : String(e) });
      return false;
    }
  }

  // The stored lens rendered into the same string shape the boxes
  // hold, so "is this row dirty" is a string comparison and not a
  // numeric one.
  const renderedDraft = (lens: CustomLensDoc): LensDraft => ({
    model: lens.model ?? "",
    temperature: typeof lens.temperature === "number" ? String(lens.temperature) : "",
  });

  const draftFor = (lens: CustomLensDoc): LensDraft => drafts[lens.name] ?? renderedDraft(lens);
  const isDirty = (lens: CustomLensDoc): boolean => {
    const draft = draftFor(lens);
    const rendered = renderedDraft(lens);
    return draft.model !== rendered.model || draft.temperature !== rendered.temperature;
  };

  const setDraft = (name: string, patch: Partial<LensDraft>) => {
    setDrafts((prev) => {
      const current = prev[name];
      if (!current) {
        const lens = customs.find((c) => c.name === name);
        if (!lens) return prev;
        return { ...prev, [name]: { ...renderedDraft(lens), ...patch } };
      }
      return { ...prev, [name]: { ...current, ...patch } };
    });
  };

  const clearDraft = (name: string) =>
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });

  async function addCustom() {
    const draft: LensDraft = { model: newModel, temperature: newTemperature };
    const built = lensFromDraft(
      { name: newName.trim(), prompt: newPrompt },
      draft,
    );
    if (built.error) {
      setStatus({ kind: "err", text: built.error });
      return;
    }
    const ok = await saveLenses([...customs, built.lens], "Lens saved.");
    if (!ok) return;
    setNewName("");
    setNewPrompt("");
    setNewModel("");
    setNewTemperature("");
  }

  async function removeCustom(name: string) {
    await saveLenses(customs.filter((c) => c.name !== name), `Removed ${name}.`);
    clearDraft(name);
  }

  async function saveEdit(lens: CustomLensDoc) {
    const built = lensFromDraft(lens, draftFor(lens));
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
  // BOOP-341: authored lenses share the tenant's dispatch quota
  // with the catalog panel — the runner dispatches the panel in
  // order, defaults first, then lenses in the order listed. This is
  // a worst case, not a per-run prediction: the catalog panel only
  // crowds lenses out when it fills the ceiling, so warn once the
  // authored count reaches the quota rather than implying a
  // specific lens will not run.
  const nearCeiling = quota > 0 && customs.length >= quota;

  return (
    <div style={page}>
      <div>
        <h3 style={{ margin: "0 0 0.25rem" }}>Review skills</h3>
        <p style={{ ...muted, margin: "0 0 0.75rem" }}>
          {activeCount} of {eligible} enabled · ceiling {quota} for {plan}. The dispatch panel the next runner Job
          draws from; a toggled-off skill is skipped entirely. Toggles beyond the ceiling do not dispatch.
        </p>
        {loadError ? <p role="alert">{loadError}</p> : null}
        <div style={{ ...list, gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 280px), 1fr))" }}>
          {resolved.map((s) => (
            <label key={s.name} style={item}>
              <input type="checkbox" checked={isEnabled(s.name)} onChange={() => void toggle(s.name)} />
              <span>
                <strong>{s.display_name}</strong>{" "}
                {s.tier_min !== "solo" ? (
                  <span style={{ ...muted, border: "1px solid var(--boop-color-border)", borderRadius: 999, padding: "0 0.4rem" }}>
                    {s.tier_min}+
                  </span>
                ) : null}
                <div style={muted}>{s.description}</div>
              </span>
            </label>
          ))}
        </div>
      </div>

      <div>
        <h3 style={{ margin: "0 0 0.25rem" }}>Custom lenses</h3>
        <p style={{ ...muted, margin: "0 0 0.75rem" }}>
          Your own review lenses. The prompt is the lens checklist and rides to the Job verbatim — it is required,
          because a lens with no prompt never runs. A model or temperature left blank inherits the runner default.
        </p>
        {nearCeiling ? (
          <p style={{ ...warn, margin: "0 0 0.75rem" }}>
            {plan} dispatches at most {quota} lenses per review, and your lenses share that ceiling with the catalog
            skills above. Lenses are dispatched last, so once the catalog panel fills the ceiling none of them run.
            Keep the authored list short, or turn catalog skills off above.
          </p>
        ) : null}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", maxWidth: 720 }}>
          {customs.map((c) => {
            const draft = draftFor(c);
            const dirty = isDirty(c);
            return (
              <div
                key={c.name}
                style={{ ...item, flexDirection: "column", alignItems: "stretch", gap: "0.4rem" }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "0.5rem" }}>
                  <span>
                    <strong>{c.name}</strong>
                    <div style={muted}>
                      {c.prompt.slice(0, 120)}
                      {c.prompt.length > 120 ? "…" : ""}
                    </div>
                  </span>
                  <div style={{ display: "flex", gap: "0.35rem", flexShrink: 0 }}>
                    {dirty ? (
                      <button style={buttonPrimary} onClick={() => void saveEdit(c)}>
                        Save
                      </button>
                    ) : null}
                    <button style={button} onClick={() => void removeCustom(c.name)}>
                      Remove
                    </button>
                  </div>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 7rem", gap: "0.5rem" }}>
                  <input
                    style={input}
                    placeholder="model (blank = inherit)"
                    value={draft.model}
                    onChange={(e) => setDraft(c.name, { model: e.target.value })}
                  />
                  <input
                    style={input}
                    inputMode="decimal"
                    placeholder="temp 0–2"
                    value={draft.temperature}
                    onChange={(e) => setDraft(c.name, { temperature: e.target.value })}
                  />
                </div>
              </div>
            );
          })}
          <div style={{ display: "grid", gridTemplateColumns: "180px minmax(0, 1fr)", gap: "0.5rem" }}>
            <input style={input} placeholder="lens name" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <input style={input} placeholder="prompt (required)" value={newPrompt} onChange={(e) => setNewPrompt(e.target.value)} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 7rem auto", gap: "0.5rem" }}>
            <input
              style={input}
              placeholder="model (blank = inherit)"
              value={newModel}
              onChange={(e) => setNewModel(e.target.value)}
            />
            <input
              style={input}
              inputMode="decimal"
              placeholder="temp 0–2"
              value={newTemperature}
              onChange={(e) => setNewTemperature(e.target.value)}
            />
            <button style={buttonPrimary} onClick={() => void addCustom()}>
              Add
            </button>
          </div>
          <p style={muted}>
            {customs.length} of {MAX_CUSTOM_LENSES} lenses authored.
          </p>
        </div>
      </div>

      {status ? <p style={status.kind === "ok" ? ok : err}>{status.text}</p> : null}
    </div>
  );
}
