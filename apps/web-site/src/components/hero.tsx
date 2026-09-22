import Link from "next/link";
import { signupUrl } from "./site";

export function Hero() {
  return (
    <section className="hero">
      <div className="hero-inner">
        <div>
          <div className="eyebrow">AI PR Review</div>
          <h1>
            <span>A loyal little pug who</span>
            <span className="accent-line">reviews your pull requests.</span>
          </h1>
          <p className="sub">
            Boop reads every PR, posts the findings as line comments, and
            sums up what matters in one review. Your human reviewers start
            where Boop leaves off.
          </p>
          <div className="hero-ctas">
            <Link href={signupUrl()} className="btn btn-dark">Get Boop</Link>
            <Link href="#artifact" className="btn btn-white">Read a sample review ↓</Link>
          </div>
        </div>
        <div className="hero-mascot">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className="mascot-img"
            src="/assets/boop-default.jpeg"
            alt="Boop, the pug, holding a PR check"
          />
        </div>
      </div>
    </section>
  );
}
