import { expect, it } from "@effect/vitest";

import { insertEntry } from "./insert";

const entry = { repo: "me/new", destination: "~/new" };

it.each([
  ["an empty file", "", "keep:\n  repos:\n    - repo: me/new\n      destination: ~/new\n"],
  [
    "a file with only a comment",
    "# mine",
    "# mine\n\nkeep:\n  repos:\n    - repo: me/new\n      destination: ~/new\n",
  ],
  [
    "an empty section",
    "keep:\n",
    "keep:\n  repos:\n    - repo: me/new\n      destination: ~/new\n",
  ],
  [
    "a section without repos",
    "keep:\n    protocol: ssh # why\n",
    "keep:\n    protocol: ssh # why\n    repos:\n      - repo: me/new\n        destination: ~/new\n",
  ],
  [
    "a starter section, below its example",
    "keep:\n  repos:\n    # - repo: a/b\n    #   destination: /b\n\n# end\n",
    "keep:\n  repos:\n    # - repo: a/b\n    #   destination: /b\n    - repo: me/new\n      destination: ~/new\n\n# end\n",
  ],
  [
    "an empty flow list",
    "keep:\n  repos: [] # none\n  protocol: ssh\n",
    "keep:\n  repos: # none\n    - repo: me/new\n      destination: ~/new\n  protocol: ssh\n",
  ],
  [
    "a list, keeping comments with their entries",
    "keep:\n  repos:\n    - repo: a/b # x\n      destination: /b # y\n      # branch: z\n\n    # end\n  protocol: ssh\n",
    "keep:\n  repos:\n    - repo: a/b # x\n      destination: /b # y\n      # branch: z\n    - repo: me/new\n      destination: ~/new\n\n    # end\n  protocol: ssh\n",
  ],
  [
    "an unindented list ending in a block scalar",
    "keep:\n  repos:\n  - repo: a/b\n    destination: /b\n    post_pull:\n      - |\n        x\n        y\n",
    "keep:\n  repos:\n  - repo: a/b\n    destination: /b\n    post_pull:\n      - |\n        x\n        y\n  - repo: me/new\n    destination: ~/new\n",
  ],
  [
    "a list with blank lines between entries",
    "keep:\n  repos:\n    - repo: a/b\n      destination: /b\n\n    # c\n    - repo: c/d\n      destination: /d\n",
    "keep:\n  repos:\n    - repo: a/b\n      destination: /b\n\n    # c\n    - repo: c/d\n      destination: /d\n\n    - repo: me/new\n      destination: ~/new\n",
  ],
  [
    "a file without a final newline",
    "keep:\n  repos:\n    - {repo: a/b, destination: /b}",
    "keep:\n  repos:\n    - {repo: a/b, destination: /b}\n    - repo: me/new\n      destination: ~/new\n",
  ],
  [
    "a file with Windows line endings",
    "keep:\r\n  repos:\r\n    - repo: a/b\r\n      destination: /b\r\n",
    "keep:\r\n  repos:\r\n    - repo: a/b\r\n      destination: /b\r\n    - repo: me/new\r\n      destination: ~/new\r\n",
  ],
])("adds to %s", (_name, text, expected) => {
  expect(insertEntry({ text, entry })).toBe(expected);
});

it.each([
  ["a flow list", "keep:\n  repos: [{repo: a/b, destination: /b}]\n"],
  ["comments in an empty flow list", "keep:\n  repos: [\n    # a/b\n  ]\n"],
  ["a flow section", "keep: {}\n"],
  ["an alias", "keep:\n  repos: *x\n"],
])("gives up on %s", (_name, text) => {
  expect(insertEntry({ text, entry })).toBeUndefined();
});

it("quotes values that need it", () => {
  const text = insertEntry({ text: "", entry: { repo: "a/b", destination: "/a: b #c" } });
  expect(text).toContain('destination: "/a: b #c"\n');
});
