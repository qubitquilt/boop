import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";
import { DataTable } from "./index";

const columns = [
  { key: "name", header: "Name" },
  { key: "count", header: "Count", align: "right" as const },
];

describe("DataTable loading state", () => {
  test("renders skeleton rows inside the table frame instead of the empty label", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={columns}
        rows={[]}
        rowKey={(r: { name: string }) => r.name}
        emptyLabel="Nothing here"
        loading
      />,
    );

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-testid="data-table-loading"');
    expect(html.match(/data-slot="skeleton"/g)?.length).toBe(10);
    expect(html).toContain("Name");
    expect(html).toContain("Count");
    expect(html).not.toContain("Nothing here");
  });

  test("keeps populated rows visible while loading instead of blanking them to skeletons", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={columns}
        rows={[{ name: "alice", count: 3 }]}
        rowKey={(r: { name: string }) => r.name}
        emptyLabel="Nothing here"
        loading
      />,
    );

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("alice");
    expect(html).toContain(">3<");
    expect(html).not.toContain("data-table-loading");
    expect(html).not.toContain('data-slot="skeleton"');
    expect(html).not.toContain("Nothing here");
  });

  test("keeps the empty label when not loading", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={columns}
        rows={[]}
        rowKey={(r: { name: string }) => r.name}
        emptyLabel="Nothing here"
      />,
    );

    expect(html).toContain("Nothing here");
    expect(html).not.toContain("data-table-loading");
    expect(html).not.toContain('aria-busy="true"');
  });
});
