// Prompt part helpers.
//
// Shared prompt-assembly utilities. The boop prompt builder
// (openrouter/prompt.ts) and the experts' lens loader
// (experts.ts readSkillBody) both strip YAML frontmatter from
// the ConfigMap-mounted Markdown files; a future PR can extend
// the package with `pr_metadata_block`, `what_you_are_receiving`,
// and `diff_range` when a third call site needs them.
//
// RF-003 lifted the frontmatter strip out of two near-duplicate
// sites; the other "duplications" named in the audit are
// actually internal to the prompt builder (the no-tools vs
// tools-enabled block is the same template twice in one
// function), so the lift is a one-helper, two-call-site change.

/** A parsed frontmatter block: the key/value pairs and the body. */
export type Frontmatter = {
  /** The frontmatter keys, with surrounding quotes removed. An empty
   *  object when the body has no frontmatter. */
  data: Record<string, string>;
  /** The body with the frontmatter block removed. */
  body: string;
};

/**
 * The frontmatter block, as one regex.
 *
 * `---` then the shortest run that reaches the next `---`, then the
 * trailing newlines. The same shape the strip has always used, so
 * the parser and the strip cannot disagree about where a block
 * starts and ends. A body with no frontmatter matches nothing and
 * comes back unchanged.
 */
const FRONTMATTER = /^---([\s\S]*?)---\n*/;

/**
 * parseFrontmatter reads the leading `---` frontmatter block and
 * returns both the key/value pairs and the body.
 *
 * The parser is deliberately small: flat `key: value` lines, one
 * value per key, surrounding quotes removed. It is not a YAML
 * parser — a lens file or a rule file that needs a list or a
 * nested map is a file this parser cannot read, and the rule is
 * that the mounted Markdown files stay flat on purpose.
 */
export function parseFrontmatter(text: string | null | undefined): Frontmatter {
  const raw = text ? String(text) : "";
  const match = FRONTMATTER.exec(raw);
  if (!match) return { data: {}, body: raw };
  const data: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!;
    data[key] = kv[2]!.trim().replace(/^["']|["']$/g, "").trim();
  }
  return { data, body: raw.slice(match[0].length) };
}

/**
 * Strip a leading `---` YAML frontmatter block from a
 * Markdown body. The lens files and SKILL.md use a
 * `---` block for Hugo-style metadata; the model sees a
 * clean system-prompt-ish body when the block is removed.
 *
 * The body-only view of `parseFrontmatter`: the two share one
 * regex, so a caller that reads the metadata and a caller that
 * only wants the body can never disagree about where the block
 * ended.
 */
export function stripFrontmatter(text: string | null | undefined): string {
  return parseFrontmatter(text).body;
}
