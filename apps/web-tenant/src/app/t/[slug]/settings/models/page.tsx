"use client";

import { useEffect, useRef, useState, use } from "react";
import Link from "next/link";
import {
  modelsDocFromRows,
  modelsSchema,
  MODEL_STAGES,
  type ModelRowState,
  type ModelsDoc,
} from "@/lib/config-schemas";
import {
  modelsFieldIssues,
  type ModelFieldIssue,
} from "@/lib/models-field-issues";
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
 * stage key (mirroring the receiver's stage vocabulary:
 * the validator accepts any non-empty stage; this list is
 * the wired set), each with a model id, temperature slider
 * and max-tokens input, a per-row test-connection button
 * (the receiver holds the OpenRouter key, never the
 * browser (D3), and a "use defaults" reset. Save patches
 * the `models` field wholesale (an array: replace, not
 * merge).
 */

type RowState = ModelRowState;

const STAGE_DESCRIPTIONS: Record<string, string> = {
  walkthrough: "Generates the human-readable PR summary and file walkthrough.",
  classify: "Tags the PR type and picks the review experts for the diff.",
  "experts:code-quality": "Checks maintainability, clarity, and conventions.",
  "experts:correctness": "Focuses on bugs, edge cases, and logic errors.",
  "experts:architecture": "Evaluates module boundaries, design, and coupling.",
  "experts:deep": "Performs deep multi-file tracing on high-risk changes.",
  narrate: "Synthesizes surviving findings into the final review comment.",
  "ste-polisher": "Tightens prose to match the plain-language voice contract.",
};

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
  // BOOP-478: the zod issues that name a stage's control render under
  // that control and mark it aria-invalid; the first one takes focus.
  const [fieldIssues, setFieldIssues] = useState<ModelFieldIssue[]>([]);
  const controls = useRef(new Map<string, HTMLInputElement | null>());

  useEffect(() => {
    let alive = true;
    void (async () => {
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
    setFieldIssues([]);
    setRows((prev) => ({ ...prev, [stage]: { ...prev[stage], ...patch } }));
  }

  function resetRow(stage: string) {
    setDirty(true);
    setFieldIssues([]);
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
    const doc: ModelsDoc = modelsDocFromRows(rows);
    const parsed = modelsSchema.safeParse(doc);
    if (!parsed.success) {
      // The zod path indexes the document that was sent — the filtered
      // `doc` — so the mapping reads the stage names from the same list
      // (lib/models-field-issues.ts). Issues without a control, like the
      // duplicate-stage refine, stay in the form-level line.
      const { fieldIssues, unmapped } = modelsFieldIssues(
        parsed.error.issues,
        doc,
      );
      setFieldIssues(fieldIssues);
      setSaveError(
        unmapped.map((i) => `${i.path}: ${i.message}`).join("; ") || null,
      );
      const first = fieldIssues[0];
      if (first) controls.current.get(`${first.stage}:${first.field}`)?.focus();
      return;
    }
    setFieldIssues([]);
    setSaving(true);
    try {
      await tenantApi().patchTenantConfigField(slug, "models", parsed.data);
      setSaved(true);
      setDirty(false);
    } catch (e) {
      // The receiver's 422 names the config document ("models"), not a
      // control, so no field can be marked from it — the rejection stays
      // at the form level. The zod mirror above is the field-precise
      // path by design (config-schemas.ts).
      setFieldIssues([]);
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
      <Alert>
        <AlertDescription>
          Per-stage overrides apply on top of your default review model in{" "}
          <Link
            href={`/t/${encodeURIComponent(slug)}/settings/providers`}
            className="font-medium text-link underline underline-offset-4"
          >
            Providers &amp; keys
          </Link>
          . Leave a field blank to inherit the default.
        </AlertDescription>
      </Alert>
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
                const modelIssue = fieldIssues.find(
                  (f) => f.stage === stage && f.field === "model",
                );
                const tempIssue = fieldIssues.find(
                  (f) => f.stage === stage && f.field === "temperature",
                );
                const tokensIssue = fieldIssues.find(
                  (f) => f.stage === stage && f.field === "max_tokens",
                );
                return (
                  <fieldset
                    key={stage}
                    className="flex min-w-0 flex-col gap-3 rounded-sm border border-border p-3"
                  >
                    <legend className="px-1 font-mono text-sm font-medium text-foreground">
                      {stage}
                    </legend>
                    {STAGE_DESCRIPTIONS[stage] ? (
                      <p className="m-0 text-xs text-muted-foreground">
                        {STAGE_DESCRIPTIONS[stage]}
                      </p>
                    ) : null}
                    <div className="flex flex-col gap-1.5">
                      <label className="flex flex-col gap-1.5 text-sm text-foreground">
                        Model ID
                        <input
                          aria-label={`Model for ${stage}`}
                          value={row?.model ?? ""}
                          placeholder="Use default"
                          ref={(el) => {
                            controls.current.set(`${stage}:model`, el);
                          }}
                          aria-invalid={modelIssue ? true : undefined}
                          aria-describedby={
                            modelIssue
                              ? `models-error-${stage}-model`
                              : undefined
                          }
                          onChange={(e) =>
                            setRow(stage, { model: e.target.value })
                          }
                          className="min-h-9 w-full min-w-0 rounded-sm border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                        />
                      </label>
                      {/* The issue renders outside the label: a span
                          inside it would join the accessible name. */}
                      {modelIssue ? (
                        <span
                          id={`models-error-${stage}-model`}
                          role="alert"
                          className="text-xs text-destructive"
                        >
                          {modelIssue.path}: {modelIssue.message}
                        </span>
                      ) : null}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <label className="flex min-w-0 flex-col gap-1.5 text-sm text-foreground">
                          Temperature
                          <Input
                            ref={(el) => {
                              controls.current.set(
                                `${stage}:temperature`,
                                el,
                              );
                            }}
                            aria-label={`Temperature for ${stage}`}
                            type="number"
                            min={0}
                            max={2}
                            step={0.1}
                            value={row?.temperature ?? ""}
                            placeholder="Default"
                            aria-invalid={tempIssue ? true : undefined}
                            aria-describedby={
                              tempIssue
                                ? `models-error-${stage}-temperature`
                                : undefined
                            }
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
                        {tempIssue ? (
                          <span
                            id={`models-error-${stage}-temperature`}
                            role="alert"
                            className="text-xs text-destructive"
                          >
                            {tempIssue.path}: {tempIssue.message}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <label className="flex min-w-0 flex-col gap-1.5 text-sm text-foreground">
                          Max tokens
                          <Input
                            ref={(el) => {
                              controls.current.set(
                                `${stage}:max_tokens`,
                                el,
                              );
                            }}
                            aria-label={`Max tokens for ${stage}`}
                            type="number"
                            min={1}
                            step={256}
                            value={row?.maxTokens ?? ""}
                            placeholder="Default"
                            aria-invalid={tokensIssue ? true : undefined}
                            aria-describedby={
                              tokensIssue
                                ? `models-error-${stage}-max_tokens`
                                : undefined
                            }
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
                        {tokensIssue ? (
                          <span
                            id={`models-error-${stage}-max_tokens`}
                            role="alert"
                            className="text-xs text-destructive"
                          >
                            {tokensIssue.path}: {tokensIssue.message}
                          </span>
                        ) : null}
                      </div>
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
