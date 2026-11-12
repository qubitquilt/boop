# Mascot prompts — Boop the pug, every state

> Copy-paste prompts for generating Boop in each approved state.
> Consistency comes from the **character anchor**: the same paragraph,
> verbatim, at the head of every prompt. Only the pose block changes.
> Base reference image: [`assets/boop-default.png`](./assets/boop-default.png).
>
> Status: **generated**. Every state below has landed in
> [`assets/`](./assets/) — one canonical file per state, registered in
> [styleguide §1.1](./styleguide.md#11-the-mascot-boop-the-pug).
> Keep these prompts for future states and re-rolls.
>
> The set was re-pinned from flat sticker art to the 3D low-poly render
> in `assets/`; the anchor below describes that render. The pose blocks
> describe poses, not styling — where a pose block still says "navy",
> take the colour from the anchor.

## The character anchor (prepend to every prompt, verbatim)

```
A 3D low-poly render of Boop, a cartoon pug dog. Cream-fawn coat,
dark chocolate-brown floppy ears and muzzle mask, big round glossy
eyes with white catchlights. A Boop Violet collar with a small silver
tag and a PR Pass Mint check-medal on it. Soft ambient occlusion, no
photorealistic fur. Chibi proportions: oversized round head, small
compact body. Cheerful, friendly, a little goofy. Fully transparent
background; the subject is the whole image.
```

## Shared negative prompt (append to every prompt)

```
photorealistic, realistic fur texture, thick outlines, flat sticker,
cel shading, extra limbs, multiple dogs, humans, clothing other than
the collar and tag, background scenery, watermark, text other than
"Boop", busy props, white plate behind the subject
```

## The states

Nine states cover every surface. Usage mapping follows
[styleguide §1.1](./styleguide.md#11-the-mascot-boop-the-pug).

### 0. `hero` — sitting with PR bubble (exists)

The anchor image. Regenerate only if the style drifts in later
states; otherwise it is the consistency reference for all others.

```
[CHARACTER ANCHOR]

Pose: sitting upright, holding a white speech bubble with both front
paws. The bubble reads "PR" in bold navy letters with a git-branch
glyph and a large navy checkmark. Small navy motion marks and dots
floating around him. Below him, the word "Boop" in bold white rounded
letters with a navy outline.
```

### 1. `wag` — success

Where: run succeeded, first review delivered, settings saved, CTA band.

```
[CHARACTER ANCHOR]

Pose: sitting, body angled three-quarters, tail curled high with two
navy motion arcs beside it. Eyes closed in happy upward arcs (^ ^),
mouth open in a small smile, tongue just visible. A small cartoon
bone floats above his head. No text, no wordmark.
```

### 2. `sniff` — in progress

Where: loading states, provisioning, run in flight, status-thread
references.

```
[CHARACTER ANCHOR]

Pose: on all fours in profile, nose pressed to the ground, following
a dashed scent trail of small paw prints that curves behind him. One
eyebrow raised, tail up and curved. Detective energy, not alarmed.
No text, no wordmark.
```

### 3. `ears-down` — failure

Where: run failed, page errors, 404, provisioning failed twice.

```
[CHARACTER ANCHOR]

Pose: sitting back on his haunches, ears flattened extra low against
his head, huge worried puppy eyes looking up, small frown, shoulders
slumped. One navy sweat-drop mark beside his head. Sympathetic, not
miserable. No text, no wordmark.
```

### 4. `peek` — empty states

Where: no runs yet, empty tables, no invoices, no audit rows.

```
[CHARACTER ANCHOR]

Pose: only his head and two front paws visible, peeking up over the
bottom edge of the frame as if over the edge of a table. Paws grip
the edge. Wide curious eyes, ears perked, slight head tilt. The rest
of his body is below the frame. No text, no wordmark.
```

### 5. `paw-shake` — welcome

Where: onboarding complete, member invited, tenant created.

```
[CHARACTER ANCHOR]

Pose: sitting upright, one front paw extended toward the viewer for
a handshake, open friendly eyes, confident little smile, head tilted
slightly. One small navy sparkle near the extended paw. No text, no
wordmark.
```

### 6. `sleep` — paused and quiet

Where: paused tenant, daily cap reached, quiet-hours notice.

```
[CHARACTER ANCHOR]

Pose: curled into a round ball asleep, tail draped over his nose,
eyes closed, ears relaxed flat. Three small navy "z" letters floating
up from his head, ascending in size. Peaceful, not sad. No text, no
wordmark.
```

### 7. `point` — call to action

Where: the final CTA band, "add a repo" prompts, checklist nudges.

```
[CHARACTER ANCHOR]

Pose: standing on all fours, chest out, one front paw raised and
pointing up and to the right, confident smile, bright eyes. Two small
navy motion lines beside the pointing paw. Encouraging, not pushy.
No text, no wordmark.
```

### 8. `magnify` — reviewing

Where: run detail in-flight, docs and "how Boop reads" illustrations.

```
[CHARACTER ANCHOR]

Pose: sitting, holding a large round magnifying glass up to one eye
with a front paw. The lens enlarges that eye comically. In front of
him, a small white card with two lines of navy code (one red
minus-line, one green plus-line). Focused, curious. No text, no
wordmark.
```

## Consistency workflow

1. **Always attach the reference.** Send
   [`assets/boop-default.png`](./assets/boop-default.png) as the
   character-reference image with every prompt. Text alone drifts.
2. **Anchor first, pose second.** The anchor paragraph must be
   byte-identical across prompts. If you edit the anchor, regenerate
   every state — do not mix anchor versions.
3. **Lock the seed when the tool allows it.** One seed per batch of
   states keeps the line weight identical.
4. **Pick by checklist, not by taste.** A candidate passes only if:
   ears are chocolate-brown and floppy (not pointed, not round), eyes
   are round with white catchlights, the muzzle mask is present, the
   collar is Boop Violet with the mint check-medal, and the background
   is fully transparent (drop the subject onto a light and a dark
   canvas and check that both read).
5. **The 72px test.** Every state must stay readable at 72px — the
   empty-state size. If the pose reads as a blob, simplify the pose,
   not the character.
6. **Export.** Square canvas, character centered with 8% margin, as
   `boop-<state>.jpeg` into `docs/design/assets/`. The hero keeps the
   "Boop" wordmark; all other states omit it (they render small).
   The set ships as JPEG with a baked white background, which is why
   the site frames it in a cream matte — see
   [styleguide §1.1](./styleguide.md#11-the-mascot-boop-the-pug).
7. **Register the state.** When a new state lands, add it to the
   poses table in [styleguide §1.1](./styleguide.md#11-the-mascot-boop-the-pug)
   and note the usage in the page spec that consumes it.

## Where each state ships

| State     | Landing          | Tenant app                    | Admin app                |
| --------- | ---------------- | ----------------------------- | ------------------------ |
| hero      | hero photo card  | login card                    | login card               |
| wag       | —                | save success, first-run toast | —                        |
| sniff     | —                | loading, in-flight run        | provisioning             |
| ears-down | —                | failed run, page error        | failed provisioning, 403 |
| peek      | CTA band 🐾 chip | empty runs/PRs/invoices       | empty tenants list       |
| paw-shake | —                | onboarding done, invite sent  | tenant created           |
| sleep     | —                | daily-cap notice              | paused tenant            |
| point     | —                | "add a repo" checklist        | —                        |
| magnify   | —                | run detail (in-flight)        | metrics empty range      |

The apps carry the square `boop-mark.png`, not these JPEGs — see
[styleguide §1.1](./styleguide.md#11-the-mascot-boop-the-pug). The
Landing column above is the aspirational mapping from before the
redesign; what actually ships on booppr.com today is the hero photo
card plus the 🐾 chip on the CTA band.
