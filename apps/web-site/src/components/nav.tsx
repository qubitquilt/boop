import Link from "next/link";
import { BoopMascot, ThemeToggle } from "@boop/ui";
import { loginUrl, signupUrl } from "./site";

export function Nav() {
  return (
    <header className="nav">
      <div className="nav-inner">
        <Link className="wordmark" href="/">
          <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg">
            <BoopMascot variant="head" size={32} />
          </span>
          BoopPr
        </Link>
        <nav className="nav-links">
          <Link href="#how">How it works</Link>
          <Link href="#artifact">See a review</Link>
          <Link href="#pricing">Pricing</Link>
          <Link href={loginUrl}>Sign in</Link>
          <ThemeToggle />
          <Link href={signupUrl} className="btn btn-dark btn-sm">Get Boop</Link>
        </nav>
      </div>
    </header>
  );
}
