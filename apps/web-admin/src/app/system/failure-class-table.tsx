import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@boop/ui";
import type { components } from "@boop/api-client/admin";

// BOOP-141: the failure-class breakdown table, shared by the
// /system page and the /metrics/errors deep dive.

type FailureClass = components["schemas"]["SystemHealthFailureClass"];

export function FailureClassTable({ rows }: { rows: FailureClass[] }) {
  const total = rows.reduce((sum, r) => sum + r.count, 0);
  if (total === 0) {
    return <p className="m-0 text-sm text-muted-foreground">No failed runs in the last 30 days.</p>;
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Failure class</TableHead>
          <TableHead className="text-right">Count</TableHead>
          <TableHead className="text-right">Share</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.failure_class || "(unclassified)"}>
            <TableCell className="font-medium">{r.failure_class || "(unclassified)"}</TableCell>
            <TableCell className="text-right tabular-nums">{r.count}</TableCell>
            <TableCell className="text-right tabular-nums">{Math.round((r.count / total) * 100)}%</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
