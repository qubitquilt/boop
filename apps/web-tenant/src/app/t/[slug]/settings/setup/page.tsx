"use client";

import { useEffect, useState, use } from "react";
import {
  validateSetupManifestYAML,
  type SetupIssue,
} from "@/lib/setup-manifest";
import { BoopApiError, tenantApi } from "@/lib/client-api";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Label,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-40 / D3: the .boop/setup.yaml editor. The parse +
 * validation run in the browser against the extracted
 * schema (setup-manifest.schema.json, mirrored from the
 * runner's validator), with no endpoint. The "Copy template"
 * action copies the current manifest YAML to the clipboard
 * and confirms the result inline instead of offering a
 * non-functional sample-PR test button.
 */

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

export default function SetupSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [text, setText] = useState(DEFAULT_YAML);
  const [issues, setIssues] = useState<SetupIssue[]>([]);
  const [valid, setValid] = useState<boolean | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const config = await tenantApi().tenantConfig(slug);
        if (!alive) return;
        const doc = config.setup_manifest;
        if (doc && typeof doc === "object") {
          setText(JSON.stringify(doc, null, 2));
        }
        setLoadState("ready");
      } catch (e) {
        if (alive) {
          setLoadError(
            e instanceof BoopApiError
              ? "We could not load the saved setup manifest. Reload before editing so an existing configuration is not replaced."
              : "We could not load the saved setup manifest. Reload before editing.",
          );
          setLoadState("failed");
        }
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
    if (loadState !== "ready" || saving) return;
    setStatus(null);
    const found = runValidation();
    if (found.length > 0) {
      setStatus({
        kind: "err",
        text: "Fix the validation errors before saving.",
      });
      return;
    }
    // The stored doc is the parsed JSON object (the config
    // field is a free JSON object; the runner reads the
    // mounted .boop/setup.yaml form of it).
    setSaving(true);
    try {
      const { manifest } = validateSetupManifestYAML(text);
      await tenantApi().patchTenantConfigField(
        slug,
        "setup_manifest",
        manifest,
      );
      setSaved(true);
    } catch (e) {
      setStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not save the setup manifest. Try again.",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <PageContainer gap="gap-4" maxWidth={900}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title=".boop/setup.yaml"
            subtitle="YAML or JSON. Changes apply to new review jobs."
          />
        }
      >
        <div className="flex flex-col gap-4">
          <Alert>
            <AlertDescription>
              Runners execute <code className="font-mono text-xs">.boop/setup.yaml</code> committed
              in each repository. Use this editor to validate the version 1 schema and store a
              workspace template, then copy it into your repository.
            </AlertDescription>
          </Alert>
          {loadError ? (
            <Alert variant="destructive">
              <AlertTitle>Saved setup could not be loaded</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center gap-2">
                {loadError}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => window.location.reload()}
                >
                  Reload settings
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {loadState === "loading" ? (
            <Skeleton className="h-80 w-full" />
          ) : null}
          {loadState === "ready" ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor="setup-manifest">Manifest</Label>
              <textarea
                id="setup-manifest"
                aria-label="Setup manifest"
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setValid(null);
                  setSaved(false);
                  setStatus(null);
                }}
                spellCheck={false}
                className="min-h-80 w-full resize-y rounded-sm border border-input bg-background p-3 font-mono text-sm leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
              />
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                if (!navigator.clipboard) {
                  setStatus({ kind: "err", text: "Clipboard access is unavailable." });
                  return;
                }
                void navigator.clipboard
                  .writeText(text)
                  .then(() => setStatus({ kind: "ok", text: "Template copied to clipboard." }))
                  .catch(() => setStatus({ kind: "err", text: "Could not copy to clipboard." }));
              }}
              disabled={loadState !== "ready"}
            >
              Copy template
            </Button>
            <Button
              variant="secondary"
              onClick={runValidation}
              disabled={loadState !== "ready"}
            >
              Validate
            </Button>
            <Button
              variant="primary"
              onClick={() => void save()}
              disabled={loadState !== "ready" || saving}
            >
              {saving ? "Saving…" : "Save manifest"}
            </Button>
            {valid === true ? (
              <p role="status" className="m-0 text-sm text-status-succeeded-fg">
                Manifest is valid.
              </p>
            ) : null}
            {valid === false ? (
              <p role="status" className="m-0 text-sm text-destructive">
                {issues.length} problem(s)
              </p>
            ) : null}
            {status ? (
              <p
                role={status.kind === "err" ? "alert" : "status"}
                className={
                  status.kind === "err"
                    ? "m-0 text-sm text-destructive"
                    : "m-0 text-sm text-status-succeeded-fg"
                }
              >
                {status.text}
              </p>
            ) : null}
            {saved ? (
              <p role="status" className="m-0 text-sm text-status-succeeded-fg">
                Template saved. Commit it as .boop/setup.yaml in your repository for runners to execute it.
              </p>
            ) : null}
          </div>
          {issues.length > 0 ? (
            <ul
              className="m-0 flex flex-col gap-1 rounded-sm border border-destructive/40 bg-destructive/5 p-3 pl-8 text-sm text-foreground"
              aria-label="Manifest validation errors"
            >
              {issues.map((i: SetupIssue, n) => (
                <li key={n}>
                  <code className="font-mono text-destructive">{i.path}</code>:{" "}
                  {i.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </Surface>
    </PageContainer>
  );
}
