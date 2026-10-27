import Link from "next/link";
import { PageContainer, Surface, SurfaceHeaderTitle } from "@boop/ui";


// Static page title. The page renders as "Settings" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Settings" };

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

export default async function SettingsIndexPage(props: {
  params: Promise<{ slug: string }>;
}) {
  // The cards must be slug-scoped and rooted at /settings/. A bare
  // relative href ("models") resolves against /t/<slug>/ and lands on
  // /t/<slug>/models, a 404.
  const { slug } = await props.params;
  const base = `/t/${encodeURIComponent(slug)}/settings`;
  return (
    <PageContainer gap="gap-6" maxWidth={980}>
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
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
            gap: "var(--boop-spacing-md)",
          }}
        >
          {sections.map((s) => (
            <Link
              key={s.href}
              href={`${base}/${s.href}`}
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
    </PageContainer>
  );
}
