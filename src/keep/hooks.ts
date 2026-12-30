import { Duration, Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { UNSET_GIT_ENV } from "../services/git";
import type { KeptRepo } from "./resolve";

export interface HookRun {
  readonly command: string;
  /** What the hook wrote to stdout and stderr. */
  readonly output: string;
  /** Why it failed; `undefined` if it succeeded. */
  readonly problem: string | undefined;
}

const runHook = Effect.fnUntraced(function* ({
  command,
  cwd,
  env,
  timeout,
}: {
  readonly command: string;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly timeout: number | undefined;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Collected outside the effect, so a timeout doesn't lose it.
  const output: Array<string> = [];
  const exit = spawner
    .spawn(
      // The outer shell sends both outputs to one pipe, which keeps them in order.
      ChildProcess.make("sh", ["-c", 'exec sh -c "$1" 2>&1', "sh", command], {
        cwd,
        env,
        extendEnv: true,
        stdin: "ignore",
        stderr: "ignore",
        // Applies to the whole process group, so children of the hook end too.
        forceKillAfter: "5 seconds",
      }),
    )
    .pipe(
      Effect.flatMap((handle) =>
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach((text) => Effect.sync(() => output.push(text))),
          Effect.andThen(handle.exitStatus),
        ),
      ),
      Effect.scoped,
      Effect.map((status) => {
        if (status._tag === "Signaled") {
          return `was killed by ${status.signal}`;
        }
        return status.code === 0 ? undefined : `exited with code ${status.code}`;
      }),
      Effect.catch((error) => Effect.succeed(`can't run: ${error.message}`)),
    );
  const problem = yield* timeout === undefined
    ? exit
    : exit.pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(timeout),
          orElse: () => Effect.succeed(`timed out after ${timeout}s`),
        }),
      );
  return { command, output: output.join(""), problem } satisfies HookRun;
});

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
  const env = {
    ...UNSET_GIT_ENV,
    TIG_REPO_NAME: repo.name,
    TIG_DESTINATION: repo.destination,
    TIG_DEFAULT_BRANCH: defaultBranch ?? "",
  };
  const runs: Array<HookRun> = [];
  for (const command of hooks) {
    yield* onStep(command);
    const run = yield* runHook({ command, cwd: repo.destination, env, timeout });
    runs.push(run);
    if (run.problem !== undefined) {
      break;
    }
  }
  return runs;
});
