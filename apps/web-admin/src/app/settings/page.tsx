import Link from "next/link";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";


// Static page title. The page renders as "Settings" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Settings" };

// BOOP-44: the settings index. The four surfaces are
// sibling routes; 287f's persona preview (BOOP-48
// dependency) is a forward reference.

const links = [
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
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 980,
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Platform settings"
            subtitle="Configure admins, flags, secret rotation, and persona previews"
          />
        }
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
            gap: "var(--boop-spacing-md)",
          }}
        >
          {links.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              style={{
                textDecoration: "none",
                color: "inherit",
                border: "1px solid var(--boop-border)",
                borderRadius: "var(--boop-radius)",
                padding: "var(--boop-spacing-md)",
                background: "var(--boop-surface-2)",
              }}
            >
              <strong
                style={{
                  color: "var(--boop-fg)",
                  fontSize: "var(--boop-font-size-sm)",
                  fontWeight: 550,
                }}
              >
                {link.title}
              </strong>
              <p
                style={{
                  color: "var(--boop-fg-muted)",
                  fontSize: "var(--boop-font-size-2xs)",
                  margin: "4px 0 0",
                }}
              >
                {link.detail}
              </p>
            </Link>
          ))}
        </div>
      </Surface>
    </div>
  );
}
