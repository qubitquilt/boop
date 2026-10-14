"use client";

import { useEffect, useState, use } from "react";
import { customSkillsSchema, MAX_CUSTOM_SKILLS, type CustomSkillDoc, type CustomSkillsDoc } from "@/lib/config-schemas";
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
  const [customs, setCustoms] = useState<CustomSkillsDoc>([]);
  const [newName, setNewName] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  // BOOP-341: blank means "inherit" — the lens falls back to the
  // tenant's models document and then the runner default.
  const [newModel, setNewModel] = useState("");
  const [newTemperature, setNewTemperature] = useState("");
  // Per-lens edit buffer, keyed by lens name. Absent = no pending edit.
  const [edits, setEdits] = useState<Record<string, CustomSkillDoc>>({});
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
  // temperature. The blank model/temperature inputs mean "inherit",
  // so they are omitted from the document rather than sent as "".
  function lensFrom(name: string, prompt: string, model: string, temperature: string): CustomSkillDoc {
    const lens: CustomSkillDoc = { name: name.trim(), prompt: prompt.trim() };
    if (model.trim() !== "") lens.model = model.trim();
    const t = Number(temperature);
    if (temperature.trim() !== "" && Number.isFinite(t)) lens.temperature = t;
    return lens;
  }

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

  async function addCustom() {
    const ok = await saveLenses(
      [...customs, lensFrom(newName, newPrompt, newModel, newTemperature)],
      "Lens saved.",
    );
    if (!ok) return;
    setNewName("");
    setNewPrompt("");
    setNewModel("");
    setNewTemperature("");
  }

  async function removeCustom(name: string) {
    await saveLenses(customs.filter((c) => c.name !== name), `Removed ${name}.`);
    setEdits((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
  }

  async function saveEdit(name: string) {
    const edit = edits[name];
    if (!edit) return;
    const next = customs.map((c) => (c.name === name ? edit : c));
    if (await saveLenses(next, `Saved ${name}.`)) {
      setEdits((prev) => {
        const rest = { ...prev };
        delete rest[name];
        return rest;
      });
    }
  }

  const editOf = (lens: CustomSkillDoc): CustomSkillDoc => edits[lens.name] ?? lens;
  const temperatureText = (lens: CustomSkillDoc) =>
    typeof lens.temperature === "number" ? String(lens.temperature) : "";

  const activeCount = allowList === null ? resolved.length : allowList.length;
  const isEnabled = (name: string) =>
    allowList === null ? true : allowList.includes(name);
  // BOOP-341: authored lenses share the tenant's dispatch quota
  // with the catalog panel, and the runner dispatches the panel in
  // order — defaults first, then lenses in the order listed. Say so
  // plainly rather than letting a tenant wonder why their lens
  // stopped running.
  const overCeiling = quota > 0 && customs.length >= quota;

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
        {overCeiling ? (
          <p style={{ ...warn, margin: "0 0 0.75rem" }}>
            {plan} dispatches at most {quota} lenses per review. Your lenses share that ceiling with the catalog
            skills above and are dispatched last, so lenses past position {quota} will not run.
          </p>
        ) : null}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", maxWidth: 720 }}>
          {customs.map((c) => {
            const draft = editOf(c);
            const dirty = draft !== c;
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
                      <button style={buttonPrimary} onClick={() => void saveEdit(c.name)}>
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
                    value={draft.model ?? ""}
                    onChange={(e) => {
                      const v = e.target.value;
                      setEdits((prev) => {
                        const next = { ...prev };
                        const base = prev[c.name] ?? c;
                        next[c.name] = v.trim() === "" ? { ...base, model: undefined } : { ...base, model: v };
                        return next;
                      });
                    }}
                  />
                  <input
                    style={input}
                    inputMode="decimal"
                    placeholder="temp 0–2"
                    value={temperatureText(draft)}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setEdits((prev) => {
                        const next = { ...prev };
                        const base = prev[c.name] ?? c;
                        const t = Number(raw);
                        next[c.name] =
                          raw.trim() === "" || !Number.isFinite(t)
                            ? { ...base, temperature: undefined }
                            : { ...base, temperature: t };
                        return next;
                      });
                    }}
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
            {customs.length} of {MAX_CUSTOM_SKILLS} lenses authored.
          </p>
        </div>
      </div>

      {status ? <p style={status.kind === "ok" ? ok : err}>{status.text}</p> : null}
    </div>
  );
}
