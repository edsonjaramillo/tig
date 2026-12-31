import { createHash } from "node:crypto";

import { Clock, Effect, FileSystem, Path, Redacted, Schema } from "effect";

import { envVar } from "../config/path";

/** A repo to suggest. */
export const OwnRepo = Schema.Struct({
  /** What `repo clone` takes: `owner/repo`, or `host/owner/repo` outside github.com. */
  name: Schema.String,
  description: Schema.String,
});

type OwnRepo = typeof OwnRepo.Type;

const MAX_AGE_MS = 5 * 60 * 1000;

const CacheFile = Schema.fromJsonString(
  Schema.Struct({ fetchedAt: Schema.Finite, repos: Schema.Array(OwnRepo) }),
);

const cacheDir = Effect.fnUntraced(function* () {
  const path = yield* Path.Path;
  const xdg = yield* envVar("XDG_CACHE_HOME");
  const home = yield* envVar("HOME");
  const base =
    xdg !== undefined && path.isAbsolute(xdg)
      ? xdg
      : home === undefined
        ? undefined
        : path.join(home, ".cache");
  return base === undefined ? undefined : path.join(base, "twig", "repos");
});

/** Reads a cache file; `undefined` if it is missing, broken or too old. */
const readFresh = Effect.fnUntraced(
  function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file);
    const { fetchedAt, repos } = yield* Schema.decodeEffect(CacheFile)(text);
    const age = (yield* Clock.currentTimeMillis) - fetchedAt;
    return age >= 0 && age < MAX_AGE_MS ? repos : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/** Also deletes the expired lists of other accounts and tokens, which may name private repos. */
const write = Effect.fnUntraced(
  function* (dir: string, file: string, repos: ReadonlyArray<OwnRepo>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    for (const name of yield* fs.readDirectory(dir)) {
      const other = path.join(dir, name);
      if ((yield* readFresh(other)) === undefined) {
        yield* fs.remove(other);
      }
    }
    const fetchedAt = yield* Clock.currentTimeMillis;
    const text = yield* Schema.encodeEffect(CacheFile)({ fetchedAt, repos });
    yield* fs.writeFileString(file, text, { mode: 0o600 });
  },
  (effect) => Effect.ignore(effect),
);

/**
 * Runs `fetch`, or returns its recent result for the same token. The token stands for the account:
 * unlike the account's name, it is known without asking GitHub, even if it comes from $GH_TOKEN.
 */
export const cachedRepos = Effect.fnUntraced(function* <E, R>({
  hostname,
  token,
  fetch,
}: {
  readonly hostname: string;
  readonly token: Redacted.Redacted;
  readonly fetch: Effect.Effect<ReadonlyArray<OwnRepo>, E, R>;
}) {
  const path = yield* Path.Path;
  const dir = yield* cacheDir();
  if (dir === undefined) {
    return yield* fetch;
  }
  const key = createHash("sha256")
    .update(`${hostname}\n${Redacted.value(token)}`)
    .digest("hex");
  const file = path.join(dir, `${key}.json`);
  const known = yield* readFresh(file);
  if (known !== undefined) {
    return known;
  }
  const repos = yield* fetch;
  yield* write(dir, file, repos);
  return repos;
});
