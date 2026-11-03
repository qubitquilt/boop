"use client";

import Link from "next/link";
import { BoopMascot, CheckIcon } from "@boop/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@boop/ui/components/ui/dropdown-menu";
import type { MeTenantsResponse } from "@boop/api-client/tenant";

type Workspace = MeTenantsResponse["tenants"][number];

export function WorkspaceSwitcher({
  currentID,
  currentName,
  currentRole,
  workspaces,
}: {
  currentID: string;
  currentName: string;
  currentRole: string;
  workspaces: Workspace[];
}) {
  const availableWorkspaces = workspaces.filter(
    (workspace): workspace is Workspace & { id: string } =>
      typeof workspace.id === "string" && workspace.id.length > 0,
  );

  if (availableWorkspaces.length < 2) {
    return (
      <div
        data-testid="boop-workspace-switcher"
        role="group"
        className="flex h-12 min-w-0 items-center gap-2 rounded-sm px-2"
        aria-label={`Current workspace: ${currentName}`}
      >
        <Mark />
        <span
          data-boop-rail-hide
          className="flex min-w-0 flex-1 flex-col leading-tight"
        >
          <strong className="truncate text-sm font-semibold text-foreground">
            {currentName}
          </strong>
          <span className="truncate text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
            {currentRole}
          </span>
        </span>
      </div>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="boop-workspace-switcher"
          aria-label={`Switch workspace. Current workspace: ${currentName}`}
          data-boop-touch
          className="flex h-12 w-full min-w-0 items-center gap-2 rounded-sm px-2 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Mark />
          <span
            data-boop-rail-hide
            className="flex min-w-0 flex-1 flex-col leading-tight"
          >
            <strong className="truncate text-sm font-semibold text-foreground">
              {currentName}
            </strong>
            <span className="truncate text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
              {currentRole}
            </span>
          </span>
          <svg
            data-boop-rail-hide
            aria-hidden
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
          >
            <path
              d="m7 10 5 5 5-5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Your workspaces</DropdownMenuLabel>
          {availableWorkspaces.map((workspace) => {
            const active = workspace.id === currentID;
            const label = active ? currentName : workspace.id;
            return (
              <DropdownMenuItem key={workspace.id} asChild>
                <Link
                  href={`/t/${encodeURIComponent(workspace.id)}/home`}
                  aria-current={active ? "page" : undefined}
                  className="flex items-center gap-2"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{label}</span>
                    <span className="text-xs text-muted-foreground">
                      {workspace.role ?? "Member"}
                    </span>
                  </span>
                  {active ? <CheckIcon aria-hidden /> : null}
                </Link>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Mark() {
  return (
    <span className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-sm">
      <BoopMascot variant="head" size={28} />
    </span>
  );
}
