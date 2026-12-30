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
])("parses %j", async (args, value) => {
  expect(await parse(...args)).toMatchObject({ kind: "returned", value });
});

it.each([[["config", "bogus"]], [["keep", "bogus"]], [["bogus"]], [[]]])(
  "exits 1 for %j",
  async (args) => {
    expect(await parse(...args)).toMatchObject({ kind: "exited", exitCode: 1 });
  },
);

it("suggests a similar command", async () => {
  expect((await parse("keep", "lst")).stderr).toContain("Did you mean `list`?");
});
