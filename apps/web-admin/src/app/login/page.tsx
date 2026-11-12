import Link from "next/link";
import { BoopMascot, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";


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

// The sign-in frame. A definite column: an auto column takes its width
// from the card inside it, so the card's max-width: 100% would resolve
// against an indefinite box and do nothing — a 420px card stayed 420px
// wide on a 390px phone.
const PAGE = "grid min-h-screen grid-cols-[minmax(0,1fr)] place-items-center bg-background p-[var(--boop-gutter)]";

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
    <div className={PAGE}>
      {/* No page-level heading here: the admin root layout wraps every
          route — /login included — in AdminShell, whose Topbar title is
          the page's h1. A second h1 on this page announced "Boop admin"
          and then repeated the heading. */}
      <div className="w-full max-w-[420px]">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <span className="grid size-9 place-items-center overflow-hidden rounded-md">
            <BoopMascot variant="head" size={36} />
          </span>
          <div className="flex flex-col">
            <strong className="text-lg font-semibold text-foreground">
              BoopPr admin
            </strong>
            <span className="text-xs text-muted-foreground">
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
          <p className="m-0 text-sm leading-relaxed text-muted-foreground">
            Use your GitHub account to sign in. You need to own the
            BoopPr organisation; anyone else is turned away by the
            sign-in flow itself.
          </p>
          <div className="mt-6 flex justify-end">
            <Link href={target} className={buttonVariants()}>
              Sign in with GitHub
            </Link>
          </div>
        </Surface>
      </div>
    </div>
  );
}
