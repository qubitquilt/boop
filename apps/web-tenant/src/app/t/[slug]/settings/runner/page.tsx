"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  runnerImageSchema,
  runnerResourcesSchema,
  type RunnerImageDoc,
  type RunnerResourcesDoc,
} from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";
import type { RunnerProfile, TenantRoutingRule } from "@boop/api-client/tenant";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  PageContainer,
  ProfileBadge,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  describeProfilePermissions,
} from "@boop/ui";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-40 / D2: the runner screen. Image source
 * (repository + tag, optional pinned digest) over
 * runner_image; CPU/memory request-limit pairs + active
 * deadline over runner_resources, both zod-mirrored, each
 * PATCHed separately. Digest display shows the pinned
 * value + mode: stable/latest resolve receiver-side at
 * submit time; the screen never does a live digest lookup.
 */

export default function RunnerSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [image, setImage] = useState<RunnerImageDoc>({});
  const [resources, setResources] = useState<RunnerResourcesDoc>({});
  const [imageStatus, setImageStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [resStatus, setResStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [saving, setSaving] = useState<"image" | "resources" | null>(null);
  const [profiles, setProfiles] = useState<RunnerProfile[]>([]);
  const [profilesState, setProfilesState] = useState<
    "loading" | "ready" | "failed"
  >("loading");
  const [profilesError, setProfilesError] = useState<string | null>(null);
  const [routingRules, setRoutingRules] = useState<TenantRoutingRule[]>([]);
  const [routingState, setRoutingState] = useState<"loading" | "ready" | "failed">("loading");
  const [routingError, setRoutingError] = useState<string | null>(null);
  const [routingBusy, setRoutingBusy] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const loadRouting = useCallback(async () => {
    try {
      const res = await tenantApi().listTenantRouting(slug);
      setRoutingRules(res.rules ?? []);
      setRoutingError(null);
      setRoutingState("ready");
    } catch {
      setRoutingError("We could not load event routing rules. Reload to retry.");
      setRoutingState("failed");
    }
  }, [slug]);

  useEffect(() => {
    void loadRouting();
  }, [loadRouting]);

  async function toggleRouting(rule: TenantRoutingRule) {
    setRoutingBusy(rule.event_type);
    setRoutingError(null);
    try {
      const updated = await tenantApi().putTenantRouting(slug, rule.event_type, {
        enabled: !rule.enabled,
      });
      setRoutingRules((prev) =>
        prev.map((r) => (r.event_type === updated.event_type ? updated : r)),
      );
    } catch (e) {
      setRoutingError(
        e instanceof BoopApiError && e.param
          ? `${e.param.field}: ${e.param.message}`
          : "We could not update this routing rule.",
      );
    } finally {
      setRoutingBusy(null);
    }
  }

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await tenantApi().listTenantProfiles(slug);
        if (!alive) return;
        setProfiles(res.profiles ?? []);
        setProfilesState("ready");
      } catch {
        if (alive) {
          setProfilesError(
            "We could not load the runner profiles available to this workspace. Reload the page to try again.",
          );
          setProfilesState("failed");
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const config = await tenantApi().tenantConfig(slug);
        if (!alive) return;
        for (const [key, set] of [
          ["runner_image", setImage],
          ["runner_resources", setResources],
        ] as const) {
          const doc = config[key];
          if (doc && typeof doc === "object" && !Array.isArray(doc)) {
            set(doc as unknown as Record<string, never>);
          }
        }
        setLoadState("ready");
      } catch {
        if (alive) {
          setLoadError(
            "We could not load the saved runner settings. Reload before editing so existing values are not replaced.",
          );
          setLoadState("failed");
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  const sourceMode = image.digest
    ? "pinned digest"
    : image.tag
      ? `tag ${image.tag}`
      : "receiver default (stable)";

  function updateImage(patch: Partial<RunnerImageDoc>) {
    setImage((current) => ({ ...current, ...patch }));
    setImageStatus(null);
  }

  function updateResources(patch: Partial<RunnerResourcesDoc>) {
    setResources((current) => ({ ...current, ...patch }));
    setResStatus(null);
  }

  async function saveImage() {
    if (loadState !== "ready" || saving !== null) return;
    setImageStatus(null);
    const parsed = runnerImageSchema.safeParse(image);
    if (!parsed.success) {
      setImageStatus({
        kind: "err",
        text: parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
      return;
    }
    setSaving("image");
    try {
      await tenantApi().patchTenantConfigField(
        slug,
        "runner_image",
        parsed.data,
      );
      setImageStatus({
        kind: "ok",
        text: "Runner image saved. New review jobs will use it.",
      });
    } catch (e) {
      setImageStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not save the runner image. Try again.",
      });
    } finally {
      setSaving(null);
    }
  }

  async function saveResources() {
    if (loadState !== "ready" || saving !== null) return;
    setResStatus(null);
    const parsed = runnerResourcesSchema.safeParse(resources);
    if (!parsed.success) {
      setResStatus({
        kind: "err",
        text: parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
      return;
    }
    setSaving("resources");
    try {
      await tenantApi().patchTenantConfigField(
        slug,
        "runner_resources",
        parsed.data,
      );
      setResStatus({
        kind: "ok",
        text: "Resource settings saved. New review jobs will use them.",
      });
    } catch (e) {
      setResStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not save the resource settings. Try again.",
      });
    } finally {
      setSaving(null);
    }
  }

  return (
    <PageContainer gap="gap-4" maxWidth={920}>
      <Surface
        data-testid="tenant-runners-profiles"
        header={
          <SurfaceHeaderTitle
            title="Runners"
            subtitle="Available runner profiles for this workspace (read-only)"
          />
        }
      >
        <div className="flex flex-col gap-4">
          <p className="m-0 max-w-3xl text-sm text-muted-foreground">
            Runner profiles are platform configuration and are read-only here.
            Each job receives a narrowed GitHub token scoped to the permissions
            listed below.
          </p>
          {profilesError ? (
            <Alert variant="destructive" data-testid="tenant-profiles-error">
              <AlertDescription>{profilesError}</AlertDescription>
            </Alert>
          ) : null}
          {profilesState === "loading" ? (
            <Skeleton className="h-32 w-full" />
          ) : null}
          {profilesState === "ready" && profiles.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">
              No runner profiles are available for this workspace.
            </p>
          ) : null}
          {profilesState === "ready" && profiles.length > 0 ? (
            <div className="flex flex-col divide-y divide-border">
              {profiles.map((profile) => {
                const perms = describeProfilePermissions(
                  profile.token_permissions,
                  profile.repository_scope,
                );
                return (
                  <div
                    key={profile.name}
                    data-testid={`tenant-profile-${profile.name}`}
                    className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <ProfileBadge profile={profile.name} />
                    </div>
                    <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
                      <div className="min-w-0">
                        <dt className="text-xs font-medium text-muted-foreground">
                          May read
                        </dt>
                        <dd className="mt-1 m-0 text-foreground">
                          {perms.reads.length > 0
                            ? perms.reads.join("; ")
                            : "None"}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-xs font-medium text-muted-foreground">
                          May write
                        </dt>
                        <dd className="mt-1 m-0 text-foreground">
                          {perms.writes.length > 0
                            ? perms.writes.join("; ")
                            : "Nothing (read-only)"}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-xs font-medium text-muted-foreground">
                          Push access
                        </dt>
                        <dd className="mt-1 m-0 text-foreground">
                          {perms.pushSummary}
                        </dd>
                      </div>
                    </dl>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </Surface>

      <Surface
        data-testid="tenant-routing-rules"
        header={
          <SurfaceHeaderTitle
            title="Event routing"
            subtitle="Which GitHub events trigger each runner profile"
          />
        }
      >
        {routingError ? (
          <Alert variant="destructive" className="mb-3">
            <AlertDescription>{routingError}</AlertDescription>
          </Alert>
        ) : null}
        {routingState === "loading" ? (
          <Skeleton className="h-28 w-full" />
        ) : routingRules.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">No routing rules returned.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>Profile</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {routingRules.map((rule) => (
                <TableRow key={rule.event_type}>
                  <TableCell className="font-mono text-xs">{rule.event_type}</TableCell>
                  <TableCell>
                    {rule.profile_name ? (
                      <ProfileBadge profile={rule.profile_name} />
                    ) : (
                      <span className="text-xs text-muted-foreground">Platform</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant={rule.enabled ? "default" : "outline"}>
                      {rule.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                    {rule.overridden ? (
                      <span className="ml-2 text-xs text-muted-foreground">overridden</span>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-right">
                    {rule.can_override ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={routingBusy === rule.event_type}
                        onClick={() => void toggleRouting(rule)}
                      >
                        {rule.enabled ? "Disable" : "Enable"}
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {rule.platform_enabled ? "Platform managed" : "Disabled platform-wide"}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Surface>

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
      {loadState === "loading" ? <Skeleton className="h-24 w-full" /> : null}
      {loadState === "ready" ? (
        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="flex flex-col gap-4">
          <CollapsibleTrigger className="flex w-fit cursor-pointer items-center gap-2 rounded-sm border border-border bg-card px-3 py-2 text-sm font-medium text-foreground hover:bg-accent">
            {advancedOpen ? "▾" : "▸"} Advanced execution overrides (container image &amp; compute)
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-4">
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Runner image"
                subtitle={`Current mode: ${sourceMode}`}
              />
            }
          >
            <div className="flex flex-col gap-4">
              <p className="m-0 max-w-3xl text-sm text-muted-foreground">
                Tags such as stable resolve when a review starts. A pinned
                digest uses the exact image version you specify.
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                  Repository
                  <Input
                    aria-label="Runner image repository"
                    value={image.repository ?? ""}
                    placeholder="ghcr.io/qubitquilt/boop-runner"
                    disabled={saving !== null}
                    onChange={(e) =>
                      updateImage({ repository: e.target.value || undefined })
                    }
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                  Tag
                  <Input
                    aria-label="Runner image tag"
                    value={image.tag ?? ""}
                    placeholder="stable"
                    disabled={saving !== null}
                    onChange={(e) =>
                      updateImage({ tag: e.target.value || undefined })
                    }
                  />
                </label>
              </div>
              <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                Pinned digest
                <Input
                  aria-label="Pinned runner image digest"
                  value={image.digest ?? ""}
                  placeholder="sha256:abcdef0123…"
                  disabled={saving !== null}
                  onChange={(e) =>
                    updateImage({ digest: e.target.value || undefined })
                  }
                />
                <span className="text-xs font-normal text-muted-foreground">
                  Optional. When set, the digest takes precedence over the tag.
                </span>
              </label>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="primary"
                  disabled={saving !== null}
                  onClick={() => void saveImage()}
                >
                  {saving === "image" ? "Saving…" : "Save image"}
                </Button>
                {imageStatus ? (
                  <span
                    role={imageStatus.kind === "err" ? "alert" : "status"}
                    className={
                      imageStatus.kind === "ok"
                        ? "text-sm text-status-succeeded-fg"
                        : "text-sm text-destructive"
                    }
                  >
                    {imageStatus.text}
                  </span>
                ) : null}
              </div>
            </div>
          </Surface>

          <Surface
            header={
              <SurfaceHeaderTitle
                title="Resources"
                subtitle="CPU and memory limits for each review job"
              />
            }
          >
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                  CPU request
                  <Input
                    aria-label="CPU request"
                    value={resources.cpu_request ?? ""}
                    placeholder="500m"
                    disabled={saving !== null}
                    onChange={(e) =>
                      updateResources({
                        cpu_request: e.target.value || undefined,
                      })
                    }
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                  CPU limit
                  <Input
                    aria-label="CPU limit"
                    value={resources.cpu_limit ?? ""}
                    placeholder="1000m"
                    disabled={saving !== null}
                    onChange={(e) =>
                      updateResources({
                        cpu_limit: e.target.value || undefined,
                      })
                    }
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                  Memory request
                  <Input
                    aria-label="Memory request"
                    value={resources.memory_request ?? ""}
                    placeholder="512Mi"
                    disabled={saving !== null}
                    onChange={(e) =>
                      updateResources({
                        memory_request: e.target.value || undefined,
                      })
                    }
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                  Memory limit
                  <Input
                    aria-label="Memory limit"
                    value={resources.memory_limit ?? ""}
                    placeholder="2Gi"
                    disabled={saving !== null}
                    onChange={(e) =>
                      updateResources({
                        memory_limit: e.target.value || undefined,
                      })
                    }
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
                  Maximum job time (seconds)
                  <Input
                    aria-label="Maximum job time in seconds"
                    type="number"
                    min={1}
                    value={resources.active_deadline_seconds ?? ""}
                    placeholder="3600"
                    disabled={saving !== null}
                    onChange={(e) =>
                      updateResources({
                        active_deadline_seconds:
                          e.target.value === ""
                            ? undefined
                            : Number(e.target.value),
                      })
                    }
                  />
                </label>
              </div>
              <p className="m-0 max-w-3xl text-sm text-muted-foreground">
                CPU and memory use Kubernetes quantity values, such as 500m and
                512Mi. These settings apply to new jobs.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="primary"
                  disabled={saving !== null}
                  onClick={() => void saveResources()}
                >
                  {saving === "resources" ? "Saving…" : "Save resources"}
                </Button>
                {resStatus ? (
                  <span
                    role={resStatus.kind === "err" ? "alert" : "status"}
                    className={
                      resStatus.kind === "ok"
                        ? "text-sm text-status-succeeded-fg"
                        : "text-sm text-destructive"
                    }
                  >
                    {resStatus.text}
                  </span>
                ) : null}
              </div>
            </div>
          </Surface>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </PageContainer>
  );
}
