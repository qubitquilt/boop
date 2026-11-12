# GitHub App listing copy

> The public copy in the GitHub App's marketplace listing: the short
> description, the long description, and the install-page notes. Same
> voice rules as the marketing site
> ([styleguide §2](./design/styleguide.md#2-voice-on-the-web-surface)):
> plain words, numbers over adjectives, American spelling.
>
> **The listing sells the review, not the dog.** A reader installs this
> to get findings on their diff. Warmth is not a feature; eight inline
> comments and one to three minutes are. The pug is the signature on the
> work, not the pitch.

## Short description

> Reads every pull request, posts findings as line comments, and
> records what it did not cover.

## Long description

```
BoopPr reviews your pull requests and posts the findings on the diff.

Every PR gets one review. A summary states what changed and what is at
risk. Up to eight inline comments pin to the exact lines that need
attention. Findings carry a tier: Blocking, Follow-up, or Optional. A
reviewer knows where to start without reading every line.

The review states its limits. Boop does not approve or block a PR, run
your tests, or claim more certainty than the diff supports. It says
"probably breaks," never "definitely breaks." Findings carry a
suggested approach, not a patch. The author holds the context that a
diff cannot.

A re-review reads only what changed since the last pass. The review then
lists what it did not cover. A missing finding reads as a gap, not a
pass.

Install the app, pick your repositories, and open a pull request. A
review lands in one to three minutes. Up to eight inline comments per
review, by design: noise erodes trust faster than a missed nit costs.
```

## Install page notes

> Pick the repositories you want reviewed. BoopPr reads pull requests and
> posts comments. It does not write to your branches, merge anything, or
> read repositories you did not select.

## What changed from the previous listing

The previous copy is not in this repository, so this is a description of
the rules the rewrite satisfies rather than a line-level diff.

- **Sentiment out, mechanism in.** "Your Best Friend in Code Review,"
  "loyal companion," and "boop on the nose" describe an attitude. No
  reader can check them, and none of them predicts what lands on the
  PR. Each is replaced with a countable claim: one review, eight inline
  comments, three tiers, one to three minutes.
- **"Catches bugs, enforces standards, delivers constructive feedback"
  out.** Three verbs that describe every reviewer ever built. The
  rewrite names the artifact instead: a summary, tiered findings,
  line-anchored comments.
- **Emoji out.** The opening paw-print emoji is removed (voice contract:
  no emoji anywhere).
- **"Forget harsh, robotic critiques" out.** It argues against a
  competitor the reader may not have used, and it promises tone rather
  than correctness. What replaces it is the limit list, which is the
  promise that actually gets kept.
- **Limits stated.** What Boop will not do is listed, matching the
  landing page's "Promises that are specific get kept."
- **The pug stays in the art, not the prose.** The listing's icon and
  screenshots carry the mascot. The text does not need to.
