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

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1.5rem", maxWidth: 760 };
const list: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: "0.5rem" };
const item: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "0.5rem 0.7rem",
  display: "flex",
  gap: "0.5rem",
  alignItems: "center",
  fontSize: "0.85rem",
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
  fontSize: "0.8rem",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.8rem" };
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.85rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.85rem" };

type Skill = { id: string; title: string };

export default function SkillsSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [catalog, setCatalog] = useState<Skill[]>([]);
  const [enabled, setEnabled] = useState<Set<string>>(new Set());
  const [customs, setCustoms] = useState<CustomSkillsDoc>([]);
  const [newName, setNewName] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [skills, config] = await Promise.all([tenantApi().listSkills(), tenantApi().tenantConfig(slug)]);
        if (!alive) return;
        setCatalog(skills.skills);
        setEnabled(new Set(config.default_skill_set ?? []));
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

  async function toggle(id: string) {
    const next = new Set(enabled);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setEnabled(next);
    await patchSkillSet([...next].sort());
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

  return (
    <div style={page}>
      <div>
        <h3 style={{ margin: "0 0 0.25rem" }}>Review skills</h3>
        <p style={{ ...muted, margin: "0 0 0.75rem" }}>
          The dispatch panel the next runner Job draws from. The catalog is the runner&apos;s mounted set; disabling a
          skill means the next Job skips that lens entirely.
        </p>
        {loadError ? <p role="alert">{loadError}</p> : null}
        <div style={list}>
          {catalog.map((s) => (
            <label key={s.id} style={item}>
              <input type="checkbox" checked={enabled.has(s.id)} onChange={() => void toggle(s.id)} />
              <span title={s.id}>{s.title}</span>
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
