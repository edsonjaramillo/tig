import { Effect, FileSystem, Path } from "effect";

import { Git } from "../services/git";
import type { OriginState } from "./repo-state";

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

/** What the worktree at `dir` is rebasing or bisecting: names of branches, full refs and hashes. */
export const readBusyNames = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(path.join(dir, ".git")))) {
    return [];
  }
  const contents = yield* readGitFiles(dir, [
    "rebase-merge/head-name",
    "rebase-apply/head-name",
    "BISECT_START",
    // The other branches that `git rebase --update-refs` moves, each followed by two hashes.
    "rebase-merge/update-refs",
  ]);
  return contents.flatMap((content) => content.split("\n"));
});

/** Whether a worktree has `branch` checked out, or is rebasing or bisecting it. */
export const isUsing = Effect.fnUntraced(function* (
  worktree: {
    readonly path: string;
    readonly branch: string | undefined;
    /** Set if several branches are compared, to read the names only once. */
    readonly busyNames?: ReturnType<typeof readBusyNames>;
  },
  branch: string,
) {
  if (worktree.branch === branch) {
    return true;
  }
  // A rebase or bisect usually detaches HEAD, but it's possible to switch during a bisect.
  const names = yield* worktree.busyNames ?? readBusyNames(worktree.path);
  return names.includes(branch) || names.includes(`refs/heads/${branch}`);
});

export const checkNotDefault = ({
  branch,
  originHead,
}: {
  readonly branch: string;
  readonly originHead: string | undefined;
}): ReadonlyArray<Problem> =>
  originHead === branch
    ? [blocker(`${branch} is the default branch of origin, which can't be deleted`)]
    : [];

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
  { originHead, origin }: OriginState,
) {
  const git = yield* Git;
  if (!(yield* git.hasUnreachableCommits(dir, commit, branches))) {
    return [];
  }
  // Origin's default branch may be recorded, but not fetched.
  const isMerged =
    originHead !== undefined &&
    origin.has(originHead) &&
    (yield* git.isMerged(dir, { commit, into: `refs/remotes/origin/${originHead}` }));
  return isMerged ? [] : [forceable(`${branch} has commits that are on no other branch or tag`)];
});
