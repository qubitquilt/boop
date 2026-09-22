import Link from "next/link";
import { signupUrl } from "./site";

export function CtaBand() {
  return (
    <section className="cta-band" id="cta">
      <div className="mascot-peek">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="peek-img" src="/assets/boop-popup-3.jpeg" alt="" />
      </div>
      <div className="wrap">
        <h2>Get Boop on your next PR.</h2>
        <p style={{ marginBottom: 24 }}>
          <Link href={signupUrl()} className="btn btn-dark">Get Boop</Link>
        </p>
        <small style={{ color: "var(--ink-soft)" }}>
          Five minutes to install. First review on your next PR. 🐾
        </small>
      </div>
    </section>
  );
}

export function Footer() {
  return (
    <footer>
      <div className="wrap">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span>
            <b>BoopPr</b> · <Link href="https://github.com/qubitquilt/boop">Docs</Link> ·{" "}
            <Link href="#pricing">Pricing</Link> · <Link href="https://app.booppr.com/login">Sign in</Link> ·{" "}
            <Link href="https://github.com/qubitquilt/boop">GitHub</Link>
          </span>
          <span>© 2026 Qubitquilt · Terms · Privacy · Status</span>
        </div>
      </div>
    </footer>
  );
}
