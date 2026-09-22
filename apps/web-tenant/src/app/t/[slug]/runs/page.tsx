import type { components } from "@boop/api-client";

// D8: type-only import proves the @boop/api-client workspace link compiles
// before any runtime fetch lands (BOOP-280).
type RunsSummary = components["schemas"]["TenantSummary"];
export type { RunsSummary };

export default function Page() {
  const _s: RunsSummary | null = null;
  void _s;
  return (
    <div style={{ padding: "1rem" }}>
      <h1>Runs</h1>
      <p>Route shell placeholder — runs list lands with BOOP-281.</p>
    </div>
  );
}
