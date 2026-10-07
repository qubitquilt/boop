import type { ReactNode } from "react";

/**
 * 6px language-color dot. The same palette as GitHub Linguist's
 * most common colors — close enough to be recognizable.
 */
export type LangDotProps = {
  language: string;
  size?: 6 | 8;
};

const colors: Record<string, string> = {
  typescript: "#6f84d8",
  javascript: "#d8c46f",
  tsx: "#6f84d8",
  jsx: "#d8c46f",
  go: "#5aa6b3",
  python: "#6f9bd8",
  rust: "#cf7a5b",
  mdx: "#dcaf62",
  markdown: "#a8a29e",
  hcl: "#8f79d1",
  yaml: "#c98a5b",
  json: "#a8a29e",
  shell: "#7fb069",
  bash: "#7fb069",
  ruby: "#c25b6b",
  java: "#d88a5b",
  kotlin: "#a884d8",
  swift: "#d8956b",
  css: "#6f9bd8",
  html: "#d88a5b",
};

export function LangDot({ language, size = 6 }: LangDotProps): ReactNode {
  const c = colors[language.toLowerCase()] ?? "var(--boop-fg-faint)";
  return (
    <span
      aria-hidden
      style={{
        display: "inline-block",
        width: size,
        height: size,
        borderRadius: "50%",
        background: c,
      }}
    />
  );
}
