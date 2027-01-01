import { expect, it } from "@effect/vitest";

import { makeColors, styleTable } from "./color";
import { formatSummary } from "./summary";
import { formatTable } from "./table";

const terminal = makeColors({ stream: { isTTY: true }, env: {} });
const ROWS = [
  ["REPO", "STATE", "NOTE"],
  ["me/alpha", "main, dirty", ""],
  ["me/b", "behind 12", "failed"],
];

// oxlint-disable-next-line no-control-regex
const strip = (text: string): string => text.replaceAll(/\u001B\[\d+m/g, "");

it("aligns the same with and without color", () => {
  const plain = formatTable({ rows: ROWS });
  const colored = formatTable({
    rows: ROWS,
    style: styleTable({ colors: terminal, stateColumns: [1] }),
  });
  expect(colored).not.toBe(plain);
  expect(strip(colored)).toBe(plain);
});

it("colors headers and state columns, word by word", () => {
  const lines = formatTable({
    rows: ROWS,
    style: styleTable({ colors: terminal, stateColumns: [1] }),
  }).split("\n");
  expect(lines[0]).toContain("\u001B[2mREPO\u001B[0m");
  expect(lines[1]).toBe("me/alpha  main, \u001B[33mdirty\u001B[0m");
  expect(lines[2]).toBe("me/b      \u001B[33mbehind 12\u001B[0m    failed");
});

it("colors the labels of a summary", () => {
  expect(formatSummary({ counts: { clean: 3, failed: 1 }, colors: terminal })).toBe(
    "\u001B[32mclean\u001B[0m 3 · \u001B[31mfailed\u001B[0m 1",
  );
});

it.each([
  ["when piped", false, {}],
  ["with NO_COLOR", true, { NO_COLOR: "1" }],
  ["in a dumb terminal", true, { TERM: "dumb" }],
])("colors nothing %s", (_, isTTY, env) => {
  const colors = makeColors({ stream: { isTTY }, env });
  expect(formatTable({ rows: ROWS, style: styleTable({ colors, stateColumns: [1] }) })).toBe(
    formatTable({ rows: ROWS }),
  );
  expect(formatSummary({ counts: { clean: 1 }, colors })).toBe("clean 1");
});

it("ignores an empty NO_COLOR", () => {
  const colors = makeColors({ stream: { isTTY: true }, env: { NO_COLOR: "" } });
  expect(colors.state("clean")).toBe("\u001B[32mclean\u001B[0m");
});
