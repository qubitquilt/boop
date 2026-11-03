import Link from "next/link";
import { CornerThemeToggle, EmptyState, Surface } from "@boop/ui";

/**
 * BOOP-475: the branded 404.
 *
 * Every `notFound()` in the console — an unknown run id, a workspace
 * the session cannot see, a PR the receiver no longer holds — used to
 * fall through to Next's unbranded "This page could not be found".
 * This is the surface `error.tsx` already pairs with: the same
 * standalone frame as the sign-in card, with the theme toggle, because
 * no topbar renders here.
 *
 * It sits at the app root on purpose. `notFound()` called from the
 * /t/[slug] layout cannot be answered by a not-found inside that
 * segment (the shell is what failed to render), so the page a reader
 * lands on has no sidebar — and must not pretend to have one.
 */
export default function TenantNotFound() {
  return (
    <div
      style={{
        minHeight: "100vh",
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        placeItems: "center",
        background: "var(--boop-bg)",
        padding: "var(--boop-gutter)",
      }}
    >
      <h1 className="sr-only">Page not found</h1>
      <div style={{ width: "100%", maxWidth: 420 }}>
        <CornerThemeToggle />
        <Surface>
          <EmptyState
            align="center"
            title="This page is not here"
            description="The workspace, run, or pull request you asked for does not exist, or your session no longer has access to it. Sign in again to pick a workspace."
            action={
              <Link
                href="/login"
                className="inline-flex min-h-9 items-center rounded-sm bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                Go to sign in
              </Link>
            }
          />
        </Surface>
      </div>
    </div>
  );
}
