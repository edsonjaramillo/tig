import { merge, object, or } from "@optique/core/constructs";
import { message } from "@optique/core/message";
import { multiple, optional, withDefault } from "@optique/core/modifiers";
import type { InferValue } from "@optique/core/parser";
import { argument, command, constant, option } from "@optique/core/primitives";
import { integer, string } from "@optique/core/valueparser";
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

const names = multiple(
  argument(string({ metavar: "NAME" }), {
    description: message`Only these repos: repo, owner/repo or host/owner/repo.`,
  }),
);

const keepCommand = command(
  "keep",
  or(
    command("list", object({ command: constant("keep list"), names }), {
      description: message`Show the configured repos.`,
    }),
    command(
      "status",
      object({
        command: constant("keep status"),
        fetch: option("--fetch", {
          description: message`Fetch from origin before comparing. Offline otherwise.`,
        }),
        dirty: option("--dirty", { description: message`Show only dirty checkouts.` }),
        outOfSync: option("--out-of-sync", {
          description: message`Show only checkouts ahead of, behind or diverged from origin.`,
        }),
        all: option("--all", {
          description: message`Show clean, up-to-date checkouts too.`,
        }),
        jobs: withDefault(
          option("--jobs", integer({ metavar: "N", min: 1 }), {
            description: message`How many repos to check in parallel.`,
          }),
          4,
        ),
        names,
      }),
      { description: message`Compare each checkout with its default branch on origin.` },
    ),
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
