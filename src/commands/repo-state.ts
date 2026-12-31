import { Effect } from "effect";

import { Git } from "../services/git";
import { readBusyNames } from "./branch-checks";

/** The default branch of origin, and the commits of its branches, as of the last fetch. */
export const loadOriginState = Effect.fnUntraced(function* (dir: string) {
  const git = yield* Git;
  return yield* Effect.all(
    { originHead: git.originHead(dir), origin: git.branches(dir, "refs/remotes/origin/") },
    { concurrency: "unbounded" },
  );
});

/** Every worktree, the main one first, with its root as the path unless the repo is bare. */
const loadWorktrees = Effect.fnUntraced(function* (dir: string, isLinked: boolean) {
  const git = yield* Git;
  const worktrees = yield* git.worktrees(dir);
  const [first, ...linked] = worktrees;
  const main = {
    path: yield* git.mainWorktree(dir, { worktrees, isLinked }),
    branch: first?.branch,
  };
  return yield* Effect.forEach(
    [main, ...linked],
    Effect.fnUntraced(function* ({ path, branch }) {
      // Read at most once, however many branches are compared, and only if a check gets that far:
      // it fails for a broken worktree.
      const busyNames = yield* Effect.cached(readBusyNames(path));
      return { path, branch, busyNames };
    }),
    { concurrency: 1 },
  );
});

/**
 * What the checks for deleting branches need to know, read once for all of them. It isn't updated:
 * load it again after fetching, or after changing a branch or worktree.
 */
export const loadRepoState = Effect.fnUntraced(function* (dir: string) {
  const git = yield* Git;
  // First and alone, so that the error is always the same outside a repo.
  const isLinked = yield* git.isLinkedWorktree(dir);
  const { originState, ...state } = yield* Effect.all(
    {
      /** `undefined` when HEAD is detached. */
      currentBranch: git.currentBranch(dir),
      /** `undefined` in a bare repo. */
      topLevel: git.topLevel(dir).pipe(Effect.orElseSucceed(() => undefined)),
      worktrees: loadWorktrees(dir, isLinked),
      local: git.branches(dir, "refs/heads/"),
      originState: loadOriginState(dir),
    },
    { concurrency: "unbounded" },
  );
  return { ...state, ...originState };
});

export type OriginState = Effect.Success<ReturnType<typeof loadOriginState>>;
export type RepoState = Effect.Success<ReturnType<typeof loadRepoState>>;
