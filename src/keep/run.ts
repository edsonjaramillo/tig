import { Effect } from "effect";

import { defaultBranchOf, inspectCheckout } from "./checkout";
import { runInCheckout } from "./command";
import type { KeptRepo } from "./resolve";

export interface RunReport {
  readonly outcome: "ran" | "would run" | "skipped" | "failed" | "interrupted";
  /** Why the command failed or didn't run. */
  readonly note: string | undefined;
  readonly output: string;
  /** The command's own exit code; `undefined` if it didn't run to completion. */
  readonly exitCode: number | undefined;
}

export const notRun = ({
  outcome,
  note,
}: {
  readonly outcome: RunReport["outcome"];
  readonly note?: string;
}): RunReport => ({
  outcome,
  note,
  output: "",
  exitCode: undefined,
});

/** Runs a command in a repo's checkout, if there is one. Problems end up in the report. */
export const runForRepo = Effect.fnUntraced(
  function* (
    repo: KeptRepo,
    options: { readonly argv: ReadonlyArray<string>; readonly dryRun: boolean },
  ) {
    if ((yield* inspectCheckout(repo)) === undefined) {
      return notRun({ outcome: "skipped", note: "missing" });
    }
    if (options.dryRun) {
      return notRun({ outcome: "would run" });
    }
    // Only used to tell the command about it, so not knowing it is fine.
    const defaultBranch = yield* defaultBranchOf(repo).pipe(Effect.orElseSucceed(() => undefined));
    const { output, problem, exitCode } = yield* runInCheckout({
      repo,
      defaultBranch,
      argv: options.argv,
      timeout: undefined,
    });
    return {
      outcome: problem === undefined ? "ran" : "failed",
      note: problem,
      output,
      exitCode,
    } satisfies RunReport;
  },
  Effect.catch((error) => Effect.succeed(notRun({ outcome: "failed", note: error.message }))),
);
