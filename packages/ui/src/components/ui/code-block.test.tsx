import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
  createLatestOnly,
  writeClipboard,
} from "./code-block";

// The registry ships Code Block for Base UI. This is the Radix
// composition, so the guards below cover the parts a Base UI example
// would otherwise prove: the header survives, a string child is split
// into numbered lines, and a diff line says what changed in text.

describe("code block", () => {
  test("renders a header with a title and actions", () => {
    const html = renderToStaticMarkup(
      <CodeBlock>
        <CodeBlockHeader>
          <CodeBlockTitle>src/db/pool.go</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value="SELECT 1" />
          </CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent>SELECT 1</CodeBlockContent>
        <CodeBlockFooter>3 lines</CodeBlockFooter>
      </CodeBlock>,
    );

    expect(html).toContain('data-slot="code-block-header"');
    expect(html).toContain('data-slot="code-block-title"');
    expect(html).toContain("src/db/pool.go");
    expect(html).toContain('aria-label="Copy"');
    expect(html).toContain('data-slot="code-block-footer"');
  });

  test("splits a string child into numbered lines from startLine", () => {
    const html = renderToStaticMarkup(
      <CodeBlockContent lineNumbers startLine={142}>
        {"first\nsecond\n"}
      </CodeBlockContent>,
    );

    expect(html.match(/data-slot="code-block-line"/g)).toHaveLength(2);
    // A trailing newline is not a line.
    expect(html).not.toContain("third");
    expect(html).toContain("counter-reset:line 141");
    expect(html).toContain("[counter-increment:line]");
    // The counter advances, but nothing displays it without this
    // utility. The reset and increment checks above stay green if this
    // class is deleted, so assert it explicitly.
    expect(html).toContain("before:content-[counter(line)]");
    expect(html).toContain("first");
    expect(html).toContain("second");
  });

  test("keeps the line as one element when it wraps", () => {
    const html = renderToStaticMarkup(
      <CodeBlockContent lineNumbers wrap>
        {"a very long line\nshort"}
      </CodeBlockContent>,
    );

    // One counter per line, not one per visual row.
    expect(html.match(/counter-increment:line/g)).toHaveLength(2);
    expect(html).toContain("whitespace-pre-wrap");
  });

  test("marks an added and a removed line in text, not only in colour", () => {
    const added = renderToStaticMarkup(
      <CodeBlockContent>
        <CodeBlockLine variant="added">return null</CodeBlockLine>
      </CodeBlockContent>,
    );
    const removed = renderToStaticMarkup(
      <CodeBlockContent>
        <CodeBlockLine variant="removed">return 0</CodeBlockLine>
      </CodeBlockContent>,
    );

    expect(added).toContain(">+<");
    expect(removed).toContain(">−<");
  });

  test("does not number a line rendered on its own", () => {
    const html = renderToStaticMarkup(<CodeBlockLine>standalone</CodeBlockLine>);

    expect(html).not.toContain("counter-increment");
    expect(html).not.toContain('aria-hidden="true"');
  });

  test("names the scrollable region from the caller", () => {
    const html = renderToStaticMarkup(
      <CodeBlockContent aria-label="Run log">line</CodeBlockContent>,
    );

    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="Run log"');
  });

  test("does not attach a shared default region name", () => {
    // The trailing props spread would mask a restored default when a
    // caller supplies its own label, so this case omits the label.
    const html = renderToStaticMarkup(<CodeBlockContent>line</CodeBlockContent>);

    expect(html).toContain('role="region"');
    expect(html).not.toContain("aria-label=");
  });
});

// The copy control has three ways to fail, and only one of them arrives
// as a rejected promise. A runtime with no clipboard at all (an insecure
// context) leaves navigator.clipboard undefined, so the call throws before
// any promise exists. These cases are why writeClipboard exists as a
// function rather than a chain on the click handler.
describe("code block clipboard", () => {
  test("reports success when the write resolves", async () => {
    let written: string | undefined;
    const ok = await writeClipboard(
      {
        writeText: async (text: string) => {
          written = text;
        },
      },
      "SELECT 1",
    );
    expect(ok).toBe(true);
    // The helper must forward the caller's value unchanged; a stub that
    // ignores its argument would let a wrong value through.
    expect(written).toBe("SELECT 1");
  });

  test("reports failure when no clipboard exists", async () => {
    expect(await writeClipboard(undefined, "SELECT 1")).toBe(false);
  });

  test("reports failure when the write rejects", async () => {
    const clipboard = {
      writeText: () => Promise.reject(new Error("denied")),
    };
    expect(await writeClipboard(clipboard, "SELECT 1")).toBe(false);
  });

  test("reports failure when the write throws synchronously", async () => {
    const clipboard = {
      writeText: () => {
        throw new TypeError("clipboard is not available");
      },
    };
    expect(await writeClipboard(clipboard, "SELECT 1")).toBe(false);
  });
});

describe("code block copy ordering", () => {
  test("treats only the newest request as current", () => {
    const gate = createLatestOnly();
    const first = gate.next();
    const second = gate.next();
    expect(gate.isLatest(first)).toBe(false);
    expect(gate.isLatest(second)).toBe(true);
  });

  test("keeps the newest request current after it settles", () => {
    const gate = createLatestOnly();
    const only = gate.next();
    expect(gate.isLatest(only)).toBe(true);
    // A later click still supersedes it, which is the case that matters:
    // two writes in flight, the earlier one landing last.
    const later = gate.next();
    expect(gate.isLatest(only)).toBe(false);
    expect(gate.isLatest(later)).toBe(true);
  });
});
