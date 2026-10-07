"use client";

import { useState } from "react";
import { Button, Input, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { useAdminApi } from "../../../lib/admin-api-client";

// BOOP-286d: the danger zone — the only write surface
// beyond config. Pause / resume are direct (with a confirm);
// offboard requires typing the tenant's display name (client
// confirmation) and the receiver refuses while runs are
// in flight (the receiver-side second confirmation).

export function DangerZone({
  tenantId,
  displayName,
  paused,
}: {
  tenantId: string;
  displayName: string;
  paused: boolean;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-xl)" }}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Pause / resume"
            subtitle="A paused tenant rejects new webhooks with the rate_limited ack (status tenant_paused) until resumed."
          />
        }
      >
        <PauseControls tenantId={tenantId} paused={paused} />
      </Surface>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Offboard"
            subtitle="Removes the tenant's IngressRoute + repo PVCs/Leases and marks the tenant offboarded. Webhooks then ack as ignored. In-flight runs must drain first."
            tone="danger"
          />
        }
      >
        <OffboardControls tenantId={tenantId} displayName={displayName} />
      </Surface>
    </div>
  );
}

function PauseControls({
  tenantId,
  paused,
}: {
  tenantId: string;
  paused: boolean;
}) {
  const api = useAdminApi();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [state, setState] = useState(paused);

  const act = async (action: "pause" | "resume") => {
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/api/admin/tenants/${encodeURIComponent(tenantId)}/${action}`);
      setState(action === "pause");
      setConfirming(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      {confirming ? (
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-sm)",
            alignItems: "center",
          }}
        >
          <span style={{ color: "var(--boop-fg-soft)" }}>
            {state ? "Resume" : "Pause"} tenant {tenantId}?
          </span>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => act(state ? "resume" : "pause")}
          >
            {busy ? "Working…" : "Confirm"}
          </Button>
          <Button disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button onClick={() => setConfirming(true)}>
          {state ? "Resume tenant" : "Pause tenant"}
        </Button>
      )}
      {err ? (
        <p
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
            margin: "var(--boop-spacing-md) 0 0",
          }}
        >
          ⚠ {err}
        </p>
      ) : null}
    </div>
  );
}

function OffboardControls({
  tenantId,
  displayName,
}: {
  tenantId: string;
  displayName: string;
}) {
  const api = useAdminApi();
  const [typed, setTyped] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const offboard = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await api.del<{
        deleted_crs: string[];
        deleted_pvcs: string[];
        deleted_leases: string[];
      }>(`/api/admin/tenants/${encodeURIComponent(tenantId)}`);
      setDone(true);
      setConfirming(false);
      setResult(
        `Offboarded. Deleted ${res.deleted_crs?.length ?? 0} IngressRoute(s), ${res.deleted_pvcs?.length ?? 0} PVC(s), ${res.deleted_leases?.length ?? 0} Lease(s).`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const typedMatches = typed.trim() === displayName;
  return (
    <div>
      {done ? (
        <p
          style={{
            color: "var(--boop-accent-good)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          {result}
        </p>
      ) : (
        <>
          <label
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 4,
              maxWidth: 420,
            }}
          >
            <span
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
              }}
            >
              Type the tenant display name ({displayName}) to enable offboarding
            </span>
            <Input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
          {confirming ? (
            <div
              style={{
                display: "flex",
                gap: "var(--boop-spacing-sm)",
                alignItems: "center",
                marginTop: "var(--boop-spacing-sm)",
              }}
            >
              <span style={{ color: "var(--boop-fg-soft)" }}>
                This schedules the cleanup and cannot be undone here.
                Proceed?
              </span>
              <Button
                variant="danger"
                disabled={busy}
                onClick={offboard}
              >
                {busy ? "Offboarding…" : "Confirm offboard"}
              </Button>
              <Button disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div style={{ marginTop: "var(--boop-spacing-sm)" }}>
              <Button
                variant="danger"
                disabled={!typedMatches || busy}
                onClick={() => setConfirming(true)}
              >
                Offboard tenant
              </Button>
            </div>
          )}
        </>
      )}
      {err ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
            margin: "var(--boop-spacing-sm) 0 0",
          }}
        >
          ⚠ {err}
        </p>
      ) : null}
    </div>
  );
}
