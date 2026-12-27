"use client";

import { useEffect, useState } from "react";
import { useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";
import {
  BoopApiError,
} from "@boop/api-client";
import {
  Button,
  Label,
  TextArea,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";

/**
 * BOOP-44 / BOOP-48: the persona preview pane (client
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

const FIELD = "flex flex-col gap-1";
const LABEL_TEXT = "text-xs tracking-wider text-muted-foreground uppercase";
// BOOP-543: the shared TextArea carries the focus ring, so the three
// textareas in the two consoles cannot drift apart.
const TEXTAREA = "px-2.5 py-1.5";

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
    <div className="flex max-w-[880px] flex-col gap-6">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Persona preview"
            subtitle="Compose a fake walkthrough under a persona's voice. Each call spends the platform LLM key — 10 per hour per admin."
          />
        }
      >
        <div className="flex flex-col gap-4">
          {loadError ? (
            <p role="alert" className="text-sm text-destructive">
              {loadError}
            </p>
          ) : null}

          <div className={FIELD}>
          <Label htmlFor="preview-persona" className={LABEL_TEXT}>Persona</Label>
          <Select value={selected} onValueChange={setSelected}>
            <SelectTrigger id="preview-persona" size="sm" className="w-full max-w-sm">
              <SelectValue placeholder="Choose a persona" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {personas.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.display_name} ({p.tier_min}+)
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        <div className={FIELD}>
          <Label htmlFor="preview-walkthrough" className={LABEL_TEXT}>Walkthrough</Label>
          <TextArea
            value={walkthrough}
            onChange={(e) => setWalkthrough(e.target.value)}
            rows={4}
            id="preview-walkthrough"
            className={`${TEXTAREA} min-h-[90px]`}
          />
        </div>

        <div className={FIELD}>
          <Label htmlFor="preview-diff" className={LABEL_TEXT}>Diff summary</Label>
          <TextArea
            value={diffSummary}
            onChange={(e) => setDiffSummary(e.target.value)}
            rows={3}
            id="preview-diff"
            className={`${TEXTAREA} min-h-[70px]`}
          />
        </div>

        <div className={FIELD}>
          <Label htmlFor="preview-addendum" className={LABEL_TEXT}>Addendum (JSON, optional)</Label>
          <TextArea
            value={addendum}
            onChange={(e) => setAddendum(e.target.value)}
            rows={2}
            id="preview-addendum"
            className={`${TEXTAREA} min-h-[50px] font-mono`}
          />
        </div>

        <div className="mt-4 flex justify-end">
          <Button
            variant="primary"
            onClick={runPreview}
            disabled={busy || !selected}
          >
            {busy ? "Previewing…" : "Preview finding"}
          </Button>
        </div>

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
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
          <p className="m-0 text-foreground">
            <strong>{preview.finding.title}</strong> —{" "}
            <span className="text-xs text-muted-foreground">
              {preview.finding.severity} @ {preview.finding.path}:
              {preview.finding.line}
            </span>
          </p>
          <p className="my-2 text-sm leading-relaxed text-muted-foreground">
            {preview.finding.body}
          </p>
          <p className="m-0 text-xs text-muted-foreground">
            Rationale: {preview.finding.rationale}
          </p>
          <h3 className="mt-6 mb-2 text-sm font-semibold text-foreground">
            Rendered
          </h3>
          <pre className="m-0 rounded-md border bg-muted p-4 font-sans text-sm leading-relaxed whitespace-pre-wrap text-foreground">
            {preview.rendered}
          </pre>
        </Surface>
      ) : null}
    </div>
  );
}
