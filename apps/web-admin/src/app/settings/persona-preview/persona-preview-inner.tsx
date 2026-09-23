"use client";

import { useEffect, useState } from "react";
import { useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";
import { BoopApiError } from "@boop/api-client";

/**
 * BOOP-287f / BOOP-291h: the persona preview pane (client
 * half). Lists the platform personas, lets the admin compose a
 * fake walkthrough + diff summary (+ an optional addendum) and
 * POSTs to /api/admin/personas/<id>/preview — the receiver
 * asks the model for one finding under the proposed voice.
 * Rate-limited 10/hour/admin on the receiver; a 429 renders
 * as the "come back later" note.
 */

type Persona = {
  id: string;
  display_name: string;
  description: string;
  tier_min: string;
};

type PersonasResponse = { personas?: Persona[] };

type PreviewResponse = {
  finding: {
    severity: string;
    title: string;
    body: string;
    path: string;
    line: number;
    rationale: string;
  };
  rendered: string;
};

export function PersonaPreviewInner() {
  const api = useAdminApi();
  const { data, error: loadError } = useApiData<PersonasResponse>(
    "/api/admin/personas",
  );
  const personas = data?.personas ?? [];
  const [selected, setSelected] = useState<string>("");
  const [walkthrough, setWalkthrough] = useState("");
  const [diffSummary, setDiffSummary] = useState("");
  const [addendum, setAddendum] = useState("{}");
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (personas.length && !selected) setSelected(personas[0].id);
  }, [personas, selected]);

  async function runPreview() {
    setError(null);
    setPreview(null);
    setBusy(true);
    try {
      let addendumParsed: unknown = undefined;
      if (addendum.trim() !== "") {
        addendumParsed = JSON.parse(addendum);
      }
      const result = await api.post<PreviewResponse>(
        `/api/admin/personas/${encodeURIComponent(selected)}/preview`,
        {
          walkthrough,
          diff_summary: diffSummary,
          ...(addendumParsed !== undefined ? { addendum: addendumParsed } : {}),
        },
      );
      setPreview(result);
    } catch (err) {
      if (err instanceof BoopApiError) {
        setError(err.status === 429 ? "preview rate limited (10/hour/admin)" : `preview failed (${err.status})`);
      } else {
        setError(String(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ padding: "1rem", maxWidth: 880 }}>
      <h1 style={{ marginTop: 0 }}>Persona preview</h1>
      <p style={{ fontSize: "0.9rem", color: "var(--boop-color-fg-muted, #666)" }}>
        Compose a fake walkthrough under a persona&apos;s voice. Each call spends the platform LLM key — 10 per hour per admin.
      </p>

      {loadError ? (
        <p role="alert" style={{ color: "#c00" }}>
          {loadError}
        </p>
      ) : null}

      <label style={{ display: "block", margin: "1rem 0" }}>
        Persona{" "}
        <select value={selected} onChange={(e) => setSelected(e.target.value)}>
          {personas.map((p) => (
            <option key={p.id} value={p.id}>
              {p.display_name} ({p.tier_min}+)
            </option>
          ))}
        </select>
      </label>

      <label style={{ display: "block", margin: "1rem 0" }}>
        Walkthrough
        <textarea value={walkthrough} onChange={(e) => setWalkthrough(e.target.value)} rows={4} style={{ width: "100%" }} />
      </label>

      <label style={{ display: "block", margin: "1rem 0" }}>
        Diff summary
        <textarea value={diffSummary} onChange={(e) => setDiffSummary(e.target.value)} rows={3} style={{ width: "100%" }} />
      </label>

      <label style={{ display: "block", margin: "1rem 0" }}>
        Addendum (JSON, optional)
        <textarea value={addendum} onChange={(e) => setAddendum(e.target.value)} rows={2} style={{ width: "100%", fontFamily: "monospace" }} />
      </label>

      <button type="button" onClick={runPreview} disabled={busy || !selected}>
        {busy ? "Previewing…" : "Preview finding"}
      </button>

      {error ? (
        <p role="alert" style={{ color: "#c00" }}>
          {error}
        </p>
      ) : null}

      {preview ? (
        <div style={{ marginTop: "1.5rem" }}>
          <h2 style={{ fontSize: "1rem" }}>Finding</h2>
          <p>
            <strong>{preview.finding.title}</strong> — {preview.finding.severity} @ {preview.finding.path}:{preview.finding.line}
          </p>
          <p>{preview.finding.body}</p>
          <p style={{ fontSize: "0.85rem", color: "var(--boop-color-fg-muted, #666)" }}>Rationale: {preview.finding.rationale}</p>
          <h2 style={{ fontSize: "1rem" }}>Rendered</h2>
          <pre style={{ whiteSpace: "pre-wrap", fontFamily: "system-ui, sans-serif", border: "1px solid var(--boop-color-border)", borderRadius: 8, padding: "0.75rem" }}>
            {preview.rendered}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
