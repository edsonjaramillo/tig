import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { layer as GitLayer } from "../services/git";
import { cloneProject, git, gitSandbox } from "../testing/git";
import { findLocalBranch, findOriginBranch } from "./branch-lookup";

const TestLayer = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const sandbox = gitSandbox();

/** What is found for a name, locally and on origin. */
const find = (dir: string, branch: string) =>
  Effect.all(
    {
      local: findLocalBranch(dir, branch),
      origin: findOriginBranch(dir, branch, false),
    },
    { concurrency: 2 },
  ).pipe(Effect.provide(TestLayer));

it.effect("doesn't take origin/HEAD for a branch", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    expect(git(proj, "rev-parse", "refs/remotes/origin/HEAD")).not.toBe("");
    const found = yield* find(proj, "HEAD");
    expect(found).toEqual({ local: undefined, origin: undefined });
  }),
);

it.effect("finds the commit of a branch, not of a tag with the same name", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    const latest = push("feat/x");
    git(proj, "fetch", "-q");
    git(proj, "branch", "feat/x", "origin/feat/x");
    git(proj, "tag", "feat/x", "main");
    const found = yield* find(proj, "feat/x");
    expect(found).toEqual({ local: latest, origin: latest });
    const partial = yield* find(proj, "x");
    expect(partial).toEqual({ local: undefined, origin: undefined });
  }),
);
