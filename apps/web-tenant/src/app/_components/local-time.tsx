"use client";

import { useSyncExternalStore } from "react";
import { fmtDateTime, fmtDateTimeUTC } from "@/lib/client-api";

const subscribe = () => () => {};
const onClient = () => true;
const onServer = () => false;

/**
 * A timestamp that is safe to server-render (BOOP-479 review O2).
 *
 * The server and the hydration render both use the pinned UTC format,
 * so React sees the same text; once hydrated, the viewer's local time
 * replaces it. useSyncExternalStore supplies the two snapshots: a row
 * mounted client-side (Load more, a filter refetch) starts on the local
 * text and never flashes.
 */
export function LocalTime({ iso }: { iso: string }) {
  const hydrated = useSyncExternalStore(subscribe, onClient, onServer);
  return <time dateTime={iso}>{hydrated ? fmtDateTime(iso) : fmtDateTimeUTC(iso)}</time>;
}
