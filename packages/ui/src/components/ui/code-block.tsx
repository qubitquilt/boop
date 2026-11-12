"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { CheckIcon, CopyIcon } from "lucide-react";

import { Button } from "./button";

// The shadcn/ui Code Block primitives used by traces, artifact previews
// and the fix-prompt dialog. Vendored, like the rest of `components/ui`:
// the registry publishes these for Base UI, so the composition here is
// the Radix equivalent — `asChild` rather than a `render` prop, and no
// `keepMounted` alias (Radix spells it `forceMount`).
const codeBlockVariants = cva(
  "group/code-block relative flex w-full min-w-0 flex-col overflow-hidden rounded-md text-sm has-[>[data-slot=code-block-content]:focus-visible]:ring-3 has-[>[data-slot=code-block-content]:focus-visible]:ring-ring/50 data-[size=sm]:text-xs",
  {
    variants: {
      variant: {
        default: "border border-input bg-muted text-foreground",
        destructive: "border border-destructive/30 text-destructive",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

function CodeBlock({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof codeBlockVariants> & { size?: "default" | "sm" }) {
  return (
    <div
      data-slot="code-block"
      data-variant={variant}
      data-size={size}
      className={cn(codeBlockVariants({ variant }), className)}
      {...props}
    />
  );
}

/** A row above the content for a title and actions. */
function CodeBlockHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block-header"
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2 text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** A filename or label, with an optional icon. It truncates. */
function CodeBlockTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block-title"
      className={cn(
        "min-w-0 truncate font-sans text-xs font-medium text-foreground",
        "[&_svg]:pointer-events-none [&_svg]:inline-block [&_svg]:align-middle",
        "[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:me-1.5",
        className,
      )}
      {...props}
    />
  );
}

/** Buttons at the end of the header. */
function CodeBlockActions({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block-actions"
      className={cn("ms-auto flex shrink-0 items-center gap-1", className)}
      {...props}
    />
  );
}

/**
 * Copy `value`, reporting success as a boolean.
 *
 * Split out from the button because the interesting cases have no DOM:
 * a runtime with no clipboard at all (an insecure context leaves
 * `navigator.clipboard` undefined), a `writeText` that throws
 * synchronously, and one that rejects. `try`/`await` covers all three,
 * which a bare `.catch` on the call did not.
 */
export async function writeClipboard(
  clipboard: Pick<Clipboard, "writeText"> | undefined,
  value: string,
): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Tracks which of several overlapping async calls is the newest.
 *
 * Rapid clicks leave several clipboard writes pending, and they can
 * settle out of order: an older write that finishes last would otherwise
 * overwrite the newest result, announcing "Copied" for a copy the reader
 * had already replaced. Callers take an id before awaiting and check it
 * before publishing a result.
 */
export function createLatestOnly() {
  let latest = 0;
  return {
    next: () => ++latest,
    isLatest: (id: number) => id === latest,
  };
}

/**
 * A ghost icon button that copies `value`. The label flips to "Copied"
 * for two seconds, or to "Copy failed" when the write does not land, and
 * a polite live region announces either result so a screen reader hears
 * what the icon colour would otherwise carry alone.
 */
function CodeBlockCopyButton({
  value,
  variant = "ghost",
  size = "icon-xs",
  className,
  onClick,
  ...props
}: React.ComponentProps<typeof Button> & { value: string }) {
  const [copyState, setCopyState] = React.useState<"idle" | "copied" | "failed">("idle");
  // One gate per button, created once. A lazy initialiser beats a ref
  // here because the array destructure gives a non-null value.
  const [gate] = React.useState(createLatestOnly);

  React.useEffect(() => {
    if (copyState === "idle") return;
    const timeout = setTimeout(() => setCopyState("idle"), 2000);
    return () => clearTimeout(timeout);
  }, [copyState]);

  // A rejected write is not a copy, and neither is a runtime with no
  // clipboard at all: in an insecure context `navigator.clipboard` is
  // undefined, so the property access throws before a promise exists and
  // no `.catch` could run. `writeClipboard` covers that, and the gate
  // keeps a slower earlier click from publishing over a newer one.
  async function copyValue() {
    const id = gate.next();
    const ok = await writeClipboard(navigator.clipboard, value);
    if (!gate.isLatest(id)) return;
    setCopyState(ok ? "copied" : "failed");
  }

  return (
    <>
      <Button
        data-slot="code-block-copy-button"
        data-copy-state={copyState === "idle" ? undefined : copyState}
        variant={variant}
        size={size}
        aria-label={
          copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy"
        }
        className={cn(copyState === "failed" && "text-destructive", className)}
        onClick={(event) => {
          onClick?.(event);
          void copyValue();
        }}
        {...props}
      >
        {copyState === "copied" ? <CheckIcon /> : <CopyIcon />}
      </Button>
      <span aria-live="polite" className="sr-only">
        {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : ""}
      </span>
    </>
  );
}

/**
 * Whether the surrounding content numbers its lines. `CodeBlockLine`
 * reads it to render its counter gutter; a line rendered on its own
 * stays unnumbered.
 */
const CodeBlockNumberedContext = React.createContext(false);

/**
 * The `pre` that scrolls or wraps.
 *
 * A string child is split into lines when `lineNumbers` is set. A child
 * list of `CodeBlockLine` is numbered too: the counter advances once per
 * line, so a wrapped line keeps a single number.
 *
 * The `pre` is a scrollable region, so it keeps a tab stop and carries
 * the `region` role for keyboard users (WCAG 2.1.1). Callers name it
 * with `aria-label` or `aria-labelledby`: an unnamed region is not a
 * landmark, and a fixed name on every block would be indistinguishable.
 */
function CodeBlockContent({
  className,
  children,
  style,
  wrap = false,
  lineNumbers = false,
  startLine = 1,
  ...props
}: React.ComponentProps<"pre"> & {
  wrap?: boolean;
  lineNumbers?: boolean;
  startLine?: number;
}) {
  return (
    <pre
      data-slot="code-block-content"
      data-wrap={wrap || undefined}
      data-numbered={lineNumbers || undefined}
      dir="ltr"
      role="region"
      tabIndex={0}
      style={{ counterReset: `line ${startLine - 1}`, ...style }}
      className={cn(
        "m-0 min-h-0 min-w-0 overflow-auto p-3 text-start font-mono leading-relaxed outline-none",
        "data-[wrap]:whitespace-pre-wrap data-[wrap]:break-words",
        className,
      )}
      {...props}
    >
      <code data-slot="code-block-code" className={cn("block", wrap ? "min-w-0" : "min-w-max")}>
        <CodeBlockNumberedContext.Provider value={lineNumbers}>
          {lineNumbers && typeof children === "string"
            ? children
                .replace(/\n$/, "")
                .split("\n")
                .map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)
            : children}
        </CodeBlockNumberedContext.Provider>
      </code>
    </pre>
  );
}

const codeBlockLineVariants = cva("flex min-h-[1lh] min-w-0 items-start", {
  variants: {
    variant: {
      default: "",
      added: "bg-foreground/5",
      removed: "bg-destructive/10",
      highlighted: "bg-foreground/5",
    },
  },
  defaultVariants: { variant: "default" },
});

/**
 * One line of code. `added` and `removed` carry a `+` or `−` marker
 * beside the tint, so a diff never reads by colour alone.
 */
function CodeBlockLine({
  className,
  variant = "default",
  children,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof codeBlockLineVariants>) {
  const numbered = React.useContext(CodeBlockNumberedContext);
  const marker = variant === "added" ? "+" : variant === "removed" ? "−" : null;
  // An empty line holds a newline so copying a selection keeps blank lines.
  const empty =
    children === undefined ||
    children === null ||
    children === "" ||
    (Array.isArray(children) && children.length === 0);

  return (
    <span
      data-slot="code-block-line"
      data-variant={variant}
      className={cn(codeBlockLineVariants({ variant }), className)}
      {...props}
    >
      {numbered ? (
        <span
          aria-hidden="true"
          className={cn(
            "me-3 min-w-[3ch] shrink-0 select-none text-end tabular-nums text-muted-foreground",
            "[counter-increment:line] before:content-[counter(line)]",
          )}
        />
      ) : null}
      <span className={cn("min-w-0", numbered && "flex-1")}>
        {marker ? (
          <span
            aria-hidden="true"
            className={cn(
              "me-1.5 select-none",
              variant === "removed" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {marker}
          </span>
        ) : null}
        {empty ? "\n" : children}
      </span>
    </span>
  );
}

/** A row below the content, such as a Show More button. */
function CodeBlockFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block-footer"
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-2 border-t border-border/60 px-3 py-2 text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export {
  CodeBlock,
  CodeBlockHeader,
  CodeBlockTitle,
  CodeBlockActions,
  CodeBlockCopyButton,
  CodeBlockContent,
  CodeBlockLine,
  CodeBlockFooter,
};
