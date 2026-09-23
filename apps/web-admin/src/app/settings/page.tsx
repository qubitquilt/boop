import Link from "next/link";

// BOOP-287e: the settings index. The three surfaces are
// sibling routes; 287f's persona preview (BOOP-291
// dependency) has no stub page here — recorded as a forward
// reference only.

export default function SettingsPage() {
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Platform settings</h1>
      <ul>
        <li><Link href="/settings/admins">Admins</Link> — manage the platform_admins rows</li>
        <li><Link href="/settings/feature-flags">Feature flags</Link> — per-tenant toggles; the next Job picks them up</li>
        <li><Link href="/settings/secret-rotation">Secret rotation</Link> — fingerprints + rotation status</li>
        <li><Link href="/settings/persona-preview">Persona preview</Link> — a fake review under each voice (BOOP-291)</li>
      </ul>
    </div>
  );
}
