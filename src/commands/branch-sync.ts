import { Console, Effect, Path } from "effect";

import { Git } from "../services/git";
import { originBranchOf, requireSyncable, syncCheckout } from "../sync/apply";
import { describeStep } from "../sync/plan";
import {
  fetchOrigin,
  findDefaultBranch,
  findOriginBranch,
  isDeletedOnOrigin,
} from "./branch-lookup";
import { CommandError } from "./failure";

interface Options {
  readonly base: boolean;
  readonly noFetch: boolean;
  readonly dryRun: boolean;
}

/** Whether the upstream was fetched before, but is gone from origin now. */
const checkUpstreamDeleted = Effect.fnUntraced(function* (dir: string, branch: string) {
  const upstream = yield* (yield* Git).upstreamOf(dir, branch);
  const name = upstream === undefined ? undefined : originBranchOf(upstream);
  return (
    name !== undefined &&
    (yield* findOriginBranch(dir, name, true)) !== undefined &&
    (yield* isDeletedOnOrigin(dir, name, true))
  );
});

/** Fails if the last known default branch is gone from origin, such as after renaming it. */
const requireBaseOnOrigin = Effect.fnUntraced(function* (dir: string, shown: string) {
  if (yield* isDeletedOnOrigin(dir, shown.slice("origin/".length), true)) {
    return yield* CommandError.make({
      message: `${shown}, the last known default branch, no longer exists; run \`git remote set-head origin --auto\` first`,
    });
  }
});

/** Brings the current branch up to date with its upstream, and with the default branch if asked. */
export const branchSync = Effect.fnUntraced(function* (options: Options) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const { noFetch, dryRun } = options;
  const dir = path.resolve(".");
  const { branch } = yield* requireSyncable(dir);

  const hasOrigin = (yield* git.originUrls(dir)).length > 0;
  if (!hasOrigin && options.base) {
    return yield* CommandError.make({ message: "there is no origin to merge from" });
  }
  const canFetch = hasOrigin && !noFetch && !dryRun;
  if (canFetch) {
    yield* fetchOrigin(dir, "merge what was last fetched");
  }
  const isUpstreamDeleted = canFetch && (yield* checkUpstreamDeleted(dir, branch));
  const base = options.base
    ? yield* findDefaultBranch(dir, { canFetch, hasFrom: false })
    : // Only for a hint, so it isn't worth asking origin.
      yield* findDefaultBranch(dir, { canFetch: false, hasFrom: false }).pipe(
        Effect.catchTag("CommandError", () => Effect.undefined),
      );
  if (options.base && canFetch && base !== undefined) {
    yield* requireBaseOnOrigin(dir, base.shown);
  }

  const { steps, behindBase, suggestsBase } = yield* syncCheckout(dir, {
    base,
    mergeBase: options.base,
    isUpstreamDeleted,
    dryRun,
  });
  const asOf = canFetch ? "" : ", as of the last fetch";
  for (const step of steps) {
    yield* Console.error(describeStep({ step, dryRun, asOf }));
  }
  if (base !== undefined && behindBase > 0) {
    const hint = suggestsBase
      ? ""
      : `; merge ${behindBase === 1 ? "it" : "them"} with: twig branch sync --base`;
    yield* Console.error(`${behindBase} behind ${base.shown}${asOf}${hint}`);
  }
});
