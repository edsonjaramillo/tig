import { expect, it } from "@effect/vitest";
import { Result } from "effect";

import type { KeptRepo } from "./resolve";
import { displayName, selectRepos } from "./select";

const repo = (id: string): KeptRepo => ({
  id,
  name: id.split("/").slice(1).join("/"),
  cloneUrl: "",
  destination: `/${id}`,
  branch: undefined,
  postClone: [],
  postPull: [],
});

const repos = [
  "github.com/me/tig",
  "github.com/me/dotfiles",
  "github.com/you/dotfiles",
  "github.com/org/api",
  "gitlab.com/org/api",
].map(repo);

it.each([
  [[], repos.map(({ id }) => id)],
  [["you/dotfiles"], ["github.com/you/dotfiles"]],
  [["ME/TIG"], ["github.com/me/tig"]],
  [
    ["gitlab.com/org/api", "tig", "me/tig"],
    ["github.com/me/tig", "gitlab.com/org/api"],
  ],
])("selects %j", (names, ids) => {
  const selected = Result.getOrThrow(selectRepos({ repos, names }));
  expect(selected.map(({ id }) => id)).toEqual(ids);
});

it("reports every unknown and ambiguous name", () => {
  const result = selectRepos({ repos, names: ["nope", "dotfiles", "org/api", "tig"] });
  expect(Result.getOrThrow(Result.flip(result))).toEqual([
    '"nope" matches no kept repo (see `keep list`)',
    '"dotfiles" is ambiguous: use one of me/dotfiles, you/dotfiles',
    '"org/api" is ambiguous: use one of github.com/org/api, gitlab.com/org/api',
  ]);
});

it("shows the host only when it is needed", () => {
  expect(repos.map(displayName(repos))).toEqual([
    "me/tig",
    "me/dotfiles",
    "you/dotfiles",
    "github.com/org/api",
    "gitlab.com/org/api",
  ]);
});
