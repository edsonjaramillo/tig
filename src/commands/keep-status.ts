import { Console, Effect, Result } from "effect";

import { envVar } from "../config/path";
import { isDirty, isOutOfSync, needsAttention, repoStatus } from "../keep/status";
import type { RepoStatus } from "../keep/status";
import { tildePath } from "../output/path";
import { formatSummary } from "../output/summary";
import { formatTable } from "../output/table";
import { AlreadyReported } from "./failure";
import { selectKept } from "./select-kept";

const oneLine = (text: string): string => text.trim().replaceAll(/\s*\n\s*/g, " ");

/** The BRANCH, WORKTREE, SYNC and NOTE cells. */
const describeStatus = (status: RepoStatus): ReadonlyArray<string> => {
  if (status.worktree === "missing") {
    return ["-", "missing", "-", ""];
  }
  const { branch, worktree, sync, untracked, unpushed, warnings, remarks } = status;
  const notes = [
    ...warnings,
    ...(sync.state === "diverged" ? [`${sync.ahead} ahead, ${sync.behind} behind`] : []),
    ...(untracked > 0 ? [`${untracked} untracked`] : []),
    ...(unpushed.length > 0 ? [`unpushed: ${unpushed.join(", ")}`] : []),
    ...remarks,
  ];
  return [
    branch ?? "(detached)",
    worktree,
    sync.state === "ahead" || sync.state === "behind"
      ? `${sync.state} ${sync[sync.state]}`
      : sync.state,
    oneLine(notes.join("; ")),
  ];
};

export const keepStatus = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  readonly names: ReadonlyArray<string>;
  readonly jobs: number;
  readonly fetch: boolean;
  readonly dirty: boolean;
  readonly outOfSync: boolean;
  readonly all: boolean;
}) {
  const { repos, nameOf } = yield* selectKept(options);
  if (repos.length === 0) {
    return;
  }

  const results = yield* Effect.forEach(
    repos,
    (repo) =>
      Effect.result(repoStatus(repo, options)).pipe(Effect.map((result) => ({ repo, result }))),
    { concurrency: options.jobs },
  );

  const isShown = (status: RepoStatus): boolean =>
    options.dirty || options.outOfSync
      ? (options.dirty && isDirty(status)) || (options.outOfSync && isOutOfSync(status))
      : options.all || needsAttention(status);

  const home = yield* envVar("HOME");
  const counts = { clean: 0, dirty: 0, missing: 0, failed: 0 };
  const rows: Array<ReadonlyArray<string>> = [];
  for (const { repo, result } of results) {
    const start = [nameOf(repo), tildePath({ path: repo.destination, home })];
    if (Result.isFailure(result)) {
      counts.failed++;
      rows.push([...start, "-", "failed", "-", oneLine(result.failure.message)]);
      continue;
    }
    counts[result.success.worktree]++;
    if (isShown(result.success)) {
      rows.push([...start, ...describeStatus(result.success)]);
    }
  }

  if (rows.length > 0) {
    yield* Console.log(
      formatTable([["REPO", "DESTINATION", "BRANCH", "WORKTREE", "SYNC", "NOTE"], ...rows]),
    );
  }
  yield* Console.log(formatSummary(counts));
  if (counts.failed > 0) {
    return yield* AlreadyReported.make();
  }
});
