import { rmSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, git, gitSandbox } from "../testing/git";
import { worktreePath } from "./worktree-path";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const printPath = (cwd: string, branch: string) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return worktreePath({ branch });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

it.effect("prints only the full path, also of the main worktree", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    vi.stubEnv("HOME", root);
    const linked = join(root, "with space");
    git(proj, "worktree", "add", "-q", "-b", "feat/x", linked);
    yield* printPath(proj, "feat/x");
    yield* printPath(linked, "main");
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([linked, proj]);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([]);
  }),
);

it.effect("prints nothing to stdout if there is no such worktree", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    git(proj, "branch", "x");
    const missing = yield* Effect.flip(printPath(proj, "x"));
    expect(missing.message).toBe(
      "no worktree has x checked out; add one with: twig worktree add x",
    );
    const invalid = yield* Effect.flip(printPath(proj, ""));
    expect(invalid.message).toBe('"" is not a valid branch name');
    const linked = join(root, "linked");
    git(proj, "worktree", "add", "-q", linked, "x");
    git(linked, "bisect", "start");
    git(linked, "switch", "-q", "--detach");
    const busy = yield* Effect.flip(printPath(proj, "x"));
    expect(busy.message).toBe(`x is in use by an unfinished rebase or bisect at ${linked}`);
    git(linked, "bisect", "reset");
    rmSync(linked, { recursive: true });
    const gone = yield* Effect.flip(printPath(proj, "x"));
    expect(gone.message).toBe(
      `x is checked out at ${linked}, which is gone; run \`twig worktree remove x\` first`,
    );
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);
  }),
);
