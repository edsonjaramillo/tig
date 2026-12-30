import { Effect } from "effect";

import { runInCheckout } from "./command";
import type { KeptRepo } from "./resolve";

export interface HookRun {
  readonly command: string;
  /** What the hook wrote to stdout and stderr. */
  readonly output: string;
  /** Why it failed; `undefined` if it succeeded. */
  readonly problem: string | undefined;
}

/** Runs hooks one at a time in the checkout, stopping after the first failure. */
export const runHooks = Effect.fnUntraced(function* (options: {
  readonly repo: KeptRepo;
  readonly defaultBranch: string | undefined;
  readonly hooks: ReadonlyArray<string>;
  /** In seconds, for each hook. */
  readonly timeout: number | undefined;
  readonly onStep: (step: string) => Effect.Effect<void>;
}) {
  const { repo, defaultBranch, hooks, timeout, onStep } = options;
  const runs: Array<HookRun> = [];
  for (const command of hooks) {
    yield* onStep(command);
    const { output, problem } = yield* runInCheckout({
      repo,
      defaultBranch,
      argv: ["sh", "-c", command],
      timeout,
    });
    runs.push({ command, output, problem });
    if (problem !== undefined) {
      break;
    }
  }
  return runs;
});
