import type { ReactNode } from "react";

import { BoopMascot, Surface, SurfaceHeaderTitle, swatches } from "@boop/ui";


// Static page title. The page renders as "Brand kit" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Brand kit" };

/**
 * The brand kit.
 *
 * The live reference for the identity: the mascot at every scale it
 * ships at, the palette, and the type specimens. The swatches and the
 * theme snippet are generated from `packages/ui/src/tokens.source.ts`,
 * so what this page shows and what the app renders cannot disagree.
 */
/**
 * Pick high-contrast ink for a swatch background using WCAG relative
 * luminance so hex labels remain legible in both themes.
 */
function swatchInk(hex: string): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return "#FFFFFF";
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return L > 0.4 ? "#18112B" : "#FFFFFF";
}

export default function BrandPage(): ReactNode {
  return (
    <div
      className="flex flex-col gap-10 p-[var(--boop-gutter)]"
    >
      <div>
        {/* The topbar's page title is the page's h1. */}
        <h2 className="text-[length:var(--boop-font-size-2xl)] font-bold text-foreground">
          Brand kit
        </h2>
        <p className="mt-1 text-[length:var(--boop-font-size-sm)] text-muted-foreground">
          The BoopPr identity: the vector pug, the palette, and the type.
          Every value here is generated from the token source.
        </p>
      </div>

      {/* The mascot at every scale it ships at. */}
      <section className="space-y-4">
        <div>
          <h2 className="text-[length:var(--boop-font-size-xl)] font-bold text-foreground">
            The vector Boop
          </h2>
          <p className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
            Resolution-independent and themeable — the app mark, the
            empty-state body, and the monoline blueprint.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
          <Surface className="flex flex-col items-center gap-3 p-6 text-center">
            <div className="flex h-52 items-center justify-center">
              <BoopMascot variant="full" size={190} />
            </div>
            <h3 className="text-[length:var(--boop-font-size-sm)] font-bold text-foreground">
              Primary PR mascot
            </h3>
            <p className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
              The empty states and the brand kit.
            </p>
          </Surface>

          <Surface className="flex flex-col items-center gap-3 p-6 text-center">
            <div className="flex h-52 items-center justify-center gap-4">
              <BoopMascot variant="head" size={120} />
              <div className="flex flex-col items-center gap-3">
                <BoopMascot variant="head" size={64} />
                <BoopMascot variant="head" size={36} />
              </div>
            </div>
            <h3 className="text-[length:var(--boop-font-size-sm)] font-bold text-foreground">
              App icon &amp; sidebar avatar
            </h3>
            <p className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
              The workspace switcher, the nav lockup, and the sign-in
              cards.
            </p>
          </Surface>

          <Surface className="flex flex-col items-center gap-3 p-6 text-center">
            <div className="flex h-52 items-center justify-center">
              <BoopMascot variant="outline" size={190} />
            </div>
            <h3 className="text-[length:var(--boop-font-size-sm)] font-bold text-foreground">
              Monoline blueprint
            </h3>
            <p className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
              The outline variant, for documentation.
            </p>
          </Surface>
        </div>
      </section>

      {/* The palette. */}
      <section className="space-y-4">
        <div>
          <h2 className="text-[length:var(--boop-font-size-xl)] font-bold text-foreground">
            Purple &amp; mint
          </h2>
          <p className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
            One hue carries three roles — the fill, the identity, and the
            text. Mint is a semantic, not a surface.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
          {swatches.map((s) => (
            <div
              key={s.name}
              className="overflow-hidden rounded-lg border border-border bg-card"
            >
              <div
                className="flex h-24 w-full items-end justify-between p-3"
                style={{ background: s.light, color: swatchInk(s.light) }}
              >
                <span className="font-mono text-xs font-bold">{s.light}</span>
              </div>
              <div
                className="flex h-24 w-full items-end justify-between p-3"
                style={{ background: s.dark, color: swatchInk(s.dark) }}
              >
                <span className="font-mono text-xs font-bold">{s.dark}</span>
              </div>
              <div className="p-3">
                <div className="text-[length:var(--boop-font-size-xs)] font-bold text-foreground">
                  {s.name}
                </div>
                <div className="mt-0.5 text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                  {s.role}
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* The type. */}
      <section className="space-y-4">
        <div>
          <h2 className="text-[length:var(--boop-font-size-xl)] font-bold text-foreground">
            Type
          </h2>
          <p className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
            Atkinson Hyperlegible Next for the interface, Source Code Pro
            for anything a machine wrote.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <Surface className="p-5">
            <SurfaceHeaderTitle
              title="Atkinson Hyperlegible Next"
              subtitle="The UI face — 11px labels, 14px body"
            />
            <p className="mt-4 text-[length:var(--boop-font-size-lg)] text-foreground">
              Every PR gets a clean boop of approval.
            </p>
            <p className="mt-2 text-[length:var(--boop-font-size-sm)] text-muted-foreground">
              Atkinson Hyperlegible separates similar letterforms, which is
              what a table of run ids and commit shas needs.
            </p>
          </Surface>
          <Surface className="p-5">
            <SurfaceHeaderTitle
              title="Source Code Pro"
              subtitle="The data face — ids, shas, numbers, diffs"
            />
            <p className="mt-4 font-mono text-[length:var(--boop-font-size-lg)] text-foreground">
              run-650 · 8c41f0a · $0.0266
            </p>
            <p className="mt-2 font-mono text-[length:var(--boop-font-size-sm)] text-muted-foreground">
              Mono aligns the digits in a numeric column, which is the
              whole point of a numeric column.
            </p>
          </Surface>
        </div>
      </section>
    </div>
  );
}
