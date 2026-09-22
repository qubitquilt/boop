// BOOP-279: the admin SSO entry page. The receiver owns the
// OIDC flow (D6 — no Next auth callback here): this button
// hits /auth/admin/login through the same-origin proxy,
// which seeds the state + nonce cookies and redirects to the
// IdP. The ?return= path the middleware attached rides
// through so the admin lands where they started.

export default async function LoginPage(
  props: {
    searchParams?: Promise<{ return?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  // Only same-origin admin paths are forwarded; anything
  // else the receiver's own validation would reject, so the
  // page just drops it and lets the receiver default.
  const raw = searchParams?.return ?? "";
  const safe =
    /^\/(tenants|metrics|audit|billing|settings)(\/|$)/.test(raw) && !raw.startsWith("//")
      ? raw
      : "";
  const target = `/auth/admin/login${safe ? `?return=${encodeURIComponent(safe)}` : ""}`;
  return (
    <div style={{ padding: "2rem", maxWidth: "32rem" }}>
      <h1 style={{ fontSize: "1.25rem", marginTop: 0 }}>BoopPr admin</h1>
      <p style={{ color: "var(--boop-color-muted)" }}>
        Sign in with your platform identity (SSO). Accounts without the
        platform-admin role are rejected by the sign-in flow itself.
      </p>
      <a href={target}>
        <button type="button">Sign in with SSO</button>
      </a>
    </div>
  );
}
