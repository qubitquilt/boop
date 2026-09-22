"use client";

import { useEffect, useState, use } from "react";
import { ConfigForm } from "@boop/ui";
import { personaSchema, type PersonaDoc } from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * BOOP-282a / D5: the persona screen. ConfigForm-driven
 * (BOOP-278 278d) with the zod mirror of the receiver's
 * persona validator; the preview pane composes the doc
 * client-side over a canned "good catch" diff snippet — no
 * LLM call (the LLM-backed preview is BOOP-287f's forward
 * reference, needs BOOP-291).
 */

const CANNED_DIFF = `--- a/src/queue/worker.ts
+++ b/src/queue/worker.ts
@@ -12,7 +12,7 @@
-  const jobs = await queue.peek(10)
-  for (const job of jobs) { await handle(job) }
+  const jobs = await queue.peek(10);
+  await Promise.all(jobs.map(handle));`;

function renderPreview(doc: PersonaDoc): string {
  const openers = doc.sample_lines?.praise_openers ?? [];
  const opener = openers.length > 0 ? openers[0] : "Good catch on this one.";
  const vocab = doc.vocabulary && doc.vocabulary.length > 0 ? ` (watch the ${doc.vocabulary.slice(0, 3).join(", ")} angle)` : "";
  const voice = doc.voice ? `\nVoice: ${doc.voice}` : "";
  return `${opener}${vocab}

The worker used to process peeked jobs serially; the Promise.all rewrite parallelizes them. One risk: Promise.all rejects on the first failure and leaves the rest of the batch unhandled, so a poison job now takes its siblings down with it.${voice}

— ${doc.signature || doc.name}`;
}

export default function PersonaSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [value, setValue] = useState<PersonaDoc>({ name: "Boop", voice: "", signature: "", vocabulary: [], sample_lines: {} });
  const [serverError, setServerError] = useState<{ field: string; message: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const config = await tenantApi().tenantConfig(slug);
        if (!alive) return;
        if (config.persona && typeof config.persona === "object" && !Array.isArray(config.persona)) {
          setValue(config.persona as unknown as PersonaDoc);
        }
      } catch (err) {
        if (alive) setLoadError(err instanceof BoopApiError ? `load failed (${err.status})` : String(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  async function save(doc: PersonaDoc) {
    setServerError(null);
    setSaved(false);
    try {
      await tenantApi().patchTenantConfigField(slug, "persona", doc);
      setSaved(true);
    } catch (err) {
      if (err instanceof BoopApiError) {
        setServerError(err.param ?? { field: "persona", message: `save failed (${err.status})` });
      } else {
        setServerError({ field: "persona", message: String(err) });
      }
    }
  }

  return (
    <div style={{ padding: "1rem", display: "grid", gridTemplateColumns: "minmax(0, 480px) minmax(0, 420px)", gap: "2rem" }}>
      <div>
        <h3 style={{ margin: "0 0 0.5rem" }}>Persona</h3>
        {loadError ? <p role="alert">{loadError}</p> : null}
        <ConfigForm<PersonaDoc>
          schema={personaSchema}
          value={value}
          onSave={save}
          serverError={serverError}
        />
        {saved ? <p style={{ color: "var(--boop-status-succeeded-fg, #1a6b3c)" }}>Saved — the next runner Job picks it up.</p> : null}
      </div>
      <aside>
        <h3 style={{ margin: "0 0 0.5rem" }}>Preview</h3>
        <p style={{ margin: "0 0 0.5rem", fontSize: "0.85rem", color: "var(--boop-color-fg-muted, #666)" }}>
          What a &quot;good catch&quot; would sound like with this persona (composed locally — no LLM call).
        </p>
        <pre
          style={{
            whiteSpace: "pre-wrap",
            fontFamily: "ui-monospace, monospace",
            fontSize: "0.8rem",
            border: "1px solid var(--boop-color-border)",
            borderRadius: "var(--boop-radius-md, 8px)",
            padding: "0.75rem",
          }}
        >
          {CANNED_DIFF}
        </pre>
        <pre
          style={{
            whiteSpace: "pre-wrap",
            fontFamily: "system-ui, sans-serif",
            fontSize: "0.85rem",
            border: "1px solid var(--boop-color-border)",
            borderRadius: "var(--boop-radius-md, 8px)",
            padding: "0.75rem",
          }}
        >
          {renderPreview(value)}
        </pre>
      </aside>
    </div>
  );
}
