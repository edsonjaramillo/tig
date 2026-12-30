import { BunServices } from "@effect/platform-bun";
import { message, text as plain } from "@optique/core/message";
import { Effect, Layer, Result } from "effect";

import { parseConfig, readIfExists } from "./config/load";
import { envVar, locateConfig } from "./config/path";
import { displayName, selectRepos } from "./keep/select";
import { tildePath } from "./output/path";
import { GitHubAccount, layer as GitHubLayer } from "./services/github";

/** The value of `--config` in a command line that is still being typed. */
const configFlag = (words: ReadonlyArray<string>): string | undefined => {
  const index = words.findIndex((word) => word === "--config" || word.startsWith("--config="));
  const word = words[index];
  return word === "--config" ? words[index + 1] : word?.slice("--config=".length);
};

/** Whether the word after `words` is something other than the name of a repo. */
const expectsOther = (words: ReadonlyArray<string>): boolean =>
  // The command of `keep run`.
  words.includes("--") ||
  ["--config", "--jobs", "--hook-timeout"].includes(words.at(-1) ?? "") ||
  (words[words.indexOf("keep") + 1] === "hooks" &&
    !words.some((word) => word === "post-clone" || word === "post-pull"));

/** Kept repos that match `prefix` and aren't among `words`, the arguments before it. */
export const completeRepos = Effect.fnUntraced(function* ({
  prefix,
  words,
}: {
  readonly prefix: string;
  readonly words: ReadonlyArray<string>;
}) {
  if (expectsOther(words)) {
    return [];
  }
  const { path } = yield* locateConfig(configFlag(words));
  // Not loadConfig: its warnings would end up in the middle of the prompt.
  const { keep } = yield* parseConfig((yield* readIfExists(path)) ?? "", path);
  const home = yield* envVar("HOME");
  // Skip `keep <command>`, which could also be the names of repos.
  const given = new Set(
    words
      .slice(words.indexOf("keep") + 2)
      .flatMap((word) => Result.getOrElse(selectRepos({ repos: keep, names: [word] }), () => [])),
  );
  return keep.flatMap((repo) => {
    const name = displayName(keep)(repo);
    const short = repo.name.split("/")[1] ?? name;
    const isUnique = Result.isSuccess(selectRepos({ repos: keep, names: [short] }));
    const text = name.startsWith(prefix)
      ? name
      : isUnique && short.startsWith(prefix)
        ? short
        : undefined;
    return text === undefined || given.has(repo)
      ? []
      : [
          {
            kind: "literal" as const,
            text,
            description: message`${tildePath({ path: repo.destination, home })}`,
          },
        ];
  });
});

/** Completes repo names in the command line this process was asked to complete. */
export const suggestRepos = (prefix: string) =>
  Effect.runPromise(
    completeRepos({ prefix, words: process.argv.slice(2, -1) }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );

/** The account's own repos that match `prefix`, by full name or by the name alone. */
export const completeOwnRepos = Effect.fnUntraced(function* (prefix: string) {
  const github = yield* GitHubAccount;
  return (yield* github.ownRepos).flatMap(({ name, description }) => {
    const text = [name, name.slice(name.lastIndexOf("/") + 1)].find((candidate) =>
      candidate.startsWith(prefix),
    );
    return text === undefined
      ? []
      : [
          {
            kind: "literal" as const,
            text,
            // Not as a value in a message, which would be quoted.
            ...(description !== "" && { description: [plain(description)] }),
          },
        ];
  });
});

/** Suggests nothing if GitHub can't be asked: an error would end up in the middle of the prompt. */
export const suggestOwnRepos = (prefix: string) =>
  Effect.runPromise(
    completeOwnRepos(prefix).pipe(
      Effect.provide(GitHubLayer.pipe(Layer.provideMerge(BunServices.layer))),
      Effect.catchCause(() => Effect.succeed([])),
    ),
  );
