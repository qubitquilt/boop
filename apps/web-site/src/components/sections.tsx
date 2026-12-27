export function HowItWorks() {
  return (
    <section className="block" id="how">
      <div className="wrap">
        <div className="eyebrow">01 · How it works</div>
        <h2>Three steps. No manual.</h2>
        <p className="lead">Install, open a PR, read the findings.</p>
        <div className="cols-3">
          <div className="card card-pad step">
            <div className="step-num">1</div>
            <h3>Install the app</h3>
            <p>Your org gets its own BoopPr GitHub App. Pick the repos. Two minutes.</p>
          </div>
          <div className="card card-pad step">
            <div className="step-num">2</div>
            <h3>Open a PR</h3>
            <p>Boop posts a status comment and starts reading. A review lands in one to three minutes.</p>
          </div>
          <div className="card card-pad step">
            <div className="step-num">3</div>
            <h3>Read the findings</h3>
            <p>One summary with a findings table. Up to eight inline comments pinned to the diff. Fix, discuss, or ignore with a reason.</p>
          </div>
        </div>
        <p className="caption">
          Re-review on demand: comment <code>@BoopPr review</code> on any PR.
          Boop re-reads only what changed since the last pass.
        </p>
      </div>
    </section>
  );
}

export function ProductShowcase() {
  return (
    <section className="block" id="artifact">
      <div className="wrap">
        <div className="eyebrow">02 · Inside a review</div>
        <h2>What Boop actually leaves behind.</h2>
        <p className="lead">
          Severity tiers, line-pinned rationale, and suggested fixes — plus a
          workspace where your repo conventions compound across reviews.
        </p>
        <div className="artifact-grid">
          <article className="card card-pad artifact-card">
            <div className="artifact-head">
              <div>
                <div className="artifact-eyebrow">PR #142 · feat(auth): rotate session signing key</div>
                <h3>BoopPr Review Summary</h3>
              </div>
              <span className="tier-pill tier-live">Live</span>
            </div>
            <div className="artifact-tiers" aria-label="Finding counts">
              <span className="tier-pill tier-blocking">1 Blocking</span>
              <span className="tier-pill tier-followup">1 Follow-up</span>
              <span className="tier-pill tier-optional">1 Optional</span>
            </div>
            <div className="diff-snippet">
              <div className="diff-file">apps/receiver/internal/auth/session.go:84</div>
              <pre>
                <code>
                  <span className="diff-del">- return jwt.Parse(token, func(*jwt.Token) (any, error) {"{"} return []byte(oldKey), nil {"}"})</span>
                  <span className="diff-add">+ return jwt.Parse(token, verifyWithKeyRing(primaryKey, fallbackKey))</span>
                </code>
              </pre>
              <p className="diff-note">
                <b>Blocking · Key rotation outage:</b> Replacing the signing
                secret drops active sessions immediately. Verify against both
                the primary and previous key during the rotation window.
              </p>
            </div>
          </article>

          <article className="card card-pad artifact-card">
            <div className="artifact-head">
              <div>
                <div className="artifact-eyebrow">Workspace · Beyond PR review</div>
                <h3>Knowledge, Tickets &amp; Plans</h3>
              </div>
              <span className="tier-pill tier-preview">Workspace</span>
            </div>
            <p className="artifact-copy">
              One workspace connects what Boop learns with what your team plans
              next — with human approval before anything ships.
            </p>
            <ol className="workflow-steps">
              <li>
                <b>Knowledge</b>
                <span>Product themes, repo learnings, learned rules, and risk areas in one hub.</span>
              </li>
              <li>
                <b>Tickets &amp; Goals</b>
                <span>Author or link tickets to goals with clear acceptance criteria and PR lineage.</span>
              </li>
              <li>
                <b>Plan &amp; Review</b>
                <span>Generate plans from linked tickets and route runs to your configured models and runners.</span>
              </li>
            </ol>
          </article>
        </div>
      </div>
    </section>
  );
}

export function HonestList() {
  return (
    <section className="block">
      <div className="wrap">
        <div className="eyebrow">03 · The honest list</div>
        <h2>What Boop will not do</h2>
        <p className="lead">Promises that are specific get kept.</p>
        <div className="never">
          <div className="item">
            <span><b>Merge without you.</b> Findings can carry suggested fixes or opt-in patches, but Boop never merges a PR or overrides branch protection.</span>
          </div>
          <div className="item">
            <span><b>Comment on every line.</b> Eight findings per review, max. Noise erodes trust.</span>
          </div>
          <div className="item">
            <span><b>Approve or block the PR.</b> Boop posts a review. Humans decide.</span>
          </div>
          <div className="item">
            <span><b>Hide its reasoning.</b> Every finding names the file, line, severity tier, and rationale — and respects your repo&apos;s learned rules.</span>
          </div>
          <div className="item">
            <span><b>Overclaim.</b> {"\u201CProbably re-introduces the same bug shape\u201D — never \u201Cdefinitely will break.\u201D"}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

export function WhatHappensNext() {
  return (
    <section className="block" id="next">
      <div className="wrap">
        <div className="eyebrow">04 · What happens next</div>
        <h2>Install, and get your workspace ready right away.</h2>
        <p className="lead">
          Installing the GitHub App creates your workspace and puts it in the
          operator queue. Sign in right away to configure repos, knowledge, and
          settings while activation completes.
        </p>
      </div>
    </section>
  );
}
