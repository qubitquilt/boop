import { AdminApiProvider } from "../../../lib/admin-api-client";
import { PersonaPreviewInner } from "./persona-preview-inner";

// BOOP-287f / BOOP-291h: the persona preview pane. Server
// wrapper mounting AdminApiProvider — the inner client
// component fetches through the same-origin /api/* proxy and
// the browser's boop_admin_session cookie. (The original
// single-file shape imported lib/admin-api — next/headers —
// from a "use client" file, which broke the production
// build; client components go through the provider instead.)
export default function Page() {
  return (
    <AdminApiProvider>
      <PersonaPreviewInner />
    </AdminApiProvider>
  );
}
