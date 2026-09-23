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
            <p>Boop posts a 🐾 status comment and starts reading. A review lands in one to three minutes.</p>
          </div>
          <div className="card card-pad step">
            <div className="step-num">3</div>
            <h3>Read the findings</h3>
            <p>One summary with a findings table. Up to eight inline comments pinned to the diff. Fix, discuss, or ignore with a reason.</p>
          </div>
        </div>
        <p className="caption">
          Re-review on demand: comment <code>@BoopPr review</code> on any PR.
          Boop re-reads only what changed since his last pass.
        </p>
      </div>
    </section>
  );
}

export function WhatYouGet() {
  return (
    <section className="block">
      <div className="wrap">
        <div className="eyebrow">02 · What Boop surfaces</div>
        <h2>Every finding, labeled</h2>
        <p className="lead">Three tiers. The author decides what each is worth.</p>
        <div className="split">
          <div className="card card-pad">
            <table className="table">
              <tbody>
                <tr>
                  <th>Tier</th>
                  <th>What it means</th>
                  <th>Your move</th>
                </tr>
                <tr>
                  <td><span className="tier blocking">Blocking</span></td>
                  <td>A real bug, a silent failure, a missing test for a real failure mode.</td>
                  <td>Fix before merge.</td>
                </tr>
                <tr>
                  <td><span className="tier followup">Follow-up</span></td>
                  <td>Worth addressing soon.</td>
                  <td>Merge is fine; file a ticket.</td>
                </tr>
                <tr>
                  <td><span className="tier optional">Optional</span></td>
                  <td>Naming, cleanup, small improvements.</td>
                  <td>Take it or leave it.</td>
                </tr>
              </tbody>
            </table>
            <p className="caption">
              Every finding gets a stable ID — <code>B1</code>, <code>F1</code>, <code>O1</code>.
            </p>
          </div>
          <div className="diff">
            <div className="row ctx">@@ -42,2 +42,3 @@ export async function createSession</div>
            <div className="row del">− return issueSession(payload.userId);</div>
            <div className="row add">{"+ if (payload.expiresAt <= Date.now()) return null;"}</div>
            <div className="row add">+ return issueSession(payload.userId);</div>
            <div className="diff-comment">
              <div className="who"><b>BoopPr</b> [bot]</div>
              <p>
                <code>expiresAt</code> arrives in seconds; <code>Date.now()</code>
                returns milliseconds. Every session expires at once. Compare
                like units.
              </p>
            </div>
          </div>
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
            <span><b>Write the fix.</b> Findings carry a suggested approach. The patch is yours — you have context Boop does not.</span>
          </div>
          <div className="item">
            <span><b>Comment on every line.</b> Eight findings per review, max. Noise erodes trust.</span>
          </div>
          <div className="item">
            <span><b>Approve or block the PR.</b> Boop posts a review. Humans decide.</span>
          </div>
          <div className="item">
            <span><b>Run your tests or check CI.</b> Boop reads the diff. Merge readiness is a code-review signal, nothing more.</span>
          </div>
          <div className="item">
            <span><b>Overclaim.</b> {"\u201CProbably re-introduces the same bug shape\u201D — never \u201Cdefinitely will break.\u201D"}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
