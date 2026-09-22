"use client";

import { useState } from "react";
import { useAdminApi } from "../../../lib/admin-api-client";
import { errorText } from "../../../lib/use-api-data";

// BOOP-286d: the danger zone — the only write surface
// beyond config. Pause / resume are direct (with a confirm);
// offboard requires typing the tenant's display name (client
// confirmation) and the receiver refuses while runs are
// in flight (the receiver-side second confirmation).

const card: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: 6,
  padding: "var(--boop-spacing-md)",
  maxWidth: 640,
  marginBottom: "var(--boop-spacing-md)",
};

export function DangerZone({ tenantId, displayName, paused }: { tenantId: string; displayName: string; paused: boolean }) {
  return (
    <div>
      <div style={card}>
        <h3 style={{ marginTop: 0 }}>Pause / resume</h3>
        <p style={{ color: "var(--boop-color-muted)" }}>
          A paused tenant rejects new webhooks with the rate_limited ack (status tenant_paused) until resumed.
        </p>
        <PauseControls tenantId={tenantId} paused={paused} />
      </div>
      <div style={{ ...card, borderColor: "var(--boop-accent-bad)" }}>
        <h3 style={{ marginTop: 0, color: "var(--boop-accent-bad)" }}>Offboard</h3>
        <p style={{ color: "var(--boop-color-muted)" }}>
          Removes the tenant&apos;s IngressRoute + repo PVCs/Leases and marks the tenant offboarded. Webhooks
          then ack as ignored. In-flight runs must drain first.
        </p>
        <OffboardControls tenantId={tenantId} displayName={displayName} />
      </div>
    </div>
  );
}

function PauseControls({ tenantId, paused }: { tenantId: string; paused: boolean }) {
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
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span>{state ? "Resume" : "Pause"} tenant {tenantId}?</span>
          <button type="button" disabled={busy} onClick={() => act(state ? "resume" : "pause")}>
            {busy ? "Working…" : "Confirm"}
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => setConfirming(true)}>
          {state ? "Resume tenant" : "Pause tenant"}
        </button>
      )}
      {err ? <p style={errorText}>⚠ {err}</p> : null}
    </div>
  );
}

function OffboardControls({ tenantId, displayName }: { tenantId: string; displayName: string }) {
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
      const res = await api.del<{ deleted_crs: string[]; deleted_pvcs: string[]; deleted_leases: string[] }>(
        `/api/admin/tenants/${encodeURIComponent(tenantId)}`,
      );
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
        <p style={{ color: "var(--boop-accent-good)" }}>{result}</p>
      ) : (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420 }}>
            <span>Type the tenant display name ({displayName}) to enable offboarding</span>
            <input type="text" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </label>
          {confirming ? (
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
              <span>This schedules the cleanup and cannot be undone here. Proceed?</span>
              <button type="button" disabled={busy} onClick={offboard}>
                {busy ? "Offboarding…" : "Confirm offboard"}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!typedMatches || busy}
              style={{ marginTop: 8 }}
              onClick={() => setConfirming(true)}
            >
              Offboard tenant
            </button>
          )}
        </>
      )}
      {err ? <p style={errorText}>⚠ {err}</p> : null}
    </div>
  );
}
