// BOOP-329: the review-depth tier.
//
// A review's depth is how deep it goes: how many lenses run, how
// much of the change set they read, how much the run costs. The
// tiers are base, plus and apex, and the runner picks one per run
// from the size and the risk of the change set.
//
// The depth is not the tenant's plan and not the plan's quota. The
// quota (BOOP-341) caps how many lenses a tenant may pay for; the
// depth says how much review this particular change set earns. The
// panel the depth allows is the smaller of the two.
//
// The module is pure: the signals come in, the tier comes out.

/** The depth tiers, shallowest first. */
export type ReviewDepth = "base" | "plus" | "apex";

/** Every tier, shallowest first. */
export const REVIEW_DEPTHS: readonly ReviewDepth[] = ["base", "plus", "apex"];

/**
 * The expert budget each tier allows — how many lenses a run at
 * that depth may dispatch. The tenant's tier quota still applies
 * on top: the effective panel is the smaller of the two.
 */
export const DEPTH_EXPERT_BUDGET: Record<ReviewDepth, number> = {
  base: 3,
  plus: 6,
  apex: 10,
};

/**
 * The size thresholds. They are the depth's own: the diff-size
 * model routing (BOOP-309) has its own bands, configured by the
 * deployment, and the two tables are independent. They carry the
 * same numbers today, and a deployment that retunes the routing
 * table has to retune these too if it wants the two to agree.
 */
export const SMALL_DIFF_FILES = 5;
export const SMALL_DIFF_LINES = 200;
export const LARGE_DIFF_FILES = 30;
export const LARGE_DIFF_LINES = 1200;

/**
 * The paths that make a change set risky. A diff that touches
 * authentication, credentials, a schema migration or the deploy
 * pipeline gets more review than its size alone would earn.
 *
 * The list is deliberately short and legible: a reviewer reading
 * the summary can see why the run went deep.
 */
export const RISKY_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:auth|authn|authz|authentication|authorization|security|permissions?|rbac|session|crypto|crypt|signing|secrets?|tokens?|passwords?)(?:[/_.-]|$)/i,
  /(?:^|\/)migrations?(?:[/_.-]|$)/i,
  /(?:^|\/)\.github\/workflows\//i,
  /\.(?:sql|pem|key)$/i,
];

/** The signals the depth is chosen from. */
export type DepthSignals = {
  /** Changed files in the diff. */
  files: number;
  /** Added + deleted lines. */
  changedLines: number;
  /** The diff touches a path the risk list names. */
  risky: boolean;
};

/** The chosen tier and why. */
export type DepthChoice = {
  depth: ReviewDepth;
  reason: string;
};

/**
 * isRiskyPath reports whether a path is one the risk list names.
 */
export function isRiskyPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  return RISKY_PATH_PATTERNS.some((re) => re.test(path));
}

/**
 * selectReviewDepth picks the tier for a run.
 *
 * Size decides first: a large change set earns the deepest tier,
 * a small one the shallowest. Risk then raises the floor — a
 * change set that touches authentication or a migration is never
 * reviewed at the shallowest tier, however small it is.
 */
export function selectReviewDepth(signals: DepthSignals): DepthChoice {
  const files = Math.max(0, Math.floor(signals?.files ?? 0));
  const changedLines = Math.max(0, Math.floor(signals?.changedLines ?? 0));
  const risky = signals?.risky === true;
  const size = `${files} files, ${changedLines} changed lines`;
  if (files > LARGE_DIFF_FILES || changedLines > LARGE_DIFF_LINES) {
    return { depth: "apex", reason: `${size} exceed the large-diff band` };
  }
  if (risky) {
    return { depth: "plus", reason: `${size} touch a risky path` };
  }
  if (files > SMALL_DIFF_FILES || changedLines > SMALL_DIFF_LINES) {
    return { depth: "plus", reason: `${size} exceed the small-diff band` };
  }
  return { depth: "base", reason: `${size} fit the small-diff band` };
}

/**
 * capDepth holds a chosen tier at the deepest tier the tenant's
 * plan buys. A plan that buys Base never runs an Apex review, so
 * the runner cannot spend what the plan does not include.
 *
 * An absent cap means the tight end, not no cap: a cap that could
 * not be read must tighten the review, not lift it. The receiver
 * resolves an unknown depth the same way.
 */
export function capDepth(depth: ReviewDepth, max: ReviewDepth | null | undefined): ReviewDepth {
  const ceiling = max ?? "base";
  return REVIEW_DEPTHS.indexOf(depth) <= REVIEW_DEPTHS.indexOf(ceiling) ? depth : ceiling;
}

/**
 * isReviewDepth reports whether a value is one of the tiers. The
 * receiver's env var and the runner's own state both go through
 * it, so an unknown value is never treated as a tier.
 */
export function isReviewDepth(value: unknown): value is ReviewDepth {
  return typeof value === "string" && (REVIEW_DEPTHS as readonly string[]).includes(value);
}

/**
 * depthExpertBudget is how many lenses a run at that depth may
 * dispatch.
 */
export function depthExpertBudget(depth: ReviewDepth): number {
  return DEPTH_EXPERT_BUDGET[depth] ?? DEPTH_EXPERT_BUDGET.base;
}
