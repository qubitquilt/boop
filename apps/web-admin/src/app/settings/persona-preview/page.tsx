import { AdminApiProvider } from "../../../lib/admin-api-client";
import { PersonaPreviewInner } from "./persona-preview-inner";

// BOOP-287f / BOOP-291h: the persona preview pane. Server
// wrapper mounting AdminApiProvider — the inner client
// component fetches through the same-origin /api/* proxy and
// the browser's boop_admin_session cookie.
export default function Page() {
  return (
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
      }}
    >
      <AdminApiProvider>
        <PersonaPreviewInner />
      </AdminApiProvider>
    </div>
  );
}
