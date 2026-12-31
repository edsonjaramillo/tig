import { Effect, Result } from "effect";

import { Git } from "../services/git";
import type { Divergence } from "../services/git";
import { defaultBranchOf, inspectCheckout, refreshCheckout } from "./checkout";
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
  /** Why fetching failed, which leaves the rest as of the last fetch. */
  readonly fetchError: string | undefined;
  /** Things found while checking that need attention. */
  readonly warnings: ReadonlyArray<string>;
  /** Worth mentioning, but no reason to show the repo. */
  readonly remarks: ReadonlyArray<string>;
}

export type RepoStatus = { readonly worktree: "missing" } | PresentStatus;

export const syncFrom = ({ ahead, behind }: Divergence): Sync => {
  if (ahead === 0 && behind === 0) {
    return { state: "up-to-date" };
  }
  if (ahead > 0 && behind > 0) {
    return { state: "diverged", ahead, behind };
  }
  return { state: ahead > 0 ? "ahead" : "behind", ahead, behind };
};

/** How many git processes to run at once for each repo, while others may be checked as well. */
const READS = { concurrency: 3 } as const;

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

  // Everything else is known locally, so it's still worth showing if fetching fails.
  const refreshed = options.fetch
    ? yield* Effect.result(refreshCheckout(repo))
    : Result.succeed([]);
  const fetchError = Result.isFailure(refreshed) ? refreshed.failure.message : undefined;
  const warnings: Array<string> = Result.isSuccess(refreshed) ? [...refreshed.success] : [];
  const remarks = checkout.protocolNote === undefined ? [] : [checkout.protocolNote];
  const [{ branch, hasCommits, dirty, untracked }, defaultBranch, unpushed] = yield* Effect.all(
    [git.status(destination), defaultBranchOf(repo), git.unpushedBranches(destination)],
    READS,
  );

  if (branch === undefined && (yield* git.hasUnbranchedCommits(destination))) {
    warnings.push("commits on a detached HEAD, not on any branch");
  }

  let sync: Sync = { state: "no-upstream" };
  if (defaultBranch !== undefined && branch !== defaultBranch) {
    sync = { state: "off-branch" };
    remarks.unshift(`default branch is ${defaultBranch}`);
  } else if (defaultBranch !== undefined) {
    const divergence = yield* git.divergence(destination, defaultBranch, hasCommits);
    sync = divergence === undefined ? sync : syncFrom(divergence);
  }

  return {
    worktree: dirty ? "dirty" : "clean",
    branch,
    sync,
    untracked,
    unpushed: unpushed.filter((name) => !("ahead" in sync) || name !== branch),
    fetchError,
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
  status.fetchError !== undefined ||
  status.warnings.length > 0;
