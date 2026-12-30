import { Effect } from "effect";

import { Git } from "../services/git";
import { inspectCheckout } from "./checkout";
import type { KeptRepo } from "./resolve";

/** Where a checkout stands relative to `origin/<default branch>`. */
type Sync =
  | { readonly state: "up-to-date" | "no-upstream" | "off-branch" }
  | {
      readonly state: "ahead" | "behind" | "diverged";
      readonly ahead: number;
      readonly behind: number;
    };

interface PresentStatus {
  readonly worktree: "clean" | "dirty";
  /** `undefined` when HEAD is detached. */
  readonly branch: string | undefined;
  readonly sync: Sync;
  readonly untracked: number;
  /** Branches with unpushed commits, except one that `sync` already covers. */
  readonly unpushed: ReadonlyArray<string>;
  /** Things found while checking that need attention. */
  readonly warnings: ReadonlyArray<string>;
  /** Worth mentioning, but no reason to show the repo. */
  readonly remarks: ReadonlyArray<string>;
}

export type RepoStatus = { readonly worktree: "missing" } | PresentStatus;

const syncFrom = ({ ahead, behind }: { readonly ahead: number; readonly behind: number }): Sync => {
  if (ahead === 0 && behind === 0) {
    return { state: "up-to-date" };
  }
  if (ahead > 0 && behind > 0) {
    return { state: "diverged", ahead, behind };
  }
  return { state: ahead > 0 ? "ahead" : "behind", ahead, behind };
};

/** Fetches, and reports what changed about the remote's default branch. */
const refresh = Effect.fnUntraced(function* ({ destination, branch }: KeptRepo) {
  const git = yield* Git;
  // Read first: fetching updates it too if remote.origin.followRemoteHEAD is "always".
  const before = yield* git.originHead(destination);
  yield* git.fetch(destination);
  if (branch !== undefined) {
    return [];
  }
  // The remote may have no default branch, e.g. when it is empty, so this isn't fatal.
  const problem = yield* git.refreshOriginHead(destination).pipe(
    Effect.as(undefined),
    Effect.catch((error) => Effect.succeed(error.message)),
  );
  if (problem !== undefined) {
    return [`can't refresh the default branch: ${problem}`];
  }
  const after = yield* git.originHead(destination);
  return before !== undefined && after !== undefined && before !== after
    ? [`default branch renamed: ${before} -> ${after}`]
    : [];
});

/** Reports the state of a repo's checkout. Offline unless `fetch` is set. */
export const repoStatus = Effect.fnUntraced(function* (
  repo: KeptRepo,
  options: { readonly fetch: boolean },
) {
  const git = yield* Git;
  const { destination } = repo;
  const checkout = yield* inspectCheckout(repo);
  if (checkout === undefined) {
    return { worktree: "missing" } satisfies RepoStatus;
  }

  const warnings = options.fetch ? yield* refresh(repo) : [];
  const remarks = checkout.protocolNote === undefined ? [] : [checkout.protocolNote];
  const defaultBranch = repo.branch ?? (yield* git.originHead(destination));
  const branch = yield* git.currentBranch(destination);
  const { dirty, untracked } = yield* git.changes(destination);

  if (branch === undefined && (yield* git.hasUnbranchedCommits(destination))) {
    warnings.push("commits on a detached HEAD, not on any branch");
  }

  let sync: Sync = { state: "no-upstream" };
  if (defaultBranch !== undefined && branch !== defaultBranch) {
    sync = { state: "off-branch" };
    remarks.unshift(`default branch is ${defaultBranch}`);
  } else if (defaultBranch !== undefined) {
    const divergence = yield* git.divergence(destination, defaultBranch);
    sync = divergence === undefined ? sync : syncFrom(divergence);
  }

  const unpushed = yield* git.unpushedBranches(destination);
  return {
    worktree: dirty ? "dirty" : "clean",
    branch,
    sync,
    untracked,
    unpushed: unpushed.filter((name) => !("ahead" in sync) || name !== branch),
    warnings,
    remarks,
  } satisfies RepoStatus;
});

export const isDirty = (status: RepoStatus): boolean => status.worktree === "dirty";

/** Ahead, behind or diverged. */
export const isOutOfSync = (status: RepoStatus): boolean =>
  status.worktree !== "missing" && "ahead" in status.sync;

/** Whether anything keeps the checkout from being present, clean, pushed and up to date. */
export const needsAttention = (status: RepoStatus): boolean =>
  status.worktree !== "clean" ||
  status.sync.state !== "up-to-date" ||
  status.untracked > 0 ||
  status.unpushed.length > 0 ||
  status.warnings.length > 0;
