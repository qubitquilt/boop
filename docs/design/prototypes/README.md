# Prototypes

> Static HTML builds of the design system. Open any file in a
> browser, or serve the parent directory:
>
> ```sh
> python3 -m http.server 8931 --directory docs/design
> # then open http://localhost:8931/prototypes/landing.html
> ```

Status: **draft**. These are design references, not production code.
The real apps (`apps/web-tenant`, `apps/web-admin`) implement against
them; drift goes through the styleguide first.

| File | View | Spec |
|---|---|---|
| `landing.html` | Public landing page — hero with mascot, artifact carousel, numbered sections, pricing, FAQ, CTA | [../landing.md](../landing.md) |
| `tenant-home.html` | Tenant app home — shell, KPI cards, recent runs, onboarding checklist | [../tenant-app.md](../tenant-app.md) |
| `run-detail.html` | Run detail — header, tabs, summary artifact, timeline, findings breakdown | [../tenant-app.md](../tenant-app.md) |
| `boop.css` | The design tokens + components as CSS (`--bg`, `--accent`, `.btn`, `.card`, `.table`, `.badge`, `.tier`, `.fchip`, …) | [../styleguide.md](../styleguide.md) |

Brand assets (the official pug art, one canonical file per state)
live in [`../assets/`](../assets/) — the registry is in
[../styleguide.md](../styleguide.md#11-the-mascot-boop-the-pug).
Generation prompts for mascot states live in
[../mascot-prompts.md](../mascot-prompts.md). The JPEGs carry a baked
white background; `boop.css` blends them with
`mix-blend-mode: multiply` until transparent PNG finals land.
