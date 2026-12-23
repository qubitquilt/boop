import { listAdminProfiles, type RunnerProfile } from "@boop/api-client/admin";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  ProfileBadge,
  Surface,
  SurfaceHeaderTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@boop/ui";
import { fmtDuration } from "@boop/ui/lib/duration";
import { adminApi } from "../../../lib/admin-api";

// Static page title. Renders as "Runner profiles · Boop admin".
export const metadata = { title: "Runner profiles" };

export const dynamic = "force-dynamic";

function formatPermissions(perms: Record<string, string>): string[] {
  return Object.entries(perms)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, access]) => `${key}: ${access}`);
}

function formatTools(tools: string[]): string {
  if (!tools || tools.length === 0) return "Default runner tools";
  return tools.join(", ");
}

function formatDeadline(seconds: number): string {
  if (!seconds || seconds <= 0) return "Receiver default";
  return fmtDuration(seconds * 1000);
}

export default async function RunnerProfilesPage() {
  let profiles: RunnerProfile[] = [];
  let error: string | null = null;
  try {
    const data = await listAdminProfiles(await adminApi());
    profiles = data.profiles ?? [];
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return (
    <div className="w-full p-[var(--boop-gutter)]">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Runner profiles"
            subtitle="Platform runner registry: execution engine, token permissions, repository scope, tools, deadline, and resource class"
          />
        }
      >
        {error ? (
          <Alert variant="destructive" data-testid="admin-profiles-error">
            <AlertTitle>Could not load runner profiles</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : profiles.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            No runner profiles registered.
          </p>
        ) : (
          <div data-boop-scroll-x className="overflow-x-auto">
            <Table data-testid="admin-profiles-table">
              <TableHeader>
                <TableRow className="bg-muted hover:bg-muted">
                  <TableHead scope="col">Profile</TableHead>
                  <TableHead scope="col">Engine</TableHead>
                  <TableHead scope="col">Token permissions</TableHead>
                  <TableHead scope="col">Repository scope</TableHead>
                  <TableHead scope="col">Tool set</TableHead>
                  <TableHead scope="col">Deadline</TableHead>
                  <TableHead scope="col">Resource class</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {profiles.map((profile) => {
                  const permList = formatPermissions(profile.token_permissions);
                  return (
                    <TableRow
                      key={profile.name}
                      data-testid={`admin-profile-row-${profile.name}`}
                    >
                      <TableCell>
                        <div className="flex flex-col items-start gap-1">
                          <ProfileBadge profile={profile.name} />
                          <code className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                            {profile.name}
                          </code>
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {profile.engine}
                      </TableCell>
                      <TableCell>
                        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono text-xs">
                          {permList.map((entry) => (
                            <li key={entry}>{entry}</li>
                          ))}
                        </ul>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {profile.repository_scope}
                      </TableCell>
                      <TableCell className="text-sm">
                        {formatTools(profile.enabled_tools)}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {formatDeadline(profile.job_deadline_seconds)}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {profile.resource_class || "standard"}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        <p className="mt-4 mb-0 text-xs text-muted-foreground">
          Profiles are read-only platform configuration. The installation token
          narrowed from each profile&apos;s permissions is the real boundary
          enforced per Job.
        </p>
      </Surface>
    </div>
  );
}
