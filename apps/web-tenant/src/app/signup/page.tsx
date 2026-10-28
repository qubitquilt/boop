/**
 * Free-signup PoC (docs/design/signup.md, step 4 entry): the
 * public funnel entry the marketing site's "Get Boop" lands on.
 *
 * Zero forms on this page — design principle: GitHub is the
 * only identity. The CTA hands the user to the platform App's
 * install screen (https://github.com/apps/booppr/installations/new),
 * where they pick the org and repos. The webhook-driven
 * onboarding (BOOP-23 legacy branch) provisions the tenant row
 * while they are looking at the GitHub screen — deactivated,
 * queued for operator review (BOOP-114); the setup_url redirect
 * lands them on /signup/done, which resolves the tenant slug
 * from the installation_id GitHub attaches and starts the
 * per-tenant OAuth leg automatically.
 *
 * "Free while in beta" is the plan story until Stripe lands —
 * the receiver stamps every new tenant on the Solo rung of the
 * plan ladder, and there is no billing gate anywhere in the
 * flow (design §What the funnel never does).
 */

import { CornerThemeToggle } from "@boop/ui";


// Static page title. The page renders as "Install" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Install" };

const page: React.CSSProperties = {
  minHeight: "100vh",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "1rem",
  padding: "2rem",
};

const card: React.CSSProperties = {
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "2rem",
  maxWidth: 460,
  display: "flex",
  flexDirection: "column",
  gap: "1rem",
};

const banner: React.CSSProperties = {
  borderRadius: "var(--boop-radius-sm, 4px)",
  border: "1px solid var(--boop-border)",
  padding: "0.5rem 0.9rem",
  fontSize: "0.875rem",
  color: "var(--boop-fg-muted)",
};

const button: React.CSSProperties = {
  display: "inline-block",
  padding: "0.7rem 1.3rem",
  borderRadius: "var(--boop-radius-md, 8px)",
  background: "var(--boop-fg)",
  color: "var(--boop-bg)",
  textDecoration: "none",
  fontWeight: 600,
  textAlign: "center",
};

const ghostLink: React.CSSProperties = {
  color: "var(--boop-fg-muted)",
  marginTop: "-0.75rem",
  textAlign: "center",
  fontSize: "0.9375rem",
};

const steps: React.CSSProperties = {
  margin: 0,
  paddingLeft: "1.25rem",
  display: "flex",
  flexDirection: "column",
  gap: "0.4rem",
  color: "var(--boop-fg-muted)",
  fontSize: "0.9375rem",
};

export default function SignupPage() {
  // BOOP-114: installing IS the contact. The webhook provisions the
  // tenant row immediately — deactivated — and an operator reviews
  // the queue; the email on activation is the beta's stated policy
  // (the sender itself is not wired yet). No env switch, no invite
  // list: the copy states the flow the receiver now runs.
  return (
    <div style={page}>
      <CornerThemeToggle />
      <div style={card}>
        <strong style={{ fontSize: "1.4rem" }}>boop</strong>
        <div style={banner}>
          Install the App and you&apos;re in the queue: your tenant is created
          right away, we review new installs by hand, and we email you when
          yours is live.
        </div>
        <h1 style={{ margin: 0, fontSize: "1.5rem" }}>Install BoopPr.</h1>
        <ol style={steps}>
          <li>Install the BoopPr GitHub App and pick your org&apos;s repos.</li>
          <li>
            GitHub confirms the install; your tenant is created and queued for
            review. Nothing runs before it is approved.
          </li>
          <li>You can sign in right away; we email you when your tenant goes live.</li>
        </ol>
        <a href="https://github.com/apps/booppr/installations/new" target="_blank" rel="noopener noreferrer" style={button}>
          Install BoopPr on GitHub
        </a>
        <a href="/signup/done" style={ghostLink}>
          Already installed? Finish setup →
        </a>
        <a href="/login" style={ghostLink}>
          Already a member? Sign in →
        </a>
      </div>
    </div>
  );
}
