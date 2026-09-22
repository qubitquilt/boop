import Link from "next/link";

export default function SettingsIndexPage() {
  return (
    <div style={{ padding: "1rem" }}>
      <p>
        Pick a section from the nav — persona, models, skills, budget, runner, setup, secrets, repos, or members.
      </p>
      <p style={{ fontSize: "0.85rem", color: "var(--boop-color-fg-muted, #666)" }}>
        <Link href="../home">← Back to home</Link>
      </p>
    </div>
  );
}
