import { AdminApiProvider } from "../../../lib/admin-api-client";
import { PersonaPreviewInner } from "./persona-preview-inner";

// BOOP-44 / BOOP-48: the persona preview pane. Server
// wrapper mounting AdminApiProvider — the inner client
// component fetches through the same-origin /api/* proxy and
// the browser's boop_admin_session cookie.
export default function Page() {
  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
      }}
    >
      <AdminApiProvider>
        <PersonaPreviewInner />
      </AdminApiProvider>
    </div>
  );
}
