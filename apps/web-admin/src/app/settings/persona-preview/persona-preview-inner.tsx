"use client";

import { useEffect, useState } from "react";
import { useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";
import {
  BoopApiError,
} from "@boop/api-client";
import {
  Button,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";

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

const labelStyle = {
  display: "flex",
  flexDirection: "column" as const,
  gap: 4,
  marginBottom: "var(--boop-spacing-md)",
};

const labelTextStyle = {
  fontSize: "var(--boop-font-size-2xs)",
  color: "var(--boop-fg-muted)",
  textTransform: "uppercase" as const,
  letterSpacing: "0.06em",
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
        setError(
          err.status === 429
            ? "preview rate limited (10/hour/admin)"
            : `preview failed (${err.status})`,
        );
      } else {
        setError(String(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
        maxWidth: 880,
        margin: "0 auto",
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Persona preview"
            subtitle="Compose a fake walkthrough under a persona's voice. Each call spends the platform LLM key — 10 per hour per admin."
          />
        }
      >
        {loadError ? (
          <p
            role="alert"
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
            }}
          >
            {loadError}
          </p>
        ) : null}

        <label style={labelStyle}>
          <span style={labelTextStyle}>Persona</span>
          <select
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
            style={{
              background: "var(--boop-surface-3)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius-sm)",
              color: "var(--boop-fg)",
              padding: "6px 10px",
              fontSize: "var(--boop-font-size-sm)",
              fontFamily: "inherit",
            }}
          >
            {personas.map((p) => (
              <option key={p.id} value={p.id}>
                {p.display_name} ({p.tier_min}+)
              </option>
            ))}
          </select>
        </label>

        <label style={labelStyle}>
          <span style={labelTextStyle}>Walkthrough</span>
          <textarea
            value={walkthrough}
            onChange={(e) => setWalkthrough(e.target.value)}
            rows={4}
            style={{
              background: "var(--boop-surface-3)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius-sm)",
              color: "var(--boop-fg)",
              padding: "6px 10px",
              fontSize: "var(--boop-font-size-sm)",
              fontFamily: "inherit",
              resize: "vertical",
              minHeight: 90,
            }}
          />
        </label>

        <label style={labelStyle}>
          <span style={labelTextStyle}>Diff summary</span>
          <textarea
            value={diffSummary}
            onChange={(e) => setDiffSummary(e.target.value)}
            rows={3}
            style={{
              background: "var(--boop-surface-3)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius-sm)",
              color: "var(--boop-fg)",
              padding: "6px 10px",
              fontSize: "var(--boop-font-size-sm)",
              fontFamily: "inherit",
              resize: "vertical",
              minHeight: 70,
            }}
          />
        </label>

        <label style={labelStyle}>
          <span style={labelTextStyle}>Addendum (JSON, optional)</span>
          <textarea
            value={addendum}
            onChange={(e) => setAddendum(e.target.value)}
            rows={2}
            style={{
              background: "var(--boop-surface-3)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius-sm)",
              color: "var(--boop-fg)",
              padding: "6px 10px",
              fontSize: "var(--boop-font-size-sm)",
              fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
              resize: "vertical",
              minHeight: 50,
            }}
          />
        </label>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            marginTop: "var(--boop-spacing-md)",
          }}
        >
          <Button
            variant="primary"
            onClick={runPreview}
            disabled={busy || !selected}
          >
            {busy ? "Previewing…" : "Preview finding"}
          </Button>
        </div>

        {error ? (
          <p
            role="alert"
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: "var(--boop-spacing-md) 0 0",
            }}
          >
            {error}
          </p>
        ) : null}
      </Surface>

      {preview ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Finding"
              subtitle="The receiver's preview under the chosen voice"
            />
          }
        >
          <p style={{ color: "var(--boop-fg)", margin: 0 }}>
            <strong>{preview.finding.title}</strong> —{" "}
            <span
              style={{
                color: "var(--boop-fg-muted)",
                fontSize: "var(--boop-font-size-xs)",
              }}
            >
              {preview.finding.severity} @ {preview.finding.path}:
              {preview.finding.line}
            </span>
          </p>
          <p
            style={{
              color: "var(--boop-fg-soft)",
              fontSize: "var(--boop-font-size-sm)",
              lineHeight: 1.55,
              margin: "var(--boop-spacing-sm) 0",
            }}
          >
            {preview.finding.body}
          </p>
          <p
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-2xs)",
              margin: 0,
            }}
          >
            Rationale: {preview.finding.rationale}
          </p>
          <h3
            style={{
              margin: "var(--boop-spacing-lg) 0 var(--boop-spacing-sm)",
              fontSize: "var(--boop-font-size-sm)",
              color: "var(--boop-fg)",
              fontWeight: 560,
            }}
          >
            Rendered
          </h3>
          <pre
            style={{
              whiteSpace: "pre-wrap",
              fontFamily: "var(--boop-font-ui, system-ui, sans-serif)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius)",
              padding: "var(--boop-spacing-md)",
              background: "var(--boop-surface-2)",
              color: "var(--boop-fg)",
              fontSize: "var(--boop-font-size-sm)",
              lineHeight: 1.55,
              margin: 0,
            }}
          >
            {preview.rendered}
          </pre>
        </Surface>
      ) : null}
    </div>
  );
}
