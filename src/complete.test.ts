import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, it, vi } from "@effect/vitest";
import { formatMessage } from "@optique/core/message";
import { Effect, Layer } from "effect";

import {
  completeCheckedOut,
  completeDeletableBranches,
  completeLinkedWorktrees,
  completeOwnRepos,
  completeRefs,
  completeRepos,
  completeSwitchTargets,
  completeWorktreeTargets,
  suggestCheckedOut,
  suggestDeletableBranches,
  suggestLinkedWorktrees,
  suggestRefs,
  suggestSwitchTargets,
  suggestWorktreeTargets,
} from "./complete";
import { layer as GitLayer } from "./services/git";
import { GitHubAccount } from "./services/github";
import { commitFile, createRemote, git, gitSandbox } from "./testing/git";

const sandbox = gitSandbox();
let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-test-"));
  const repos = ["me/twig", "me/dotfiles", "you/dotfiles", "org/api", "gitlab.com/org/api"];
  const entries = repos.map((repo, index) => `    - {repo: ${repo}, destination: /${index}}\n`);
  writeFileSync(join(root, "twig.yaml"), `keep:\n  repos:\n${entries.join("")}`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.effect.each([
  [
    "every repo",
    "",
    [],
    ["me/twig", "me/dotfiles", "you/dotfiles", "github.com/org/api", "gitlab.com/org/api"],
  ],
  ["full names", "me/", [], ["me/twig", "me/dotfiles"]],
  ["short names if unambiguous", "t", [], ["twig"]],
  ["nothing for ambiguous short names", "dot", [], []],
  ["repos not given yet", "me/", ["TWIG"], ["me/dotfiles"]],
] as const)("completes %s", ([, prefix, given, expected]) =>
  Effect.gen(function* () {
    const config = join(root, "twig.yaml");
    const spaced = yield* completeRepos({
      prefix,
      words: ["--config", config, "keep", "pull", ...given],
    });
    const joined = yield* completeRepos({
      prefix,
      words: ["keep", "pull", `--config=${config}`, ...given],
    });
    expect(spaced.map(({ text }) => text)).toEqual(expected);
    expect(joined).toEqual(spaced);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect("completes repos for keep remove, except those already typed", () =>
  Effect.gen(function* () {
    const words = ["--config", join(root, "twig.yaml"), "keep", "remove", "twig", "you/dotfiles"];
    const found = yield* completeRepos({ prefix: "", words });
    expect(found.map(({ text }) => text)).toEqual([
      "me/dotfiles",
      "github.com/org/api",
      "gitlab.com/org/api",
    ]);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect.each([
  ["the command of keep run", ["keep", "run", "twig", "--"]],
  ["the value of an option", ["keep", "pull", "--jobs"]],
  ["the kind of hooks", ["keep", "hooks"]],
] as const)("offers no repos for %s", ([, words]) =>
  Effect.gen(function* () {
    const config = `--config=${join(root, "twig.yaml")}`;
    const found = yield* completeRepos({
      prefix: "",
      words: [...words.slice(0, 2), config, ...words.slice(2)],
    });
    expect(found).toEqual([]);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect.each([
  ["everything", "", ["me/twig", "me/api"]],
  ["full names", "me/t", ["me/twig"]],
  ["names alone", "a", ["api"]],
  ["nothing of others", "you/", []],
] as const)("completes own repos: %s", ([, prefix, expected]) =>
  Effect.gen(function* () {
    const found = yield* completeOwnRepos(prefix);
    expect(found.map(({ text }) => text)).toEqual(expected);
  }).pipe(
    Effect.provideService(
      GitHubAccount,
      GitHubAccount.of({
        createRepo: () => Effect.die("not used"),
        ownName: () => Effect.die("not used"),
        ownRepos: Effect.succeed([
          { name: "me/twig", description: "" },
          { name: "me/api", description: "An API" },
        ]),
      }),
    ),
  ),
);

/**
 * A clone with `main` checked out, `both` here and on origin, `mine` only here, `theirs` only on
 * origin and the tag `v1`.
 */
const cloneWithRefs = (): string => {
  const { url, work } = createRemote({ root: sandbox.root, name: "proj" });
  git(work, "push", "-q", "origin", "main:both", "main:theirs");
  const proj = join(sandbox.root, "proj");
  git(sandbox.root, "clone", "-q", url, proj);
  for (const branch of ["both", "mine"]) {
    git(proj, "branch", "--no-track", branch, "origin/main");
  }
  git(proj, "tag", "v1");
  return proj;
};
const GitTest = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const ALL_REFS = [
  "both",
  "main",
  "mine",
  "origin/both",
  "origin/main",
  "origin/theirs",
  "v1",
] as const;

it.effect.each([
  ["branches that aren't checked out, once", "", [], ["both", "mine", "theirs"]],
  ["branches by prefix", "th", [], ["theirs"]],
  ["any ref with --detach", "", ["--detach"], ALL_REFS],
  ["any ref with combined flags", "", ["-nd"], ALL_REFS],
  ["no refs for -n", "v", ["-n"], []],
  ["nothing for the value of --from", "", ["--from"], []],
] as const)("completes %s for worktree add", ([, prefix, flags, expected]) =>
  Effect.gen(function* () {
    const dir = cloneWithRefs();
    const words = ["worktree", "add", ...flags];
    const found = yield* completeWorktreeTargets({ dir, prefix, words });
    expect(found.map(({ text }) => text).toSorted()).toEqual(expected);
  }).pipe(Effect.provide(GitTest)),
);

it.effect("completes branches that aren't checked out for branch switch", () =>
  Effect.gen(function* () {
    const dir = cloneWithRefs();
    git(dir, "worktree", "add", "-q", join(sandbox.root, "linked"), "mine");
    const words = ["branch", "switch"];
    const found = yield* completeSwitchTargets({ dir, prefix: "", words });
    const shown = found.map(({ text, description }) => [text, formatMessage(description)]);
    expect(Object.fromEntries(shown)).toEqual({
      both: expect.stringMatching(/^local, .+ ago$/),
      theirs: expect.stringMatching(/^on origin, .+ ago$/),
    });
    const none = yield* completeSwitchTargets({ dir, prefix: "", words: [...words, "--config"] });
    expect(none).toEqual([]);
  }).pipe(Effect.provide(GitTest)),
);

it.effect("completes branches that can be deleted, saying if they are merged", () =>
  Effect.gen(function* () {
    const dir = cloneWithRefs();
    for (const branch of ["squashed", "pushed", "unpushed"]) {
      git(dir, "switch", "-q", "--no-track", "-c", branch, "origin/main");
      commitFile({ dir, file: branch });
    }
    git(dir, "push", "-q", "origin", "pushed");
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--squash", "squashed");
    git(dir, "commit", "-q", "-m", "squash");
    git(dir, "push", "-q", "origin", "main");
    git(dir, "switch", "-q", "both");
    const complete = (prefix: string, ...typed: ReadonlyArray<string>) =>
      completeDeletableBranches({ dir, prefix, words: ["branch", "delete", ...typed] }).pipe(
        Effect.map((found) =>
          Object.fromEntries(
            found.map(({ text, description }) => [text, formatMessage(description)]),
          ),
        ),
      );
    const all = yield* complete("");
    expect(all).toEqual({
      mine: expect.stringMatching(/^merged, .+ ago$/),
      pushed: expect.stringMatching(/^not merged, .+ ago$/),
      squashed: expect.stringMatching(/^merged, .+ ago$/),
      unpushed: "unpushed commits",
    });
    const rest = yield* complete("", "-f", "mine", "pushed");
    expect(Object.keys(rest).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "squashed",
      "unpushed",
    ]);
    const matching = yield* complete("un");
    expect(matching).toEqual({ unpushed: "unpushed commits" });
  }).pipe(Effect.provide(GitTest)),
);

it.effect("describes refs by place and age, newest first", () =>
  Effect.gen(function* () {
    const dir = cloneWithRefs();
    vi.stubEnv("GIT_COMMITTER_DATE", "2001-01-01T00:00:00Z");
    git(dir, "switch", "-q", "--orphan", "ancient");
    commitFile({ dir, file: "old" });
    const found = yield* completeRefs(dir, "");
    const shown = found.map(({ text, description }) => [text, formatMessage(description)]);
    expect(shown.at(-1)).toEqual(["ancient", expect.stringMatching(/^local, \d+ years ago$/)]);
    expect(shown).toContainEqual(["v1", expect.stringMatching(/^tag, .+ ago$/)]);
    expect(shown).toContainEqual(["origin/theirs", expect.stringMatching(/^on origin, .+ ago$/)]);
  }).pipe(Effect.provide(GitTest)),
);

it.effect("completes linked worktrees by branch, or by path without one", () =>
  Effect.gen(function* () {
    const dir = cloneWithRefs();
    const linked = join(sandbox.root, "linked");
    const detached = join(sandbox.root, "detached");
    git(dir, "worktree", "add", "-q", linked, "mine");
    git(dir, "worktree", "add", "-q", "--detach", detached);
    const complete = (prefix: string, ...flags: ReadonlyArray<string>) =>
      completeLinkedWorktrees({ dir, prefix, words: ["worktree", "remove", ...flags] }).pipe(
        Effect.map((found) =>
          found.map(({ text, description }) => [text, formatMessage(description)]),
        ),
      );
    const all = yield* complete("", "-n");
    expect(all).toHaveLength(2);
    expect(all).toContainEqual([detached, "detached"]);
    expect(all).toContainEqual(["mine", linked]);
    const matching = yield* complete("mi");
    expect(matching).toEqual([["mine", linked]]);
    const none = yield* complete("", "--config");
    expect(none).toEqual([]);
  }).pipe(Effect.provide(GitTest)),
);

it.effect("completes the branches that are checked out, also in the main worktree", () =>
  Effect.gen(function* () {
    const dir = cloneWithRefs();
    const linked = join(sandbox.root, "linked");
    git(dir, "worktree", "add", "-q", linked, "mine");
    git(dir, "worktree", "add", "-q", "--detach", join(sandbox.root, "detached"));
    const words = ["worktree", "path"];
    const all = yield* completeCheckedOut({ dir, prefix: "", words });
    expect(all.map(({ text, description }) => [text, formatMessage(description)])).toEqual([
      ["main", dir],
      ["mine", linked],
    ]);
    const matching = yield* completeCheckedOut({ dir, prefix: "mi", words });
    expect(matching.map(({ text }) => text)).toEqual(["mine"]);
    const none = yield* completeCheckedOut({ dir, prefix: "", words: [...words, "--config"] });
    expect(none).toEqual([]);
  }).pipe(Effect.provide(GitTest)),
);

it("suggests no branches or refs outside a repo", async () => {
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(sandbox.root);
  expect(await suggestRefs("")).toEqual([]);
  expect(await suggestSwitchTargets("")).toEqual([]);
  expect(await suggestDeletableBranches("")).toEqual([]);
  expect(await suggestWorktreeTargets("")).toEqual([]);
  expect(await suggestLinkedWorktrees("")).toEqual([]);
  expect(await suggestCheckedOut("")).toEqual([]);
  cwd.mockRestore();
});
