import Link from "next/link";
import { CornerThemeToggle, EmptyState, Surface } from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";

export default function AdminNotFound() {
  return (
    <div className="grid min-h-screen grid-cols-[minmax(0,1fr)] place-items-center bg-background p-[var(--boop-gutter)]">
      <h1 className="sr-only">Page not found</h1>
      <div className="w-full max-w-[420px]">
        <CornerThemeToggle />
        <Surface>
          <EmptyState
            align="center"
            title="This page is not here"
            description="The tenant, run, or admin view you asked for does not exist or has moved."
            action={
              <Link href="/" className={buttonVariants()}>
                Back to overview
              </Link>
            }
          />
        </Surface>
      </div>
    </div>
  );
}
