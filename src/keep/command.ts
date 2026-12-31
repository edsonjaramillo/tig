import { Duration, Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { UNSET_GIT_ENV } from "../services/git";
import type { KeptRepo } from "./resolve";

interface CommandResult {
  /** What the command wrote to stdout and stderr. */
  readonly output: string;
  /** Why it failed; `undefined` if it succeeded. */
  readonly problem: string | undefined;
  /** `undefined` if it didn't run to completion. */
  readonly exitCode: number | undefined;
}

const notCompleted = (problem: string) => ({ problem, exitCode: undefined });

/** Runs a command in a repo's checkout, without stdin and with the `TWIG_*` variables set. */
export const runInCheckout = Effect.fnUntraced(function* ({
  repo,
  defaultBranch,
  argv,
  timeout,
}: {
  readonly repo: KeptRepo;
  readonly defaultBranch: string | undefined;
  readonly argv: ReadonlyArray<string>;
  /** In seconds. */
  readonly timeout: number | undefined;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Collected outside the effect, so a timeout doesn't lose it.
  const output: Array<string> = [];
  const exit = spawner
    .spawn(
      // The shell sends both outputs to one pipe, which keeps them in order. Redirecting first also
      // captures its own error if the command doesn't exist.
      ChildProcess.make("sh", ["-c", 'exec 2>&1; exec "$@"', "sh", ...argv], {
        cwd: repo.destination,
        env: {
          ...UNSET_GIT_ENV,
          TWIG_REPO_NAME: repo.name,
          TWIG_DESTINATION: repo.destination,
          TWIG_DEFAULT_BRANCH: defaultBranch ?? "",
        },
        extendEnv: true,
        stdin: "ignore",
        stderr: "ignore",
        // Applies to the whole process group, so children of the command end too.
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
          return notCompleted(`was killed by ${status.signal}`);
        }
        const { code } = status;
        return { problem: code === 0 ? undefined : `exited with code ${code}`, exitCode: code };
      }),
      Effect.catch((error) => Effect.succeed(notCompleted(`can't run: ${error.message}`))),
    );
  const result = yield* timeout === undefined
    ? exit
    : exit.pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(timeout),
          orElse: () => Effect.succeed(notCompleted(`timed out after ${timeout}s`)),
        }),
      );
  return { ...result, output: output.join("") } satisfies CommandResult;
});
