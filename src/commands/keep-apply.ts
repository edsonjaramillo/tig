import { Console, Effect } from "effect";

import { envVar } from "../config/path";
import { applyRepo } from "../keep/apply";
import type { Report } from "../keep/apply";
import type { HookKind, Operation } from "../keep/plan";
import type { KeptRepo } from "../keep/resolve";
import { makeColors, styleTable } from "../output/color";
import { printJson } from "../output/json";
import { tildePath } from "../output/path";
import { makeProgress } from "../output/progress";
import { formatSummary } from "../output/summary";
import { formatTable, oneLine } from "../output/table";
import { AlreadyReported } from "./failure";
import { selectKept } from "./select-kept";

/** Outcomes that are only counted, unless something else about the repo needs attention. */
const QUIET: ReadonlySet<Report["outcome"]> = new Set([
  "present",
  "up-to-date",
  "no hooks",
  "would fetch",
]);

type ApplyCommand =
  | { readonly command: "keep clone" | "keep pull" | "keep sync"; readonly noHooks: boolean }
  | { readonly command: "keep hooks"; readonly kind: HookKind };

const operationOf = (options: ApplyCommand): Operation => {
  switch (options.command) {
    case "keep clone":
      return { type: "clone", noHooks: options.noHooks };
    case "keep pull":
      return { type: "pull", noHooks: options.noHooks };
    case "keep sync":
      return { type: "sync", noHooks: options.noHooks };
    case "keep hooks":
      return { type: "hooks", kind: options.kind };
  }
};

/** For JSON, which lists every repo even after an interruption. */
const NOT_STARTED: Report = {
  outcome: "interrupted",
  notes: ["not started"],
  warnings: [],
  hookRuns: [],
  retry: undefined,
};

interface Result {
  readonly repo: KeptRepo;
  readonly name: string;
  readonly report: Report;
}

/** Prints hook output to stderr, then the table and summary. */
const printResults = Effect.fnUntraced(function* (
  results: ReadonlyArray<Result>,
  options: { readonly verbose: boolean; readonly all: boolean },
) {
  const home = yield* envVar("HOME");
  // In the order the summary shows them.
  const counts: Record<Report["outcome"], number> = {
    cloned: 0,
    pulled: 0,
    "hooks ran": 0,
    "would clone": 0,
    "would pull": 0,
    "would run hooks": 0,
    skipped: 0,
    failed: 0,
    interrupted: 0,
    present: 0,
    "up-to-date": 0,
    "no hooks": 0,
    "would fetch": 0,
  };
  const rows: Array<ReadonlyArray<string>> = [];
  for (const { repo, name, report } of results) {
    const { outcome, notes, warnings, hookRuns, retry } = report;
    counts[outcome]++;
    for (const { command, output, problem } of hookRuns) {
      if (problem !== undefined || options.verbose) {
        const title = `${name}: ${command}${problem === undefined ? "" : ` (${problem})`}`;
        yield* Console.error(`==> ${title}\n${output.trimEnd()}`.trimEnd());
      }
    }
    if (options.all || warnings.length > 0 || !QUIET.has(outcome)) {
      const hint = retry === undefined ? [] : [`retry with \`twig keep hooks ${retry} ${name}\``];
      const target =
        outcome === "would clone" ? [`into ${tildePath({ path: repo.destination, home })}`] : [];
      rows.push([name, outcome, oneLine([...target, ...notes, ...warnings, ...hint].join("; "))]);
    }
  }

  const colors = makeColors({ stream: process.stdout, env: process.env });
  if (rows.length > 0) {
    yield* Console.log(
      formatTable({
        rows: [["REPO", "RESULT", "NOTE"], ...rows],
        style: styleTable({ colors, stateColumns: [1] }),
      }),
    );
  }
  yield* Console.log(formatSummary({ counts, colors }));
});

/** Runs `keep clone`, `keep pull`, `keep sync` or `keep hooks`. */
export const keepApply = Effect.fnUntraced(function* (
  options: ApplyCommand & {
    readonly config: string | undefined;
    readonly names: ReadonlyArray<string>;
    readonly jobs: number;
    readonly dryRun: boolean;
    readonly verbose: boolean;
    readonly hookTimeout: number | undefined;
    readonly all: boolean;
    readonly json: boolean;
  },
) {
  const { repos, nameOf, identify } = yield* selectKept(options);
  if (repos.length === 0 && !options.json) {
    return;
  }

  const { dryRun, hookTimeout } = options;
  const operation = operationOf(options);
  // By repo. Repos that are still being worked on count as interrupted.
  const reports = new Map<KeptRepo, Report>();
  const print = Effect.suspend(() => {
    if (options.json) {
      return printJson(
        repos.map((repo) => ({ ...identify(repo), ...(reports.get(repo) ?? NOT_STARTED) })),
      );
    }
    const results = repos.flatMap((repo) => {
      const report = reports.get(repo);
      return report === undefined ? [] : [{ repo, name: nameOf(repo), report }];
    });
    return printResults(results, options);
  });

  yield* Effect.gen(function* () {
    const progress = yield* makeProgress(process.stderr, repos.length);
    yield* Effect.forEach(
      repos,
      Effect.fnUntraced(function* (repo) {
        const name = nameOf(repo);
        const onStep = (step: string, retry?: HookKind) => {
          reports.set(repo, {
            outcome: "interrupted",
            notes: [`during: ${step}`],
            warnings: [],
            hookRuns: [],
            retry,
          });
          return progress.update(name, step);
        };
        const report = yield* applyRepo(repo, { operation, dryRun, hookTimeout, onStep });
        reports.set(repo, report);
        yield* progress.finish(name);
      }),
      { concurrency: options.jobs, discard: true },
    );
  }).pipe(
    Effect.scoped,
    // Later runs won't mention hooks that failed or didn't finish, so say so now.
    Effect.onInterrupt(() => print),
  );

  yield* print;
  if ([...reports.values()].some(({ outcome }) => outcome === "failed")) {
    return yield* AlreadyReported.make();
  }
});
