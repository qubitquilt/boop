import Link from "next/link";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";


// Static page title. The page renders as "Settings" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Settings" };

// BOOP-44: the settings index. The four surfaces are
// sibling routes; 287f's persona preview (BOOP-48
// dependency) is a forward reference.

const links = [
  { href: "/settings/profiles", title: "Runner profiles", detail: "Inspect runner profiles, engines, token permissions, and limits." },
  { href: "/settings/admins", title: "Admins", detail: "Manage the platform_admins rows." },
  { href: "/settings/feature-flags", title: "Feature flags", detail: "Per-tenant toggles; the next Job picks them up." },
  { href: "/settings/secret-rotation", title: "Secret rotation", detail: "Fingerprints + rotation status." },
  { href: "/settings/persona-preview", title: "Persona preview", detail: "A fake review under each voice (BOOP-48)." },
  // BOOP-103. Linked from Settings for discoverability but filed under the
  // Platform nav group: retrospectives are platform data, and the tenant
  // console never reads them.
  {
    href: "/retrospectives",
    title: "Retrospectives",
    detail: "How effective past reviews were, by sampling stratum.",
  },
];

export default function SettingsPage() {
  return (
    <div className="mx-auto w-full max-w-[980px] p-[var(--boop-gutter)]">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Platform settings"
            subtitle="Configure admins, flags, secret rotation, and persona previews"
          />
        }
      >
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-4">
          {links.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="rounded-md border bg-muted p-4 text-inherit no-underline transition-colors hover:bg-accent"
            >
              <strong className="text-sm font-medium text-foreground">
                {link.title}
              </strong>
              <p className="mt-1 mb-0 text-xs text-muted-foreground">
                {link.detail}
              </p>
            </Link>
          ))}
        </div>
      </Surface>
    </div>
  );
}
