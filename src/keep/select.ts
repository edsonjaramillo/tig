import { Result } from "effect";

import type { KeptRepo } from "./resolve";

/** The shortest unambiguous name: `owner/repo`, or the full ID if hosts share that name. */
export const displayName =
  (repos: ReadonlyArray<KeptRepo>) =>
  (repo: KeptRepo): string => {
    const name = repo.name.toLowerCase();
    return repos.some((other) => other.id !== repo.id && other.name.toLowerCase() === name)
      ? repo.id
      : repo.name;
  };

const matchName = (repos: ReadonlyArray<KeptRepo>, input: string): ReadonlyArray<KeptRepo> => {
  const wanted = input.toLowerCase();
  const byId = repos.filter((repo) => repo.id === wanted);
  if (byId.length > 0) {
    return byId;
  }
  return repos.filter((repo) => {
    const name = repo.name.toLowerCase();
    return name === wanted || name.split("/")[1] === wanted;
  });
};

/**
 * Picks repos by `repo`, `owner/repo` or `host/owner/repo`, ignoring case and keeping config order.
 * No names picks everything. Fails with one message per unknown or ambiguous name.
 */
export const selectRepos = ({
  repos,
  names,
}: {
  readonly repos: ReadonlyArray<KeptRepo>;
  readonly names: ReadonlyArray<string>;
}): Result.Result<ReadonlyArray<KeptRepo>, ReadonlyArray<string>> => {
  if (names.length === 0) {
    return Result.succeed(repos);
  }
  const chosen = new Set<KeptRepo>();
  const problems: Array<string> = [];
  for (const name of names) {
    const [match, ...others] = matchName(repos, name);
    if (match === undefined) {
      problems.push(`"${name}" matches no kept repo (see \`twig keep list\`)`);
    } else if (others.length > 0) {
      const options = [match, ...others].map(displayName(repos));
      problems.push(`"${name}" is ambiguous: use one of ${options.join(", ")}`);
    } else {
      chosen.add(match);
    }
  }
  return problems.length > 0
    ? Result.fail(problems)
    : Result.succeed(repos.filter((repo) => chosen.has(repo)));
};
