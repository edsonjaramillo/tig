import { Console, Effect, Path } from "effect";

import { Git } from "../services/git";
import { checkOut, describeOrphans, readHead, requireNoOperation } from "./branch-checkout";
import type { Head } from "./branch-checkout";
import {
  fetchStart,
  findLocalBranch,
  findOriginBranch,
  isDeletedOnOrigin,
  requireBranchName,
  resolveStart,
} from "./branch-lookup";
import { CommandError } from "./failure";

interface Options {
  readonly name: string;
  readonly from: string | undefined;
  readonly noSwitch: boolean;
  readonly noFetch: boolean;
  readonly dryRun: boolean;
}

/** Warns about unpushed commits that a new branch at `commit` doesn't have. */
const describeMissing = Effect.fnUntraced(function* (dir: string, head: Head, commit: string) {
  const git = yield* Git;
  const count = head.commit === undefined ? 0 : yield* git.countUnpushed(dir, commit);
  if (count === 0) {
    return undefined;
  }
  const current = head.branch ?? "HEAD";
  const [commits, are, them] =
    count === 1 ? ["commit", "isn't", "it"] : ["commits", "aren't", "them"];
  return `${current} has ${count} unpushed ${commits} that ${are} in this branch; use --from HEAD to include ${them}`;
});

/** Creates a branch and switches to it, keeping uncommitted changes. */
export const branchCreate = Effect.fnUntraced(function* (options: Options) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const { name, from, noSwitch, noFetch, dryRun } = options;
  const dir = path.resolve(".");
  yield* requireBranchName(dir, name);

  const rejectExisting = (place: string) =>
    CommandError.make({
      message: `${name} already exists ${place}; switch to it with: twig branch switch ${name}`,
    });
  // The current branch doesn't exist yet if it has no commits.
  if ((yield* findLocalBranch(dir, name)) !== undefined) {
    return yield* rejectExisting("locally");
  }
  if (!noSwitch) {
    // Fails in a bare repo.
    yield* git.topLevel(dir);
    yield* requireNoOperation(dir, "switch");
  }

  const hasOrigin = (yield* git.originUrls(dir)).length > 0;
  if (!hasOrigin && from === undefined) {
    return yield* CommandError.make({
      message: "there is no origin to start from; pass a starting point with --from",
    });
  }
  const canFetch = hasOrigin && !noFetch && !dryRun;
  if (canFetch) {
    yield* fetchStart(dir, from);
  }
  // The name of a branch that was deleted on origin is free again.
  if (
    (yield* findOriginBranch(dir, name, canFetch)) !== undefined &&
    !(yield* isDeletedOnOrigin(dir, name, canFetch))
  ) {
    return yield* rejectExisting("on origin");
  }

  const { startPoint, commit, shown } = yield* resolveStart(dir, from, canFetch);
  const [{ hash, age }, head] = yield* Effect.all(
    [git.describeCommit(dir, commit), readHead(dir)],
    {
      concurrency: "unbounded",
    },
  );
  const summary = `branch ${name} from ${shown} at ${hash}${noFetch || dryRun ? `, from ${age}` : ""}`;
  // Before switching, because these are about the current HEAD.
  const orphans = noSwitch ? undefined : yield* describeOrphans(dir, head, commit);
  const warning = orphans ?? (yield* describeMissing(dir, head, commit));

  if (!noSwitch) {
    const start = { kind: "new", branch: name, startPoint } as const;
    yield* checkOut(dir, { head, start, commit, dryRun });
  } else if (!dryRun) {
    yield* git.createBranch(dir, { branch: name, startPoint });
  }
  yield* Console.error(`${dryRun ? "would create" : "created"} ${summary}`);
  if (warning !== undefined) {
    yield* Console.error(warning);
  }
});
