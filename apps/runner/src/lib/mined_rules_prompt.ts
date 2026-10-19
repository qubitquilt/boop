// Mined rules prompt (BOOP-324).

import type { Finding } from "../types.ts";

/**
 * buildMinedRulesPrompt builds the prompt for the rule miner.
 * The model should emit candidate rules in the specified format.
 */
export function buildMinedRulesPrompt(addressed: Finding[]): string {
	const findingsText = addressed
		.map((f, i) => {
			// Runner Finding uses `title` for headline, `expert` for lens,
			// `body` for rationale. The fix is in the body text.
			const fix = f.body || "no fix summary";
			return `${i + 1}. [${f.expert}] ${f.title}\n   Path: ${f.path ?? "unknown"}:${f.line ?? 0}\n   Fix: ${fix}`;
		})
		.join("\n\n");

	return [
		"# Rule Miner",
		"",
		"You are analyzing a set of findings that the team ACCEPTED and FIXED.",
		"Your task is to extract generalizable rules from these fixes.",
		"",
		"## Addressed Findings",
		"",
		findingsText,
		"",
		"## Instructions",
		"",
		"1. Identify patterns across the fixes. What general rule would have",
		"   caught these issues before they were merged?",
		"2. Write each rule as a standalone markdown block suitable for",
		"   injection as a review lens. Each rule should be under 300 lines.",
		"3. Assign a confidence score (0.0-1.0) based on how consistently",
		"   the pattern appears across the addressed findings.",
		"4. List the PR numbers (from the finding metadata) that each",
		"   rule was derived from.",
		"",
		"## Output Format",
		"",
		"Emit a JSON object with a single key `candidates` containing an",
		"array of rule candidates. Each candidate has:",
		"",
		"- `rule_body`: the markdown rule text",
		"- `source_prs`: array of PR numbers",
		"- `confidence`: number between 0.0 and 1.0",
		"",
		"Example:",
		"```json",
		"{",
		'  "candidates": [',
		"    {",
		'      "rule_body": "## Rule: Always validate input lengths\\n\\nWhen reading user-controlled data into a fixed-size buffer, validate the length before copying. Use `bounds_check` or explicit length validation.",',
		'      "source_prs": [42, 57],',
		'      "confidence": 0.85',
		"    }",
		"  ]",
		"}",
		"```",
		"",
		"## Constraints",
		"",
		"- Maximum 5 candidates per run",
		"- Each rule_body must be valid markdown with ATX headings",
		"- Rules must be actionable (not just descriptive)",
		"- Prefer rules that can be mechanically checked",
		"- Confidence must reflect pattern consistency, not wishful thinking",
		"",
		"## Output",
		"",
		"Return ONLY the JSON object. No extra text.",
	].join("\n");
}