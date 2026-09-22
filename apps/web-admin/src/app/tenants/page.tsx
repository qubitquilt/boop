import type { components } from "@boop/api-client";

// D8: type-only import proves the @boop/api-client workspace link compiles
// before any runtime fetch lands (BOOP-279).
type AdminTenants = components["schemas"]["AdminTenantListResponse"];
export type { AdminTenants };

export default function Page() {
  const _t: AdminTenants["tenants"][number] | null = null;
  void _t;
  return (
    <div style={{ padding: "1rem" }}>
      <h1>Tenants</h1>
      <p>
        Route shell placeholder — real tenant list (AdminTenantListResponse)
        lands in BOOP-287.
      </p>
    </div>
  );
}
