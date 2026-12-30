import { Effect } from "effect";

/** The parts of a terminal stream that progress needs, e.g. `process.stderr`. */
interface ProgressStream {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly write: (text: string) => boolean;
}

interface Progress {
  /** Shows what `name` is busy with. */
  readonly update: (name: string, step: string) => Effect.Effect<void>;
  /** Counts `name` as done. */
  readonly finish: (name: string) => Effect.Effect<void>;
  /** Hides the line while `print` writes to the terminal. */
  readonly interrupt: (print: Effect.Effect<void>) => Effect.Effect<void>;
}

const CLEAR_LINE = "\r\u001B[2K";

/**
 * Keeps one line up to date, e.g. `3/14 me/alpha: fetching`, and erases it when the scope closes.
 * Writes nothing unless the stream is a terminal.
 */
export const makeProgress = Effect.fnUntraced(function* (stream: ProgressStream, total: number) {
  if (stream.isTTY !== true) {
    return {
      update: () => Effect.void,
      finish: () => Effect.void,
      interrupt: (print) => print,
    } satisfies Progress;
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => stream.write(CLEAR_LINE)));
  const active = new Map<string, string>();
  let done = 0;
  const render = () => {
    const steps = [...active].map(([name, step]) => `${name}: ${step}`);
    const line = `${done}/${total} ${steps.join(" · ")}`.replaceAll(/\s+/g, " ");
    // A line that wraps can't be erased. Some terminals report a width of 0.
    stream.write(CLEAR_LINE + line.slice(0, (stream.columns || 80) - 1));
  };
  return {
    update: (name, step) =>
      Effect.sync(() => {
        active.set(name, step);
        render();
      }),
    finish: (name) =>
      Effect.sync(() => {
        active.delete(name);
        done++;
        render();
      }),
    interrupt: (print) =>
      Effect.sync(() => stream.write(CLEAR_LINE)).pipe(
        Effect.andThen(print),
        Effect.andThen(Effect.sync(render)),
      ),
  } satisfies Progress;
});
