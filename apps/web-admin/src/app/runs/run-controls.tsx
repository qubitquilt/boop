"use client";

import { useState } from "react";
import { Button, Input } from "@boop/ui";
import { adminJson, adminFetch, BoopApiError, type components } from "@boop/api-client/admin";

// BOOP-393: the run-detail rerun control. Two-step inline
// confirm (the danger-zone pattern) + a required reason — the
// empty-reason input disables the confirm button, mirroring
// the offboard type-to-confirm discipline. A 409 surfaces the
// receiver's reason text, not a generic failure.
//
// BOOP-394: the cancel control beside it — pending/running
// runs only; on 409 (already terminal) the parent's live
// polling refreshes the page, so the control re-renders to
// the rerun-only state instead of erroring.

function isTerminal(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "canceled";
}

function isCancelable(status: string): boolean {
  return status === "pending" || status === "running";
}

export function RunControls({ run, onChanged }: { run: { id: string; status: string }; onChanged?: () => void }) {
  // adminFetch rides the same-origin proxy with the admin
  // session cookie — no provider needed (this component
  // renders inside a server page's tree; the AdminApiProvider
  // wrapper would be another option, but the fetch-based
  // helpers keep the provider boundary out of the detail page).
  const post = async (path: string, body: unknown): Promise<Response> =>
    adminFetch(path, { method: "POST", body: JSON.stringify(body) });
  const errOf = (e: unknown): { status: number; body: string } => {
    if (e instanceof BoopApiError) return { status: e.status, body: e.message };
    return { status: 0, body: e instanceof Error ? e.message : String(e) };
  };
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const terminal = isTerminal(run.status);
  const cancelable = isCancelable(run.status);
  if (!terminal && !cancelable) {
    return null;
  }

  const rerun = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await post(`/api/admin/runs/${encodeURIComponent(run.id)}/rerun`, { confirm: true, reason });
      const raw = await res.text();
      if (!res.ok) {
        setErr(`boop api ${res.status}: ${raw.slice(0, 200)}`);
      } else {
        const parsed = JSON.parse(raw || "{}") as { new_run_id: string };
        setDone(`Re-run minted: ${parsed.new_run_id}`);
        setConfirming(false);
        setReason("");
      }
    } catch (e) {
      setErr(errOf(e).body);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await post(`/api/admin/runs/${encodeURIComponent(run.id)}/cancel`, { confirm: true, reason });
      const raw = await res.text();
      if (res.status === 409) {
        // The run went terminal during the call — the race
        // resolved favorably. Re-read the run; the parent's
        // polling picks the fresh status up.
        setDone("The run finished before the cancel landed — showing the current state.");
        setConfirming(false);
        try {
          const fresh = await adminJson<components["schemas"]["AdminRunWithDiagnostics"]>(
            `/api/admin/runs/${encodeURIComponent(run.id)}`,
          );
          run.status = fresh.status;
          onChanged?.();
        } catch {
          // the polling path still owns refresh
        }
      } else if (!res.ok) {
        setErr(`boop api ${res.status}: ${raw.slice(0, 200)}`);
      } else {
        setDone("Cancel recorded — the run transitions on the reconciler's next tick.");
        setConfirming(false);
        setReason("");
      }
    } catch (e) {
      setErr(errOf(e).body);
    } finally {
      setBusy(false);
    }
  };

  const verb = terminal ? "re-run" : "cancel";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-sm)" }}>
      {done ? <p style={{ color: "var(--boop-accent-good)", fontSize: "var(--boop-font-size-sm)", margin: 0 }}>{done}</p> : null}
      {confirming ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-sm)" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420 }}>
            <span style={{ color: "var(--boop-fg-soft)", fontSize: "var(--boop-font-size-sm)" }}>
              {terminal
                ? "Why is this run being re-run? The reason is recorded in the audit log."
                : "Why is this run being canceled? The reason is recorded in the audit log."}
            </span>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} id="run-reason-input" />
          </label>
          <div style={{ display: "flex", gap: "var(--boop-spacing-sm)", alignItems: "center" }}>
            <Button
              variant="primary"
              disabled={busy || reason.trim() === ""}
              onClick={() => void (terminal ? rerun() : cancel())}
              testId={terminal ? "rerun-confirm" : "cancel-confirm"}
            >
              {busy ? "Working…" : `Confirm ${verb}`}
            </Button>
            <Button disabled={busy} onClick={() => setConfirming(false)}>
              Dismiss
            </Button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", gap: "var(--boop-spacing-sm)" }}>
          {terminal ? (
            <Button onClick={() => setConfirming(true)} testId="rerun-start">
              Re-run
            </Button>
          ) : null}
          {cancelable ? (
            <Button onClick={() => setConfirming(true)} testId="cancel-start">
              Cancel run
            </Button>
          ) : null}
        </div>
      )}
      {err ? (
        <p style={{ color: "var(--boop-blocking)", fontSize: "var(--boop-font-size-sm)", margin: 0 }} data-testid="run-control-error">
          {err}
        </p>
      ) : null}
    </div>
  );
}
