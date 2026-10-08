"use client";

import { useEffect, useState } from "react";

const TABS = [
  { id: "summary", num: "01", label: "Summary" },
  { id: "inline", num: "02", label: "Inline" },
  { id: "tiers", num: "03", label: "Tiers" },
  { id: "rereview", num: "04", label: "Re-review" },
];

const AUTO_ADVANCE_MS = 6000;

export function ArtifactCarousel() {
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = setInterval(
      () => setIdx((i) => (i + 1) % TABS.length),
      AUTO_ADVANCE_MS,
    );
    return () => clearInterval(t);
  }, [paused]);

  function show(i: number, manual: boolean) {
    setIdx(i);
    if (manual) setPaused(true);
  }

  return (
    <div
      className="card carousel"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <div className="carousel-tabs" role="tablist">
        {TABS.map((tab, i) => (
          <button
            key={tab.id}
            className="carousel-tab"
            role="tab"
            aria-selected={idx === i}
            onClick={() => show(i, true)}
          >
            <span className="num">{tab.num}</span>
            {tab.label}
          </button>
        ))}
      </div>

      <Panel visible={idx === 0}>
        <SummaryPanel />
      </Panel>
      <Panel visible={idx === 1}>
        <InlinePanel />
      </Panel>
      <Panel visible={idx === 2}>
        <TiersPanel />
      </Panel>
      <Panel visible={idx === 3}>
        <ReReviewPanel />
      </Panel>
    </div>
  );
}

function Panel({
  visible,
  children,
}: {
  visible: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="carousel-panel" role="tabpanel" hidden={!visible}>
      {children}
    </div>
  );
}

function SummaryPanel() {
  return (
    <div className="gh">
      <div className="gh-head">
        <span className="avatar"></span>
        <b>BoopPr</b>
        <span>[bot]</span> commented · review #1
      </div>
      <div className="gh-body">
        <div className="review-h">{"🐾 Boop's review"}</div>
        <div className="review-sec">TL;DR</div>
        <p>
          Sniff sniff... This PR consolidates session-expiry checks into one
          helper and deletes the deprecated path. Ready with minor changes —
          one unit mismatch worth a look.
        </p>
        <div className="review-sec">Findings</div>
        <table>
          <tbody>
            <tr>
              <th>ID</th>
              <th>Tier</th>
              <th>File : Line</th>
              <th>Summary</th>
            </tr>
            <tr>
              <td><code>B1</code></td>
              <td>🔴 Blocking</td>
              <td><code>src/session.ts:42</code></td>
              <td>Expiry compared in ms, stored in seconds</td>
            </tr>
            <tr>
              <td><code>F1</code></td>
              <td>🟡 Follow-up</td>
              <td><code>src/session.ts:88</code></td>
              <td>New helper lacks a clock-skew test</td>
            </tr>
            <tr>
              <td><code>O1</code></td>
              <td>🟢 Optional</td>
              <td><code>src/auth.ts:14</code></td>
              <td><code>exp</code> → <code>expiresAt</code> for clarity</td>
            </tr>
          </tbody>
        </table>
        <div className="review-sec">What this PR does well</div>
        <p>
          Paw-sitively good work. The consolidation removes two duplicated
          checks, and the deprecated path is fully deleted — not left as a
          fallback.
        </p>
        <p style={{ marginTop: 10 }}><b>Approving</b> · <em>*wags tail*</em></p>
        <p
          style={{
            marginTop: 12,
            color: "var(--boop-fg-muted)",
            fontSize: 12,
          }}
        >
          Posted by BoopPr · PR <code>a1b2c3d</code> · good boy powered
        </p>
      </div>
    </div>
  );
}

function InlinePanel() {
  return (
    <>
      <div className="diff">
        <div className="row ctx">@@ -42,2 +42,3 @@ export async function createSession</div>
        <div className="row del">− return issueSession(payload.userId);</div>
        <div className="row add">{"+ if (payload.expiresAt <= Date.now()) return null;"}</div>
        <div className="row add">+ return issueSession(payload.userId);</div>
        <div className="diff-comment">
          <div className="who"><b>BoopPr</b> [bot]</div>
          <p>
            <code>expiresAt</code> arrives in seconds; <code>Date.now()</code>
            returns milliseconds. Every session expires at once. Compare like
            units before the session is issued.
          </p>
        </div>
      </div>
      <p className="caption">
        Inline comments stay plain. No emoji, no formula, one idea per sentence.
      </p>
    </>
  );
}

function TiersPanel() {
  return (
    <>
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
        Every finding gets a stable ID — B1, F1, O1. Write <code>fix B1</code>
        in a commit message and trace it back.
      </p>
    </>
  );
}

function ReReviewPanel() {
  return (
    <>
      <div className="gh">
        <div className="gh-head">
          <span className="avatar"></span>
          <b>you</b> commented
        </div>
        <div className="gh-body" style={{ fontFamily: "var(--font-mono)" }}>
          @BoopPr review &nbsp;·&nbsp; 👀 → 🎉
        </div>
      </div>
      <p className="caption">
        Comment <code>@BoopPr review</code> on any PR. Boop re-reads only what
        changed since his last pass — and reacts when he is done. One reaction
        change, one notification.
      </p>
    </>
  );
}
