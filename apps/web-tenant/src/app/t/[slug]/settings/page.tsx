import Link from "next/link";
import { PageContainer, Surface, SurfaceHeaderTitle } from "@boop/ui";

export const metadata = { title: "Settings" };

const groups = [
  {
    title: "Review behavior",
    description: "Shape the voice and scope of each review.",
    sections: [
      {
        href: "persona",
        title: "Persona",
        detail: "Voice, terms, and team-specific guidance.",
      },
      {
        href: "models",
        title: "Models",
        detail: "Choose the model and limits for each stage.",
      },
      {
        href: "skills",
        title: "Skills",
        detail: "Choose built-in skills and write custom lenses.",
      },
    ],
  },
  {
    title: "Execution",
    description: "Control what the runner uses when a review starts.",
    sections: [
      {
        href: "runner",
        title: "Runner",
        detail: "View available runner profiles and set the runner image and resource limits.",
      },
      {
        href: "setup",
        title: "Setup",
        detail: "Configure commands run against the PR checkout.",
      },
      {
        href: "providers",
        title: "Providers",
        detail: "Bring your own model provider and key.",
      },
      {
        href: "secrets",
        title: "Secrets",
        detail: "Manage the legacy tenant OpenRouter key.",
      },
    ],
  },
  {
    title: "Workspace",
    description: "Manage spend, connected repositories, and access.",
    sections: [
      {
        href: "budget",
        title: "Budget",
        detail: "Set a monthly cap and over-cap behavior.",
      },
      {
        href: "repos",
        title: "Repositories",
        detail: "Connect repositories and check sync status.",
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
  // The cards must be slug-scoped and rooted at /settings/. A bare
  // relative href ("models") resolves against /t/<slug>/ and lands on
  // /t/<slug>/models, a 404.
  const { slug } = await props.params;
  const base = `/t/${encodeURIComponent(slug)}/settings`;
  return (
    <PageContainer gap="gap-6" maxWidth={1180}>
      <header className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">
          Configure this workspace
        </h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          These settings apply to new reviews. Choose a section to update how
          Boop reviews your pull requests.
        </p>
      </header>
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
