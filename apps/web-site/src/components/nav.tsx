import Link from "next/link";
import { BoopMascot, ThemeToggle } from "@boop/ui";
import { loginUrl, signupUrl } from "./site";

export function Nav() {
  return (
    <header className="nav">
      <div className="nav-inner">
        <Link className="wordmark" href="/">
          <span
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              overflow: "hidden",
              display: "grid",
              placeItems: "center",
              flexShrink: 0,
            }}
          >
            <BoopMascot variant="head" size={32} />
          </span>
          BoopPr
        </Link>
        <nav className="nav-links">
          <Link href="#how">How it works</Link>
          <Link href="https://github.com/qubitquilt/boop">Docs</Link>
          <Link href={loginUrl}>Sign in</Link>
          <ThemeToggle />
          <Link href={signupUrl} className="btn btn-dark btn-sm">Get Boop</Link>
        </nav>
      </div>
    </header>
  );
}
