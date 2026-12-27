"use client";

import Link from "next/link";
import { Alert, AlertDescription, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";

export function SecretsTab() {
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Credentials & secrets"
          subtitle="Tenant-managed provider keys live in the tenant console; platform receiver secrets are tracked under Secret rotation."
        />
      }
    >
      <div className="flex flex-col gap-4">
        <Alert>
          <AlertDescription>
            Tenant BYOK provider keys and legacy secrets are encrypted at rest and never exposed in the admin console.
            Tenant owners rotate them from their workspace under Settings → Providers.
          </AlertDescription>
        </Alert>
        <div>
          <Link
            href="/settings/secret-rotation"
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            View platform secret rotation
          </Link>
        </div>
      </div>
    </Surface>
  );
}
