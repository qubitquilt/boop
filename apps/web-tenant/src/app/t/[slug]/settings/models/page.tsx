"use client";

import { useEffect, useState, use } from "react";
import { modelsSchema, MODEL_STAGES, type ModelsDoc } from "@/lib/config-schemas";
import { BoopApiError, fmtUSD, tenantApi } from "@/lib/client-api";

/**
 * BOOP-282b / D6: the per-stage models screen. One row per
 * stage key (mirroring the receiver's stage vocabulary —
 * the validator accepts any non-empty stage; this list is
 * the wired set), each with a model id, temperature slider
 * and max-tokens input, a per-row test-connection button
 * (the receiver holds the OpenRouter key, never the
 * browser — D3), and a "use defaults" reset. Save patches
 * the `models` field wholesale (an array — replace, not
 * merge).
 */

const page: React.CSSProperties = { padding: "var(--boop-gutter)", display: "flex", flexDirection: "column", gap: "1rem", maxWidth: 860 };
const rowStyle: React.CSSProperties = {
  display: "grid",
  // Six fixed tracks do not fit a narrow pane: the stage name and
  // the model dropdown collide. minmax(min(100%, …)) floors each
  // track at its share of the container instead of a hard px, so
  // the row reflows down to one column on a phone rather than
  // overflowing. auto-fit drops the empty tracks.
  gridTemplateColumns:
    "repeat(auto-fit, minmax(min(100%, 140px), 1fr))",
  gap: "0.6rem",
  alignItems: "center",
};
const input: React.CSSProperties = {
  padding: "0.3rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  width: "100%",
  boxSizing: "border-box",
};
const button: React.CSSProperties = {
  padding: "0.3rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
  whiteSpace: "nowrap",
};
const buttonPrimary: React.CSSProperties = { ...button, background: "var(--boop-color-fg)", color: "var(--boop-color-bg, #fff)" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.875rem" };
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.875rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.875rem" };

type RowState = { model: string; temperature?: number; maxTokens?: number };

export default function ModelsSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [testState, setTestState] = useState<Record<string, { kind: "ok" | "err"; text: string } | "busy">>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const config = await tenantApi().tenantConfig(slug);
        if (!alive) return;
        const doc = config.models;
        if (Array.isArray(doc)) {
          const next: Record<string, RowState> = {};
          for (const entry of doc as unknown as ModelsDoc) {
            if (typeof entry === "object" && entry !== null && typeof (entry as { stage?: unknown }).stage === "string") {
              const e = entry as { stage: string; model?: string; temperature?: number; max_tokens?: number };
              next[e.stage] = { model: e.model ?? "", temperature: e.temperature, maxTokens: e.max_tokens };
            }
          }
          setRows(next);
        }
      } catch (e) {
        if (alive) setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  function setRow(stage: string, patch: Partial<RowState>) {
    setDirty(true);
    setRows((prev) => ({ ...prev, [stage]: { ...prev[stage], ...patch } }));
  }

  function resetRow(stage: string) {
    setDirty(true);
    setRows((prev) => {
      const next = { ...prev };
      delete next[stage];
      return next;
    });
  }

  async function testConnection(stage: string) {
    const model = rows[stage]?.model?.trim();
    if (!model) {
      setTestState((p) => ({ ...p, [stage]: { kind: "err", text: "pick a model first" } }));
      return;
    }
    setTestState((p) => ({ ...p, [stage]: "busy" }));
    try {
      const meta = await tenantApi().testTenantModel(slug, model);
      setTestState((p) => ({
        ...p,
        [stage]: { kind: "ok", text: `${meta.name} · ${(meta.context_length / 1000).toFixed(0)}k ctx · in ${fmtUSD(meta.prompt_cost_usd_per_mtok)}/Mtok` },
      }));
    } catch (e) {
      const text = e instanceof BoopApiError ? (e.param ? e.param.message : `probe failed (${e.status})`) : String(e);
      setTestState((p) => ({ ...p, [stage]: { kind: "err", text } }));
    }
  }

  async function save() {
    setSaveError(null);
    setSaved(false);
    const doc: ModelsDoc = Object.entries(rows)
      .filter(([, r]) => r.model || r.temperature !== undefined || r.maxTokens !== undefined)
      .map(([stage, r]) => ({
        stage,
        ...(r.model ? { model: r.model } : {}),
        ...(r.temperature !== undefined && r.temperature !== 0 ? { temperature: r.temperature } : {}),
        ...(r.maxTokens ? { max_tokens: r.maxTokens } : {}),
      }));
    const parsed = modelsSchema.safeParse(doc);
    if (!parsed.success) {
      setSaveError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      return;
    }
    try {
      await tenantApi().patchTenantConfigField(slug, "models", parsed.data);
      setSaved(true);
      setDirty(false);
    } catch (e) {
      setSaveError(e instanceof BoopApiError ? (e.param ? `${e.param.field}: ${e.param.message}` : `save failed (${e.status})`) : String(e));
    }
  }

  return (
    <div style={page}>
      <h3 style={{ margin: 0 }}>Per-stage models</h3>
      {loadError ? <p role="alert">{loadError}</p> : null}
      <p style={{ ...muted, margin: 0 }}>
        Stages left empty use the runner&apos;s built-in defaults. Temperature is 0–2; max tokens is optional.
      </p>

      <div>
        <div style={rowStyle}>
          <strong style={{ fontSize: "0.875rem" }}>Stage</strong>
          <strong style={{ fontSize: "0.875rem" }}>Model (OpenRouter id)</strong>
          <strong style={{ fontSize: "0.875rem" }}>Temperature</strong>
          <strong style={{ fontSize: "0.875rem" }}>Max tokens</strong>
          <span />
          <span />
        </div>
        {MODEL_STAGES.map((stage) => {
          const row = rows[stage];
          const test = testState[stage];
          return (
            <div key={stage} style={{ ...rowStyle, marginTop: "0.6rem" }}>
              <code style={{ fontSize: "0.875rem" }}>{stage}</code>
              <input
                style={input}
                value={row?.model ?? ""}
                placeholder="default"
                onChange={(e) => setRow(stage, { model: e.target.value })}
              />
              <input
                style={input}
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={row?.temperature ?? ""}
                placeholder="default"
                onChange={(e) => setRow(stage, { temperature: e.target.value === "" ? undefined : Number(e.target.value) })}
              />
              <input
                style={input}
                type="number"
                min={1}
                step={256}
                value={row?.maxTokens ?? ""}
                placeholder="default"
                onChange={(e) => setRow(stage, { maxTokens: e.target.value === "" ? undefined : Number(e.target.value) })}
              />
              <button style={button} onClick={() => void testConnection(stage)}>
                Test connection
              </button>
              <button style={button} onClick={() => resetRow(stage)} title="Remove the override; the runner default applies">
                Use defaults
              </button>
              {test ? (
                <div style={{ gridColumn: "2 / -1", fontSize: "0.875rem" }}>
                  {test === "busy" ? <span style={muted}>Probing OpenRouter…</span> : test.kind === "ok" ? <span style={ok}>{test.text}</span> : <span style={err}>{test.text}</span>}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div style={{ display: "flex", gap: "1rem", alignItems: "center" }}>
        <button style={buttonPrimary} onClick={() => void save()}>
          Save models
        </button>
        {saved ? <span style={ok}>Saved — the next Job runs with these.</span> : null}
        {saveError ? <span style={err}>{saveError}</span> : null}
        {!saved && !saveError && dirty ? <span style={muted}>Unsaved changes</span> : null}
      </div>
    </div>
  );
}
