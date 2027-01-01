import { Console, Effect, FileSystem, Path } from "effect";

import { Git } from "../services/git";
import type { BranchStart } from "../services/git";
import { CommandError } from "./failure";

/** What git keeps in its directory during an operation, and how to end that. */
const OPERATIONS = [
  ["rebase-merge", "rebase", "git rebase --abort"],
  // Also used by `git am`, which marks it with this file.
  ["rebase-apply/applying", "git am", "git am --abort"],
  ["rebase-apply", "rebase", "git rebase --abort"],
  ["MERGE_HEAD", "merge", "git merge --abort"],
  ["CHERRY_PICK_HEAD", "cherry-pick", "git cherry-pick --abort"],
  ["REVERT_HEAD", "revert", "git revert --abort"],
  // Left between the commits of either, and this ends both.
  ["sequencer", "cherry-pick or revert", "git cherry-pick --abort"],
  // Git would switch during a bisect, but then `git bisect reset` switches back.
  ["BISECT_LOG", "bisect", "git bisect reset"],
] as const;

/** Fails during an unfinished rebase, merge or bisect, saying that it can't do `verb` then. */
export const requireNoOperation = Effect.fnUntraced(function* (
  dir: string,
  verb: "switch" | "sync",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDir = yield* (yield* Git).gitDir(dir);
  for (const [file, name, abort] of OPERATIONS) {
    if (yield* fs.exists(path.join(gitDir, file))) {
      return yield* CommandError.make({
        message: `can't ${verb} during an unfinished ${name}; finish it, or run \`${abort}\` first`,
      });
    }
  }
});

export interface Head {
  /** `undefined` when HEAD is detached. */
  readonly branch: string | undefined;
  /** `undefined` before the first commit. */
  readonly commit: string | undefined;
}

/** Where HEAD is before switching. */
export const readHead = Effect.fnUntraced(function* (dir: string) {
  const git = yield* Git;
  return yield* Effect.all(
    { branch: git.currentBranch(dir), commit: git.resolveCommit(dir, "HEAD") },
    { concurrency: "unbounded" },
  );
});

/** What to run to keep the commits of a detached HEAD that would be lost by leaving for `commit`. */
export const describeOrphans = Effect.fnUntraced(function* (
  dir: string,
  head: Head,
  commit: string,
) {
  const git = yield* Git;
  const isLost =
    head.commit !== undefined &&
    head.branch === undefined &&
    (yield* git.hasUnreachableCommits(dir, head.commit)) &&
    // A new branch may start there.
    (yield* git.countUnpushed(dir, commit)) > 0;
  return isLost
    ? `the detached HEAD had commits on no branch or tag; keep them with: git branch NAME ${head.commit}`
    : undefined;
});

/** Checks out a branch at `commit`, or with `dryRun` only checks if local changes allow it. */
export const checkOut = Effect.fnUntraced(function* (
  dir: string,
  {
    head,
    start,
    commit,
    dryRun,
  }: {
    readonly head: Head;
    readonly start: BranchStart;
    readonly commit: string;
    readonly dryRun: boolean;
  },
) {
  const git = yield* Git;
  if (dryRun) {
    if (head.commit !== undefined) {
      yield* git.checkSwitch(dir, commit);
    }
    return;
  }
  yield* git.switchBranch(dir, start).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        // A failing post-checkout hook fails the command, but only after switching.
        const isDone =
          head.branch !== start.branch && (yield* git.currentBranch(dir)) === start.branch;
        if (!isDone) {
          return yield* error;
        }
        yield* Console.error(`the post-checkout hook failed: ${error.message}`);
      }),
    ),
  );
});
