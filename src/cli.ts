import { merge, object, or } from "@optique/core/constructs";
import { message } from "@optique/core/message";
import { multiple, optional, withDefault } from "@optique/core/modifiers";
import type { InferValue } from "@optique/core/parser";
import { argument, command, constant, option } from "@optique/core/primitives";
import { choice, integer, string } from "@optique/core/valueparser";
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

const jobs = withDefault(
  option("--jobs", integer({ metavar: "N", min: 1 }), {
    description: message`How many repos to work on in parallel.`,
  }),
  4,
);

/** Options of every command that changes checkouts. */
const applyOptions = object({
  dryRun: option("-n", "--dry-run", {
    description: message`Show what would happen, without changing anything or using the network.`,
  }),
  verbose: option("-v", "--verbose", {
    description: message`Show the output of successful hooks too.`,
  }),
  hookTimeout: optional(
    option("--hook-timeout", integer({ metavar: "SECONDS", min: 1 }), {
      description: message`Stop a hook that runs longer than this. No limit by default.`,
    }),
  ),
  all: option("--all", { description: message`Show repos with nothing to report too.` }),
  jobs,
});

const noHooks = option("--no-hooks", { description: message`Don't run hooks.` });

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
        jobs,
        names,
      }),
      { description: message`Compare each checkout with its default branch on origin.` },
    ),
    command(
      "sync",
      merge(object({ command: constant("keep sync"), noHooks, names }), applyOptions),
      { description: message`Clone missing repos and pull the rest.` },
    ),
    command(
      "clone",
      merge(object({ command: constant("keep clone"), noHooks, names }), applyOptions),
      { description: message`Clone missing repos, then run their post_clone hooks.` },
    ),
    command(
      "pull",
      merge(object({ command: constant("keep pull"), noHooks, names }), applyOptions),
      {
        description: message`Fast-forward checkouts on their default branch, then run the post_pull hooks of those that moved.`,
      },
    ),
    command(
      "hooks",
      merge(
        object({
          command: constant("keep hooks"),
          kind: argument(choice(["post-clone", "post-pull"], { metavar: "KIND" }), {
            description: message`Which hooks to run.`,
          }),
          names,
        }),
        applyOptions,
      ),
      { description: message`Run hooks again in existing checkouts.` },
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
