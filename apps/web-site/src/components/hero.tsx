import Link from "next/link";
import { signupUrl } from "./site";

export function Hero() {
  return (
    <section className="hero">
      <div className="hero-inner">
        <div>
          <div className="eyebrow">AI PR Review</div>
          <h1>
            <span>Line-by-line review</span>
            <span className="accent-line">on every pull request.</span>
          </h1>
          <p className="sub">
            Boop reads every PR, posts the findings as line comments, and
            sums up what matters in one review. Your human reviewers start
            where Boop leaves off.
          </p>
          <div className="hero-ctas">
            <Link href={signupUrl} className="btn btn-dark">Get Boop</Link>
          </div>
        </div>
        <div className="hero-mascot">
          {/* The rendered Boop ships with transparency, so it sits straight
              on the canvas: no photo matte behind it. WebP first, the PNG
              only for readers whose browsers lack WebP. */}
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
