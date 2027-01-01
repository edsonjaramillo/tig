import { Console, Effect, Stream } from "effect";

import type { KeptRepo } from "../keep/resolve";
import { notRun, runForRepo } from "../keep/run";
import type { RunReport } from "../keep/run";
import { makeColors } from "../output/color";
import { printJson } from "../output/json";
import { makeProgress } from "../output/progress";
import { formatSummary } from "../output/summary";
import { oneLine } from "../output/table";
import { AlreadyReported } from "./failure";
import { selectKept } from "./select-kept";

/** A title, and below it the command's output. */
const formatReport = (name: string, report: RunReport, command: string): string => {
  const { outcome, note, output } = report;
  const remark = {
    ran: undefined,
    "would run": `would run: ${command}`,
    skipped: `skipped: ${note}`,
    failed: note,
    interrupted: "interrupted",
  }[outcome];
  const title = remark === undefined ? name : `${name} (${oneLine(remark)})`;
  return `==> ${title}\n${output.trimEnd()}`.trimEnd();
};

export const keepRun = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  readonly names: ReadonlyArray<string>;
  readonly words: ReadonlyArray<string>;
  readonly shell: boolean;
  readonly dryRun: boolean;
  readonly jobs: number;
  readonly all: boolean;
  readonly json: boolean;
}) {
  const { repos, nameOf, identify } = yield* selectKept(options);
  if (repos.length === 0 && !options.json) {
    return;
  }

  const command = options.words.join(" ");
  const argv = options.shell ? ["sh", "-c", command] : options.words;
  // By repo. Repos that are still being worked on count as interrupted.
  const reports = new Map<KeptRepo, RunReport>();
  const printed = new Set<KeptRepo>();
  const print = (repo: KeptRepo) =>
    Effect.suspend(() => {
      const report = reports.get(repo);
      if (options.json || report === undefined || printed.has(repo)) {
        return Effect.void;
      }
      printed.add(repo);
      const quiet = report.outcome === "ran" && report.output.trim() === "";
      return quiet && !options.all
        ? Effect.void
        : Console.log(formatReport(nameOf(repo), report, command));
    });
  const printSummary = Effect.suspend(() => {
    if (options.json) {
      return printJson(
        repos.map((repo) => ({
          ...identify(repo),
          ...(reports.get(repo) ?? notRun({ outcome: "interrupted", note: "not started" })),
        })),
      );
    }
    const counts = { ran: 0, "would run": 0, skipped: 0, failed: 0, interrupted: 0 };
    for (const { outcome } of reports.values()) {
      counts[outcome]++;
    }
    return Console.log(
      formatSummary({ counts, colors: makeColors({ stream: process.stdout, env: process.env }) }),
    );
  });

  yield* Effect.gen(function* () {
    const progress = yield* makeProgress(process.stderr, repos.length);
    yield* Stream.fromIterable(repos).pipe(
      // Emits in config order, each repo as soon as it and all earlier ones are done.
      Stream.mapEffect(
        Effect.fnUntraced(function* (repo) {
          reports.set(repo, notRun({ outcome: "interrupted" }));
          yield* progress.update(nameOf(repo), command);
          const report = yield* runForRepo(repo, { argv, dryRun: options.dryRun });
          reports.set(repo, report);
          yield* progress.finish(nameOf(repo));
          return repo;
        }),
        { concurrency: options.jobs },
      ),
      Stream.runForEach((repo) => progress.interrupt(print(repo))),
    );
  }).pipe(
    Effect.scoped,
    // Commands may have changed things in repos whose turn to be printed hadn't come yet.
    Effect.onInterrupt(() =>
      Effect.forEach(repos, print, { concurrency: 1, discard: true }).pipe(
        Effect.andThen(printSummary),
      ),
    ),
  );

  yield* printSummary;
  const failed = [...reports.values()].filter(({ outcome }) => outcome === "failed");
  if (failed.length > 0) {
    const completed = [...reports.values()].filter(({ exitCode }) => exitCode !== undefined);
    const exitCode =
      failed.length === 1 && completed.length === 1 ? failed[0]?.exitCode : undefined;
    return yield* exitCode === undefined
      ? AlreadyReported.make()
      : AlreadyReported.make({ exitCode });
  }
});
