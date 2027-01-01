import { merge, object, or, seq } from "@optique/core/constructs";
import { lineBreak, message } from "@optique/core/message";
import { multiple, optional, withDefault } from "@optique/core/modifiers";
import type { InferValue, Parser } from "@optique/core/parser";
import { argument, command, constant, flag, negatableFlag, option } from "@optique/core/primitives";
import { choice, integer, string, withSuggestions } from "@optique/core/valueparser";
import { path } from "@optique/run";
import type { RunOptions } from "@optique/run";

import { version } from "../package.json";
import { SHELLS } from "./commands/shell-init";
import {
  suggestCheckedOut,
  suggestDeletableBranches,
  suggestLinkedWorktrees,
  suggestOwnRepos,
  suggestRefs,
  suggestRepos,
  suggestSwitchTargets,
  suggestWorktreeTargets,
} from "./complete";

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
      { description: message`Print the path of the config file.`, showUsage: true },
    ),
    command(
      "check",
      object({
        command: constant("config check"),
        all: option("--all", { description: message`Show valid files too.` }),
        files: multiple(
          argument(path({ metavar: "FILE" }), {
            description: message`Files to check instead of the twig config.`,
          }),
        ),
      }),
      { description: message`Validate the config, or the given files.`, showUsage: true },
    ),
    command("init", object({ command: constant("config init") }), {
      description: message`Add a commented starter keep section, creating the file if needed.`,
      showUsage: true,
    }),
  ),
  { description: message`Locate and validate the config file.`, showUsage: false },
);

const nameOptions = {
  description: message`Only these repos: repo, owner/repo or host/owner/repo.`,
};
const repoName = withSuggestions(string({ metavar: "NAME" }), {
  mode: "async",
  suggest: suggestRepos,
});
const names = multiple(argument(repoName, nameOptions));

const json = option("--json", {
  description: message`Print JSON for scripts, with every selected repo.`,
});

const jobsOption = option("--jobs", integer({ metavar: "N", min: 1 }), {
  description: message`How many repos to work on in parallel.`,
});
const jobs = withDefault(jobsOption, 4);
/** Higher, because it mostly waits for git and the network, and never runs hooks or commands. */
const statusJobs = withDefault(jobsOption, 8);

const dryRun = option("-n", "--dry-run", {
  description: message`Show what would happen, without changing anything or using the network.`,
});

/**
 * Everything after `--`, untouched. Optique's own parsers only take `--` to mean that no options
 * follow, which wouldn't tell the names before it from the command after it.
 */
const commandWords: Parser<"sync", ReadonlyArray<string>, ReadonlyArray<string>> = {
  mode: "sync",
  $valueType: [],
  $stateType: [],
  // Above options, which would otherwise consume the `--`.
  priority: 20,
  // Covers the names too, because Optique would put them last. The "--" is part of an argument term
  // because a literal would go before the options.
  usage: [
    { type: "optional", terms: [{ type: "argument", metavar: "NAME..." }] },
    { type: "argument", metavar: "-- COMMAND..." },
  ],
  leadingNames: new Set(["--"]),
  acceptingAnyToken: false,
  initialState: [],
  parse: (context) =>
    context.buffer[0] === "--"
      ? {
          success: true,
          next: { ...context, buffer: [], state: context.buffer.slice(1), optionsTerminated: true },
          consumed: context.buffer,
        }
      : { success: false, consumed: 0, error: message`Expected -- and a command.` },
  complete: (words) => {
    const [first] = words;
    if (first === undefined) {
      return {
        success: false,
        error: message`Missing the command to run: twig keep run [NAME...] -- COMMAND...`,
      };
    }
    // The shell that starts the command would take it as an option of its own.
    return first.startsWith("-")
      ? { success: false, error: message`Expected a command after --, but got ${first}.` }
      : { success: true, value: words };
  },
  suggest: () => [],
  getDocFragments: () => ({
    fragments: [
      {
        type: "entry",
        term: { type: "argument", metavar: "COMMAND" },
        description: message`The command and its arguments, after --.`,
      },
    ],
  }),
};

/** Options of every command that changes checkouts. */
const applyOptions = object({
  dryRun,
  verbose: option("-v", "--verbose", {
    description: message`Show the output of successful hooks too.`,
  }),
  hookTimeout: optional(
    option("--hook-timeout", integer({ metavar: "SECONDS", min: 1 }), {
      description: message`Stop a hook that runs longer than this. No limit by default.`,
    }),
  ),
  all: option("--all", { description: message`Show repos with nothing to report too.` }),
  json,
  jobs,
});

const noHooks = option("--no-hooks", { description: message`Don't run hooks.` });

const keepCommand = command(
  "keep",
  or(
    command("list", object({ command: constant("keep list"), json, names }), {
      description: message`Show the configured repos.`,
      showUsage: true,
    }),
    command(
      "add",
      object({
        command: constant("keep add"),
        target: optional(
          argument(path({ metavar: "PATH|REPO", type: "directory" }), {
            description: message`A checkout, or a repo to keep in a new directory here. Defaults to the current checkout.`,
          }),
        ),
      }),
      { description: message`Add a checkout or repo to the config.`, showUsage: true },
    ),
    command(
      "remove",
      object({
        command: constant("keep remove"),
        names: multiple(
          argument(repoName, {
            description: message`The repos to remove: repo, owner/repo or host/owner/repo.`,
          }),
          { min: 1 },
        ),
      }),
      {
        brief: message`Remove repos from the config.`,
        description: message`Remove repos from the config, leaving the rest of the file as it is. Never deletes a checkout.`,
        footer: message`Examples:${lineBreak()}
twig keep remove dotfiles me/blog`,
        showUsage: true,
      },
    ),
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
        json,
        jobs: statusJobs,
        names,
      }),
      {
        description: message`Compare each checkout with its default branch on origin.`,
        showUsage: true,
      },
    ),
    command(
      "sync",
      merge(object({ command: constant("keep sync"), noHooks, names }), applyOptions),
      { description: message`Clone missing repos and pull the rest.`, showUsage: true },
    ),
    command(
      "clone",
      merge(object({ command: constant("keep clone"), noHooks, names }), applyOptions),
      {
        description: message`Clone missing repos, then run their post_clone hooks.`,
        showUsage: true,
      },
    ),
    command(
      "pull",
      merge(object({ command: constant("keep pull"), noHooks, names }), applyOptions),
      {
        description: message`Fast-forward checkouts on their default branch, then run the post_pull hooks of those that moved.`,
        showUsage: true,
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
      { description: message`Run hooks again in existing checkouts.`, showUsage: true },
    ),
    command(
      "run",
      object({
        command: constant("keep run"),
        shell: option("--shell", {
          description: message`Join the words after -- into one sh script, so pipes and $TWIG_* variables work.`,
        }),
        dryRun,
        all: option("--all", {
          description: message`Show checkouts where the command succeeded without output too.`,
        }),
        json,
        jobs,
        names: multiple(argument(repoName, { ...nameOptions, hidden: "usage" })),
        words: commandWords,
      }),
      {
        description: message`Run a command in each existing checkout.`,
        showUsage: true,
      },
    ),
  ),
  { description: message`Keep a declared set of repos cloned and up to date.`, showUsage: false },
);

const repoCommand = command(
  "repo",
  or(
    command(
      "create",
      object({
        command: constant("repo create"),
        // Required, so that nothing becomes public by accident.
        private: negatableFlag(
          { positive: "--private", negative: "--public" },
          {
            description: message`Who can see the repo. One of them is required.`,
            errors: {
              missing: message`choose --public or --private`,
              conflict: message`choose either --public or --private, not both`,
            },
          },
        ),
        ssh: option("--ssh", { description: message`Use SSH instead of HTTPS for origin.` }),
        push: option("--push", { description: message`Push the current branch afterwards.` }),
        name: optional(
          argument(string({ metavar: "NAME" }), {
            description: message`Name of the repo. Defaults to the name of the current directory.`,
          }),
        ),
      }),
      {
        description: message`Create a GitHub repo for the current checkout and set it as origin.`,
        showUsage: true,
      },
    ),
    command(
      "clone",
      object({
        command: constant("repo clone"),
        ssh: option("--ssh", {
          description: message`Use SSH instead of HTTPS, unless REPO is a URL.`,
        }),
        // In order, so that directories aren't suggested before there is a repo.
        target: seq(
          argument(
            withSuggestions(string({ metavar: "REPO" }), {
              mode: "async",
              suggest: suggestOwnRepos,
            }),
            {
              description: message`One of your repos by name, or any owner/repo, host/owner/repo or URL.`,
            },
          ),
          optional(
            argument(path({ metavar: "DIR", type: "directory" }), {
              description: message`Where to clone to. Defaults to the name of the repo.`,
            }),
          ),
        ),
      }),
      { description: message`Clone a repo into a new directory.`, showUsage: true },
    ),
  ),
  { description: message`Work with GitHub repos.`, showUsage: false },
);

const from = optional(
  option(
    "--from",
    withSuggestions(string({ metavar: "REF" }), { mode: "async", suggest: suggestRefs }),
    {
      description: message`Where a new branch starts. Defaults to the default branch of origin.`,
    },
  ),
);

const noFetch = option("--no-fetch", {
  description: message`Use what was last fetched from origin.`,
});

const branchCommand = command(
  "branch",
  or(
    command(
      "list",
      object({
        command: constant("branch list"),
        json: option("--json", { description: message`Print JSON for scripts.` }),
      }),
      {
        brief: message`Show local branches, newest first.`,
        description: message`Show local branches, newest first: whether each is merged into the default branch of origin or has unpushed commits, and how it compares with the same branch on origin. Offline, so as of the last fetch.`,
        showUsage: true,
      },
    ),
    command(
      "create",
      object({
        command: constant("branch create"),
        from,
        noSwitch: option("--no-switch", {
          description: message`Only create it, staying on the current branch.`,
        }),
        noFetch,
        dryRun,
        name: argument(string({ metavar: "NAME" }), {
          description: message`Name of the new branch.`,
        }),
      }),
      {
        brief: message`Create a branch and switch to it.`,
        description: message`Create a branch from the latest default branch of origin and switch to it. Uncommitted changes carry over; if they conflict, nothing changes.`,
        footer: message`Examples:${lineBreak()}
twig branch create feat/search${lineBreak()}
twig branch create feat/search-ui --from HEAD`,
        showUsage: true,
      },
    ),
    command(
      "switch",
      object({
        command: constant("branch switch"),
        noFetch,
        dryRun,
        target: argument(
          withSuggestions(string({ metavar: "BRANCH|-" }), {
            mode: "async",
            suggest: suggestSwitchTargets,
          }),
          {
            description: message`An existing branch, here or on origin. Use - for the previous one.`,
          },
        ),
      }),
      {
        brief: message`Switch to an existing branch.`,
        description: message`Switch to an existing branch. Fetches only if it isn't local, and then tracks the one on origin. Uncommitted changes carry over; if they conflict, nothing changes.`,
        footer: message`Examples:${lineBreak()}
twig branch switch feat/search${lineBreak()}
twig branch switch -`,
        showUsage: true,
      },
    ),
    command(
      "sync",
      object({
        command: constant("branch sync"),
        base: option("--base", {
          description: message`Then merge the default branch of origin too.`,
        }),
        noFetch,
        dryRun,
      }),
      {
        brief: message`Merge what the current branch tracks on origin.`,
        description: message`Bring the current branch up to date with the one it tracks on origin, by fast-forward or with a merge commit. Keeps uncommitted changes. If there are conflicts or local files in the way, nothing changes. Never pushes.`,
        footer: message`Examples:${lineBreak()}
twig branch sync${lineBreak()}
twig branch sync --base --dry-run`,
        showUsage: true,
      },
    ),
    command(
      "delete",
      merge(
        // Apart from the two forms, so that it doesn't choose one of them.
        object({ command: constant("branch delete"), dryRun }),
        or(
          object({
            merged: flag("--merged", {
              description: message`Delete every branch merged into the default branch of origin, as of the last fetch. Skips branches in use, and new ones without commits. Doesn't ask, so try --dry-run first.`,
            }),
          }),
          object({
            merged: constant(false),
            force: option("-f", "--force", {
              description: message`Delete them even if that loses commits.`,
            }),
            branches: multiple(
              argument(
                withSuggestions(string({ metavar: "BRANCH" }), {
                  mode: "async",
                  suggest: suggestDeletableBranches,
                }),
                { description: message`The local branches to delete.` },
              ),
              { min: 1 },
            ),
          }),
          { errors: { noMatch: message`Name the branches to delete, or use --merged.` } },
        ),
      ),
      {
        brief: message`Delete local branches.`,
        description: message`Delete local branches, never those on origin. Refuses if commits would be lost, except those of a squash merge. If there is a problem with one branch, none are deleted.`,
        footer: message`Examples:${lineBreak()}
twig branch delete feat/search fix/1234-crash${lineBreak()}
twig branch delete --merged --dry-run`,
        showUsage: true,
      },
    ),
  ),
  {
    description: message`List, create, switch, sync and delete branches in place.`,
    showUsage: false,
  },
);

const checkedOutBranch = argument(
  withSuggestions(string({ metavar: "BRANCH" }), { mode: "async", suggest: suggestCheckedOut }),
  { description: message`The branch checked out in the worktree.` },
);

const worktreeCommand = command(
  "worktree",
  or(
    command(
      "list",
      object({
        command: constant("worktree list"),
        json: option("--json", { description: message`Print JSON for scripts.` }),
      }),
      {
        brief: message`Show every worktree of the repo.`,
        description: message`Show every worktree of the repo, the main one first, and whether it has uncommitted changes or untracked files. A * marks the current one.`,
        showUsage: true,
      },
    ),
    command(
      "path",
      object({
        command: constant("worktree path"),
        branch: checkedOutBranch,
      }),
      {
        brief: message`Print the path of a branch's worktree.`,
        description: message`Print the absolute path of the worktree that has a branch checked out, which can be the main one.`,
        footer: message`Examples:${lineBreak()}
code "$(twig worktree path feat/search)"`,
        showUsage: true,
      },
    ),
    command("goto", object({ command: constant("worktree goto"), branch: checkedOutBranch }), {
      brief: message`Go to a branch's worktree.`,
      description: message`Go to the worktree that has a branch checked out, which can be the main one. Needs shell integration: see twig shell-init --help.`,
      footer: message`Examples:${lineBreak()}
twig worktree goto feat/search`,
      showUsage: true,
    }),
    command(
      "add",
      object({
        command: constant("worktree add"),
        // First, because completion only knows about it if it comes before REF.
        detach: option("-d", "--detach", {
          description: message`Check out the commit at REF, without a branch. Goes before REF.`,
        }),
        from,
        noFetch,
        dryRun,
        // In order, so that directories aren't suggested before there is a branch.
        target: seq(
          argument(
            withSuggestions(string({ metavar: "BRANCH|REF" }), {
              mode: "async",
              suggest: suggestWorktreeTargets,
            }),
            {
              description: message`The branch to check out, created if it doesn't exist. With --detach, any commit: a branch, tag or hash.`,
            },
          ),
          optional(
            argument(path({ metavar: "DIR", type: "directory" }), {
              description: message`Where to put it. Defaults to <repo>.<branch> next to the main worktree.`,
            }),
          ),
        ),
      }),
      {
        brief: message`Check out a branch in its own directory.`,
        description: message`Check out a branch in its own directory, creating the branch if needed. Uncommitted changes and ignored files, such as .env, don't carry over. Prints only the path to stdout.`,
        footer: message`Examples:${lineBreak()}
twig worktree add feat/search${lineBreak()}
twig worktree add fix/1234-crash --from dev${lineBreak()}
twig worktree add --detach v1.2.0`,
        showUsage: true,
      },
    ),
    command(
      "remove",
      object({
        command: constant("worktree remove"),
        dryRun,
        force: option("-f", "--force", {
          description: message`Remove it even if that loses changes, untracked files or commits.`,
        }),
        deleteBranch: option("--delete-branch", {
          description: message`Delete its local branch too. Never deletes anything on origin.`,
        }),
        target: argument(
          withSuggestions(string({ metavar: "BRANCH|DIR" }), {
            mode: "async",
            suggest: suggestLinkedWorktrees,
          }),
          {
            description: message`The branch checked out in the worktree, or its directory. Use . for the current one.`,
          },
        ),
      }),
      {
        brief: message`Remove a worktree, and its branch if asked.`,
        description: message`Remove a worktree, keeping its branch unless asked to delete that too. Refuses if changes, untracked files or commits would be lost. Ignored files are deleted. Prints only the path of the main worktree to stdout.`,
        footer: message`Examples:${lineBreak()}
twig worktree remove feat/search${lineBreak()}
twig worktree remove --delete-branch fix/1234-crash${lineBreak()}
cd "$(twig worktree remove .)"`,
        showUsage: true,
      },
    ),
  ),
  { description: message`Work on several branches side by side.`, showUsage: false },
);

const shellInitCommand = command(
  "shell-init",
  object({
    command: constant("shell-init"),
    shell: argument(choice(SHELLS, { metavar: "SHELL" }), {
      description: message`The shell to print it for.`,
    }),
  }),
  {
    brief: message`Let twig change the directory of your shell.`,
    description: message`Print a shell function that goes to the worktree after worktree add and worktree goto, and to the main one if worktree remove deleted the current directory. Load it when your shell starts.`,
    footer: message`In ~/.zshrc:${lineBreak()}
eval "$(twig shell-init zsh)"${lineBreak()}${lineBreak()}
In ~/.bashrc:${lineBreak()}
eval "$(twig shell-init bash)"`,
    showUsage: true,
  },
);

export const cli = merge(
  object({
    config: optional(
      option("--config", path({ metavar: "PATH" }), {
        description: message`Config file to use instead of the default.`,
      }),
    ),
  }),
  or(configCommand, keepCommand, repoCommand, branchCommand, worktreeCommand, shellInitCommand),
);

export type Invocation = InferValue<typeof cli>;

export const cliOptions = {
  // Matches the binary from `bun run build`.
  programName: "twig",
  version,
  brief: message`Helpers for git and GitHub workflows.`,
  help: { command: true, option: { names: ["-h", "--help"] } },
  showDefault: true,
  completion: "both",
  helpSections: { commands: "Commands", options: "Options" },
  showUsage: false,
  aboveError: "help",
  errorUsage: "command",
  termWidth: "auto",
} as const satisfies RunOptions;
