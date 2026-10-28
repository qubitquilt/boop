import Link from "next/link";
import { BoopMascot, Button, Surface, SurfaceHeaderTitle } from "@boop/ui";


// Static page title. The page renders as "Sign in" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Sign in" };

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

// The sign-in page's frame. A definite column: an auto column takes
// its width from the card inside it, so the card's max-width: 100%
// resolves against an indefinite box and does nothing — a 420px card
// stayed 420px wide on a 390px phone.
const page: React.CSSProperties = {
  minHeight: "100vh",
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  placeItems: "center",
  background: "var(--boop-bg)",
  padding: "var(--boop-gutter)",
};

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
    <div style={page}>
      {/* No page-level heading here: the admin root layout wraps every
          route — /login included — in AdminShell, whose Topbar title is
          the page's h1. A second h1 on this page announced "Boop admin"
          and then repeated the heading. */}
      <div style={{ width: "100%", maxWidth: 420 }}>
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
              overflow: "hidden",
              display: "grid",
              placeItems: "center",
            }}
          >
            <BoopMascot variant="head" size={36} />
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
