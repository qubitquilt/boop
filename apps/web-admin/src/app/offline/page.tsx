import Link from "next/link";
import {
  BoopMascot,
  CornerThemeToggle,
  Surface,
  SurfaceHeaderTitle,
  WifiOffIcon,
} from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";
import { OfflineRetryButton } from "./offline-retry-button";

export const metadata = { title: "Offline" };

export default function OfflinePage() {
  return (
    <div className="grid min-h-dvh grid-cols-[minmax(0,1fr)] place-items-center bg-background p-[var(--boop-gutter)]">
      <div className="w-full max-w-[420px]">
        <CornerThemeToggle />
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <span className="grid size-12 place-items-center overflow-hidden rounded-md">
            <BoopMascot variant="head" size={48} />
          </span>
          <h1 className="m-0 text-xl font-semibold text-foreground">
            You&apos;re offline
          </h1>
        </div>
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Connection lost"
              subtitle="No cached data is shown for security"
            />
          }
          padding="var(--boop-spacing-xl)"
        >
          <div className="flex flex-col gap-4">
            <p className="m-0 flex items-start gap-2.5 text-sm leading-relaxed text-muted-foreground">
              <WifiOffIcon size={16} className="mt-0.5 shrink-0 text-foreground" aria-hidden />
              <span>
                BoopPr Admin needs a network connection to fetch live platform
                status, queues, and run logs. Reconnect and try again.
              </span>
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Link
                href="/"
                data-boop-touch=""
                className={buttonVariants({ variant: "outline" })}
              >
                Go home
              </Link>
              <OfflineRetryButton />
            </div>
          </div>
        </Surface>
      </div>
    </div>
  );
}
