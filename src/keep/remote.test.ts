import { expect, it } from "@effect/vitest";
import { Result } from "effect";

import { parseOrigin, parseRepo, remoteId, remoteName } from "./remote";

it.each([
  [
    "Owner/Repo",
    "https",
    "github.com/owner/repo",
    "Owner/Repo",
    "https://github.com/Owner/Repo.git",
  ],
  ["a/b.git", "ssh", "github.com/a/b", "a/b", "git@github.com:a/b.git"],
  ["GitLab.com/a/b", "ssh", "gitlab.com/a/b", "a/b", "git@gitlab.com:a/b.git"],
  ["git@github.com:a/b.git", "https", "github.com/a/b", "a/b", undefined],
  ["https://user:token@github.com/a/b/", "ssh", "github.com/a/b", "a/b", undefined],
  ["ssh://git@GitHub.com:22/a/b.git", "https", "github.com/a/b", "a/b", undefined],
  [
    "https://gitlab.com/group/sub/repo.git",
    "https",
    "gitlab.com/group/sub/repo",
    "sub/repo",
    undefined,
  ],
  ["file:///tmp/a/b.git", "https", "/tmp/a/b", "a/b", undefined],
] as const)("parses %s over %s", (repo, protocol, id, name, cloneUrl) => {
  const { remote, cloneUrl: actual } = Result.getOrThrow(parseRepo({ repo, protocol }));
  expect(remoteId(remote)).toBe(id);
  expect(remoteName(remote)).toBe(name);
  // Full URLs are used exactly as written.
  expect(actual).toBe(cloneUrl ?? repo);
});

it.each([
  "repo",
  "a/b/c/d",
  "a//b",
  "a/b c",
  "../b",
  "github.com:a/b",
  "https://github.com/",
  "https://github.com/a",
])("rejects %s", (repo) => {
  expect(Result.isFailure(parseRepo({ repo, protocol: "https" }))).toBe(true);
});

it.each([
  ["git@github.com:a/b.git", "github.com/a/b", "ssh"],
  ["GitHub.com:A/b.git", "github.com/a/b", "ssh"],
  ["https://user:token@github.com/a/b", "github.com/a/b", "https"],
])("parses origin %s", (url, id, protocol) => {
  const origin = parseOrigin(url);
  expect(origin && [remoteId(origin.remote), origin.protocol]).toEqual([id, protocol]);
});

it("doesn't take a local path for a remote", () => {
  expect(parseOrigin("/tmp/a/b.git")).toBeUndefined();
});
