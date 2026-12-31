import { BunServices } from "@effect/platform-bun";
import { message, text as plain } from "@optique/core/message";
import { Effect, Layer, Result } from "effect";

import { parseConfig, readIfExists } from "./config/load";
import { envVar, locateConfig } from "./config/path";
import { displayName, selectRepos } from "./keep/select";
import { tildePath } from "./output/path";
import { Git, layer as GitLayer } from "./services/git";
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

const LOCAL = "refs/heads/";
const ORIGIN = "refs/remotes/origin/";
const TAG = "refs/tags/";

/** Not as a value in a message, which would be quoted. */
const suggestion = (text: string, description: string) => ({
  kind: "literal" as const,
  text,
  description: [plain(description)],
});

/** Branches that a new worktree of the repo at `dir` can check out, newest first. */
const completeBranches = Effect.fnUntraced(function* (dir: string, prefix: string) {
  const refs = yield* (yield* Git).refs(dir);
  const names = new Set(refs.map(({ name }) => name));
  return refs.flatMap(({ name, checkedOut, age }) => {
    const isLocal = name.startsWith(LOCAL);
    const text = name.slice((isLocal ? LOCAL : ORIGIN).length);
    return name.startsWith(TAG) ||
      checkedOut ||
      (!isLocal && names.has(`${LOCAL}${text}`)) ||
      !text.startsWith(prefix)
      ? []
      : [suggestion(text, `${isLocal ? "local" : "on origin"}, ${age}`)];
  });
});

/** Branches, `origin/...` branches and tags of the repo at `dir`, newest first. */
export const completeRefs = Effect.fnUntraced(function* (dir: string, prefix: string) {
  const refs = yield* (yield* Git).refs(dir);
  return refs.flatMap(({ name, age }) => {
    const [text, place] = name.startsWith(LOCAL)
      ? [name.slice(LOCAL.length), "local"]
      : name.startsWith(TAG)
        ? [name.slice(TAG.length), "tag"]
        : [name.slice("refs/remotes/".length), "on origin"];
    return text.startsWith(prefix) ? [suggestion(text, `${place}, ${age}`)] : [];
  });
});

/** Completes the first argument of `worktree add`, given the `words` before it. */
export const completeWorktreeTargets = Effect.fnUntraced(function* ({
  dir,
  prefix,
  words,
}: {
  readonly dir: string;
  readonly prefix: string;
  readonly words: ReadonlyArray<string>;
}) {
  if (["--from", "--config"].includes(words.at(-1) ?? "")) {
    return [];
  }
  // Short options can be combined, as in -nd.
  const isDetached = words.some((word) => word === "--detach" || /^-\w*d/.test(word));
  return yield* isDetached ? completeRefs(dir, prefix) : completeBranches(dir, prefix);
});

/** Completes the argument of `worktree remove`: branches, or paths of worktrees without one. */
export const completeLinkedWorktrees = Effect.fnUntraced(function* ({
  dir,
  prefix,
  words,
}: {
  readonly dir: string;
  readonly prefix: string;
  readonly words: ReadonlyArray<string>;
}) {
  if (words.at(-1) === "--config") {
    return [];
  }
  const home = yield* envVar("HOME");
  // The first one is the main worktree, which can't be removed.
  const linked = (yield* (yield* Git).worktrees(dir)).slice(1);
  return linked.flatMap(({ path, branch }) => {
    const text = branch ?? path;
    return text.startsWith(prefix)
      ? [suggestion(text, branch === undefined ? "detached" : tildePath({ path, home }))]
      : [];
  });
});

const GitLive = GitLayer.pipe(Layer.provideMerge(BunServices.layer));

/** Suggests nothing on errors, such as outside a repo. */
export const suggestRefs = (prefix: string) =>
  Effect.runPromise(
    completeRefs(process.cwd(), prefix).pipe(
      Effect.provide(GitLive),
      Effect.catchCause(() => Effect.succeed([])),
    ),
  );

/** Suggests nothing on errors, such as outside a repo. */
export const suggestWorktreeTargets = (prefix: string) =>
  Effect.runPromise(
    completeWorktreeTargets({
      dir: process.cwd(),
      prefix,
      words: process.argv.slice(2, -1),
    }).pipe(
      Effect.provide(GitLive),
      Effect.catchCause(() => Effect.succeed([])),
    ),
  );

/** Suggests nothing on errors, such as outside a repo. */
export const suggestLinkedWorktrees = (prefix: string) =>
  Effect.runPromise(
    completeLinkedWorktrees({
      dir: process.cwd(),
      prefix,
      words: process.argv.slice(2, -1),
    }).pipe(
      Effect.provide(GitLive),
      Effect.catchCause(() => Effect.succeed([])),
    ),
  );
