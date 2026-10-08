/**
 * Free-signup PoC (docs/design/signup.md, step 4 entry): the
 * public funnel entry the marketing site's "Get Boop" lands on.
 *
 * Zero forms on this page — design principle: GitHub is the
 * only identity. The CTA hands the user to the platform App's
 * install screen (https://github.com/apps/booppr/installations/new),
 * where they pick the org and repos. The webhook-driven
 * onboarding (BOOP-241 legacy branch) provisions the tenant row
 * while they are looking at the GitHub screen; the setup_url
 * redirect lands them on /signup/done, which resolves the
 * tenant slug from the installation_id GitHub attaches and
 * starts the per-tenant OAuth leg automatically.
 *
 * "Free while in beta" is the plan story until Stripe lands —
 * the receiver stamps every new tenant on the Solo rung of the
 * plan ladder, and there is no billing gate anywhere in the
 * flow (design §What the funnel never does).
 */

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
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "2rem",
  maxWidth: 460,
  display: "flex",
  flexDirection: "column",
  gap: "1rem",
};

const banner: React.CSSProperties = {
  borderRadius: "var(--boop-radius-sm, 4px)",
  border: "1px solid var(--boop-color-border)",
  padding: "0.5rem 0.9rem",
  fontSize: "0.875rem",
  color: "var(--boop-color-fg-muted, #666)",
};

const button: React.CSSProperties = {
  display: "inline-block",
  padding: "0.7rem 1.3rem",
  borderRadius: "var(--boop-radius-md, 8px)",
  background: "var(--boop-color-fg)",
  color: "var(--boop-color-bg, #fff)",
  textDecoration: "none",
  fontWeight: 600,
  textAlign: "center",
};

const ghostLink: React.CSSProperties = {
  color: "var(--boop-color-fg-muted, #666)",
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
  color: "var(--boop-color-fg-muted, #666)",
  fontSize: "0.9375rem",
};

export default function SignupPage() {
  // BOOP-BETA-1 (2026-10-07): signup is closed while the product
  // is in a closed beta. The receiver holds the enforcement — a
  // non-invited install is acked "ignored: signup closed" and
  // never provisions a tenant. The page communicates the closed
  // state; the Install link stays for invited people (the
  // receiver is the check, not this page). Invites are added by
  // appending a GitHub user id to BOOP_SIGNUP_ALLOWLIST in the
  // receiver Deployment (a PR = the audit trail).
  const closed = process.env.BOOP_SIGNUP_MODE === "closed";
  return (
    <div style={page}>
      <div style={card}>
        <strong style={{ fontSize: "1.4rem" }}>boop</strong>
        {closed ? (
          <div style={banner}>
            Boop is in a <strong>closed beta</strong> right now — signup is
            invite only. Have an invite? Install below and your tenant goes
            live. If not, ping us at hello@booppr.com.
          </div>
        ) : (
          <div style={banner}>Free while in beta — no card today. Every tier is available; billing activates later.</div>
        )}
        <h1 style={{ margin: 0, fontSize: "1.5rem" }}>Install BoopPr.</h1>
        <ol style={steps}>
          <li>Install the BoopPr GitHub App and pick your org&apos;s repos.</li>
          <li>GitHub tells us the install landed; your tenant goes live (about a minute).</li>
          <li>You land on your tenant dashboard, signed in with GitHub.</li>
        </ol>
        <a href="https://github.com/apps/booppr/installations/new" target="_blank" rel="noopener noreferrer" style={button}>
          {closed ? "Install with an invite" : "Install BoopPr on GitHub"}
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
