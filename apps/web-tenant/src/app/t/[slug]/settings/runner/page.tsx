"use client";

import { useEffect, useState, use } from "react";
import { runnerImageSchema, runnerResourcesSchema, type RunnerImageDoc, type RunnerResourcesDoc } from "@/lib/config-schemas";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * BOOP-283b / D2: the runner screen. Image source
 * (repository + tag, optional pinned digest) over
 * runner_image; CPU/memory request-limit pairs + active
 * deadline over runner_resources — both zod-mirrored, each
 * PATCHed separately. Digest display shows the pinned
 * value + mode: stable/latest resolve receiver-side at
 * submit time; the screen never does a live digest lookup.
 */

const page: React.CSSProperties = { padding: "var(--boop-gutter)", display: "flex", flexDirection: "column", gap: "2rem", maxWidth: 640 };
const label: React.CSSProperties = { display: "flex", flexDirection: "column", gap: "0.25rem", fontSize: "0.875rem" };
// auto-fit, not 1fr 1fr: two fixed tracks overflow a phone pane.
// minmax(min(100%, …)) floors each track at its share of the
// container, so the pair collapses to one column on its own.
const grid2: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 180px), 1fr))",
  gap: "0.75rem",
};
const input: React.CSSProperties = {
  padding: "0.35rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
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
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.875rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.875rem" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.875rem" };

export default function RunnerSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [image, setImage] = useState<RunnerImageDoc>({});
  const [resources, setResources] = useState<RunnerResourcesDoc>({});
  const [imageStatus, setImageStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [resStatus, setResStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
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
      } catch (e) {
        if (alive) setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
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

  async function saveImage() {
    setImageStatus(null);
    const parsed = runnerImageSchema.safeParse(image);
    if (!parsed.success) {
      setImageStatus({ kind: "err", text: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      return;
    }
    try {
      await tenantApi().patchTenantConfigField(slug, "runner_image", parsed.data);
      setImageStatus({ kind: "ok", text: "Saved — the next Job pulls this image." });
    } catch (e) {
      setImageStatus({ kind: "err", text: e instanceof BoopApiError ? (e.param ? `${e.param.field}: ${e.param.message}` : `save failed (${e.status})`) : String(e) });
    }
  }

  async function saveResources() {
    setResStatus(null);
    const parsed = runnerResourcesSchema.safeParse(resources);
    if (!parsed.success) {
      setResStatus({ kind: "err", text: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      return;
    }
    try {
      await tenantApi().patchTenantConfigField(slug, "runner_resources", parsed.data);
      setResStatus({ kind: "ok", text: "Saved — the next Job's pod spec carries these." });
    } catch (e) {
      setResStatus({ kind: "err", text: e instanceof BoopApiError ? (e.param ? `${e.param.field}: ${e.param.message}` : `save failed (${e.status})`) : String(e) });
    }
  }

  return (
    <div style={page}>
      {loadError ? <p role="alert">{loadError}</p> : null}

      <section style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
        <h3 style={{ margin: 0 }}>Runner image</h3>
        <p style={{ ...muted, margin: 0 }}>
          Current mode: <strong>{sourceMode}</strong>. stable/latest resolve receiver-side at submit time; a digest pins
          the exact bytes the next Job pulls.
        </p>
        <div style={grid2}>
          <label style={label}>
            Repository
            <input
              style={input}
              value={image.repository ?? ""}
              placeholder="ghcr.io/qubitquilt/boop-runner"
              onChange={(e) => setImage({ ...image, repository: e.target.value || undefined })}
            />
          </label>
          <label style={label}>
            Tag
            <input
              style={input}
              value={image.tag ?? ""}
              placeholder="stable"
              onChange={(e) => setImage({ ...image, tag: e.target.value || undefined })}
            />
          </label>
        </div>
        <label style={label}>
          Pinned digest (sha256:…)
          <input
            style={input}
            value={image.digest ?? ""}
            placeholder="sha256:abcdef0123…"
            onChange={(e) => setImage({ ...image, digest: e.target.value || undefined })}
          />
        </label>
        <div style={{ display: "flex", gap: "1rem", alignItems: "center" }}>
          <button style={button} onClick={() => void saveImage()}>
            Save image
          </button>
          {imageStatus ? <span style={imageStatus.kind === "ok" ? ok : err}>{imageStatus.text}</span> : null}
        </div>
      </section>

      <section style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
        <h3 style={{ margin: 0 }}>Resources</h3>
        <div style={grid2}>
          <label style={label}>
            CPU request
            <input style={input} value={resources.cpu_request ?? ""} placeholder="500m" onChange={(e) => setResources({ ...resources, cpu_request: e.target.value || undefined })} />
          </label>
          <label style={label}>
            CPU limit
            <input style={input} value={resources.cpu_limit ?? ""} placeholder="1000m" onChange={(e) => setResources({ ...resources, cpu_limit: e.target.value || undefined })} />
          </label>
          <label style={label}>
            Memory request
            <input style={input} value={resources.memory_request ?? ""} placeholder="512Mi" onChange={(e) => setResources({ ...resources, memory_request: e.target.value || undefined })} />
          </label>
          <label style={label}>
            Memory limit
            <input style={input} value={resources.memory_limit ?? ""} placeholder="2Gi" onChange={(e) => setResources({ ...resources, memory_limit: e.target.value || undefined })} />
          </label>
          <label style={label}>
            Active deadline (seconds)
            <input
              style={input}
              type="number"
              min={1}
              value={resources.active_deadline_seconds ?? ""}
              placeholder="3600"
              onChange={(e) => setResources({ ...resources, active_deadline_seconds: e.target.value === "" ? undefined : Number(e.target.value) })}
            />
          </label>
        </div>
        <p style={{ ...muted, margin: 0 }}>
          Kubernetes quantity strings. Per-stage timeouts are stored-only today (no pod-spec mapping yet) — set them
          through the API if you need them reserved.
        </p>
        <div style={{ display: "flex", gap: "1rem", alignItems: "center" }}>
          <button style={button} onClick={() => void saveResources()}>
            Save resources
          </button>
          {resStatus ? <span style={resStatus.kind === "ok" ? ok : err}>{resStatus.text}</span> : null}
        </div>
      </section>
    </div>
  );
}
