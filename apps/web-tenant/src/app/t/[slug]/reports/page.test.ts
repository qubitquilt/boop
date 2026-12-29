// The report CSV header is built per dimension; a header whose column
// count or quoting diverges from the body rows silently corrupts exports.

import { describe, expect, test } from "bun:test";
import { DIMENSIONS, csvFor, type Dimension, type ReportBucket } from "./page";

/** Split one RFC-4180 CSV line, honouring quoted commas and doubled quotes. */
function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  return cells;
}

const HEADER_KEY: Record<Dimension, string> = {
  "by-model": "model",
  "by-skill": "skill",
  "by-user": "user_id,login",
  "by-repo": "owner,repo",
};

const KEY_FIELDS: Record<Dimension, Record<string, unknown>> = {
  "by-model": { model: "gpt-5" },
  "by-skill": { skill: "review-core" },
  "by-user": { user_id: 42, login: "alice" },
  "by-repo": { owner: "acme", repo: "boop" },
};

function bucket(dim: Dimension): ReportBucket {
  return {
    bucket_start: "2026-12-01T00:00:00Z",
    runs: 3,
    cost_usd: 1.25,
    ...KEY_FIELDS[dim],
  } as ReportBucket;
}

describe("reports CSV export", () => {
  for (const [dim] of DIMENSIONS) {
    test(`${dim} has four header columns matching its body row`, () => {
      const [header, body] = csvFor(dim, [bucket(dim)]).split("\n");
      expect(header).toBeDefined();
      expect(body).toBeDefined();
      const columns = splitCsvLine(header!);
      const cells = splitCsvLine(body!);

      expect(columns).toEqual([
        "bucket_start",
        HEADER_KEY[dim],
        "runs",
        "cost_usd",
      ]);
      expect(cells).toHaveLength(columns.length);
      expect(cells[0]).toBe("2026-12-01T00:00:00Z");
      expect(cells[2]).toBe("3");
      expect(cells[3]).toBe("1.25");

      // Comma-bearing dimension names get quoted in the header and the
      // body so the four-column shape survives.
      if (HEADER_KEY[dim].includes(",")) {
        expect(header).toContain(`"${HEADER_KEY[dim]}"`);
        expect(body).toContain(`"${String(cells[1])}"`);
      }
    });
  }
});
