import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, commitFile, git, gitSandbox } from "../testing/git";
import { branchList } from "./branch-list";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const list = (cwd: string, { json = false } = {}) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return branchList({ json });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

interface Item {
  readonly branch: string;
  readonly state: string;
  readonly origin: string | null;
  readonly ahead: number | null;
  readonly behind: number | null;
}

/** The STATE and ORIGIN of each branch. */
const states = Effect.fnUntraced(function* (cwd: string) {
  yield* list(cwd, { json: true });
  const items: ReadonlyArray<Item> = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
  return Object.fromEntries(
    items.map(({ branch, state, origin, ahead, behind }) => [
      branch,
      [state, origin, ahead, behind],
    ]),
  );
});

/** Creates a branch from main with a commit of its own, and switches back. */
const addBranch = (dir: string, branch: string): void => {
  git(dir, "switch", "-q", "--no-track", "-c", branch, "main");
  commitFile({ dir, file: branch });
  git(dir, "switch", "-q", "main");
};

it.effect("shows the state of each branch, and how it compares with origin", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    const branches = ["ahead", "behind", "diverged", "gone", "merged", "same", "squashed"];
    for (const branch of branches) {
      addBranch(proj, branch);
    }
    addBranch(proj, "mine");
    git(proj, "push", "-q", "-u", "origin", ...branches);
    for (const branch of ["ahead", "diverged"]) {
      git(proj, "switch", "-q", branch);
      commitFile({ dir: proj, file: "more" });
    }
    git(proj, "switch", "-q", "main");
    git(proj, "push", "-q", "origin", "same:behind", "same:diverged", "-f");
    git(proj, "branch", "-q", "-f", "behind", "main");
    commitFile({ dir: proj, file: "unrelated" });
    git(proj, "merge", "-q", "--no-ff", "--no-edit", "merged");
    git(proj, "merge", "-q", "--squash", "squashed");
    git(proj, "commit", "-q", "-m", "squash");
    git(proj, "push", "-q", "origin", "main", ":gone");
    commitFile({ dir: proj, file: "later" });

    const found = yield* states(proj);
    expect(found).toEqual({
      ahead: ["unpushed", "ahead", 1, 0],
      behind: ["merged", "behind", 0, 1],
      diverged: ["unpushed", "diverged", 2, 1],
      gone: ["unpushed", "gone", null, null],
      main: ["default", "ahead", 1, 0],
      merged: ["merged", "up-to-date", 0, 0],
      mine: ["unpushed", null, null, null],
      same: ["pushed", "up-to-date", 0, 0],
      squashed: ["merged", "up-to-date", 0, 0],
    });
  }),
);

it.effect("prints a table, newest first, with the place of other worktrees", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    vi.stubEnv("GIT_COMMITTER_DATE", "2001-01-01T00:00:00Z");
    addBranch(proj, "ancient");
    vi.stubEnv("GIT_COMMITTER_DATE", undefined);
    yield* list(proj);
    const linked = join(root, "linked");
    git(proj, "worktree", "add", "-q", linked, "ancient");
    yield* list(proj);
    yield* list(linked);
    const [alone, both, inside] = (yield* TestConsole.logLines).map((table) =>
      String(table)
        .replaceAll(/\d+ \w+ ago/g, "AGO")
        .split("\n")
        .map((line) => line.split(/ {2,}/)),
    );
    expect(alone).toEqual([
      ["BRANCH", "STATE", "ORIGIN", "AGE"],
      ["* main", "default", "up-to-date", "AGO"],
      ["", "ancient", "unpushed", "-", "AGO"],
    ]);
    expect(both).toEqual([
      ["BRANCH", "STATE", "ORIGIN", "AGE", "WORKTREE"],
      ["* main", "default", "up-to-date", "AGO"],
      ["", "ancient", "unpushed", "-", "AGO", linked],
    ]);
    expect(inside).toEqual([
      ["BRANCH", "STATE", "ORIGIN", "AGE", "WORKTREE"],
      ["", "main", "default", "up-to-date", "AGO", proj],
      ["* ancient", "unpushed", "-", "AGO"],
    ]);
  }),
);

it.effect("recognizes a missing upstream with another name, and existing ones elsewhere", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("theirs");
    git(proj, "fetch", "-q");
    git(proj, "branch", "-q", "--track", "mine", "origin/theirs");
    git(proj, "branch", "-q", "--track", "local", "main");
    const before = yield* states(proj);
    expect(before).toMatchObject({
      mine: ["pushed", null, null, null],
      local: ["merged", null, null, null],
    });
    git(proj, "update-ref", "-d", "refs/remotes/origin/theirs");
    const after = yield* states(proj);
    expect(after["mine"]).toEqual(["unpushed", "gone", null, null]);
  }),
);

it.effect("works without an origin, in a bare repo and before the first commit", () =>
  Effect.gen(function* () {
    const { proj, bare } = cloneProject(sandbox.root);
    git(proj, "remote", "remove", "origin");
    const alone = yield* states(proj);
    expect(alone).toEqual({ main: ["unpushed", null, null, null] });
    const inBare = yield* states(bare);
    expect(inBare).toEqual({ main: ["unpushed", null, null, null] });
    const empty = join(sandbox.root, "empty");
    git(sandbox.root, "init", "-q", empty);
    const none = yield* states(empty);
    expect(none).toEqual({});
    yield* list(empty);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual(["there are no local branches yet"]);
  }),
);
