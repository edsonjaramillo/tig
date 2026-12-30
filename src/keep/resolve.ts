import { Effect, Path, Result } from "effect";

import { envVar } from "../config/path";
import type { KeepSection } from "../config/schema";
import { parseRepo, remoteId, remoteName } from "./remote";

/** A validated entry of the keep list. */
export interface KeptRepo {
  /** `host/owner/repo` in lowercase; unique in the keep list. */
  readonly id: string;
  /** `owner/repo`; can repeat across hosts. */
  readonly name: string;
  readonly cloneUrl: string;
  /** Absolute path of the checkout. */
  readonly destination: string;
  /** `undefined` means the remote's HEAD branch. */
  readonly branch: string | undefined;
  readonly postClone: ReadonlyArray<string>;
  readonly postPull: ReadonlyArray<string>;
}

interface ResolveProblem {
  /** Relative to `keep.repos`. */
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
}

const VARIABLE = /\$(?:\{([^}]*)\}|(\w+))/g;

/** Expands `$VAR`, `${VAR}` and a leading `~` into a normalized absolute path. */
const expandDestination = Effect.fnUntraced(function* (input: string) {
  const path = yield* Path.Path;
  const values = new Map<string, string>();
  const missing = new Set<string>();
  for (const [, braced, bare] of input.matchAll(VARIABLE)) {
    const name = braced ?? bare ?? "";
    const value = name === "" ? undefined : yield* envVar(name);
    if (value === undefined) {
      missing.add(`$${name}`);
    } else {
      values.set(name, value);
    }
  }
  if (missing.size > 0) {
    return yield* Effect.fail(`undefined or empty environment variable ${[...missing].join(", ")}`);
  }

  let expanded = input.replaceAll(
    VARIABLE,
    (_match, braced?: string, bare?: string) => values.get(braced ?? bare ?? "") ?? "",
  );
  if (expanded === "~" || expanded.startsWith("~/")) {
    const home = yield* envVar("HOME");
    if (home === undefined) {
      return yield* Effect.fail("can't expand ~: $HOME is not set");
    }
    expanded = path.join(home, expanded.slice(1));
  } else if (expanded.startsWith("~")) {
    return yield* Effect.fail("~user paths are not supported");
  }
  if (!path.isAbsolute(expanded)) {
    return yield* Effect.fail(`"${input}" is not an absolute path`);
  }
  // resolve() also drops a trailing slash, unlike normalize().
  return path.resolve(expanded);
});

/**
 * How one destination conflicts with another; `undefined` if it doesn't. Ignores case everywhere, so
 * validity doesn't depend on the filesystem.
 */
export const relateDestinations = ({
  destination,
  other,
}: {
  readonly destination: string;
  readonly other: string;
}): string | undefined => {
  const a = destination.toLowerCase();
  const b = other.toLowerCase();
  if (a === b) {
    return "is the same as";
  }
  if (a.startsWith(b.replace(/\/?$/, "/"))) {
    return "is inside";
  }
  return b.startsWith(a.replace(/\/?$/, "/")) ? "contains" : undefined;
};

/** Turns the `keep:` section into kept repos, collecting every problem. */
export const resolveKeepSection = Effect.fnUntraced(function* (section: KeepSection) {
  const problems: Array<ResolveProblem> = [];
  const repos: Array<KeptRepo> = [];
  const ids = new Map<string, number>();
  const destinations: Array<{ readonly index: number; readonly path: string }> = [];

  for (const [index, entry] of (section.repos ?? []).entries()) {
    const parsed = parseRepo({ repo: entry.repo, protocol: section.protocol ?? "https" });
    if (Result.isFailure(parsed)) {
      problems.push({ path: [index, "repo"], message: parsed.failure });
    }
    const expanded = yield* Effect.result(expandDestination(entry.destination));
    if (Result.isFailure(expanded)) {
      problems.push({ path: [index, "destination"], message: expanded.failure });
    } else {
      for (const other of destinations) {
        const relation = relateDestinations({ destination: expanded.success, other: other.path });
        if (relation !== undefined) {
          problems.push({
            path: [index, "destination"],
            message: `${expanded.success} ${relation} the destination of keep.repos[${other.index}]`,
          });
        }
      }
      destinations.push({ index, path: expanded.success });
    }
    if (Result.isFailure(parsed)) {
      continue;
    }

    const { remote, cloneUrl } = parsed.success;
    const id = remoteId(remote);
    const duplicate = ids.get(id);
    if (duplicate === undefined) {
      ids.set(id, index);
    } else {
      problems.push({
        path: [index, "repo"],
        message: `${id} is already listed as keep.repos[${duplicate}]`,
      });
    }
    if (Result.isFailure(expanded)) {
      continue;
    }
    repos.push({
      id,
      name: remoteName(remote) ?? id,
      cloneUrl,
      destination: expanded.success,
      branch: entry.branch || undefined,
      postClone: entry.post_clone ?? [],
      postPull: entry.post_pull ?? [],
    });
  }
  return { repos, problems };
});
