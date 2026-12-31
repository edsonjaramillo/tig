import { Effect, FileSystem, Path, Schema } from "effect";

class ConfigWriteError extends Schema.TaggedError<
  ConfigWriteError,
  { readonly brand: unique symbol }
>()("ConfigWriteError", { message: Schema.String }) {}

/**
 * Writes the config, creating it and its directory if needed. Replaces an existing file in one
 * step, keeping its permissions and following symlinks. Refuses if the file no longer contains
 * `previous`, the text the change is based on; `undefined` if there was no file.
 */
export const writeConfig = Effect.fnUntraced(
  function* ({
    file,
    previous,
    text,
  }: {
    readonly file: string;
    readonly previous: string | undefined;
    readonly text: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (previous === undefined) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      // "wx" refuses a file created in the meantime.
      return yield* fs.writeFileString(file, text, { flag: "wx", mode: 0o600 });
    }
    const target = yield* fs.realPath(file);
    const { mode } = yield* fs.stat(target);
    // Like git, write the draft to a lock file, so of several processes only one can replace it.
    const draft = `${target}.lock`;
    yield* fs.writeFileString(draft, "", { flag: "wx" }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () =>
          ConfigWriteError.make({
            message: `another twig is changing it; if not, delete ${draft} and try again`,
          }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* fs.writeFileString(draft, text);
      yield* fs.chmod(draft, mode & 0o777);
      if ((yield* fs.readFileString(target)) !== previous) {
        return yield* ConfigWriteError.make({ message: "it changed in the meantime; try again" });
      }
      yield* fs.rename(draft, target);
    }).pipe(Effect.onError(() => Effect.ignore(fs.remove(draft))));
  },
  // An interruption must not leave the lock behind.
  Effect.uninterruptible,
  (effect, { file }) =>
    Effect.mapError(effect, (error) =>
      ConfigWriteError.make({ message: `${file}: can't write the file: ${error.message}` }),
    ),
);
