import { expect, it } from "@effect/vitest";
import { captureRun } from "@optique/testing/run";

import { cli, cliOptions } from "./cli";

const parse = (...args: ReadonlyArray<string>) => captureRun(cli, { ...cliOptions, args });

it.each([
  [["config", "path", "-v"], { command: "config path", verbose: true, config: undefined }],
  [["--config", "a", "config", "path"], { command: "config path", verbose: false, config: "a" }],
  [
    ["config", "check", "x", "y", "--config", "a"],
    { command: "config check", files: ["x", "y"], all: false, config: "a" },
  ],
  [["keep", "list", "tig"], { command: "keep list", names: ["tig"], config: undefined }],
  [
    ["keep", "status", "tig", "--fetch", "--out-of-sync", "--jobs", "2"],
    { command: "keep status", names: ["tig"], fetch: true, outOfSync: true, dirty: false, jobs: 2 },
  ],
  [
    ["keep", "sync", "-n", "--no-hooks", "a", "b"],
    { command: "keep sync", names: ["a", "b"], dryRun: true, noHooks: true, jobs: 4 },
  ],
  [["keep", "clone"], { command: "keep clone", names: [], dryRun: false, noHooks: false }],
  [["keep", "pull", "-v"], { command: "keep pull", verbose: true, hookTimeout: undefined }],
  [
    ["keep", "hooks", "post-pull", "tig", "--hook-timeout", "60"],
    { command: "keep hooks", kind: "post-pull", names: ["tig"], hookTimeout: 60 },
  ],
  [["keep", "status"], { command: "keep status", names: [], fetch: false, all: false, jobs: 4 }],
])("parses %j", async (args, value) => {
  expect(await parse(...args)).toMatchObject({ kind: "returned", value });
});

it.each([
  [["config", "bogus"]],
  [["keep", "status", "--jobs", "0"]],
  [["keep", "pull", "--jobs", "0"]],
  [["keep", "hooks"]],
  [["keep", "hooks", "tig"]],
  [["keep", "bogus"]],
  [["bogus"]],
  [[]],
])("exits 1 for %j", async (args) => {
  expect(await parse(...args)).toMatchObject({ kind: "exited", exitCode: 1 });
});

it("suggests a similar command", async () => {
  expect((await parse("keep", "lst")).stderr).toContain("Did you mean `list`?");
});
