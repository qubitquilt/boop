"use client";

import { useEffect } from "react";

/**
 * Marks the document after React hydrates. The e2e suite waits for this
 * attribute instead of sleeping for a fixed budget; it renders nothing
 * and has no app behavior.
 */
export function HydrationSignal() {
  useEffect(() => {
    document.documentElement.dataset.boopHydrated = "true";
  }, []);
  return null;
}