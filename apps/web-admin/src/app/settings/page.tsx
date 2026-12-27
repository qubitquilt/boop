import Link from "next/link";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";

export const metadata = { title: "Settings" };

const links = [
  {
    href: "/settings/profiles",
    title: "Runner profiles",
    detail: "Inspect runner profiles, engines, token permissions, and limits.",
  },
  {
    href: "/settings/feature-flags",
    title: "Feature flags",
    detail: "Per-tenant and per-repo toggles; the next Job picks them up.",
  },
  {
    href: "/settings/admins",
    title: "Admins",
    detail: "View and manage the legacy platform admin directory (GitHub org ownership controls login).",
  },
  {
    href: "/settings/secret-rotation",
    title: "Secret rotation",
    detail: "Fingerprints and rotation status for receiver secrets.",
  },
  {
    href: "/settings/persona-preview",
    title: "Persona preview",
    detail: "Preview a sample review rendered under each narrator persona.",
  },
  {
    href: "/settings/brand",
    title: "Brand kit",
    detail: "Color tokens, mascot variants, and surface contrast reference.",
  },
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
            subtitle="Configure runner profiles, flags, admin directory, secrets, personas, and brand kit"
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
