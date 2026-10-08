"use client";

import { useEffect, useState, use } from "react";
import { validateSetupManifestYAML, type SetupIssue } from "@/lib/setup-manifest";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * BOOP-283c / D3: the .boop/setup.yaml editor. The parse +
 * validation run in the browser against the extracted
 * schema (setup-manifest.schema.json, mirrored from the
 * runner's validator) — no endpoint. The "Test on a sample
 * PR" button ships disabled: no setup-only Job endpoint
 * exists and it is not in the exit criterion (follow-up
 * ticket).
 */

const page: React.CSSProperties = { padding: "var(--boop-gutter)", display: "flex", flexDirection: "column", gap: "0.75rem", maxWidth: 820 };
const textarea: React.CSSProperties = {
  width: "100%",
  minHeight: 320,
  boxSizing: "border-box",
  fontFamily: "ui-monospace, monospace",
  fontSize: "0.875rem",
  padding: "0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
};
const button: React.CSSProperties = {
  padding: "0.4rem 0.9rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-fg)",
  color: "var(--boop-color-bg, #fff)",
  cursor: "pointer",
};
const buttonGhost: React.CSSProperties = {
  ...button,
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg-muted, #666)",
  cursor: "not-allowed",
};
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.875rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.875rem" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.875rem" };

const DEFAULT_YAML = `version: 1
env:
  NODE_OPTIONS: --max-old-space-size=4096
setup:
  - name: deps
    run: npm ci
    cache_key_files:
      - package-lock.json
    timeout: 300000
test:
  - name: unit
    run: npm test
    depends_on:
      - deps
`;

export default function SetupSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [text, setText] = useState(DEFAULT_YAML);
  const [issues, setIssues] = useState<SetupIssue[]>([]);
  const [valid, setValid] = useState<boolean | null>(null);
  const [saved, setSaved] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const config = await tenantApi().tenantConfig(slug);
        if (!alive) return;
        const doc = config.setup_manifest;
        if (doc && typeof doc === "object") {
          setText(JSON.stringify(doc, null, 2));
        }
      } catch (e) {
        if (alive) setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  function runValidation() {
    const { issues: found } = validateSetupManifestYAML(text);
    setIssues(found);
    setValid(found.length === 0);
    setSaved(false);
    return found;
  }

  async function save() {
    setStatus(null);
    const found = runValidation();
    if (found.length > 0) {
      setStatus({ kind: "err", text: "Fix the validation errors before saving." });
      return;
    }
    // The stored doc is the parsed JSON object (the config
    // field is a free JSON object; the runner reads the
    // mounted .boop/setup.yaml form of it).
    try {
      const { manifest } = validateSetupManifestYAML(text);
      await tenantApi().patchTenantConfigField(slug, "setup_manifest", manifest);
      setSaved(true);
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `save failed (${e.status})` : String(e) });
    }
  }

  return (
    <div style={page}>
      <h3 style={{ margin: 0 }}>.boop/setup.yaml</h3>
      <p style={{ ...muted, margin: 0 }}>
        YAML or JSON. Validated in the browser against the runner&apos;s manifest shape (version 1; steps need name +
        run; timeout clamps to 30 minutes). The manifest lands on the next Job&apos;s clone.
      </p>
      {loadError ? <p role="alert">{loadError}</p> : null}

      <textarea style={textarea} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />

      <div style={{ display: "flex", gap: "1rem", alignItems: "center", flexWrap: "wrap" }}>
        <button style={buttonGhost} disabled title="No setup-only Job endpoint exists yet (follow-up ticket)">
          Test on a sample PR
        </button>
        <button
          style={{ ...button, background: "var(--boop-color-bg, #fff)", color: "var(--boop-color-fg)" }}
          onClick={runValidation}
        >
          Validate
        </button>
        <button style={button} onClick={() => void save()}>
          Save manifest
        </button>
        {valid === true ? <span style={ok}>Manifest is valid.</span> : null}
        {valid === false ? <span style={err}>{issues.length} problem(s)</span> : null}
        {status ? <span style={status.kind === "ok" ? ok : err}>{status.text}</span> : null}
        {saved ? <span style={ok}>Saved.</span> : null}
      </div>

      {issues.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: "1.2rem", fontSize: "0.875rem" }}>
          {issues.map((i, n) => (
            <li key={n}>
              <code>{i.path}</code> — {i.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
