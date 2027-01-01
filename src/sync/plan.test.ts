import { expect, it } from "@effect/vitest";

import { describeStep, planStep } from "./plan";
import type { Source } from "./plan";

const options = { branch: "x", canMergeBase: true, isDefault: false };
const ok = (ahead: number, behind: number): Source => ({
  kind: "ok",
  shown: "origin/x",
  commit: "abc",
  ahead,
  behind,
});
const BASE = "merge the default branch with: twig branch sync --base";

it.each([
  ["at the same commit", ok(0, 0), "nothing", "up to date with origin/x"],
  ["only ahead", ok(2, 0), "nothing", "up to date with origin/x, 2 ahead"],
  ["only behind", ok(0, 1), "fast-forward", "fast-forwarded 1 commit from origin/x"],
  ["diverged", ok(1, 3), "merge", "merged 3 commits from origin/x"],
  ["without an upstream", { kind: "none" }, "nothing", `x has no upstream; ${BASE}`],
  [
    "with a deleted upstream",
    { kind: "gone", shown: "origin/x" },
    "nothing",
    `origin/x no longer exists; ${BASE}, or delete the branch with: twig branch delete x`,
  ],
  [
    "with an upstream elsewhere",
    { kind: "unsupported", shown: "x of fork" },
    "nothing",
    "skipped the upstream x of fork: only branches of origin are supported",
  ],
] as const)("plans a branch %s", (_name, source, action, shown) => {
  const step = planStep({ ...options, source });
  expect(step.action).toBe(action);
  expect(describeStep({ step, dryRun: false, asOf: "" })).toBe(shown);
});

it("suggests only what is possible", () => {
  const settled = { ...options, canMergeBase: false, isDefault: true };
  for (const source of [{ kind: "none" }, { kind: "gone", shown: "origin/x" }] as const) {
    expect(planStep({ ...settled, source })).toMatchObject({ hint: undefined });
  }
});

it.each([
  [ok(0, 2), "would fast-forward 2 commits from origin/x, as of the last fetch"],
  [ok(1, 2), "would merge 2 commits from origin/x, as of the last fetch"],
  [{ kind: "none" }, `x has no upstream, as of the last fetch; ${BASE}`],
] as const)("describes a dry run of %j", (source, shown) => {
  const step = planStep({ ...options, source });
  expect(describeStep({ step, dryRun: true, asOf: ", as of the last fetch" })).toBe(shown);
});
