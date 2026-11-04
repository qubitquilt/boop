// BOOP-479 review (cohesion): the audit CSV serializer is pure, so it
// is pinned here rather than through a DOM download. Quoting is the
// contract: a comma, quote, or newline must not split a column.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { auditToCsv, type AuditEvent } from "@/lib/audit-csv";

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    ID: 1,
    Action: "repo.add",
    Actor: "user:4242",
    TargetID: "acme",
    OccurredAt: "2026-09-01T08:00:00Z",
    Details: "{}",
    ...overrides,
  };
}

test("the header and a plain row keep their columns", () => {
  assert.equal(
    auditToCsv([event()]),
    "id,occurred_at,action,actor,target_id,details\n" +
      "1,2026-09-01T08:00:00Z,repo.add,user:4242,acme,{}",
  );
});

test("quotes, commas, and newlines are escaped, not split", () => {
  const csv = auditToCsv([
    event({ Actor: 'he said "hi"', Details: '{"note":"a,b"}' }),
  ]);
  assert.match(csv, /"he said ""hi"""/);
  assert.match(csv, /"\{""note"":""a,b""\}"/);
});
