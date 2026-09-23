import Link from "next/link";
import { signupUrl } from "./site";

const TIERS = [
  {
    plan: "Solo",
    amount: "$15",
    per: "/mo",
    features: ["5 reviews a day", "1 GB storage per repo", "One seat"],
    cta: "Start solo",
    slug: "solo",
    featured: false,
    dark: false,
  },
  {
    plan: "Power Solo",
    amount: "$100",
    per: "/mo",
    features: ["50 reviews a day", "30 GB storage per repo", "Queue priority"],
    cta: "Start shipping",
    slug: "power_solo",
    featured: false,
    dark: false,
  },
  {
    plan: "Team",
    amount: "$400",
    per: "/mo",
    features: ["200 reviews a day", "100 GB shared storage", "Multi-user dashboard"],
    cta: "Start as a team",
    slug: "team",
    featured: true,
    dark: true,
  },
  {
    plan: "Enterprise",
    amount: "custom",
    per: "",
    features: ["Custom quotas", "Fastest queue", "Per-contract pricing"],
    cta: "Talk to us",
    slug: "",
    featured: false,
    dark: false,
  },
];

export function Pricing() {
  return (
    <section className="block" id="pricing">
      <div className="wrap">
        <div className="eyebrow">04 · Pricing</div>
        <h2>Pick how much Boop works</h2>
        <p className="lead">
          Draft pricing. The daily cap is a burst ceiling, not an allowance —
          most teams review far under it.
        </p>
        <div className="price-grid">
          {TIERS.map((t) => (
            <div className="card price" key={t.plan}>
              {t.featured && <div className="badge-note">Most teams pick this</div>}
              <div className="plan">{t.plan}</div>
              <div className="amount">
                {t.amount}
                {t.per && <small>{t.per}</small>}
              </div>
              <ul>
                {t.features.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
              {t.slug ? (
                <Link
                  className={`btn btn-sm ${t.dark ? "btn-dark" : "btn-white"}`}
                  href={signupUrl(t.slug)}
                >
                  {t.cta}
                </Link>
              ) : (
                <a className="btn btn-white btn-sm" href="mailto:hello@booppr.com">
                  {t.cta}
                </a>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
