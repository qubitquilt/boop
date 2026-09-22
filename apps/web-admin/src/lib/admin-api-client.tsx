"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { adminFetch, adminJson } from "@boop/api-client/admin";

// BOOP-279 D8: the client-component execution mode. The
// provider carries the same-origin admin surface through
// the /api/* proxy rewrites — the browser's
// boop_admin_session cookie rides automatically, so the
// hooks below need no token handling. Server components do
// NOT consume this (they use lib/admin-api.ts); this is for
// the interactive surfaces (settings toggles, danger-zone
// buttons).

type AdminClientApi = {
  get: <T>(path: string) => Promise<T>;
  post: <T>(path: string, body?: unknown) => Promise<T>;
  patch: <T>(path: string, body?: unknown) => Promise<T>;
  put: <T>(path: string, body?: unknown) => Promise<T>;
  del: <T>(path: string, body?: unknown) => Promise<T>;
};

const Ctx = createContext<AdminClientApi | null>(null);

function impl(): AdminClientApi {
  return {
    get: <T,>(path: string) => adminJson<T>(path),
    post: <T,>(path: string, body?: unknown) =>
      adminJson<T>(path, { method: "POST", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    patch: <T,>(path: string, body?: unknown) =>
      adminJson<T>(path, { method: "PATCH", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    put: <T,>(path: string, body?: unknown) =>
      adminJson<T>(path, { method: "PUT", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    del: <T,>(path: string, body?: unknown) =>
      adminJson<T>(path, { method: "DELETE", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
  };
}

export function AdminApiProvider({ children }: { children: ReactNode }) {
  const value = useMemo(impl, []);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAdminApi(): AdminClientApi {
  const api = useContext(Ctx);
  if (!api) {
    throw new Error("useAdminApi: render inside <AdminApiProvider>");
  }
  return api;
}

export { adminFetch, adminJson };
