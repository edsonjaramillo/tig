import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, commitFile, git, gitSandbox } from "../testing/git";
import { branchDelete, branchDeleteMerged } from "./branch-delete";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const remove = (
  cwd: string,
  branches: ReadonlyArray<string>,
  options: Partial<Parameters<typeof branchDelete>[0]> = {},
) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return branchDelete({ branches, force: false, dryRun: false, ...options });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

const removeMerged = (cwd: string, { dryRun = false } = {}) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return branchDeleteMerged({ dryRun });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

const branches = (dir: string): ReadonlyArray<string> =>
  git(dir, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads").split("\n");

/** Creates a branch with commits of its own, one for each file, and switches back to main. */
const addBranch = (
  dir: string,
  branch: string,
  { from = "main", files = [branch] }: { from?: string; files?: ReadonlyArray<string> } = {},
): string => {
  git(dir, "switch", "-q", "--no-track", "-c", branch, from);
  for (const file of files) {
    commitFile({ dir, file });
  }
  const commit = git(dir, "rev-parse", "HEAD");
  git(dir, "switch", "-q", "main");
  return commit;
};

/** Squashes a branch into main and pushes that. */
const squash = (dir: string, branch: string): void => {
  git(dir, "merge", "-q", "--squash", branch);
  git(dir, "commit", "-q", "-m", `squash ${branch}`);
  git(dir, "push", "-q", "origin", "main");
};

it.effect("deletes branches without commits of their own, printing how to restore them", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "a");
    git(proj, "branch", "b");
    // A tag with the same name must survive.
    git(proj, "tag", "a");
    yield* remove(proj, ["a", "b", "a"], { dryRun: true });
    expect(branches(proj)).toEqual(["a", "b", "main"]);
    yield* remove(proj, ["a", "b", "a"]);
    expect(branches(proj)).toEqual(["main"]);
    expect(git(proj, "tag")).toBe("a");
    const hash = git(proj, "rev-parse", "--short", "HEAD");
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      `would delete branch a at ${hash}`,
      `would delete branch b at ${hash}`,
      `deleted branch a at ${hash}; restore it with: git branch a ${hash}`,
      `deleted branch b at ${hash}; restore it with: git branch b ${hash}`,
    ]);
  }),
);

it.effect("deletes a pushed branch, but not on origin", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "x");
    git(proj, "push", "-q", "origin", "x");
    yield* remove(proj, ["x"]);
    expect(branches(proj)).toEqual(["main"]);
    expect(git(proj, "ls-remote", "origin", "refs/heads/x")).not.toBe("");
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toContain("\norigin/x is not deleted");
  }),
);

it.effect("deletes none if one would lose commits, unless forced", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "a");
    addBranch(proj, "b");
    const error = yield* Effect.flip(remove(proj, ["a", "b", "nope"]));
    expect(error.message).toBe(
      "nothing deleted:\n- b has commits that are on no other branch or tag\n- there is no local branch nope",
    );
    const forceable = yield* Effect.flip(remove(proj, ["b"]));
    expect(forceable.message).toContain("use --force to delete anyway");
    expect(branches(proj)).toEqual(["a", "b", "main"]);
    yield* remove(proj, ["a", "b"], { force: true });
    expect(branches(proj)).toEqual(["main"]);
  }),
);

it.effect("doesn't count commits as kept by a branch that is deleted too", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "a");
    git(proj, "branch", "b", "a");
    const error = yield* Effect.flip(remove(proj, ["a", "b"]));
    expect(error.message).toContain("a has commits");
    expect(error.message).toContain("b has commits");
    yield* remove(proj, ["a"]);
    expect(branches(proj)).toEqual(["b", "main"]);
  }),
);

it.effect("recognizes a squash merge, with and without the branch on origin", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "x", { files: ["a", "b"] });
    git(proj, "push", "-q", "origin", "x");
    commitFile({ dir: proj, file: "unrelated" });
    squash(proj, "x");
    yield* remove(proj, ["x"], { dryRun: true });
    git(proj, "push", "-q", "origin", ":x");
    yield* remove(proj, ["x"]);
    expect(branches(proj)).toEqual(["main"]);
  }),
);

it.effect("refuses a squash-merged branch with later commits", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "x");
    squash(proj, "x");
    git(proj, "switch", "-q", "x");
    commitFile({ dir: proj, file: "later" });
    git(proj, "switch", "-q", "main");
    const error = yield* Effect.flip(remove(proj, ["x"]));
    expect(error.message).toContain("on no other branch or tag");
  }),
);

it.effect("refuses a squash-merged branch with a later change in whitespace only", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "x");
    squash(proj, "x");
    git(proj, "switch", "-q", "x");
    writeFileSync(join(proj, "x"), "  x");
    git(proj, "commit", "-q", "-a", "-m", "indent");
    git(proj, "switch", "-q", "main");
    const error = yield* Effect.flip(remove(proj, ["x"]));
    expect(error.message).toContain("on no other branch or tag");
  }),
);

it.effect("doesn't take commits that cancel out for an empty commit on main", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "x");
    git(proj, "switch", "-q", "x");
    git(proj, "revert", "--no-edit", "HEAD");
    git(proj, "switch", "-q", "main");
    git(proj, "commit", "-q", "--allow-empty", "-m", "trigger");
    git(proj, "push", "-q", "origin", "main");
    const error = yield* Effect.flip(remove(proj, ["x"]));
    expect(error.message).toContain("on no other branch or tag");
  }),
);

it.effect("doesn't take a revision for a branch", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "ok");
    addBranch(proj, "x");
    const error = yield* Effect.flip(remove(proj, ["ok", "x~1"], { force: true }));
    expect(error.message).toContain("there is no local branch x~1");
    expect(branches(proj)).toContain("ok");
  }),
);

it.effect("never deletes a branch that a stacked rebase will move", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "a");
    addBranch(proj, "b", { from: "a" });
    git(proj, "switch", "-q", "b");
    vi.stubEnv(
      "GIT_SEQUENCE_EDITOR",
      'f() { { echo break; cat "$1"; } > "$1.new" && mv "$1.new" "$1"; }; f',
    );
    git(proj, "rebase", "-q", "-i", "--update-refs", "--no-ff", "main");
    const error = yield* Effect.flip(remove(proj, ["a"], { force: true }));
    expect(error.message).toContain("a is in use by an unfinished rebase");
  }),
);

it.effect("never deletes the default, the current or a checked out branch", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    git(proj, "switch", "-q", "-c", "x");
    const linked = join(root, "linked");
    git(proj, "worktree", "add", "-q", "-b", "y", linked);
    const force = { force: true };
    const isDefault = yield* Effect.flip(remove(proj, ["main"], force));
    expect(isDefault.message).toContain("main is the default branch of origin");
    git(proj, "switch", "-q", "main");
    const isBoth = yield* Effect.flip(remove(proj, ["main"], force));
    expect(isBoth.message).not.toContain("twig branch switch");
    git(proj, "switch", "-q", "x");
    const isCurrent = yield* Effect.flip(remove(proj, ["x"], force));
    expect(isCurrent.message).toContain("twig branch switch main");
    const isLinked = yield* Effect.flip(remove(proj, ["y"], force));
    expect(isLinked.message).toContain(`y is checked out at ${linked}`);
    expect(isLinked.message).toContain("twig worktree remove --delete-branch y");
    const isMain = yield* Effect.flip(remove(linked, ["x"], force));
    expect(isMain.message).toContain(`x is checked out at ${proj}`);
    expect(isMain.message).not.toContain("worktree remove");
    expect(branches(proj)).toEqual(["main", "x", "y"]);
  }),
);

it.effect("never deletes a branch that is being rebased or bisected", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "x", { files: ["a", "b"] });
    git(proj, "switch", "-q", "x");
    vi.stubEnv("GIT_SEQUENCE_EDITOR", "echo break >");
    git(proj, "rebase", "-q", "-i", "HEAD~1");
    const rebasing = yield* Effect.flip(remove(proj, ["x"], { force: true }));
    expect(rebasing.message).toContain("in use by an unfinished rebase or bisect here");
    git(proj, "rebase", "--abort");
    git(proj, "bisect", "start", "x", "main");
    git(proj, "switch", "-q", "main");
    const bisecting = yield* Effect.flip(remove(proj, ["x"], { force: true }));
    expect(bisecting.message).toContain("in use by an unfinished rebase or bisect here");
  }),
);

it.effect("deletes none of several if other worktrees use some, listing those in order", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    for (const branch of ["a", "b", "c", "d", "e", "f"]) {
      git(proj, "branch", branch);
    }
    const [checkedOut, bisecting] = [join(root, "one"), join(root, "two")];
    git(proj, "worktree", "add", "-q", checkedOut, "e");
    git(proj, "worktree", "add", "-q", bisecting, "b");
    git(bisecting, "bisect", "start");
    git(bisecting, "switch", "-q", "--detach");
    const all = ["a", "b", "c", "d", "e", "f"];
    const error = yield* Effect.flip(remove(proj, all, { force: true }));
    expect(error.message).toBe(
      [
        "nothing deleted:",
        `- b is in use by an unfinished rebase or bisect at ${bisecting}`,
        `- e is checked out at ${checkedOut}; remove both with: twig worktree remove --delete-branch e`,
      ].join("\n"),
    );
    expect(branches(proj)).toEqual([...all, "main"]);
    yield* remove(proj, ["a", "c", "d", "f"]);
    expect(branches(proj)).toEqual(["b", "e", "main"]);
  }),
);

it.effect("works in a bare repo", () =>
  Effect.gen(function* () {
    const { bare } = cloneProject(sandbox.root);
    git(bare, "branch", "a");
    const error = yield* Effect.flip(remove(bare, ["a", "main"], { force: true }));
    expect(error.message).toContain("main is the current branch");
    yield* remove(bare, ["a"]);
    expect(branches(bare)).toEqual(["main"]);
  }),
);

it.effect("works before the first commit, and fails outside a repo", () =>
  Effect.gen(function* () {
    const empty = join(sandbox.root, "empty");
    git(sandbox.root, "init", "-q", "-b", "main", empty);
    const missing = yield* Effect.flip(remove(empty, ["main"]));
    expect(missing.message).toBe("can't delete it: there is no local branch main");
    const outside = yield* Effect.flip(remove(sandbox.root, ["main"]));
    expect(outside.message).toContain("git rev-parse: fatal: not a git repository");
  }),
);

it.effect("never deletes a branch under a name in another case", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "topic");
    const error = yield* Effect.flip(remove(proj, ["TOPIC"], { force: true }));
    expect(error.message).toMatch(/differs only in case|no local branch TOPIC/);
    expect(branches(proj)).toContain("topic");
  }),
);

it.effect("works without an origin", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "remote", "remove", "origin");
    git(proj, "branch", "a");
    addBranch(proj, "b");
    const error = yield* Effect.flip(remove(proj, ["a", "b"]));
    expect(error.message).toContain("b has commits");
    yield* remove(proj, ["a"]);
    expect(branches(proj)).toEqual(["b", "main"]);
  }),
);

/** Merges a branch into main with a merge commit and pushes that. */
const merge = (dir: string, branch: string): void => {
  git(dir, "merge", "-q", "--no-ff", "--no-edit", branch);
  git(dir, "push", "-q", "origin", "main");
};

it.effect("deletes merged branches, but none with unmerged commits or at the tip", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "older");
    const merged = addBranch(proj, "merged");
    git(proj, "push", "-q", "origin", "merged");
    addBranch(proj, "squashed", { files: ["a", "b"] });
    addBranch(proj, "unmerged");
    addBranch(proj, "pushed");
    git(proj, "push", "-q", "origin", "pushed");
    merge(proj, "merged");
    squash(proj, "squashed");
    addBranch(proj, "continued", { from: "merged", files: ["later"] });
    git(proj, "branch", "new");
    const before = branches(proj);

    yield* removeMerged(proj, { dryRun: true });
    expect(branches(proj)).toEqual(before);
    const planned = yield* TestConsole.errorLines;
    expect(planned.map((line) => /^would delete branch (\S+)/.exec(String(line))?.[1])).toEqual([
      "merged",
      "older",
      "squashed",
    ]);

    yield* removeMerged(proj);
    expect(branches(proj)).toEqual(["continued", "main", "new", "pushed", "unmerged"]);
    const hash = git(proj, "rev-parse", "--short", merged);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toContain(
      `deleted branch merged at ${hash}; restore it with: git branch merged ${hash}\norigin/merged is not deleted`,
    );
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);

    yield* removeMerged(proj);
    const all = yield* TestConsole.errorLines;
    expect(all.at(-1)).toBe("no merged branches to delete, as of the last fetch");
  }),
);

it.effect("doesn't count a branch that is only merged locally", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    addBranch(proj, "x");
    git(proj, "merge", "-q", "--no-ff", "--no-edit", "x");
    yield* removeMerged(proj);
    expect(branches(proj)).toEqual(["main", "x"]);
  }),
);

it.effect("skips merged branches that are in use", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    addBranch(proj, "rebasing", { files: ["a", "b"] });
    for (const branch of ["bisecting", "current", "linked", "unused"]) {
      git(proj, "branch", branch, "rebasing");
    }
    merge(proj, "rebasing");
    // Local main is behind, so only its name protects it.
    git(proj, "reset", "-q", "--hard", "HEAD~1");
    git(proj, "worktree", "add", "-q", join(root, "linked"), "linked");
    const [rebasing, bisecting] = [join(root, "rebasing"), join(root, "bisecting")];
    git(proj, "worktree", "add", "-q", rebasing, "rebasing");
    vi.stubEnv("GIT_SEQUENCE_EDITOR", "echo break >");
    git(rebasing, "rebase", "-q", "-i", "HEAD~1");
    git(proj, "worktree", "add", "-q", bisecting, "bisecting");
    git(bisecting, "bisect", "start");
    git(bisecting, "switch", "-q", "--detach");
    git(proj, "switch", "-q", "current");
    yield* removeMerged(proj);
    expect(branches(proj)).toEqual(["bisecting", "current", "linked", "main", "rebasing"]);
  }),
);

it.effect("keeps a branch that gets new commits after the check", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    git(proj, "branch", "a");
    git(proj, "branch", "b");
    const unmerged = addBranch(proj, "unmerged");
    commitFile({ dir: proj, file: "more" });
    git(proj, "push", "-q", "origin", "main");
    // Moves b while a is being deleted.
    const bin = join(root, "bin");
    mkdirSync(bin);
    const path = process.env["PATH"] ?? "";
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nPATH='${path}'\ncase "$*" in *" -D -- a") git -C '${proj}' branch -q -f b unmerged ;; esac\nexec git "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${path}`);
    const error = yield* Effect.flip(removeMerged(proj));
    expect(error._tag).toBe("AlreadyReported");
    expect(branches(proj)).toEqual(["b", "main", "unmerged"]);
    expect(git(proj, "rev-parse", "b")).toBe(unmerged);
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toBe("can't delete branch b: it changed in the meantime; try again");
  }),
);

it.effect("goes on if git refuses a branch, past a broken worktree and an alias", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    for (const branch of ["a", "busy", "z"]) {
      git(proj, "branch", branch);
    }
    git(proj, "symbolic-ref", "refs/heads/master", "refs/heads/main");
    const [busy, broken] = [join(root, "busy"), join(root, "broken")];
    git(proj, "worktree", "add", "-q", "--lock", busy, "busy");
    git(busy, "bisect", "start");
    git(busy, "switch", "-q", "--detach");
    git(proj, "worktree", "add", "-q", "--detach", broken);
    commitFile({ dir: proj, file: "more" });
    git(proj, "push", "-q", "origin", "main");
    git(proj, "reset", "-q", "--hard", "HEAD~1");
    // Its bisect can't be seen from outside git anymore.
    rmSync(busy, { recursive: true });
    writeFileSync(join(broken, ".git"), "gitdir: /nowhere");
    const error = yield* Effect.flip(removeMerged(proj));
    expect(error._tag).toBe("AlreadyReported");
    expect(branches(proj)).toEqual(["busy", "main", "master"]);
    const progress = yield* TestConsole.errorLines;
    expect(progress.join("\n")).toContain("can't delete branch busy: git branch: ");
  }),
);

it.effect("doesn't guess what branches are merged into", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "a");
    git(proj, "update-ref", "-d", "refs/remotes/origin/main");
    const missing = yield* Effect.flip(removeMerged(proj));
    expect(missing.message).toContain("origin/main, the last known default branch, doesn't exist");
    git(proj, "remote", "set-head", "origin", "--delete");
    const unknown = yield* Effect.flip(removeMerged(proj));
    expect(unknown.message).toContain("the default branch of origin is unknown");
    git(proj, "remote", "remove", "origin");
    const alone = yield* Effect.flip(removeMerged(proj));
    expect(alone.message).toContain("there is no origin");
    expect(branches(proj)).toEqual(["a", "main"]);
  }),
);

it.effect("says that a branch only on origin is never deleted", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("theirs");
    git(proj, "fetch", "-q");
    writeFileSync(join(proj, "README"), "changed");
    const error = yield* Effect.flip(remove(proj, ["theirs"], { force: true }));
    expect(error.message).toContain("origin/theirs is never deleted");
  }),
);
