import Link from "next/link";
import {
  Alert,
  AlertDescription,
  BoopMascot,
  CornerThemeToggle,
  Surface,
} from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";

export const metadata = { title: "Install" };

export default function SignupPage() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background p-6">
      <CornerThemeToggle />
      <Surface className="w-full max-w-[460px]" padding="var(--boop-spacing-lg)">
        <div className="flex flex-col gap-5">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg">
              <BoopMascot variant="head" size={32} />
            </span>
            <strong className="text-lg font-semibold text-foreground">BoopPr</strong>
          </div>

          <Alert>
            <AlertDescription>
              Installing the GitHub App creates your workspace right away and places it
              in the activation queue. You can sign in immediately to connect repos,
              set up knowledge, and inspect settings; reviews begin once an operator
              activates your workspace.
            </AlertDescription>
          </Alert>

          <div className="flex flex-col gap-2">
            <h1 className="m-0 text-2xl font-semibold tracking-tight text-foreground">
              Install BoopPr.
            </h1>
            <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-sm text-muted-foreground">
              <li>Install the BoopPr GitHub App and pick your org&apos;s repos.</li>
              <li>
                GitHub confirms the install; your workspace is created and queued for
                activation. Nothing runs before it is approved.
              </li>
              <li>
                Sign in right away to explore your workspace and finish setup.
              </li>
            </ol>
          </div>

          <div className="flex flex-col gap-2.5">
            <a
              href="https://github.com/apps/booppr/installations/new"
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ size: "lg" })}
            >
              Install BoopPr on GitHub
            </a>
            <div className="flex flex-col gap-1 pt-1 text-center text-sm">
              <Link href="/signup/done" className="text-muted-foreground no-underline hover:text-foreground">
                Already installed? Finish setup →
              </Link>
              <Link href="/login" className="text-muted-foreground no-underline hover:text-foreground">
                Already a member? Sign in →
              </Link>
            </div>
          </div>
        </div>
      </Surface>
    </div>
  );
}
