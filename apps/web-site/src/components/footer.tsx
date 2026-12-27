import Link from "next/link";
import { BoopMascot } from "@boop/ui";
import { loginUrl, signupUrl } from "./site";

export function CtaBand() {
  return (
    <section className="cta-band" id="cta">
      <div className="mascot-peek">
        <BoopMascot variant="head" size={20} />
        <span>BoopPr</span>
      </div>
      <div className="wrap">
        <h2>Get Boop on your next PR.</h2>
        <p className="mb-6">
          <Link href={signupUrl} className="btn btn-dark">Get Boop</Link>
        </p>
        <small>
          Five minutes to install. Reviews start when your workspace goes live.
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
            <b>BoopPr</b> ·{" "}
            <Link href="https://github.com/qubitquilt/boop">GitHub</Link> ·{" "}
            <Link href={loginUrl}>Sign in</Link>
          </span>
          <span>© 2026 Qubitquilt</span>
        </div>
      </div>
    </footer>
  );
}
