import { Effect, FileSystem, Path, Schema } from "effect";

import { Git } from "../services/git";
import { parseOrigin, remoteId } from "./remote";
import type { KeptRepo } from "./resolve";

class CheckoutError extends Schema.TaggedError<CheckoutError, { readonly brand: unique symbol }>()(
  "CheckoutError",
  { message: Schema.String },
) {}

interface Checkout {
  /** Set if origin uses another protocol than the config asks for. */
  readonly protocolNote: string | undefined;
}

/**
 * Looks at a repo's destination without using the network. Returns `undefined` if nothing is there,
 * and fails if something other than a checkout of the repo is.
 */
export const inspectCheckout = Effect.fnUntraced(function* (repo: KeptRepo) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Git;
  const { destination } = repo;

  const info = yield* fs.stat(destination).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  if (info === undefined) {
    return undefined;
  }
  if (info.type !== "Directory") {
    return yield* CheckoutError.make({ message: "destination is not a directory" });
  }
  // Without its own .git, git would look for a repo in the parent directories.
  if (!(yield* fs.exists(path.join(destination, ".git")))) {
    return yield* CheckoutError.make({ message: "destination is not a git checkout" });
  }
  const topLevel = yield* git.topLevel(destination);
  if ((yield* fs.realPath(topLevel)) !== (yield* fs.realPath(destination))) {
    return yield* CheckoutError.make({ message: `destination belongs to the repo at ${topLevel}` });
  }

  const urls = yield* git.originUrls(destination);
  if (urls.length === 0) {
    return yield* CheckoutError.make({ message: "checkout has no origin remote" });
  }
  const origins = urls.map(parseOrigin).filter((origin) => origin !== undefined);
  const origin = origins.find(({ remote }) => remoteId(remote) === repo.id);
  if (origin === undefined) {
    // Name the ID, not the URL, which may contain credentials.
    const [other] = origins;
    const actual = other === undefined ? "something else" : remoteId(other.remote);
    return yield* CheckoutError.make({ message: `origin is ${actual}, expected ${repo.id}` });
  }

  const expected = parseOrigin(repo.cloneUrl)?.protocol;
  return {
    protocolNote:
      expected === undefined || origin.protocol === expected
        ? undefined
        : `origin uses ${origin.protocol}, config says ${expected}`,
  } satisfies Checkout;
});

/** The configured branch, or else the default branch of origin as last recorded locally. */
export const defaultBranchOf = Effect.fnUntraced(function* (repo: KeptRepo) {
  const git = yield* Git;
  return repo.branch ?? (yield* git.originHead(repo.destination));
});

/** Fetches, and reports what changed about the remote's default branch. */
export const refreshCheckout = Effect.fnUntraced(function* ({ destination, branch }: KeptRepo) {
  const git = yield* Git;
  if (branch !== undefined) {
    yield* git.fetch(destination);
    return [];
  }
  // Read first, because fetching can update it too.
  const before = yield* git.originHead(destination);
  const isRefreshed = yield* git.fetchWithHead(destination);
  let after = yield* git.originHead(destination);
  // If it's still unknown, asking for it explains why.
  if (!isRefreshed || after === undefined) {
    // The remote may have no default branch, e.g. when it is empty, so this isn't fatal.
    const problem = yield* git.refreshOriginHead(destination).pipe(
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(error.message)),
    );
    if (problem !== undefined) {
      return [`can't refresh the default branch: ${problem}`];
    }
    after = yield* git.originHead(destination);
  }
  return before !== undefined && after !== undefined && before !== after
    ? [`default branch renamed: ${before} -> ${after}`]
    : [];
});
