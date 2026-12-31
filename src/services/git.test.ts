import { expect, it } from "@effect/vitest";

import { canFollowRemoteHead } from "./git";

it.each([
  ["git version 2.48.0", true],
  ["git version 2.50.1 (Apple Git-155)", true],
  ["git version 2.48.1.windows.1", true],
  ["git version 3.0.0", true],
  ["git version 2.47.3", false],
  ["git version 2.9.5", false],
  ["git version 1.99.0", false],
  ["git version unknown", false],
  ["", false],
])("knows whether %j can follow the remote HEAD", (version, expected) => {
  expect(canFollowRemoteHead(version)).toBe(expected);
});
