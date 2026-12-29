import { describe, expect, test } from "bun:test";

import { toCsvMatrix } from "./csv";

describe("toCsvMatrix", () => {
  test("joins plain rows with commas and newlines", () => {
    expect(
      toCsvMatrix([
        ["id", "action"],
        [1, "repo.add"],
      ]),
    ).toBe("id,action\n1,repo.add");
  });

  test("quotes cells containing commas", () => {
    expect(toCsvMatrix([["a,b", "plain"]])).toBe('"a,b",plain');
  });

  test("doubles quotes inside quoted cells", () => {
    expect(toCsvMatrix([['he said "hi"', '{"note":"a,b"}']])).toBe(
      '"he said ""hi""","{""note"":""a,b""}"',
    );
  });

  test("quotes cells containing line breaks", () => {
    expect(toCsvMatrix([["line one\nline two", "x"]])).toBe(
      '"line one\nline two",x',
    );
    expect(toCsvMatrix([["line one\r\nline two"]])).toBe(
      '"line one\r\nline two"',
    );
    expect(toCsvMatrix([["line one\rline two", "x"]])).toBe(
      '"line one\rline two",x',
    );
  });

  test("renders null and undefined as empty cells", () => {
    expect(toCsvMatrix([[null, undefined, ""]])).toBe(",,");
  });

  test("returns an empty string for an empty matrix", () => {
    expect(toCsvMatrix([])).toBe("");
  });
});
