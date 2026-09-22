import type { components } from "@boop/api-client";
import { adminApi } from "../../../lib/admin-api";

// BOOP-287e (D8): the secret-rotation status page.
// Read-only; the receiver reports what it knows from its
// env + KMS metadata — fingerprints only, never secret
// bytes. last_rotated is null where the source cannot know;
// the docs/secrets.md runbook is the operator record.

export const dynamic = "force-dynamic";

type SecretRotationEntry = components["schemas"]["AdminSecretRotationResponse"]["secrets"][number];

export default async function SecretRotationPage() {
  let secrets: SecretRotationEntry[] = [];
  let error: string | null = null;
  try {
    const data = await (await adminApi()).adminSecretRotation();
    secrets = data.secrets ?? [];
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Secret rotation</h1>
      {error ? <p style={{ color: "var(--boop-accent-bad)" }}>{error}</p> : null}
      <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "var(--boop-font-size)", maxWidth: 860 }}>
        <thead>
          <tr>
            {["Secret", "Configured", "Fingerprint", "Last rotated", "Source"].map((h) => (
              <th key={h} style={{ textAlign: "left", padding: "4px 10px", borderBottom: "2px solid var(--boop-color-border)" }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {secrets.map((s) => (
            <tr key={s.name}>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}><code>{s.name}</code></td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{s.configured ? "yes" : "NO"}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{s.fingerprint || "—"}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{s.last_rotated ?? "unknown (env-stamped)"}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{s.source}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ color: "var(--boop-color-muted)" }}>
        Rotation runbooks live in docs/secrets.md. A secret that is not Configured means the receiver booted
        without it — check the boot logs.
      </p>
    </div>
  );
}
