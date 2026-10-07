import Link from "next/link";
import { EmptyState, Surface, SurfaceHeaderTitle } from "@boop/ui";

const sections = [
  { href: "persona", title: "Persona", detail: "Voice + forbidden terms + addendum." },
  { href: "models", title: "Models", detail: "Per-stage model id, temperature, max tokens." },
  { href: "skills", title: "Skills", detail: "Skill catalog (tier-filtered) + custom add/remove." },
  { href: "budget", title: "Budget", detail: "Monthly USD cap + alert threshold + on-cap behavior." },
  { href: "runner", title: "Runner", detail: "Runner image (repo + tag + pinned digest) + resources." },
  { href: "setup", title: "Setup", detail: ".boop/setup.yaml editor." },
  { href: "secrets", title: "Secrets", detail: "OpenRouter key + audit trail." },
  { href: "repos", title: "Repos", detail: "Onboarded repos + provisioning state." },
  { href: "members", title: "Members", detail: "Tenant members + role + last seen." },
];

export default function SettingsIndexPage() {
  return (
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 980,
        margin: "0 auto",
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Pick a section"
            subtitle="Settings is the admin surface for this tenant"
          />
        }
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "var(--boop-spacing-md)",
          }}
        >
          {sections.map((s) => (
            <Link
              key={s.href}
              href={s.href}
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
                {s.title}
              </strong>
              <p
                style={{
                  color: "var(--boop-fg-muted)",
                  fontSize: "var(--boop-font-size-2xs)",
                  margin: "4px 0 0",
                }}
              >
                {s.detail}
              </p>
            </Link>
          ))}
        </div>
      </Surface>
    </div>
  );
}
