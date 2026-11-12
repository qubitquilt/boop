/**
 * Free-signup PoC (docs/design/signup.md, step 4 entry): the
 * public funnel entry the marketing site's "Get Boop" lands on.
 *
 * Zero forms on this page by design: GitHub is the
 * only identity. The CTA hands the user to the platform App's
 * install screen (https://github.com/apps/booppr/installations/new),
 * where they pick the org and repos. The webhook-driven
 * onboarding (BOOP-23 legacy branch) provisions the tenant row
 * while they are looking at the GitHub screen: deactivated,
 * queued for operator review (BOOP-114); the setup_url redirect
 * lands them on /signup/done, which resolves the tenant slug
 * from the installation_id GitHub attaches and starts the
 * per-tenant OAuth leg automatically.
 *
 * "Free while in beta" is the plan story until Stripe lands:
 * the receiver stamps every new tenant on the Solo rung of the
 * plan ladder, and there is no billing gate anywhere in the
 * flow (design §What the funnel never does).
 */

import { CornerThemeToggle } from "@boop/ui";


// Static page title. The page renders as "Install" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Install" };

const PAGE = "flex min-h-screen flex-col items-center justify-center gap-4 p-8";
const CARD = "flex max-w-[460px] flex-col gap-4 rounded-lg border bg-card p-8";
const BANNER = "rounded-sm border px-3.5 py-2 text-sm text-muted-foreground";
const CTA =
  "inline-block rounded-lg bg-primary px-5 py-3 text-center font-semibold text-primary-foreground hover:opacity-90";
const GHOST_LINK = "-mt-3 text-center text-sm text-muted-foreground hover:text-foreground";
const STEPS = "m-0 flex list-decimal flex-col gap-1.5 pl-5 text-sm text-muted-foreground";

export default function SignupPage() {
  // BOOP-114: installing IS the contact. The webhook provisions the
  // tenant row immediately, deactivated, and an operator reviews
  // the queue; the email on activation is the beta's stated policy
  // (the sender itself is not wired yet). No env switch, no invite
  // list: the copy states the flow the receiver now runs.
  return (
    <div className={PAGE}>
      <CornerThemeToggle />
      <div className={CARD}>
        <strong className="text-2xl">boop</strong>
        <div className={BANNER}>
          Install the App and you&apos;re in the queue: your tenant is created
          right away, we review new installs by hand, and we email you when
          yours is live.
        </div>
        <h1 className="m-0 text-2xl">Install BoopPr.</h1>
        <ol className={STEPS}>
          <li>Install the BoopPr GitHub App and pick your org&apos;s repos.</li>
          <li>
            GitHub confirms the install; your tenant is created and queued for
            review. Nothing runs before it is approved.
          </li>
          <li>You can sign in right away; we email you when your tenant goes live.</li>
        </ol>
        <a href="https://github.com/apps/booppr/installations/new" target="_blank" rel="noopener noreferrer" className={CTA}>
          Install BoopPr on GitHub
        </a>
        <a href="/signup/done" className={GHOST_LINK}>
          Already installed? Finish setup →
        </a>
        <a href="/login" className={GHOST_LINK}>
          Already a member? Sign in →
        </a>
      </div>
    </div>
  );
}
