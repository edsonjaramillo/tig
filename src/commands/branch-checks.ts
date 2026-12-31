import { Effect, FileSystem, Path } from "effect";

import { Git } from "../services/git";

export interface Problem {
  readonly message: string;
  /** Whether `--force` overrides it. */
  readonly canForce: boolean;
}

export const blocker = (message: string): Problem => ({ message, canForce: false });
export const forceable = (message: string): Problem => ({ message, canForce: true });

/** Reads files that git keeps about the worktree at `dir`, leaving out missing ones. */
export const readGitFiles = Effect.fnUntraced(function* (
  dir: string,
  names: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDir = yield* (yield* Git).gitDir(dir);
  const contents = yield* Effect.forEach(
    names,
    (name) => fs.readFileString(path.join(gitDir, name)).pipe(Effect.orElseSucceed(() => "")),
    { concurrency: 1 },
  );
  return contents.map((content) => content.trim()).filter((content) => content !== "");
});

/** Whether a worktree has `branch` checked out, or is rebasing or bisecting it. */
export const isUsing = Effect.fnUntraced(function* (
  worktree: { readonly path: string; readonly branch: string | undefined },
  branch: string,
) {
  if (worktree.branch === branch) {
    return true;
  }
  // A rebase or bisect usually detaches HEAD, but it's possible to switch during a bisect.
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(path.join(worktree.path, ".git")))) {
    return false;
  }
  const names = yield* readGitFiles(worktree.path, [
    "rebase-merge/head-name",
    "rebase-apply/head-name",
    "BISECT_START",
    // The other branches that `git rebase --update-refs` moves, each followed by two hashes.
    "rebase-merge/update-refs",
  ]).pipe(Effect.map((contents) => contents.flatMap((content) => content.split("\n"))));
  return names.includes(branch) || names.includes(`refs/heads/${branch}`);
});

export const checkNotDefault = Effect.fnUntraced(function* (dir: string, branch: string) {
  return (yield* (yield* Git).originHead(dir)) === branch
    ? [blocker(`${branch} is the default branch of origin, which can't be deleted`)]
    : [];
});

/**
 * A problem if deleting `branch`, which is at `commit`, together with the other `branches` loses
 * commits. Those of a squash merge into the default branch of origin don't count.
 */
export const checkCommits = Effect.fnUntraced(function* (
  dir: string,
  {
    branch,
    commit,
    branches,
  }: {
    readonly branch: string;
    readonly commit: string;
    readonly branches: ReadonlyArray<string>;
  },
) {
  const git = yield* Git;
  if (!(yield* git.hasUnreachableCommits(dir, commit, branches))) {
    return [];
  }
  const head = yield* git.originHead(dir);
  const into = head === undefined ? undefined : `refs/remotes/origin/${head}`;
  const isMerged =
    into !== undefined &&
    (yield* git.resolveCommit(dir, into)) !== undefined &&
    (yield* git.isMerged(dir, { commit, into }));
  return isMerged ? [] : [forceable(`${branch} has commits that are on no other branch or tag`)];
});
