import Link from "next/link";
import { PageContainer, PageHeader, Surface, SurfaceHeaderTitle } from "@boop/ui";

export const metadata = { title: "Settings" };

const groups = [
  {
    title: "AI & Review",
    description: "Choose model providers, voice, and review lenses.",
    sections: [
      {
        href: "providers",
        title: "Providers & keys",
        detail: "Bring your own LLM provider and key (overrides legacy key and platform default).",
      },
      {
        href: "models",
        title: "Stage models",
        detail: "Override the model, temperature, and limits for specific pipeline stages.",
      },
      {
        href: "persona",
        title: "Voice & persona",
        detail: "Shape tone, vocabulary, and team-specific guidance.",
      },
      {
        href: "skills",
        title: "Skills & lenses",
        detail: "Select built-in review skills and write custom lenses.",
      },
    ],
  },
  {
    title: "Orchestration & Execution",
    description: "Control event routing, runner profiles, repositories, and templates.",
    sections: [
      {
        href: "runner",
        title: "Runners & routing",
        detail: "Inspect runner profiles, toggle allowed event routes, and set advanced compute overrides.",
      },
      {
        href: "repos",
        title: "Repositories",
        detail: "Connect repositories and check sync status.",
      },
      {
        href: "setup",
        title: "Setup manifest",
        detail: "Validate and store a .boop/setup.yaml template for your repositories.",
      },
      {
        href: "secrets",
        title: "Legacy secret",
        detail: "Manage the legacy tenant OpenRouter key (used only if no review provider is set).",
      },
    ],
  },
  {
    title: "Workspace",
    description: "Manage spend limits and team access.",
    sections: [
      {
        href: "budget",
        title: "Budget",
        detail: "Set a monthly cap and over-cap behavior.",
      },
      {
        href: "members",
        title: "Members",
        detail: "Invite people and manage workspace roles.",
      },
    ],
  },
];

export default async function SettingsIndexPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await props.params;
  const base = `/t/${encodeURIComponent(slug)}/settings`;
  return (
    <PageContainer gap="gap-6" maxWidth={1180}>
      <PageHeader
        title="Configure this workspace"
        subtitle="These settings apply to new PR reviews and orchestrated workflows."
      />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {groups.map((group) => (
          <Surface
            key={group.title}
            header={
              <SurfaceHeaderTitle
                title={group.title}
                subtitle={group.description}
              />
            }
          >
            <div className="flex flex-col divide-y divide-border">
              {group.sections.map((section) => (
                <Link
                  key={section.href}
                  href={`${base}/${section.href}`}
                  className="group flex min-h-16 flex-col justify-center gap-0.5 py-3 first:pt-0 last:pb-0 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                >
                  <strong className="text-sm font-medium text-foreground group-hover:text-primary">
                    {section.title}
                  </strong>
                  <span className="text-sm text-muted-foreground">
                    {section.detail}
                  </span>
                </Link>
              ))}
            </div>
          </Surface>
        ))}
      </div>
    </PageContainer>
  );
}
