"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Button,
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ToggleGroup,
  ToggleGroupItem,
} from "@boop/ui";
import type { FixPromptCounts, PRFixPromptState } from "@boop/api-client/tenant";
import { tenantActionError } from "@/lib/action-error";
import { tenantApi } from "@/lib/client-api";
import { promptCoverageText } from "@/lib/fix-prompt";

/**
 * BOOP-482: the fix prompt BOOP-481 renders, handed to the reader as
 * text to paste into a coding agent. One dialog serves both scopes: a
 * single review's findings, and every finding on a PR.
 *
 * The PR scope carries its own lifecycle filter, the same three values
 * the findings ledger offers. Switching it refetches, so the prompt and
 * the coverage counts always describe the same filter. The run scope
 * takes the receiver's default (include=actionable), matching
 * `boop runs prompt`.
 *
 * Nothing is posted anywhere: the dialog fetches, shows, and copies.
 */

/** The PR scope's lifecycle filter. */
type PromptState = Extract<PRFixPromptState, "open" | "resolved" | "all">;

const PR_STATES: { value: PromptState; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
  { value: "all", label: "All" },
];

export type PromptSource =
  | { kind: "run"; runID: string }
  | { kind: "pr"; owner: string; repo: string; number: number };

type LoadedPrompt = {
  text: string;
  counts: FixPromptCounts;
  truncated: boolean;
};

type CopyNotice = { kind: "ok" | "err"; text: string };

/**
 * One scope's fetch. Both callers build their props inline, so each
 * scope component memoises this on its primitive coordinates: the
 * shell's effect depends on the loader alone, and a parent re-render
 * with unchanged coordinates cannot clear and refetch the prompt.
 */
type PromptLoader = (state: PromptState) => Promise<LoadedPrompt>;

export function PromptAgentDialog({
  slug,
  source,
}: {
  slug: string;
  source: PromptSource;
}) {
  if (source.kind === "run") {
    return <RunPromptAgentDialog slug={slug} runID={source.runID} />;
  }
  return (
    <PRPromptAgentDialog
      slug={slug}
      owner={source.owner}
      repo={source.repo}
      number={source.number}
    />
  );
}

function RunPromptAgentDialog({ slug, runID }: { slug: string; runID: string }) {
  const load = useCallback<PromptLoader>(
    async () => {
      const res = await tenantApi().getTenantRunFixPrompt(slug, runID);
      return { text: res.prompt, counts: res.counts, truncated: false };
    },
    [slug, runID],
  );

  return (
    <PromptDialog
      load={load}
      cliCommand={() => `boop runs prompt ${runID}`}
      showStateFilter={false}
    />
  );
}

function PRPromptAgentDialog({
  slug,
  owner,
  repo,
  number,
}: {
  slug: string;
  owner: string;
  repo: string;
  number: number;
}) {
  const load = useCallback<PromptLoader>(
    async (state) => {
      const res = await tenantApi().getTenantPRFixPrompt(
        slug,
        owner,
        repo,
        number,
        state,
      );
      return { text: res.prompt, counts: res.counts, truncated: res.truncated };
    },
    [slug, owner, repo, number],
  );

  return (
    <PromptDialog
      load={load}
      cliCommand={(state) =>
        `boop prs prompt ${owner}/${repo}#${number} --state ${state}`
      }
      showStateFilter
    />
  );
}

function PromptDialog({
  load,
  cliCommand,
  showStateFilter,
}: {
  load: PromptLoader;
  cliCommand: (state: PromptState) => string;
  showStateFilter: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<PromptState>("open");
  const [prompt, setPrompt] = useState<LoadedPrompt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copyNotice, setCopyNotice] = useState<CopyNotice | null>(null);

  // One fetch per open, and one per filter change: `load` is stable
  // for as long as the scope's coordinates are. The receiver applies
  // the filter, so the prompt text and the counts cannot disagree about
  // what was left out. `cancelled` keeps a slow answer to the previous
  // filter from overwriting the current one.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPrompt(null);
    setCopyNotice(null);

    void (async () => {
      try {
        const loaded = await load(state);
        if (!cancelled) setPrompt(loaded);
      } catch (err) {
        if (!cancelled) setError(tenantActionError(err, "load the fix prompt"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, state, load]);

  async function copyPrompt() {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt.text);
      setCopyNotice({ kind: "ok", text: "Copied to the clipboard." });
    } catch {
      setCopyNotice({
        kind: "err",
        text: "Copy failed. Select the prompt text and copy it.",
      });
    }
  }

  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        Prompt agent
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-3xl" aria-label="Prompt agent">
          <DialogHeader>
            <DialogTitle>Prompt agent</DialogTitle>
            <DialogDescription>
              The findings as one prompt to paste into a coding agent. Nothing
              is posted to GitHub.
            </DialogDescription>
          </DialogHeader>

          {showStateFilter ? (
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={state}
              onValueChange={(value) => {
                if (value) setState(value as PromptState);
              }}
              aria-label="Findings to include"
            >
              {PR_STATES.map((option) => (
                <ToggleGroupItem key={option.value} value={option.value}>
                  {option.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          ) : null}

          {error ? (
            <p role="alert" className="m-0 text-sm text-destructive">
              {error}
            </p>
          ) : null}

          {loading ? (
            <p role="status" className="m-0 text-sm text-muted-foreground">
              Building the prompt…
            </p>
          ) : null}

          {prompt ? (
            <>
              <p role="status" className="m-0 text-sm text-muted-foreground">
                {promptCoverageText(prompt.counts, prompt.truncated)}
              </p>
              {/* A labelled region around the block: the block's own
                  `pre` is the tab stop, so the region must not add a
                  second one. */}
              <section aria-label="Fix prompt">
                <CodeBlock size="sm">
                  <CodeBlockHeader>
                    <CodeBlockTitle>Findings prompt</CodeBlockTitle>
                    <CodeBlockActions>
                      <CodeBlockCopyButton value={prompt.text} />
                    </CodeBlockActions>
                  </CodeBlockHeader>
                  <CodeBlockContent wrap className="max-h-[45vh]" aria-label="Findings prompt">
                    {prompt.text}
                  </CodeBlockContent>
                </CodeBlock>
              </section>
              <p className="m-0 text-xs text-muted-foreground">
                Or ask the CLI:{" "}
                <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[length:var(--boop-font-size-2xs)] text-foreground">
                  {cliCommand(state)}
                </code>
              </p>
            </>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-3">
            {copyNotice ? (
              <span
                role={copyNotice.kind === "err" ? "alert" : "status"}
                className={
                  copyNotice.kind === "err"
                    ? "text-sm text-destructive"
                    : "text-sm text-muted-foreground"
                }
              >
                {copyNotice.text}
              </span>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              disabled={!prompt}
              onClick={() => void copyPrompt()}
            >
              {copyNotice?.kind === "ok" ? "Copied" : "Copy prompt"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
