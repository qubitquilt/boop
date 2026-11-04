"use client";

import { useEffect, useRef, useState } from "react";
import {
  Button,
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

export function PromptAgentDialog({
  slug,
  source,
}: {
  slug: string;
  source: PromptSource;
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<PromptState>("open");
  const [prompt, setPrompt] = useState<LoadedPrompt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copyNotice, setCopyNotice] = useState<CopyNotice | null>(null);

  // Both callers build `source` inline, so its identity changes on any
  // parent render while the coordinates do not. The effect keys on
  // `scopeKey` and reads the object through a ref (the usePagedList
  // pattern): an identity dependency would clear and refetch the prompt
  // under the reader for a re-render that moved no input.
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const scopeKey =
    source.kind === "run"
      ? `run:${source.runID}`
      : `pr:${source.owner}/${source.repo}#${source.number}`;

  // One fetch per open, and one per filter change. The receiver applies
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
    const current = sourceRef.current;

    void (async () => {
      try {
        if (current.kind === "run") {
          const res = await tenantApi().getTenantRunFixPrompt(slug, current.runID);
          if (!cancelled) {
            setPrompt({
              text: res.prompt,
              counts: res.counts,
              truncated: false,
            });
          }
        } else {
          const res = await tenantApi().getTenantPRFixPrompt(
            slug,
            current.owner,
            current.repo,
            current.number,
            state,
          );
          if (!cancelled) {
            setPrompt({
              text: res.prompt,
              counts: res.counts,
              truncated: res.truncated,
            });
          }
        }
      } catch (err) {
        if (!cancelled) setError(tenantActionError(err, "load the fix prompt"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, state, slug, scopeKey]);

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

  const cliCommand =
    source.kind === "run"
      ? `boop runs prompt ${source.runID}`
      : `boop prs prompt ${source.owner}/${source.repo}#${source.number} --state ${state}`;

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

          {source.kind === "pr" ? (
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
              {/* Focusable so a keyboard reader can scroll the prompt, not
                  only reach the copy action. */}
              <section
                aria-label="Fix prompt"
                tabIndex={0}
                className="max-h-[45vh] overflow-auto rounded-md border bg-muted p-3 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <pre className="m-0 font-mono text-[length:var(--boop-font-size-2xs)] whitespace-pre-wrap break-words text-foreground">
                  {prompt.text}
                </pre>
              </section>
              <p className="m-0 text-xs text-muted-foreground">
                Or ask the CLI:{" "}
                <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[length:var(--boop-font-size-2xs)] text-foreground">
                  {cliCommand}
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
