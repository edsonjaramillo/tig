import { merge, object, or } from "@optique/core/constructs";
import { message } from "@optique/core/message";
import { multiple, optional } from "@optique/core/modifiers";
import type { InferValue } from "@optique/core/parser";
import { argument, command, constant, option } from "@optique/core/primitives";
import { string } from "@optique/core/valueparser";
import { path } from "@optique/run";
import type { RunOptions } from "@optique/run";

const configCommand = command(
  "config",
  or(
    command(
      "path",
      object({
        command: constant("config path"),
        verbose: option("-v", "--verbose", {
          description: message`Also print which rule chose the path and whether the file exists.`,
        }),
      }),
      { description: message`Print the path of the config file.` },
    ),
    command(
      "check",
      object({
        command: constant("config check"),
        all: option("--all", { description: message`Show valid files too.` }),
        files: multiple(
          argument(path({ metavar: "FILE" }), {
            description: message`Files to check instead of the tig config.`,
          }),
        ),
      }),
      { description: message`Validate the config, or the given files.` },
    ),
  ),
  { description: message`Locate and validate the config file.` },
);

const keepCommand = command(
  "keep",
  command(
    "list",
    object({
      command: constant("keep list"),
      names: multiple(
        argument(string({ metavar: "NAME" }), {
          description: message`Only these repos: repo, owner/repo or host/owner/repo.`,
        }),
      ),
    }),
    { description: message`Show the configured repos.` },
  ),
  { description: message`Keep a declared set of repos cloned and up to date.` },
);

export const cli = merge(
  object({
    config: optional(
      option("--config", path({ metavar: "PATH" }), {
        description: message`Config file to use instead of the default.`,
      }),
    ),
  }),
  or(configCommand, keepCommand),
);

export type Invocation = InferValue<typeof cli>;

export const cliOptions = {
  // Matches the binary from `bun run build`. Will later be called tig.
  programName: "newtig",
  brief: message`Helpers for git and GitHub workflows.`,
  help: { command: true, option: { names: ["-h", "--help"] } },
  showDefault: true,
  completion: "both",
  helpSections: { commands: "Commands", options: "Options" },
  usageLine: [{ type: "ellipsis" }],
  errorUsage: "command",
  termWidth: "auto",
} as const satisfies RunOptions;
