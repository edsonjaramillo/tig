import { expect, it } from "@effect/vitest";
import { captureRun } from "@optique/testing/run";

import { version } from "../package.json";
import { cli, cliOptions } from "./cli";

const parse = (...args: ReadonlyArray<string>) => captureRun(cli, { ...cliOptions, args });

it.each([
  [["config", "path", "-v"], { command: "config path", verbose: true, config: undefined }],
  [["--config", "a", "config", "path"], { command: "config path", verbose: false, config: "a" }],
  [
    ["config", "check", "x", "y", "--config", "a"],
    { command: "config check", files: ["x", "y"], all: false, config: "a" },
  ],
  [["keep", "list", "twig"], { command: "keep list", names: ["twig"], config: undefined }],
  [
    ["keep", "status", "twig", "--fetch", "--out-of-sync", "--jobs", "2"],
    {
      command: "keep status",
      names: ["twig"],
      fetch: true,
      outOfSync: true,
      dirty: false,
      jobs: 2,
    },
  ],
  [
    ["keep", "sync", "-n", "--no-hooks", "a", "b"],
    { command: "keep sync", names: ["a", "b"], dryRun: true, noHooks: true, jobs: 4 },
  ],
  [["keep", "clone"], { command: "keep clone", names: [], dryRun: false, noHooks: false }],
  [["keep", "pull", "-v"], { command: "keep pull", verbose: true, hookTimeout: undefined }],
  [
    ["keep", "hooks", "post-pull", "twig", "--hook-timeout", "60"],
    { command: "keep hooks", kind: "post-pull", names: ["twig"], hookTimeout: 60 },
  ],
  [["keep", "add"], { command: "keep add", target: undefined }],
  [["keep", "add", "me/twig"], { command: "keep add", target: "me/twig" }],
  [["keep", "remove", "a", "b"], { command: "keep remove", names: ["a", "b"] }],
  [["keep", "list", "--json"], { command: "keep list", json: true }],
  [["keep", "run", "--json", "--", "ls", "--json"], { json: true, words: ["ls", "--json"] }],
  [["config", "init"], { command: "config init", config: undefined }],
  [
    ["keep", "run", "a", "--jobs", "2", "b", "--", "git", "log", "--all", "--", "x"],
    {
      command: "keep run",
      names: ["a", "b"],
      jobs: 2,
      all: false,
      words: ["git", "log", "--all", "--", "x"],
    },
  ],
  [
    ["keep", "run", "--shell", "--", "ls", "--config", "--help"],
    { command: "keep run", names: [], shell: true, words: ["ls", "--config", "--help"] },
  ],
  [
    ["repo", "create", "--public"],
    { command: "repo create", name: undefined, private: false, ssh: false, push: false },
  ],
  [
    ["repo", "create", "x", "--private", "--push"],
    { command: "repo create", name: "x", private: true, push: true },
  ],
  [["repo", "clone", "a/b"], { command: "repo clone", target: ["a/b", undefined], ssh: false }],
  [
    ["repo", "clone", "--ssh", "b", "/nowhere/b"],
    { command: "repo clone", target: ["b", "/nowhere/b"], ssh: true },
  ],
  [["repo", "clone", "b", "c", "--ssh"], { command: "repo clone", target: ["b", "c"], ssh: true }],
  [
    ["branch", "create", "x"],
    {
      command: "branch create",
      name: "x",
      from: undefined,
      noSwitch: false,
      noFetch: false,
      dryRun: false,
    },
  ],
  [
    ["branch", "create", "x", "--from", "HEAD", "--no-switch", "--no-fetch", "-n"],
    { name: "x", from: "HEAD", noSwitch: true, noFetch: true, dryRun: true },
  ],
  [["branch", "switch", "-"], { command: "branch switch", target: "-", noFetch: false }],
  [["branch", "switch", "-n", "-", "--no-fetch"], { target: "-", noFetch: true, dryRun: true }],
  [["branch", "sync"], { command: "branch sync", base: false, noFetch: false, dryRun: false }],
  [
    ["branch", "sync", "-n", "--base", "--no-fetch"],
    { command: "branch sync", base: true, noFetch: true, dryRun: true },
  ],
  [
    ["branch", "delete", "a", "-nf", "b"],
    { command: "branch delete", merged: false, branches: ["a", "b"], force: true, dryRun: true },
  ],
  [
    ["branch", "delete", "-n", "--merged"],
    { command: "branch delete", merged: true, dryRun: true },
  ],
  [["branch", "delete", "--merged"], { merged: true, dryRun: false }],
  [["branch", "list"], { command: "branch list", json: false }],
  [["branch", "list", "--json"], { command: "branch list", json: true }],
  [
    ["worktree", "add", "x"],
    {
      command: "worktree add",
      target: ["x", undefined],
      from: undefined,
      detach: false,
      noFetch: false,
      dryRun: false,
    },
  ],
  [
    ["worktree", "add", "x", "/nowhere/x", "--from", "dev", "--no-fetch", "-n"],
    { target: ["x", "/nowhere/x"], from: "dev", noFetch: true, dryRun: true },
  ],
  [["worktree", "add", "-d", "v1"], { target: ["v1", undefined], detach: true }],
  [
    ["worktree", "remove", "x"],
    {
      command: "worktree remove",
      target: "x",
      force: false,
      deleteBranch: false,
      dryRun: false,
    },
  ],
  [
    ["worktree", "remove", "-nf", "--delete-branch", "."],
    { target: ".", force: true, deleteBranch: true, dryRun: true },
  ],
  [["worktree", "list"], { command: "worktree list", json: false }],
  [["worktree", "goto", "x"], { command: "worktree goto", branch: "x" }],
  [["shell-init", "zsh"], { command: "shell-init", shell: "zsh" }],
  [["shell-init", "bash"], { command: "shell-init", shell: "bash" }],
  [["worktree", "path", "x"], { command: "worktree path", branch: "x" }],
  [["keep", "status"], { command: "keep status", names: [], fetch: false, all: false, jobs: 8 }],
  [["keep", "run", "--", "ls"], { command: "keep run", jobs: 4 }],
])("parses %j", async (args, value) => {
  expect(await parse(...args)).toMatchObject({ kind: "returned", value });
});

it.each([
  [["config", "bogus"]],
  [["keep", "status", "--jobs", "0"]],
  [["keep", "pull", "--jobs", "0"]],
  [["keep", "hooks"]],
  [["keep", "hooks", "twig"]],
  [["keep", "bogus"]],
  [["keep", "add", "a/b", "c/d"]],
  [["keep", "remove"]],
  [["keep", "run"]],
  [["keep", "run", "git", "log"]],
  [["keep", "run", "twig", "--"]],
  [["keep", "run", "twig", "--", "--"]],
  [["repo", "create", "--public", "a", "b"]],
  [["repo", "clone"]],
  [["branch", "create"]],
  [["branch", "create", "a", "b"]],
  [["branch", "switch"]],
  [["branch", "switch", "a", "b"]],
  [["branch", "sync", "a"]],
  [["branch", "delete"]],
  [["branch", "delete", "-n"]],
  [["branch", "delete", "--force"]],
  [["branch", "delete", "--merged", "a"]],
  [["branch", "delete", "a", "--merged"]],
  [["branch", "delete", "--merged", "--force"]],
  [["branch", "delete", "-f", "--merged"]],
  [["branch", "list", "a"]],
  [["worktree", "add"]],
  [["worktree", "add", "a", "b", "c"]],
  [["worktree", "list", "a"]],
  [["worktree", "goto"]],
  [["shell-init"]],
  [["shell-init", "tcsh"]],
  [["worktree", "path"]],
  [["worktree", "path", "a", "b"]],
  [["worktree", "remove"]],
  [["worktree", "remove", "a", "b"]],
  [["bogus"]],
  [[]],
])("exits 1 for %j", async (args) => {
  expect(await parse(...args)).toMatchObject({ kind: "exited", exitCode: 1 });
});

it.each([
  [[], "choose --public or --private"],
  [["x", "--ssh"], "choose --public or --private"],
  [["--public", "--private"], "choose either --public or --private, not both"],
  [["--private", "x", "--public"], "choose either --public or --private, not both"],
])("requires one visibility for repo create, not %j", async (args, error) => {
  const result = await parse("repo", "create", ...args);
  expect(result).toMatchObject({ kind: "exited", exitCode: 1 });
  expect(result.stderr).toContain(`Error: ${error}\n`);
});

it("shows that repo create needs a visibility", async () => {
  const { stdout } = await parse("repo", "create", "--help");
  expect(stdout).toContain("repo create --private/--public [");
});

it("prints the version of the package", async () => {
  const result = await parse("--version");
  expect(result).toMatchObject({ kind: "exited", exitCode: 0 });
  expect(result.stdout.trim()).toBe(version);
});

it("suggests a similar command", async () => {
  expect((await parse("keep", "lst")).stderr).toContain("Did you mean `list`?");
});

it("puts the names before -- and the command after it in the usage of keep run", async () => {
  const usage = /keep run \[--shell\].* \[NAME\.\.\.\] -- COMMAND\.\.\.\n/;
  expect((await parse("keep", "run", "--help")).stdout).toMatch(usage);
  expect((await parse("keep", "run")).stderr).toMatch(usage);
});
