import { expect, it } from "@effect/vitest";

import { keptRepo } from "../testing/kept";
import { planRepo } from "./plan";
import type { CheckoutState, Operation } from "./plan";

const repo = keptRepo({
  root: "/code",
  url: "https://github.com/me/proj",
  postClone: ["build"],
  postPull: ["deps"],
});
const current: CheckoutState = {
  branch: "main",
  defaultBranch: "main",
  divergence: { ahead: 0, behind: 0 },
  fetched: true,
};
const plan = (operation: Operation, state: CheckoutState | undefined) =>
  planRepo({ repo, operation, state });

const pull = { type: "pull", noHooks: false } as const;

it.each([
  ["up to date", {}, { outcome: "up-to-date" }],
  ["only ahead", { divergence: { ahead: 2, behind: 0 } }, { outcome: "up-to-date" }],
  [
    "behind",
    { divergence: { ahead: 0, behind: 3 } },
    { action: "pull", branch: "main", commits: 3, hooks: ["deps"] },
  ],
  [
    "diverged",
    { divergence: { ahead: 1, behind: 2 } },
    { outcome: "failed", note: "diverged: 1 ahead, 2 behind" },
  ],
  ["on another branch", { branch: "x" }, { outcome: "skipped", note: "on x, not main" }],
  ["detached", { branch: undefined }, { outcome: "skipped", note: "detached HEAD, not main" }],
  ["without a default branch", { defaultBranch: undefined }, { outcome: "failed" }],
  ["without origin/main", { divergence: undefined }, { outcome: "failed" }],
  ["up to date as last fetched", { fetched: false }, { outcome: "would fetch" }],
  [
    "without a default branch, offline",
    { defaultBranch: undefined, fetched: false },
    { outcome: "would fetch" },
  ],
])("plans a pull when %s", (_name, state, expected) => {
  expect(plan(pull, { ...current, ...state })).toMatchObject(expected);
  expect(plan({ ...pull, type: "sync" }, { ...current, ...state })).toMatchObject(expected);
});

it.each([
  [
    { type: "clone", noHooks: false },
    { action: "clone", hooks: ["build"] },
  ],
  [
    { type: "sync", noHooks: true },
    { action: "clone", hooks: [] },
  ],
  [pull, { outcome: "skipped", note: "missing" }],
  [
    { type: "hooks", kind: "post-clone" },
    { outcome: "skipped", note: "missing" },
  ],
] as const)("plans %j for a missing checkout", (operation, expected) => {
  expect(plan(operation, undefined)).toMatchObject(expected);
});

it("leaves an existing checkout alone when cloning", () => {
  expect(plan({ type: "clone", noHooks: false }, current)).toMatchObject({ outcome: "present" });
});

it("runs the hooks asked for, if there are any", () => {
  const operation = { type: "hooks", kind: "post-pull" } as const;
  expect(plan(operation, current)).toMatchObject({ action: "run hooks", hooks: ["deps"] });
  expect(planRepo({ repo: { ...repo, postPull: [] }, operation, state: undefined })).toMatchObject({
    outcome: "no hooks",
  });
});
