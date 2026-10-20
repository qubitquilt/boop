import Link from "next/link";
import { Button, Surface, SurfaceHeaderTitle } from "@boop/ui";

// BOOP-87: the admin sign-in entry page. The receiver owns
// the GitHub OAuth flow (no Next auth callback here): this
// button hits /auth/admin/login through the same-origin
// proxy, which seeds the state cookie and redirects to
// GitHub. The ?return= path the middleware attached rides
// through so the admin lands where they started.
//
// Admission is GitHub org ownership, checked in the receiver's
// callback — an account without the platform-admin role is
// rejected by the sign-in flow itself, before this app renders
// anything.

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
    <div
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        background: "var(--boop-bg)",
        padding: "var(--boop-spacing-2xl)",
      }}
    >
      <div style={{ width: 420, maxWidth: "100%" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            marginBottom: "var(--boop-spacing-xl)",
            justifyContent: "center",
          }}
        >
          <span
            style={{
              width: 36,
              height: 36,
              borderRadius: "var(--boop-radius-md)",
              // The brand disc behind the transparent mark. A token,
              // so the sign-in card follows the rebrand with the apps.
              background: "var(--boop-brand-mark)",
              boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.12)",
              display: "grid",
              placeItems: "center",
            }}
          >
            <img
              src="/boop-mark.png"
              alt=""
              width={46}
              height={46}
              style={{ width: 46, height: 46, objectFit: "contain" }}
            />
          </span>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <strong
              style={{
                color: "var(--boop-fg)",
                fontSize: "var(--boop-font-size-lg)",
                fontWeight: 600,
              }}
            >
              BoopPr admin
            </strong>
            <span
              style={{
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-xs)",
              }}
            >
              Platform
            </span>
          </div>
        </div>
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Sign in"
              subtitle="GitHub org owners only"
            />
          }
          padding="var(--boop-spacing-xl)"
        >
          <p
            style={{
              color: "var(--boop-fg-soft)",
              fontSize: "var(--boop-font-size-sm)",
              lineHeight: 1.55,
              margin: 0,
            }}
          >
            Use your GitHub account to sign in. You need to own the
            BoopPr organisation; anyone else is turned away by the
            sign-in flow itself.
          </p>
          <div
            style={{
              display: "flex",
              justifyContent: "flex-end",
              marginTop: "var(--boop-spacing-lg)",
            }}
          >
            <Link href={target} style={{ textDecoration: "none" }}>
              <Button variant="primary">Sign in with GitHub</Button>
            </Link>
          </div>
        </Surface>
      </div>
    </div>
  );
}
