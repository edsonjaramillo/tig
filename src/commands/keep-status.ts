import { Console, Effect, Result } from "effect";

import { envVar } from "../config/path";
import { isDirty, isOutOfSync, needsAttention, repoStatus } from "../keep/status";
import type { RepoStatus } from "../keep/status";
import { makeColors, styleTable } from "../output/color";
import { printJson } from "../output/json";
import { tildePath } from "../output/path";
import { makeProgress } from "../output/progress";
import { formatSummary } from "../output/summary";
import { formatTable, oneLine } from "../output/table";
import { AlreadyReported } from "./failure";
import { selectKept } from "./select-kept";

/** So that JSON has the same fields for every repo, also if it is missing or failed. */
const NO_STATUS = {
  error: undefined,
  worktree: undefined,
  branch: undefined,
  sync: undefined,
  untracked: 0,
  unpushed: [],
  fetchError: undefined,
  warnings: [],
  remarks: [],
};

const isFetchFailed = (status: RepoStatus): boolean =>
  status.worktree !== "missing" && status.fetchError !== undefined;

/** The BRANCH, WORKTREE, SYNC and NOTE cells. */
const describeStatus = (status: RepoStatus): ReadonlyArray<string> => {
  if (status.worktree === "missing") {
    return ["-", "missing", "-", ""];
  }
  const { branch, worktree, sync, untracked, unpushed, fetchError, warnings, remarks } = status;
  const notes = [
    ...(fetchError === undefined ? [] : [`can't fetch: ${fetchError}`]),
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
  readonly json: boolean;
}) {
  const { repos, nameOf, identify } = yield* selectKept(options);
  if (repos.length === 0 && !options.json) {
    return;
  }

  const results = yield* Effect.gen(function* () {
    const progress = yield* makeProgress(process.stderr, repos.length);
    return yield* Effect.forEach(
      repos,
      Effect.fnUntraced(function* (repo) {
        const name = nameOf(repo);
        yield* progress.update(name, options.fetch ? "fetching" : "checking");
        const result = yield* Effect.result(repoStatus(repo, options));
        yield* progress.finish(name);
        return { repo, result };
      }),
      { concurrency: options.jobs },
    );
  }).pipe(Effect.scoped);

  // A failed fetch passes any filter, because the status may be outdated.
  const isShown = (status: RepoStatus): boolean =>
    isFetchFailed(status) ||
    (options.dirty || options.outOfSync
      ? (options.dirty && isDirty(status)) || (options.outOfSync && isOutOfSync(status))
      : options.all || options.json || needsAttention(status));

  const home = yield* envVar("HOME");
  const counts = { clean: 0, dirty: 0, missing: 0, failed: 0 };
  const rows: Array<ReadonlyArray<string>> = [];
  const items: Array<object> = [];
  for (const { repo, result } of results) {
    const start = [nameOf(repo), tildePath({ path: repo.destination, home })];
    if (Result.isFailure(result)) {
      counts.failed++;
      items.push({ ...identify(repo), ...NO_STATUS, error: result.failure.message });
      rows.push([...start, "-", "failed", "-", oneLine(result.failure.message)]);
      continue;
    }
    counts[result.success.worktree]++;
    if (isShown(result.success)) {
      items.push({ ...identify(repo), ...NO_STATUS, ...result.success });
      rows.push([...start, ...describeStatus(result.success)]);
    }
  }

  if (options.json) {
    yield* printJson(items);
  } else {
    const colors = makeColors({ stream: process.stdout, env: process.env });
    if (rows.length > 0) {
      yield* Console.log(
        formatTable({
          rows: [["REPO", "DESTINATION", "BRANCH", "WORKTREE", "SYNC", "NOTE"], ...rows],
          style: styleTable({ colors, stateColumns: [3, 4] }),
        }),
      );
    }
    yield* Console.log(formatSummary({ counts, colors }));
  }
  const hasFetchFailed = results.some(
    ({ result }) => Result.isSuccess(result) && isFetchFailed(result.success),
  );
  if (counts.failed > 0 || hasFetchFailed) {
    return yield* AlreadyReported.make();
  }
});
