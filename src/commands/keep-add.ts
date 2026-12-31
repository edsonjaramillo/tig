import { Console, Effect, FileSystem, Path, Result } from "effect";

import { entryLines, insertEntry } from "../config/insert";
import { parseConfig, readIfExists } from "../config/load";
import { envVar, locateConfig } from "../config/path";
import { writeConfig } from "../config/write";
import { isRemoteUrl, parseRepo, remoteId, toRepoValue, withoutCredentials } from "../keep/remote";
import { relateDestinations } from "../keep/resolve";
import { displayName } from "../keep/select";
import { tildePath } from "../output/path";
import { Git } from "../services/git";
import { CommandError } from "./failure";

/** Reads origin and the root of the checkout that contains `dir`. */
const readCheckout = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git;
  const topLevel = yield* git.topLevel(dir);
  if (yield* git.isLinkedWorktree(dir)) {
    const worktrees = yield* git.worktrees(dir);
    const main = yield* git.mainWorktree(dir, { worktrees, isLinked: true });
    return yield* CommandError.make({
      message: `${topLevel} is a linked worktree, which may not last; add the main one instead: ${main}`,
    });
  }
  const [configured, expanded] = yield* git.originUrls(dir);
  if (configured === undefined || expanded === undefined) {
    return yield* CommandError.make({
      message: `the checkout at ${topLevel} has no origin remote`,
    });
  }
  // Git resolves symlinks; keep the path as given if it is the same directory.
  const isRoot = (yield* fs.realPath(topLevel)) === (yield* fs.realPath(dir));
  return {
    // The user's insteadOf shortcuts, e.g. gh:owner/repo, only make sense expanded.
    source: isRemoteUrl(configured) ? configured : expanded,
    destination: isRoot ? dir : topLevel,
  };
});

/** Finds out what to add: a checkout, or a repo to clone into the current directory. */
const resolveTarget = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.resolve(target);
  const isPath =
    !isRemoteUrl(target) &&
    (path.isAbsolute(target) ||
      /^\.{1,2}(\/|$)/.test(target) ||
      (yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false))));
  if (isPath) {
    return yield* readCheckout(dir);
  }
  const parsed = parseRepo({ repo: withoutCredentials(target), protocol: "https" });
  if (Result.isFailure(parsed)) {
    return yield* CommandError.make({ message: `${parsed.failure}, nor an existing directory` });
  }
  return {
    source: target,
    destination: path.resolve(path.basename(parsed.success.remote.path)),
  };
});

/** Adds a repo to the keep list, without cloning it. */
export const keepAdd = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  readonly target: string | undefined;
}) {
  const { path: file } = yield* locateConfig(options.config);
  const previous = yield* readIfExists(file);
  const text = previous ?? "";
  const { keep, protocol } = yield* parseConfig(text, file);
  const { source, destination } = yield* resolveTarget(options.target ?? ".");

  const repo = toRepoValue({ repo: source, protocol });
  if (repo === undefined) {
    return yield* CommandError.make({ message: "origin is a local path, which can't be kept" });
  }
  const parsed = parseRepo({ repo, protocol });
  if (Result.isFailure(parsed)) {
    return yield* CommandError.make({ message: parsed.failure });
  }

  const home = yield* envVar("HOME");
  const id = remoteId(parsed.success.remote);
  const shown = tildePath({ path: destination, home });
  for (const other of keep) {
    const name = displayName(keep)(other);
    if (other.id === id) {
      return yield* CommandError.make({
        message: `${name} is already kept at ${tildePath({ path: other.destination, home })}`,
      });
    }
    const relation = relateDestinations({ destination, other: other.destination });
    if (relation !== undefined) {
      return yield* CommandError.make({
        message: `can't keep ${id} at ${shown}: it ${relation} the destination of ${name}`,
      });
    }
  }

  const entry = { repo, destination: shown };
  const updated = insertEntry({ text, entry });
  // Unusual YAML, or a $ in the path, could make the entry mean something else.
  const result =
    updated === undefined
      ? undefined
      : yield* parseConfig(updated, file).pipe(Effect.orElseSucceed(() => undefined));
  const added = result?.keep.at(-1);
  if (
    updated === undefined ||
    result?.keep.length !== keep.length + 1 ||
    added?.id !== id ||
    added.destination !== destination
  ) {
    return yield* CommandError.make({
      message: `${file}: can't add this entry automatically; add it by hand under keep.repos:\n${entryLines(entry).join("\n")}`,
    });
  }
  yield* writeConfig({ file, previous, text: updated });

  const name = displayName(result.keep)(added);
  yield* Console.log(`added ${name} at ${shown} to ${tildePath({ path: file, home })}`);
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(destination))) {
    yield* Console.log(`clone it with \`twig keep clone ${name}\``);
  }
});
