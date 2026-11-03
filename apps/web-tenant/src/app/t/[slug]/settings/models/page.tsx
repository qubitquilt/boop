"use client";

import { useEffect, useState, use } from "react";
import {
  modelsSchema,
  MODEL_STAGES,
  type ModelsDoc,
} from "@/lib/config-schemas";
import { BoopApiError, fmtUSD, tenantApi } from "@/lib/client-api";
import {
  Alert,
  AlertDescription,
  Button,
  Input,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-39 / D6: the per-stage models screen. One row per
 * stage key (mirroring the receiver's stage vocabulary —
 * the validator accepts any non-empty stage; this list is
 * the wired set), each with a model id, temperature slider
 * and max-tokens input, a per-row test-connection button
 * (the receiver holds the OpenRouter key, never the
 * browser — D3), and a "use defaults" reset. Save patches
 * the `models` field wholesale (an array — replace, not
 * merge).
 */

type RowState = { model: string; temperature?: number; maxTokens?: number };

export default function ModelsSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [testState, setTestState] = useState<
    Record<string, { kind: "ok" | "err"; text: string } | "busy">
  >({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [saving, setSaving] = useState(false);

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
            if (
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as { stage?: unknown }).stage === "string"
            ) {
              const e = entry as {
                stage: string;
                model?: string;
                temperature?: number;
                max_tokens?: number;
              };
              next[e.stage] = {
                model: e.model ?? "",
                temperature: e.temperature,
                maxTokens: e.max_tokens,
              };
            }
          }
          setRows(next);
        }
        setLoadState("ready");
      } catch {
        if (alive) {
          setLoadError(
            "We could not load saved model settings. Reload before editing so existing overrides are not lost.",
          );
          setLoadState("failed");
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  function setRow(stage: string, patch: Partial<RowState>) {
    setDirty(true);
    setSaved(false);
    setSaveError(null);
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
    if (loadState !== "ready") return;
    const model = rows[stage]?.model?.trim();
    if (!model) {
      setTestState((p) => ({
        ...p,
        [stage]: { kind: "err", text: "pick a model first" },
      }));
      return;
    }
    setTestState((p) => ({ ...p, [stage]: "busy" }));
    try {
      const meta = await tenantApi().testTenantModel(slug, model);
      setTestState((p) => ({
        ...p,
        [stage]: {
          kind: "ok",
          text: `${meta.name} · ${(meta.context_length / 1000).toFixed(0)}k ctx · in ${fmtUSD(meta.prompt_cost_usd_per_mtok)}/Mtok`,
        },
      }));
    } catch (e) {
      const text =
        e instanceof BoopApiError && e.param
          ? e.param.message
          : "OpenRouter could not test this model. Check the model ID and key, then try again.";
      setTestState((p) => ({ ...p, [stage]: { kind: "err", text } }));
    }
  }

  async function save() {
    if (loadState !== "ready" || saving) return;
    setSaveError(null);
    setSaved(false);
    const doc: ModelsDoc = Object.entries(rows)
      .filter(
        ([, r]) =>
          r.model || r.temperature !== undefined || r.maxTokens !== undefined,
      )
      .map(([stage, r]) => ({
        stage,
        ...(r.model ? { model: r.model } : {}),
        ...(r.temperature !== undefined && r.temperature !== 0
          ? { temperature: r.temperature }
          : {}),
        ...(r.maxTokens ? { max_tokens: r.maxTokens } : {}),
      }));
    const parsed = modelsSchema.safeParse(doc);
    if (!parsed.success) {
      setSaveError(
        parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      );
      return;
    }
    setSaving(true);
    try {
      await tenantApi().patchTenantConfigField(slug, "models", parsed.data);
      setSaved(true);
      setDirty(false);
    } catch (e) {
      setSaveError(
        e instanceof BoopApiError && e.param
          ? `${e.param.field}: ${e.param.message}`
          : "We could not save the model settings. Try again.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <PageContainer gap="gap-4" maxWidth={1060}>
      {loadError ? (
        <Alert variant="destructive">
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
      {loadState === "loading" ? <Skeleton className="h-72 w-full" /> : null}
      {loadState === "ready" ? (
        <>
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Per-stage models"
                subtitle="Blank fields inherit the runner default. Changes apply to new reviews."
              />
            }
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {MODEL_STAGES.map((stage) => {
                const row = rows[stage];
                const test = testState[stage];
                return (
                  <fieldset
                    key={stage}
                    className="flex min-w-0 flex-col gap-3 rounded-sm border border-border p-3"
                  >
                    <legend className="px-1 font-mono text-sm font-medium text-foreground">
                      {stage}
                    </legend>
                    <label className="flex flex-col gap-1.5 text-sm text-foreground">
                      Model ID
                      <input
                        aria-label={`Model for ${stage}`}
                        value={row?.model ?? ""}
                        placeholder="Use default"
                        onChange={(e) =>
                          setRow(stage, { model: e.target.value })
                        }
                        className="min-h-9 w-full min-w-0 rounded-sm border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex min-w-0 flex-col gap-1.5 text-sm text-foreground">
                        Temperature
                        <Input
                          aria-label={`Temperature for ${stage}`}
                          type="number"
                          min={0}
                          max={2}
                          step={0.1}
                          value={row?.temperature ?? ""}
                          placeholder="Default"
                          onChange={(e) =>
                            setRow(stage, {
                              temperature:
                                e.target.value === ""
                                  ? undefined
                                  : Number(e.target.value),
                            })
                          }
                        />
                      </label>
                      <label className="flex min-w-0 flex-col gap-1.5 text-sm text-foreground">
                        Max tokens
                        <Input
                          aria-label={`Max tokens for ${stage}`}
                          type="number"
                          min={1}
                          step={256}
                          value={row?.maxTokens ?? ""}
                          placeholder="Default"
                          onChange={(e) =>
                            setRow(stage, {
                              maxTokens:
                                e.target.value === ""
                                  ? undefined
                                  : Number(e.target.value),
                            })
                          }
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={test === "busy"}
                        onClick={() => void testConnection(stage)}
                      >
                        {test === "busy" ? "Testing…" : "Test connection"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => resetRow(stage)}
                        title="Remove this override and use the runner default"
                      >
                        Use default
                      </Button>
                    </div>
                    {test ? (
                      <p
                        role={
                          test === "busy"
                            ? "status"
                            : test.kind === "err"
                              ? "alert"
                              : "status"
                        }
                        className={
                          test === "busy"
                            ? "m-0 text-sm text-muted-foreground"
                            : test.kind === "ok"
                              ? "m-0 text-sm text-status-succeeded-fg"
                              : "m-0 text-sm text-destructive"
                        }
                      >
                        {test === "busy"
                          ? "Checking the model with OpenRouter…"
                          : test.text}
                      </p>
                    ) : null}
                  </fieldset>
                );
              })}
            </div>
          </Surface>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              disabled={saving}
              onClick={() => void save()}
            >
              {saving ? "Saving…" : "Save models"}
            </Button>
            {saved ? (
              <span role="status" className="text-sm text-status-succeeded-fg">
                Saved. New review jobs will use these settings.
              </span>
            ) : null}
            {saveError ? (
              <span role="alert" className="text-sm text-destructive">
                {saveError}
              </span>
            ) : null}
            {!saved && !saveError && dirty ? (
              <span className="text-sm text-muted-foreground">
                Unsaved changes
              </span>
            ) : null}
          </div>
        </>
      ) : null}
    </PageContainer>
  );
}
