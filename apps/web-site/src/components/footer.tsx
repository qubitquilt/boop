import Link from "next/link";
import { loginUrl, signupUrl } from "./site";

export function CtaBand() {
  return (
    <section className="cta-band" id="cta">
      <div className="mascot-peek">🐾</div>
      <div className="wrap">
        <h2>Get Boop on your next PR.</h2>
        <p className="mb-6">
          <Link href={signupUrl} className="btn btn-dark">Get Boop</Link>
        </p>
        <small>
          Five minutes to install. Reviews start when your tenant goes live.
        </small>
      </div>
    </section>
  );
}

export function Footer() {
  return (
    <footer>
      <div className="wrap">
        <div className="row justify-between">
          <span>
            <b>BoopPr</b> · <Link href="https://github.com/qubitquilt/boop">Docs</Link> ·{" "}
            <Link href={loginUrl}>Sign in</Link> ·{" "}
            <Link href="https://github.com/qubitquilt/boop">GitHub</Link>
          </span>
          <span>© 2026 Qubitquilt · Terms · Privacy · Status</span>
        </div>
      </div>
    </footer>
  );
}
