"use client";

import { useEffect, useState } from "react";

/**
 * Surfaces precache failures broadcast by public/sw.js so an operator
 * knows the offline fallback may be stale after a deploy. The service
 * worker keeps the previous cache entry as a fallback; this banner makes
 * the failure visible rather than leaving it in the browser console.
 */
export function SwPrecacheWarning() {
  const [failures, setFailures] = useState<string[]>([]);

  useEffect(() => {
    const onFailure = (event: Event) => {
      const detail = (event as CustomEvent<{ failures?: unknown }>).detail;
      if (!detail || !Array.isArray(detail.failures)) return;
      setFailures(detail.failures.filter((url): url is string => typeof url === "string"));
    };
    window.addEventListener("boop:sw-precache-failed", onFailure);
    return () => window.removeEventListener("boop:sw-precache-failed", onFailure);
  }, []);

  if (failures.length === 0) return null;
  return (
    <div
      role="alert"
      style={{
        padding: "0.5rem 1rem",
        background: "var(--boop-surface-3)",
        color: "var(--boop-fg)",
        borderBottom: "1px solid var(--boop-border)",
      }}
    >
      Offline fallback may be stale: failed to refresh {failures.join(", ")}.
    </div>
  );
}
