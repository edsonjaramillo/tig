import { expect, it } from "@effect/vitest";

import { insertEntry } from "./insert";
import { removeEntries } from "./remove";

const LIST = `# mine
keep:
  protocol: ssh # why
  repos:
    - repo: a/a # x
      destination: /a
    - repo: b/b
      # y
      destination: /b # z
      # branch: main
    - repo: c/c
      destination: /c

# end
`;

const A = "    - repo: a/a # x\n      destination: /a\n";
const B = "    - repo: b/b\n      # y\n      destination: /b # z\n      # branch: main\n";
const C = "    - repo: c/c\n      destination: /c\n";

it.each([
  ["the first entry", [0], LIST.replace(A, "")],
  ["the middle entry, with comments on its own lines", [1], LIST.replace(B, "")],
  ["the last entry", [2], LIST.replace(C, "")],
  ["several entries", [0, 2], LIST.replace(A, "").replace(C, "")],
  ["every entry", [2, 0, 1], LIST.replace(A + B + C, "")],
])("removes %s", (_name, indexes, expected) => {
  expect(removeEntries({ text: LIST, indexes })).toBe(expected);
  const windows = removeEntries({ text: LIST.replaceAll("\n", "\r\n"), indexes });
  expect(windows).toBe(expected.replaceAll("\n", "\r\n"));
});

const entry = (name: string): string =>
  `    - repo: ${name}/${name}\n      destination: /${name}\n`;
const HEAD = "keep:\n  repos:\n";

it.each([
  [
    "a comment above, after another entry",
    `${HEAD}${entry("a")}    # b\n    # more\n${entry("b")}${entry("c")}`,
    1,
    `${HEAD}${entry("a")}${entry("c")}`,
  ],
  [
    "a comment above, after a blank line",
    `${HEAD}${entry("a")}\n    # b\n${entry("b")}\n    # c\n${entry("c")}`,
    1,
    `${HEAD}${entry("a")}\n    # c\n${entry("c")}`,
  ],
])("removes %s", (_name, text, index, expected) => {
  expect(removeEntries({ text, indexes: [index] })).toBe(expected);
});

it.each([
  [
    "a comment that may be about the whole list",
    `${HEAD}    # all\n${entry("a")}${entry("b")}`,
    0,
    `${HEAD}    # all\n${entry("b")}`,
  ],
  [
    "that comment apart from the next entry",
    `${HEAD}    # all\n${entry("a")}\n${entry("b")}`,
    0,
    `${HEAD}    # all\n\n${entry("b")}`,
  ],
  [
    "a comment followed by a blank line",
    `${HEAD}${entry("a")}\n    # section\n\n${entry("b")}`,
    1,
    `${HEAD}${entry("a")}\n    # section\n`,
  ],
  [
    "a comment at another indentation",
    `${HEAD}${entry("a")}\n  # odd\n${entry("b")}`,
    1,
    `${HEAD}${entry("a")}\n  # odd\n`,
  ],
  [
    "an entry that is commented out",
    `${HEAD}${entry("a")}    # - repo: x/x\n    #   destination: /x\n${entry("b")}`,
    1,
    `${HEAD}${entry("a")}    # - repo: x/x\n    #   destination: /x\n`,
  ],
  [
    "the comment of the next entry",
    `${HEAD}${entry("a")}    # b\n${entry("b")}`,
    0,
    `${HEAD}    # b\n${entry("b")}`,
  ],
])("keeps %s", (_name, text, index, expected) => {
  expect(removeEntries({ text, indexes: [index] })).toBe(expected);
});

const SPACED = `${HEAD}${entry("a")}\n${entry("b")}\n${entry("c")}`;

it.each([
  [[0], `${HEAD}${entry("b")}\n${entry("c")}`],
  [[1], `${HEAD}${entry("a")}\n${entry("c")}`],
  [[2], `${HEAD}${entry("a")}\n${entry("b")}`],
  [[0, 1], `${HEAD}${entry("c")}`],
  [[1, 2], `${HEAD}${entry("a")}`],
  [[0, 1, 2], HEAD],
])("leaves no extra blank lines after removing %j", (indexes, expected) => {
  expect(removeEntries({ text: SPACED, indexes })).toBe(expected);
});

it("removes entries in other styles", () => {
  const text = `keep:
  repos:
  - &x
    repo: a/a
    destination: /a
  - {repo: b/b, destination: /b}
  - # c
    repo: c/c
    destination: /c
    post_pull:
      - |
        x

        y

  - repo: d/d
    destination: /d`;
  expect(removeEntries({ text, indexes: [0, 1, 2] })).toBe(
    "keep:\n  repos:\n  - repo: d/d\n    destination: /d",
  );
  expect(removeEntries({ text, indexes: [0, 2, 3] })).toBe(
    "keep:\n  repos:\n  - {repo: b/b, destination: /b}\n",
  );
});

it.each([
  ["a flow list", "keep:\n  repos: [{repo: a/b, destination: /b}]\n"],
  ["an alias", "x: &x []\nkeep:\n  repos: *x\n"],
  ["a flow section", "keep: {repos: []}\n"],
])("gives up on %s", (_name, text) => {
  expect(removeEntries({ text, indexes: [0] })).toBeUndefined();
});

it.each([
  ["a plain list", LIST, 3],
  ["a list with blank lines", SPACED, 3],
  ["a spaced list before other keys", `${SPACED}  protocol: ssh\n`, 3],
  ["a spaced list before a comment", `${SPACED}\n    # end\n  protocol: ssh\n`, 3],
  ["a list with Windows line endings", SPACED.replaceAll("\n", "\r\n"), 3],
  ["one entry", `${HEAD}${entry("a")}`, 1],
  ["a starter section", `${HEAD}    # - repo: a/b\n    #   destination: /b\n\n# end\n`, 0],
])("undoes adding to %s", (_name, text, index) => {
  const added = insertEntry({ text, entry: { repo: "me/new", destination: "~/new" } }) ?? "";
  expect(added).toContain("me/new");
  expect(removeEntries({ text: added, indexes: [index] })).toBe(text);
});
