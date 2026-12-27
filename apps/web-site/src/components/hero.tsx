import Link from "next/link";
import { signupUrl } from "./site";

export function Hero() {
  return (
    <section className="hero">
      <div className="hero-inner">
        <div>
          <div className="eyebrow">AI PR Review &amp; Autonomous Dev Platform</div>
          <h1>
            <span>Line-by-line review</span>
            <span className="accent-line">on every pull request.</span>
          </h1>
          <p className="sub">
            Boop reads every PR, leaves line-pinned findings with suggested
            fixes, and learns your repo conventions over time — alongside
            tickets, plans, and knowledge in one workspace.
          </p>
          <div className="hero-ctas">
            <Link href={signupUrl} className="btn btn-dark">Get Boop</Link>
            <Link href="#artifact" className="btn btn-ghost">See a sample review</Link>
          </div>
        </div>
        <div className="hero-mascot">
          <picture>
            <source srcSet="/assets/boop-default-600.webp" type="image/webp" />
            <img
              className="mascot-img"
              src="/assets/boop-default-600.png"
              alt="Boop, the pug, holding a PR check"
              width={600}
              height={655}
            />
          </picture>
        </div>
      </div>
    </section>
  );
}
