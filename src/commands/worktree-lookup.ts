import { Effect, FileSystem, Path } from "effect";

import { envVar } from "../config/path";
import { tildePath } from "../output/path";
import { Git } from "../services/git";
import { isUsing } from "./branch-checks";
import { requireBranchName } from "./branch-lookup";
import { CommandError } from "./failure";

/** Resolves symlinks, also in the path to something that doesn't exist. */
export const realPath = Effect.fnUntraced(function* (absolute: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const missing: Array<string> = [];
  let current = absolute;
  while (true) {
    const found = yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => undefined));
    if (found !== undefined) {
      return path.join(found, ...missing);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return absolute;
    }
    missing.unshift(path.basename(current));
    current = parent;
  }
});

/** Every worktree of the repo, with its real path, and the main one apart. */
export const listWorktrees = Effect.fnUntraced(function* (dir: string) {
  const git = yield* Git;
  const worktrees = yield* git.worktrees(dir);
  const [first, ...rest] = worktrees;
  const isLinked = yield* git.isLinkedWorktree(dir);
  const main = yield* git.mainWorktree(dir, { worktrees, isLinked });
  const linked = yield* Effect.forEach(
    rest,
    (worktree) => realPath(worktree.path).pipe(Effect.map((real) => ({ ...worktree, real }))),
    { concurrency: 1 },
  );
  return {
    main: {
      path: main,
      real: yield* realPath(main),
      branch: first?.branch,
      bare: first?.bare === true,
    },
    linked,
  };
});

export type Worktrees = Effect.Success<ReturnType<typeof listWorktrees>>;

/** What to do about a worktree whose directory was deleted, while git still remembers it. */
export const goneHint = (branch: string): string =>
  `, which is gone; run \`twig worktree remove ${branch}\` first`;

/** The path of the worktree, main or linked, that has a branch checked out. */
export const requireWorktreeOf = Effect.fnUntraced(function* (dir: string, branch: string) {
  const fs = yield* FileSystem.FileSystem;
  const { main, linked } = yield* listWorktrees(dir);
  const found = [main, ...linked].find((worktree) => worktree.branch === branch);
  if (found === undefined) {
    yield* requireBranchName(dir, branch);
    const [busy] = yield* Effect.filter([main, ...linked], (worktree) =>
      isUsing(worktree, branch).pipe(Effect.orElseSucceed(() => false)),
    );
    if (busy !== undefined) {
      const shown = tildePath({ path: busy.path, home: yield* envVar("HOME") });
      return yield* CommandError.make({
        message: `${branch} is in use by an unfinished rebase or bisect at ${shown}`,
      });
    }
    return yield* CommandError.make({
      message: `no worktree has ${branch} checked out; add one with: twig worktree add ${branch}`,
    });
  }
  // Git doesn't check this for locked worktrees.
  if (!(yield* fs.exists(found.path))) {
    const shown = tildePath({ path: found.path, home: yield* envVar("HOME") });
    return yield* CommandError.make({
      message: `${branch} is checked out at ${shown}${goneHint(branch)}`,
    });
  }
  return found.path;
});
