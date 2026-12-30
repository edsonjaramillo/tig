import { expect, it } from "@effect/vitest";
import { Result } from "effect";

import { parseOrigin, parseRepo, remoteId, remoteName, toRepoValue } from "./remote";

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

it.each([
  ["https://github.com/Me/a.git", "https", "Me/a"],
  ["https://github.com/me/a", "https", "me/a"],
  ["https://github.com/me/a.git", "ssh", "https://github.com/me/a.git"],
  ["git@github.com:me/a.git", "ssh", "me/a"],
  ["github.com:me/a.git", "ssh", "me/a"],
  ["work:me/a.git", "https", "git@work:me/a.git"],
  ["https://token@gitlab.com/me/a.git", "https", "gitlab.com/me/a"],
  ["https://me:token@host:8443/me/a.git", "https", "https://host:8443/me/a.git"],
  ["https://github.com/me/a.git?access_token=x", "https", "me/a"],
  ["ssh://me:secret@host/me/a.git", "ssh", "ssh://me@host/me/a.git"],
  ["https://gitlab.com/group/sub/a.git", "https", "https://gitlab.com/group/sub/a.git"],
  ["file:///srv/me/a.git", "https", "file:///srv/me/a.git"],
  ["host/me/a", "ssh", "host/me/a"],
  ["/srv/me/a.git", "https", undefined],
] as const)("writes %s with protocol %s as %s", (repo, protocol, expected) => {
  expect(toRepoValue({ repo, protocol })).toBe(expected);
});
