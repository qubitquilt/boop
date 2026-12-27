"use client";

import { useEffect, useState } from "react";
import type { components } from "@boop/api-client/tenant";

type VersionResponse = components["schemas"]["VersionResponse"];

// The shell footer version line (per-surface versioning). The primary
// segment is this console's own build stamp, baked at image build
// time as NEXT_PUBLIC_BOOP_VERSION (dev when unstamped). The receiver
// segment is fetched once on mount from the same-origin
// GET /api/version proxy; any failure omits it entirely — the shell
// must never block on, or fake, the receiver stamp.

export function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

export function bakedOwnVersion(): string {
  return process.env.NEXT_PUBLIC_BOOP_VERSION || "dev";
}

export function parseVersionResponse(
  payload: unknown,
): VersionResponse | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { version, commit } = payload as {
    version?: unknown;
    commit?: unknown;
  };
  if (typeof version !== "string" || version === "") return null;
  if (typeof commit !== "string" || commit === "") return null;
  return { version, commit };
}

export function versionLine(
  label: string,
  own: string,
  receiver: VersionResponse | null,
): string {
  const base = `${label} ${own}`;
  return receiver
    ? `${base} · receiver ${receiver.version} (${shortCommit(receiver.commit)})`
    : base;
}

export async function loadReceiverVersion(
  signal?: AbortSignal,
): Promise<VersionResponse | null> {
  try {
    const res = await fetch("/api/version", { signal });
    if (!res.ok) return null;
    return parseVersionResponse(await res.json());
  } catch {
    return null;
  }
}

export function VersionFooter({
  label,
  ownVersion,
}: {
  label: string;
  ownVersion?: string;
}) {
  const [receiver, setReceiver] = useState<VersionResponse | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void loadReceiverVersion(controller.signal).then((parsed) => {
      if (!controller.signal.aborted) setReceiver(parsed);
    });
    return () => controller.abort();
  }, []);
  return (
    <footer
      className="border-t border-border px-4 py-2 text-xs text-muted-foreground"
      data-testid="version-footer"
    >
      {versionLine(label, ownVersion ?? bakedOwnVersion(), receiver)}
    </footer>
  );
}
