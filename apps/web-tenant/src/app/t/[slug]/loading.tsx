import { PageContainer, Skeleton, Surface } from "@boop/ui";

/**
 * BOOP-475: the /t/[slug] segment's loading UI.
 *
 * Pages under the shell are async server components that await the
 * receiver, so a navigation between console screens used to leave the
 * previous page on screen until the next one was ready. This file is
 * the Suspense fallback the segment gets for free once it exists.
 *
 * The shape follows the console's own pages — title, a KPI row, a
 * table card — so the pane does not jump when the real content lands.
 * The `aria-busy` region names what is happening, per the honest-states
 * principle in docs/design/README.md.
 *
 * What it does not cover, by Next's segment rules: the `loading.js` file
 * wraps `page.js` and nested layouts, never the `layout.js` in its own
 * segment. A cold load still waits on the shell's own reads in
 * `../layout.tsx` (the tenant summary and the live membership check)
 * before anything paints, and that wait is the layout's. Moving those
 * out of the shell would move the membership gate with them, so it is
 * not a loading-UI change.
 */
export default function TenantSegmentLoading() {
  return (
    <PageContainer gap="gap-6">
      <div
        className="flex flex-col gap-6"
        aria-busy="true"
        aria-label="Loading workspace page"
      >
        <div className="flex flex-col gap-2">
          <Skeleton className="h-7 w-52" />
          <Skeleton className="h-4 w-72 max-w-full" />
        </div>

        <div className="grid grid-cols-1 gap-3 min-[640px]:grid-cols-2 min-[900px]:grid-cols-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>

        <Surface>
          <div className="flex flex-col gap-2">
            <Skeleton className="h-5 w-40" />
            {[0, 1, 2, 3].map((row) => (
              <Skeleton key={row} className="h-10 w-full" />
            ))}
          </div>
        </Surface>
      </div>
    </PageContainer>
  );
}
