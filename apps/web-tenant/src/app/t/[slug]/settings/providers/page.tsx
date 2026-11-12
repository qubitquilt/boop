"use client";

import { useCallback, useEffect, useMemo, useState, use } from "react";
import {
  Alert,
  AlertDescription,
  Button,
  Input,
  Label,
  PageContainer,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type {
  ProviderKind,
  ProviderProtocol,
  ProviderSlot,
  TenantProviderProfileStamp,
} from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";
import { decodeUrlSegment } from "@boop/ui/lib/url";

type Form = {
  provider: ProviderKind;
  model: string;
  baseUrl: string;
  protocol: ProviderProtocol | "";
  apiKey: string;
};

const EMPTY: Form = {
  provider: "openrouter",
  model: "",
  baseUrl: "",
  protocol: "",
  apiKey: "",
};

const SLOTS: { slot: ProviderSlot; title: string; subtitle: string }[] = [
  {
    slot: "review",
    title: "Review provider",
    subtitle: "The model that reads the PR and writes the review.",
  },
  {
    slot: "classification",
    title: "Classification provider (optional)",
    subtitle:
      "Answers the pipeline’s closed questions. Leave unset to run without Decisions.",
  },
];

function formFrom(stamp: TenantProviderProfileStamp | undefined): Form {
  if (!stamp) return { ...EMPTY };
  return {
    provider: stamp.provider,
    model: stamp.model,
    baseUrl: stamp.base_url ?? "",
    protocol: (stamp.protocol as ProviderProtocol | undefined) ?? "",
    apiKey: "",
  };
}

export default function ProvidersSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [profiles, setProfiles] = useState<TenantProviderProfileStamp[]>([]);
  const [forms, setForms] = useState<Record<string, Form>>({});
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Partial<Record<ProviderSlot, boolean>>>({});
  const [status, setStatus] = useState<
    Record<string, { kind: "ok" | "err"; text: string }>
  >({});

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await tenantApi().listTenantProviders(slug);
      setProfiles(res.profiles ?? []);
      const next: Record<string, Form> = {};
      for (const stamp of res.profiles ?? []) {
        next[stamp.slot] = formFrom(stamp);
      }
      setForms(next);
      setLoadState("ready");
    } catch {
      setLoadError(
        "We could not load the provider settings. Reload before editing.",
      );
      setLoadState("failed");
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const bySlot = useMemo(() => {
    const map = new Map<string, TenantProviderProfileStamp>();
    for (const profile of profiles) map.set(profile.slot, profile);
    return map;
  }, [profiles]);

  function setField(slot: ProviderSlot, patch: Partial<Form>) {
    setStatus((prev) => {
      const next = { ...prev };
      delete next[slot];
      return next;
    });
    setForms((prev) => ({
      ...prev,
      [slot]: { ...(prev[slot] ?? EMPTY), ...patch },
    }));
  }

  function setSlotBusy(slot: ProviderSlot, on: boolean) {
    setBusy((prev) => ({ ...prev, [slot]: on }));
  }

  async function save(slot: ProviderSlot) {
    const form = forms[slot] ?? EMPTY;
    setSlotBusy(slot, true);
    setStatus((prev) => {
      const next = { ...prev };
      delete next[slot];
      return next;
    });
    try {
      const input = {
        provider: form.provider,
        model: form.model.trim(),
        ...(form.baseUrl.trim() ? { base_url: form.baseUrl.trim() } : {}),
        ...(form.provider === "custom" && form.protocol
          ? { protocol: form.protocol }
          : {}),
        ...(form.apiKey ? { api_key: form.apiKey } : {}),
      };
      const stamp = await tenantApi().putTenantProvider(slug, slot, input);
      setProfiles((prev) => [...prev.filter((p) => p.slot !== slot), stamp]);
      setForms((prev) => ({ ...prev, [slot]: formFrom(stamp) }));
      setStatus((prev) => ({
        ...prev,
        [slot]: {
          kind: "ok",
          text: stamp.api_key_fingerprint
            ? `Saved. Key fingerprint ${stamp.api_key_fingerprint}.`
            : "Saved. New reviews will use this provider.",
        },
      }));
    } catch (e) {
      setStatus((prev) => ({
        ...prev,
        [slot]: {
          kind: "err",
          text:
            e instanceof BoopApiError && e.param
              ? `${e.param.field}: ${e.param.message}`
              : "We could not save this provider. Check the values and try again.",
        },
      }));
    } finally {
      setSlotBusy(slot, false);
    }
  }

  async function remove(slot: ProviderSlot) {
    if (!bySlot.has(slot)) return;
    const consequence =
      slot === "review"
        ? "New reviews will fail until one is configured."
        : "Decisions will be turned off.";
    if (!window.confirm(`Remove the ${slot} provider? ${consequence}`)) {
      return;
    }
    setSlotBusy(slot, true);
    try {
      await tenantApi().deleteTenantProvider(slug, slot);
      setProfiles((prev) => prev.filter((p) => p.slot !== slot));
      setForms((prev) => ({ ...prev, [slot]: { ...EMPTY } }));
      setStatus((prev) => ({
        ...prev,
        [slot]: { kind: "ok", text: "Removed." },
      }));
    } catch {
      setStatus((prev) => ({
        ...prev,
        [slot]: { kind: "err", text: "We could not remove this provider." },
      }));
    } finally {
      setSlotBusy(slot, false);
    }
  }

  return (
    <PageContainer gap="gap-4" maxWidth={900}>
      <header className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">
          Model providers
        </h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Bring your own provider and key. Keys are encrypted, never shown
          again, and only used for this workspace’s reviews.
        </p>
      </header>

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

      {loadState === "loading" ? (
        <Skeleton
          className="h-52 w-full"
          aria-busy="true"
          aria-label="Loading providers"
        />
      ) : null}

      {loadState === "ready"
        ? SLOTS.map(({ slot, title, subtitle }) => {
            const stamp = bySlot.get(slot);
            const form = forms[slot] ?? EMPTY;
            const custom = form.provider === "custom";
            return (
              <Surface
                key={slot}
                header={
                  <SurfaceHeaderTitle title={title} subtitle={subtitle} />
                }
              >
                <div className="flex flex-col gap-3">
                  {stamp ? (
                    <p className="m-0 text-sm text-muted-foreground">
                      {stamp.provider} / {stamp.model}
                      {stamp.base_url ? ` · ${stamp.base_url}` : ""}
                      {stamp.api_key_fingerprint
                        ? ` · key ${stamp.api_key_fingerprint}`
                        : " · no key"}
                      {` · saved ${fmtDateTime(stamp.updated_at)} by ${stamp.updated_by}`}
                    </p>
                  ) : (
                    <p className="m-0 text-sm text-muted-foreground">
                      {slot === "review"
                        ? "No provider configured. Reviews will fail until one is saved."
                        : "No classification provider. Decisions are off."}
                    </p>
                  )}

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1 text-sm">
                      <Label
                        htmlFor={`${slot}-provider`}
                        className="font-normal text-muted-foreground"
                      >
                        Provider
                      </Label>
                      <Select
                        value={form.provider}
                        onValueChange={(value) => {
                          const next = value as ProviderKind;
                          setField(slot, {
                            provider: next,
                            protocol:
                              next === "custom" ? "openai-compatible" : "",
                            baseUrl: next === "custom" ? form.baseUrl : "",
                          });
                        }}
                      >
                        <SelectTrigger
                          id={`${slot}-provider`}
                          size="sm"
                          className="w-full"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="openrouter">
                              OpenRouter
                            </SelectItem>
                            <SelectItem value="opencode">OpenCode</SelectItem>
                            <SelectItem value="custom">
                              Custom endpoint
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <label className="flex flex-col gap-1 text-sm">
                      <span className="text-muted-foreground">Model</span>
                      <Input
                        value={form.model}
                        onChange={(e) =>
                          setField(slot, { model: e.target.value })
                        }
                        placeholder={custom ? "model-id" : "minimax/minimax-m3"}
                        autoComplete="off"
                      />
                    </label>
                  </div>

                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {custom ? "Endpoint URL" : "Endpoint override (optional)"}
                    </span>
                    <Input
                      value={form.baseUrl}
                      onChange={(e) =>
                        setField(slot, { baseUrl: e.target.value })
                      }
                      placeholder="https://llm.example/v1"
                      autoComplete="off"
                    />
                  </label>

                  {custom ? (
                    <div className="flex flex-col gap-1 text-sm">
                      <Label
                        htmlFor={`${slot}-protocol`}
                        className="font-normal text-muted-foreground"
                      >
                        Protocol
                      </Label>
                      <Select
                        value={form.protocol || "openai-compatible"}
                        onValueChange={(value) =>
                          setField(slot, {
                            protocol: value as ProviderProtocol,
                          })
                        }
                      >
                        <SelectTrigger
                          id={`${slot}-protocol`}
                          size="sm"
                          className="w-full"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="openai-compatible">
                              OpenAI-compatible
                            </SelectItem>
                            <SelectItem value="anthropic-compatible">
                              Anthropic-compatible
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      API key {form.provider === "custom" ? "(optional)" : ""}
                    </span>
                    <Input
                      type="password"
                      value={form.apiKey}
                      onChange={(e) =>
                        setField(slot, { apiKey: e.target.value })
                      }
                      placeholder={
                        stamp?.api_key_fingerprint
                          ? "Leave blank to keep the stored key"
                          : "Paste the key"
                      }
                      autoComplete="new-password"
                    />
                  </label>

                  {status[slot] ? (
                    <Alert
                      variant={
                        status[slot].kind === "err" ? "destructive" : undefined
                      }
                    >
                      <AlertDescription>{status[slot].text}</AlertDescription>
                    </Alert>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      onClick={() => void save(slot)}
                      disabled={busy[slot] || !form.model.trim()}
                    >
                      {busy[slot] ? "Saving…" : "Save provider"}
                    </Button>
                    {stamp ? (
                      <Button
                        variant="secondary"
                        onClick={() => void remove(slot)}
                        disabled={busy[slot]}
                      >
                        Remove
                      </Button>
                    ) : null}
                    <span className="text-sm text-muted-foreground">
                      Saving validates the shape; the first review validates the
                      endpoint.
                    </span>
                  </div>
                </div>
              </Surface>
            );
          })
        : null}
    </PageContainer>
  );
}
