"use client";

import { useEffect, useState, use } from "react";
import { customSkillsSchema, type CustomSkillsDoc } from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * BOOP-282c / D4: the skills screen. The ticket's "lenses /
  * default_lens_set / custom_lenses" wording predates the
 * skills rename — the spec's names are default_skill_set +
 * custom_skills (D1). Catalog rows come from /api/skills
 * (the same source the runner's ConfigMap mounts render
 * from); toggling PATCHes default_skill_set. Custom skills
 * are {name, prompt} docs added into custom_skills.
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
  // BOOP-292 D8: the resolved skill list — tier-filtered +
  // capped, with the ceiling surfaced in the header.
  const [resolved, setResolved] = useState<Skill[]>([]);
  const [eligible, setEligible] = useState(0);
  const [plan, setPlan] = useState("solo");
  const [quota, setQuota] = useState(0);
  const [allowList, setAllowList] = useState<string[] | null>(null);
  const [customs, setCustoms] = useState<CustomSkillsDoc>([]);
  const [newName, setNewName] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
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

  // BOOP-292 D8: toggling PATCHes default_skill_set with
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

  async function addCustom() {
    const doc = [...customs, { name: newName.trim(), prompt: newPrompt }];
    const parsed = customSkillsSchema.safeParse(doc);
    if (!parsed.success) {
      setStatus({ kind: "err", text: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    setStatus(null);
    try {
      await tenantApi().patchTenantConfigField(slug, "custom_skills", parsed.data);
      setCustoms(doc);
      setNewName("");
      setNewPrompt("");
      setStatus({ kind: "ok", text: "Custom skill saved." });
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `save failed (${e.status})` : String(e) });
    }
  }

  async function removeCustom(name: string) {
    const doc = customs.filter((c) => c.name !== name);
    try {
      await tenantApi().patchTenantConfigField(slug, "custom_skills", doc);
      setCustoms(doc);
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `save failed (${e.status})` : String(e) });
    }
  }

  const activeCount = allowList === null ? resolved.length : allowList.length;
  const isEnabled = (name: string) =>
    allowList === null ? true : allowList.includes(name);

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
        <h3 style={{ margin: "0 0 0.25rem" }}>Custom skills</h3>
        <p style={{ ...muted, margin: "0 0 0.75rem" }}>
          Prompt-document overrides added to the dispatch pool. A name is required; the prompt rides to the Job verbatim.
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", maxWidth: 560 }}>
          {customs.map((c) => (
            <div key={c.name} style={{ ...item, justifyContent: "space-between" }}>
              <span>
                <strong>{c.name}</strong>
                {c.prompt ? <div style={muted}>{c.prompt.slice(0, 80)}{c.prompt.length > 80 ? "…" : ""}</div> : null}
              </span>
              <button style={button} onClick={() => void removeCustom(c.name)}>
                Remove
              </button>
            </div>
          ))}
          <div style={{ display: "grid", gridTemplateColumns: "180px minmax(0, 1fr) auto", gap: "0.5rem" }}>
            <input style={input} placeholder="skill name" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <input style={input} placeholder="prompt (optional)" value={newPrompt} onChange={(e) => setNewPrompt(e.target.value)} />
            <button style={buttonPrimary} onClick={() => void addCustom()}>
              Add
            </button>
          </div>
        </div>
      </div>

      {status ? <p style={status.kind === "ok" ? ok : err}>{status.text}</p> : null}
    </div>
  );
}
