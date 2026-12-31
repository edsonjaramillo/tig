import { expect, it } from "@effect/vitest";

import { shellPath } from "./path";

it.each([
  ["/home/me/proj.x", "~/proj.x"],
  ["/home/me/my work/x", "~/'my work/x'"],
  ["/tmp/it's", String.raw`'/tmp/it'\''s'`],
])("quotes %s for a shell only if needed", (path, expected) => {
  expect(shellPath({ path, home: "/home/me" })).toBe(expected);
});
