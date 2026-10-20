import Link from "next/link";
import { ThemeToggle } from "@boop/ui";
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
              // The brand disc behind the transparent mark. A token,
              // so the site follows the rebrand with the apps.
              background: "var(--boop-brand-mark)",
              boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.12)",
              display: "grid",
              placeItems: "center",
              flexShrink: 0,
            }}
          >
            <img
              src="/boop-mark.png"
              alt=""
              width={40}
              height={40}
              style={{ width: 40, height: 40, objectFit: "contain" }}
            />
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
