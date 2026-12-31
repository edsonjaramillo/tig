import { isDeepStrictEqual } from "node:util";

import { Console, Effect, FileSystem, Result } from "effect";

import { parseConfig, readIfExists } from "../config/load";
import { envVar, locateConfig } from "../config/path";
import { removeEntries } from "../config/remove";
import { writeConfig } from "../config/write";
import { displayName, selectRepos } from "../keep/select";
import { tildePath } from "../output/path";
import { CommandError } from "./failure";

/** Takes repos off the keep list, never touching their checkouts. */
export const keepRemove = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  /** At least one, because no names would select every repo. */
  readonly names: ReadonlyArray<string>;
}) {
  const { path: file } = yield* locateConfig(options.config);
  const previous = yield* readIfExists(file);
  const text = previous ?? "";
  const { keep } = yield* parseConfig(text, file);
  const selected = selectRepos({ repos: keep, names: options.names });
  if (Result.isFailure(selected)) {
    return yield* CommandError.make({ message: selected.failure.join("\n") });
  }
  const removed = new Set(selected.success);
  const nameOf = displayName(keep);

  const updated = removeEntries({
    text,
    indexes: keep.flatMap((repo, index) => (removed.has(repo) ? [index] : [])),
  });
  // Another entry may use an anchor of one that is gone, for example.
  const result =
    updated === undefined
      ? undefined
      : yield* parseConfig(updated, file).pipe(Effect.orElseSucceed(() => undefined));
  const kept = keep.filter((repo) => !removed.has(repo));
  if (updated === undefined || !isDeepStrictEqual(result?.keep, kept)) {
    const names = selected.success.map(nameOf).join(", ");
    return yield* CommandError.make({
      message: `${file}: can't remove ${names} automatically; remove it by hand under keep.repos`,
    });
  }
  yield* writeConfig({ file, previous, text: updated });

  const home = yield* envVar("HOME");
  const fs = yield* FileSystem.FileSystem;
  for (const repo of selected.success) {
    yield* Console.error(`removed ${nameOf(repo)} from ${tildePath({ path: file, home })}`);
    if (yield* fs.exists(repo.destination).pipe(Effect.orElseSucceed(() => false))) {
      yield* Console.error(
        `the checkout at ${tildePath({ path: repo.destination, home })} is still there`,
      );
    }
  }
});
