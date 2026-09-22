import Link from "next/link";
import { loginUrl, signupUrl } from "./site";

export function Nav() {
  return (
    <header className="nav">
      <div className="nav-inner">
        <Link className="wordmark" href="/">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="mark" src="/assets/boop-default.jpeg" alt="Boop, the pug" />
          BoopPr
        </Link>
        <nav className="nav-links">
          <Link href="#how">How it works</Link>
          <Link href="#pricing">Pricing</Link>
          <Link href="https://github.com/qubitquilt/boop">Docs</Link>
          <Link href={loginUrl}>Sign in</Link>
          <Link href={signupUrl()} className="btn btn-dark btn-sm">Get Boop</Link>
        </nav>
      </div>
    </header>
  );
}
