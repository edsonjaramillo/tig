import { Console, Effect, FileSystem, Result } from "effect";

import { loadConfig } from "../config/load";
import { locateConfig } from "../config/path";
import type { KeptRepo } from "../keep/resolve";
import { displayName, selectRepos } from "../keep/select";
import { CommandError } from "./failure";

/** Loads the config and picks the named repos. Says so on stderr if the keep list is empty. */
export const selectKept = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  readonly names: ReadonlyArray<string>;
}) {
  const { path } = yield* locateConfig(options.config);
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => true)))) {
    return yield* CommandError.make({
      message: `${path}: file not found; create it with \`twig config init\``,
    });
  }
  const { keep } = yield* loadConfig(path);
  if (keep.length === 0 && options.names.length === 0) {
    yield* Console.error(`the keep list is empty; add repos under keep.repos in ${path}`);
  }
  const selected = selectRepos({ repos: keep, names: options.names });
  if (Result.isFailure(selected)) {
    return yield* CommandError.make({ message: selected.failure.join("\n") });
  }
  const nameOf = displayName(keep);
  return {
    repos: selected.success,
    nameOf,
    /** The fields that every command's JSON starts with. */
    identify: (repo: KeptRepo) => ({
      id: repo.id,
      name: nameOf(repo),
      destination: repo.destination,
    }),
  };
});
