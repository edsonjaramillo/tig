import { Context, Effect, Layer, Schema, Stream } from "effect";
import type { Duration } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { envVar } from "../config/path";
import { makeProgressReader } from "./git-progress";

class GitError extends Schema.TaggedError<GitError, { readonly brand: unique symbol }>()(
  "GitError",
  {
    message: Schema.String,
    /** `undefined` if git didn't run to completion. */
    exitCode: Schema.UndefinedOr(Schema.Finite),
  },
) {}

interface Changes {
  /** Staged or unstaged changes to tracked files. */
  readonly dirty: boolean;
  /** Untracked entries; a fully untracked directory counts once. */
  readonly untracked: number;
}

interface Status extends Changes {
  /** `undefined` when HEAD is detached. */
  readonly branch: string | undefined;
  /** Whether HEAD has any commits. */
  readonly hasCommits: boolean;
}

export interface Divergence {
  readonly ahead: number;
  readonly behind: number;
}

interface Worktree {
  readonly path: string;
  /** `undefined` when HEAD is detached. */
  readonly branch: string | undefined;
  /** The hash of the commit checked out, or `undefined` if there are none yet or the repo is bare. */
  readonly head: string | undefined;
  /** Whether this is a bare repo, which has no files checked out. */
  readonly bare: boolean;
  /** Why it is locked, which may be empty, or `undefined` if it isn't. */
  readonly locked: string | undefined;
  /** Whether its directory is gone, but git still remembers it. */
  readonly prunable: boolean;
}

interface Ref {
  /** In full, e.g. `refs/heads/main`. */
  readonly name: string;
  /** Whether a worktree has this branch checked out. */
  readonly checkedOut: boolean;
  /** When it was committed or tagged, e.g. `3 days ago`. */
  readonly age: string;
  /** Whether it only stands for another ref. */
  readonly symbolic: boolean;
  /** The full name of the ref a local branch tracks, which may not exist, or `undefined`. */
  readonly upstream: string | undefined;
}

/** What a branch is configured to track, which may not exist. */
export interface Upstream {
  /** The name of a remote, its URL, or `.` for this repo. */
  readonly remote: string;
  /** The full name of the ref there, e.g. `refs/heads/main`. */
  readonly ref: string;
}

/** Where git keeps local branches, and those of origin. */
export type BranchPrefix = "refs/heads/" | "refs/remotes/origin/";

/** A branch to check out, which may have to be created first. */
export type BranchStart =
  | { readonly kind: "local"; readonly branch: string }
  /** Creates a branch that tracks the one with the same name on origin. */
  | { readonly kind: "origin"; readonly branch: string }
  /** Creates a branch without an upstream. */
  | { readonly kind: "new"; readonly branch: string; readonly startPoint: string };

/** What to check out in a new worktree. */
export type WorktreeStart = BranchStart | { readonly kind: "detached"; readonly commit: string };

const NETWORK_TIMEOUT: Duration.Input = "2 minutes";
/** Long, because big repos take a while. It only has to end a stalled clone or push eventually. */
const TRANSFER_TIMEOUT: Duration.Input = "30 minutes";

/** Set when twig runs inside a git hook; they would redirect git to that repo. */
export const UNSET_GIT_ENV = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_NAMESPACE: undefined,
};

const BASE_ENV = {
  // Fail instead of prompting for credentials.
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS_REQUIRE: "never",
  // Reading the status shouldn't take locks another git process may need.
  GIT_OPTIONAL_LOCKS: "0",
  ...UNSET_GIT_ENV,
};

/** Makes temporary commits the same every time, so they don't pile up. */
const TEMPORARY_COMMIT_ENV = {
  GIT_AUTHOR_NAME: "twig",
  GIT_AUTHOR_EMAIL: "twig",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "twig",
  GIT_COMMITTER_EMAIL: "twig",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};

/** In a partial clone, fail instead of downloading what is missing. */
const OFFLINE_ENV = { GIT_NO_LAZY_FETCH: "1" };

const SQUASH_ENV = { ...TEMPORARY_COMMIT_ENV, ...OFFLINE_ENV };

/** Shows the latest line of git's progress. */
type OnProgress = (line: string) => Effect.Effect<void>;

/** Runs the `git` binary without prompts. `dir` is always the checkout to work in. */
export class Git extends Context.Service<
  Git,
  {
    /** The root of the working tree containing `dir`. */
    topLevel(dir: string): Effect.Effect<string, GitError>;
    /** Origin's URL as configured, and with `url.<base>.insteadOf` applied. Empty without origin. */
    originUrls(dir: string): Effect.Effect<ReadonlyArray<string>, GitError>;
    /** `undefined` when HEAD is detached. */
    currentBranch(dir: string): Effect.Effect<string | undefined, GitError>;
    /** The default branch of origin, as last recorded locally. */
    originHead(dir: string): Effect.Effect<string | undefined, GitError>;
    changes(dir: string): Effect.Effect<Changes, GitError>;
    /** Like `changes`, together with what HEAD is. */
    status(dir: string): Effect.Effect<Status, GitError>;
    /**
     * Compares HEAD with `origin/<branch>`; `undefined` if that isn't known locally. Looks up
     * whether HEAD has commits unless `hasCommits` says so.
     */
    divergence(
      dir: string,
      branch: string,
      hasCommits?: boolean,
    ): Effect.Effect<Divergence | undefined, GitError>;
    /** How many commits each of two revisions has that the other doesn't. */
    compare(
      dir: string,
      options: { readonly commit: string; readonly to: string },
    ): Effect.Effect<Divergence, GitError>;
    /** Whether `commit` leads to commits that no remote-tracking branch contains. */
    isUnpushed(dir: string, commit: string): Effect.Effect<boolean, GitError>;
    /** Local branches with commits that no remote-tracking branch contains. */
    unpushedBranches(dir: string): Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Whether HEAD has commits that no branch, local or remote-tracking, contains. */
    hasUnbranchedCommits(dir: string): Effect.Effect<boolean, GitError>;
    /** Fetches from origin. Uses the network. */
    fetch(dir: string): Effect.Effect<void, GitError>;
    /**
     * Fetches one branch from origin, and fails if it doesn't exist. Leaves `origin/<branch>` alone
     * if the clone is limited to other branches. Uses the network.
     */
    fetchBranch(dir: string, branch: string): Effect.Effect<void, GitError>;
    /**
     * Fetches from origin and, if git can do both at once, records its default branch. Returns
     * whether it could; if not, that takes `refreshOriginHead`. Uses the network.
     */
    fetchWithHead(dir: string): Effect.Effect<boolean, GitError>;
    /** Asks origin for its default branch and records it. Uses the network. */
    refreshOriginHead(dir: string): Effect.Effect<void, GitError>;
    /** Clones into `destination`, which must not exist. Uses the network. */
    clone(options: {
      readonly url: string;
      readonly destination: string;
      /** `undefined` means the remote's HEAD branch. */
      readonly branch: string | undefined;
      /** Called while git is busy. Without it, git doesn't report progress. */
      readonly onProgress?: OnProgress | undefined;
    }): Effect.Effect<void, GitError>;
    /**
     * Moves the current branch to `origin/<branch>`, keeping local changes. Fails without touching
     * anything if that needs a merge or would overwrite local changes.
     */
    fastForward(dir: string, branch: string): Effect.Effect<void, GitError>;
    /** What a local branch tracks, or `undefined` if nothing. */
    upstreamOf(dir: string, branch: string): Effect.Effect<Upstream | undefined, GitError>;
    /**
     * Merges two commits without touching refs, the index or files. Returns the resulting tree, and
     * what conflicts, if anything: files, or else git's explanations. Needs Git 2.38.
     */
    previewMerge(
      dir: string,
      options: {
        readonly onto: string;
        readonly commit: string;
        /** The commit to read .gitattributes from instead of the files. Needs Git 2.41. */
        readonly attributesFrom: string | undefined;
        /** Whether to fail if a partial clone has to download something for this. */
        readonly offline: boolean;
      },
    ): Effect.Effect<
      { readonly tree: string; readonly conflicts: ReadonlyArray<string> | undefined },
      GitError
    >;
    /** Writes a commit that no ref leads to, for comparing with. Returns its hash. */
    temporaryCommit(
      dir: string,
      options: { readonly tree: string; readonly parents: ReadonlyArray<string> },
    ): Effect.Effect<string, GitError>;
    /**
     * Merges `commit` into the current branch, keeping local changes: as a fast-forward, or with a
     * merge commit if there is a `message`. If it fails, it doesn't leave an unfinished merge.
     */
    merge(
      dir: string,
      options: {
        readonly branch: string;
        readonly commit: string;
        readonly message: string | undefined;
      },
    ): Effect.Effect<void, GitError>;
    /** Whether the index differs from HEAD. */
    hasStaged(dir: string): Effect.Effect<boolean, GitError>;
    /** The files that differ between two commits, relative to the root. `offline` as above. */
    incomingFiles(
      dir: string,
      options: { readonly from: string; readonly to: string; readonly offline: boolean },
    ): Effect.Effect<ReadonlyArray<{ readonly file: string; readonly isNew: boolean }>, GitError>;
    /** Every changed or untracked file, relative to the root. */
    changedFiles(dir: string): Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Whether HEAD has any commits. */
    hasCommits(dir: string): Effect.Effect<boolean, GitError>;
    /** Adds origin, which must not exist. */
    addOrigin(dir: string, url: string): Effect.Effect<void, GitError>;
    /** Pushes a branch to origin and makes that its upstream. Uses the network. */
    push(dir: string, branch: string): Effect.Effect<void, GitError>;
    /** Whether git accepts `name` for a branch, as it is. */
    isBranchName(dir: string, name: string): Effect.Effect<boolean, GitError>;
    /**
     * Whether origin has a branch that `fetch` skips, because the clone is limited to some
     * branches. Uses the network, but only in such a clone.
     */
    isUnfetchedBranch(dir: string, branch: string): Effect.Effect<boolean, GitError>;
    /** Asks origin whether it has a branch now. Uses the network. */
    originHasBranch(dir: string, branch: string): Effect.Effect<boolean, GitError>;
    /** Whether names that differ only in case can be the same branch. */
    ignoresCase(dir: string): Effect.Effect<boolean, GitError>;
    /** The hash of the commit `revision` leads to, or `undefined` if there is none. */
    resolveCommit(dir: string, revision: string): Effect.Effect<string | undefined, GitError>;
    /** The abbreviated hash of a commit, and its age, e.g. `3 days ago`. */
    describeCommit(
      dir: string,
      commit: string,
    ): Effect.Effect<{ readonly hash: string; readonly age: string }, GitError>;
    /** Every worktree of the repo, the main one first. */
    worktrees(dir: string): Effect.Effect<ReadonlyArray<Worktree>, GitError>;
    /**
     * The root of the main worktree, or the git directory if the repo is bare. Takes what
     * `worktrees` and `isLinkedWorktree` return for `dir`.
     */
    mainWorktree(
      dir: string,
      known: { readonly worktrees: ReadonlyArray<Worktree>; readonly isLinked: boolean },
    ): Effect.Effect<string, GitError>;
    /** Whether `dir` is in a worktree made by `git worktree add`. */
    isLinkedWorktree(dir: string): Effect.Effect<boolean, GitError>;
    /**
     * The commit of every branch that is local, or was last fetched from origin, by its name without
     * `prefix`. Leaves out `origin/HEAD`.
     */
    branches(
      dir: string,
      prefix: BranchPrefix,
    ): Effect.Effect<ReadonlyMap<string, string>, GitError>;
    /** Local branches, branches of origin and tags, newest first. Leaves out `origin/HEAD`. */
    refs(dir: string): Effect.Effect<ReadonlyArray<Ref>, GitError>;
    /** Adds a worktree at `destination`, an absolute path that must not exist. */
    addWorktree(
      dir: string,
      options: { readonly destination: string; readonly start: WorktreeStart },
    ): Effect.Effect<void, GitError>;
    /**
     * Removes the linked worktree at `path`, or only its registration if the directory is gone.
     * Ignored files are deleted too. `dir` must be in another worktree.
     */
    removeWorktree(
      dir: string,
      options: {
        readonly path: string;
        /** Whether to delete changes, untracked files and submodules as well. */
        readonly force: boolean;
      },
    ): Effect.Effect<void, GitError>;
    /** Creates a branch without an upstream, leaving HEAD alone. */
    createBranch(
      dir: string,
      options: { readonly branch: string; readonly startPoint: string },
    ): Effect.Effect<void, GitError>;
    /**
     * Checks out a branch in the current worktree, keeping local changes. Fails without touching
     * anything if that would overwrite local changes, untracked files or ignored ones.
     */
    switchBranch(dir: string, start: BranchStart): Effect.Effect<void, GitError>;
    /**
     * Fails like `switchBranch` if local changes are in the way of `commit`; may name only one, and
     * doesn't notice ignored files. `what` they are in the way of is "switching" by default. With
     * `offline`, fails if a partial clone has to download something for this.
     */
    checkSwitch(
      dir: string,
      commit: string,
      options?: { readonly what?: string; readonly offline?: boolean },
    ): Effect.Effect<void, GitError>;
    /**
     * The branch checked out before the current one, even if it's deleted by now, or a hash if HEAD
     * was detached. `undefined` if there was none.
     */
    previousBranch(dir: string): Effect.Effect<string | undefined, GitError>;
    /** How many commits HEAD has that are neither in `commit` nor on any remote-tracking branch. */
    countUnpushed(dir: string, commit: string): Effect.Effect<number, GitError>;
    /**
     * Whether `into` contains `commit`, or a single commit with the same combined changes, as a
     * squash merge makes. Misses merges that changed something. Doesn't use the network.
     */
    isMerged(
      dir: string,
      options: { readonly commit: string; readonly into: string },
    ): Effect.Effect<boolean, GitError>;
    /** Deletes a local branch and its config, even if that loses commits. */
    deleteBranch(dir: string, branch: string): Effect.Effect<void, GitError>;
    /** Whether `commit` leads to commits on no tag and no branch, not counting `exceptBranches`. */
    hasUnreachableCommits(
      dir: string,
      commit: string,
      exceptBranches?: ReadonlyArray<string>,
    ): Effect.Effect<boolean, GitError>;
    /** Ignored files; a fully ignored directory is listed once, with a slash at the end. */
    ignoredFiles(dir: string): Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Whether the worktree with its root at `dir` contains submodules, initialized or not. */
    hasSubmodules(dir: string): Effect.Effect<boolean, GitError>;
    /** Files marked skip-worktree or assume-unchanged, whose changes `changes` can't see. */
    unwatchedFiles(dir: string): Effect.Effect<ReadonlyArray<string>, GitError>;
    /** The git directory of the worktree itself, not the one it shares with others. */
    gitDir(dir: string): Effect.Effect<string, GitError>;
  }
>()("twig/services/git") {}

/** Whether git knows `remote.<name>.followRemoteHEAD`, given what `git --version` prints. */
export const canFollowRemoteHead = (version: string): boolean => {
  const [, major, minor] = /^git version (\d+)\.(\d+)/.exec(version) ?? [];
  // Added in 2.48. Older versions ignore it without an error.
  return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 48);
};

/** The git command that `args` run, for messages. */
const labelOf = (args: ReadonlyArray<string>): string =>
  `git ${(args[0] === "-c" ? args[2] : args[0]) ?? ""}`;

const exitError = (
  args: ReadonlyArray<string>,
  { stderr, exitCode }: { readonly stderr: string; readonly exitCode: number },
) =>
  GitError.make({
    message: `${labelOf(args)}: ${stderr || `exited with code ${exitCode}`}`,
    exitCode,
  });

/** Explains a failure caused by `OFFLINE_ENV`. */
const explainOffline = (error: GitError): GitError =>
  /lazy fetching disabled|promisor remote/.test(error.message)
    ? GitError.make({
        message:
          "can't check this without the network, because this partial clone doesn't have all the files",
        exitCode: error.exitCode,
      })
    : error;

/** Reads what `git merge-tree -z --name-only` prints after the tree if there are conflicts. */
const parseConflicts = (fields: ReadonlyArray<string>): ReadonlyArray<string> => {
  const end = fields.indexOf("");
  const files = end === -1 ? fields : fields.slice(0, end);
  if (files.length > 0) {
    return files;
  }
  // Some conflicts are about no file in particular. Each message follows its type, such as
  // "CONFLICT (contents)", or "Auto-merging" for those that don't matter.
  const messages = fields.filter((_, index) => fields[index - 1]?.startsWith("CONFLICT") === true);
  return messages.length > 0 ? messages.map((text) => text.trim()) : ["unknown files"];
};

const worktreeArgs = (destination: string, start: WorktreeStart): ReadonlyArray<string> => {
  switch (start.kind) {
    case "local":
      return ["--", destination, start.branch];
    case "origin":
      return [
        "--track",
        "-b",
        start.branch,
        "--",
        destination,
        `refs/remotes/origin/${start.branch}`,
      ];
    case "new":
      return ["--no-track", "-b", start.branch, "--", destination, start.startPoint];
    case "detached":
      return ["--detach", "--", destination, start.commit];
  }
};

const switchArgs = (start: BranchStart): ReadonlyArray<string> => {
  switch (start.kind) {
    case "local":
      return ["--no-guess", start.branch];
    case "origin":
      return ["--track", "-c", start.branch, `refs/remotes/origin/${start.branch}`];
    case "new":
      return ["--no-track", "-c", start.branch, start.startPoint];
  }
};

/** Names the files in the way, if that's why git failed. */
const explainConflict =
  (what: string) =>
  (error: GitError): GitError => {
    // Git lists the files on lines indented with a tab, except that read-tree quotes just one.
    // Hooks can print such lines too, so only look below git's own messages.
    const lists = error.message.matchAll(
      /would (?:be (?:overwritten|removed) by \w+|lose untracked files in them):\n((?:\t.+(?:\n|$))+)/g,
    );
    const listed = [...lists].flatMap(([, list = ""]) =>
      list
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.slice(1)),
    );
    const quoted = /error: (?:Entry|Untracked working tree file) '(.+)' /.exec(error.message);
    const files = listed.length === 0 && quoted !== null ? [quoted[1]] : listed;
    return files.length === 0
      ? error
      : GitError.make({
          message: `local changes are in the way of ${what}: ${files.join(", ")}`,
          exitCode: error.exitCode,
        });
  };

/** Reports progress as it arrives, and returns the rest of the output. */
const readProgress =
  (onProgress: OnProgress) =>
  <E>(output: Stream.Stream<string, E>) =>
    Effect.suspend(() => {
      const reader = makeProgressReader();
      return output.pipe(
        Stream.runForEach((chunk) => {
          const line = reader.read(chunk);
          return line === undefined ? Effect.void : onProgress(line);
        }),
        Effect.map(reader.messages),
      );
    });

export const layer = Layer.effect(
  Git,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    /** Runs git to completion, whatever its exit code. */
    const exec = Effect.fnUntraced(function* (
      dir: string,
      args: ReadonlyArray<string>,
      env: Readonly<Record<string, string | undefined>> = {},
      /** Only for commands with `--progress`, which is then left out of errors. */
      onProgress?: OnProgress,
    ) {
      const label = labelOf(args);
      const [stdout, stderr, exitCode] = yield* spawner
        .spawn(
          ChildProcess.make("git", ["-C", dir, ...args], {
            env: { ...env, ...BASE_ENV },
            extendEnv: true,
            stdin: "ignore",
            forceKillAfter: "5 seconds",
          }),
        )
        .pipe(
          Effect.flatMap((handle) =>
            Effect.all(
              [
                handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
                handle.stderr.pipe(
                  Stream.decodeText(),
                  onProgress === undefined ? Stream.mkString : readProgress(onProgress),
                ),
                handle.exitCode,
              ],
              { concurrency: "unbounded" },
            ),
          ),
          Effect.scoped,
          Effect.mapError((error) =>
            GitError.make({
              message:
                error.reason._tag === "NotFound"
                  ? "can't find git; is it installed and on $PATH?"
                  : `${label}: ${error.message}`,
              exitCode: undefined,
            }),
          ),
        );
      return { stdout: stdout.trimEnd(), stderr: stderr.trim(), exitCode };
    });

    const run = Effect.fnUntraced(function* (...parameters: Parameters<typeof exec>) {
      const result = yield* exec(...parameters);
      return result.exitCode === 0 ? result.stdout : yield* exitError(parameters[1], result);
    });

    /** For queries where git exits 1 to say "not set". */
    const query = (
      dir: string,
      args: ReadonlyArray<string>,
      env?: Readonly<Record<string, string>>,
    ) =>
      run(dir, args, env).pipe(
        Effect.catchIf(
          (error) => error.exitCode === 1,
          () => Effect.succeed(""),
        ),
        Effect.map((output) => (output === "" ? undefined : output)),
      );

    const commitOf = (dir: string, revision: string) =>
      query(dir, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);

    // The full ref is needed: --short prints "heads/main" if a tag is also called main.
    const symbolicRef = (dir: string, ref: string, prefix: string) =>
      query(dir, ["symbolic-ref", "--quiet", ref]).pipe(
        Effect.map((target) =>
          target?.startsWith(prefix) === true ? target.slice(prefix.length) : undefined,
        ),
      );

    /** The user's own ssh command, made to fail instead of prompting. */
    const batchSshCommand = Effect.fnUntraced(function* (dir: string) {
      const command =
        (yield* envVar("GIT_SSH_COMMAND")) ??
        (yield* query(dir, ["config", "--get", "core.sshCommand"]));
      // $GIT_SSH is a program, not a command line, so it can't take options.
      return command === undefined && (yield* envVar("GIT_SSH")) !== undefined
        ? undefined
        : `${command ?? "ssh"} -o BatchMode=yes`;
    });

    const runWithin = Effect.fnUntraced(function* (
      timeout: Duration.Input,
      dir: string,
      args: ReadonlyArray<string>,
      sshCommand: string | undefined,
      onProgress?: OnProgress,
    ) {
      const env = sshCommand === undefined ? {} : { GIT_SSH_COMMAND: sshCommand };
      return yield* run(dir, args, env, onProgress).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            GitError.make({
              message: `${labelOf(args)}: timed out after ${timeout}`,
              exitCode: undefined,
            }),
        }),
      );
    });

    const runNetwork = Effect.fnUntraced(function* (dir: string, args: ReadonlyArray<string>) {
      const sshCommand = yield* batchSshCommand(dir);
      yield* runWithin(NETWORK_TIMEOUT, dir, args, sshCommand);
    });

    // Cached, because it's the same for every repo.
    const followsRemoteHead = yield* Effect.cached(
      run("/", ["--version"]).pipe(
        Effect.map(canFollowRemoteHead),
        Effect.orElseSucceed(() => false),
      ),
    );

    /** Whether fetching gets every branch, unlike in a single-branch clone. */
    const fetchesAllBranches = (dir: string) =>
      query(dir, ["config", "--get-all", "remote.origin.fetch"]).pipe(
        Effect.map((refspecs) => refspecs?.includes("refs/heads/*:refs/remotes/origin/*") === true),
      );

    const fetch = (dir: string) => runNetwork(dir, ["fetch", "--quiet", "origin"]);

    const topLevel = (dir: string) => run(dir, ["rev-parse", "--show-toplevel"]);

    const worktrees = Effect.fnUntraced(function* (dir: string) {
      const output = yield* run(dir, ["worktree", "list", "--porcelain", "-z"]);
      // Every line ends with a NUL, and so does every entry.
      return output
        .split("\0\0")
        .filter((entry) => entry !== "")
        .map((entry) => {
          const lines = entry.split("\0");
          const valueOf = (key: string) =>
            lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
          const head = valueOf("HEAD");
          return {
            path: valueOf("worktree") ?? "",
            branch: valueOf("branch")?.slice("refs/heads/".length),
            // All zeros before the first commit.
            head: head === undefined || /^0+$/.test(head) ? undefined : head,
            bare: lines.includes("bare"),
            locked: lines.includes("locked") ? "" : valueOf("locked"),
            prunable: lines.some((line) => /^prunable( |$)/.test(line)),
          };
        });
    });

    const isLinkedWorktree = Effect.fnUntraced(function* (dir: string) {
      const output = yield* run(dir, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
        "--git-common-dir",
      ]);
      const [own, common] = output.split("\n");
      return own !== common;
    });

    const originHasBranch = Effect.fnUntraced(function* (dir: string, branch: string) {
      const sshCommand = yield* batchSshCommand(dir);
      const found = yield* runWithin(
        NETWORK_TIMEOUT,
        dir,
        ["ls-remote", "origin", `refs/heads/${branch}`],
        sshCommand,
      );
      return found !== "";
    });

    const deleteBranch = (dir: string, branch: string) =>
      run(dir, ["branch", "--quiet", "-D", "--", branch]).pipe(
        Effect.asVoid,
        Effect.uninterruptible,
      );

    const compare = Effect.fnUntraced(function* (
      dir: string,
      { commit, to }: { readonly commit: string; readonly to: string },
    ) {
      const output = yield* run(dir, ["rev-list", "--left-right", "--count", `${commit}...${to}`]);
      const [ahead, behind] = output.split(/\s+/).map(Number);
      return { ahead: ahead ?? 0, behind: behind ?? 0 };
    });

    const isUnpushed = (dir: string, revision: string) =>
      run(dir, ["rev-list", "--max-count=1", revision, "--not", "--remotes"]).pipe(
        Effect.map((commit) => commit !== ""),
      );

    const switchBranch = Effect.fnUntraced(function* (dir: string, start: BranchStart) {
      // By default git overwrites ignored files, such as .env.
      const change = (args: ReadonlyArray<string>) =>
        run(dir, ["switch", "--quiet", "--no-overwrite-ignore", ...args]);
      // Before the first commit HEAD may already point to the new branch.
      if (start.kind === "local" || (yield* commitOf(dir, "HEAD")) === undefined) {
        yield* change(switchArgs(start));
        return;
      }
      // `git switch -c` updates the files first, and leaves them that way if it then can't create
      // the branch, for example `feat` when there is a `feat/x`.
      const { branch } = start;
      yield* run(dir, [
        "branch",
        "--quiet",
        ...(start.kind === "origin"
          ? ["--track", "--", branch, `refs/remotes/origin/${branch}`]
          : ["--no-track", "--", branch, start.startPoint]),
      ]);
      yield* change(["--no-guess", branch]).pipe(
        Effect.tapError(() =>
          symbolicRef(dir, "HEAD", "refs/heads/").pipe(
            // A failing hook doesn't undo the switch.
            Effect.flatMap((current) =>
              current === branch ? Effect.void : deleteBranch(dir, branch),
            ),
            Effect.ignore,
          ),
        ),
      );
    });

    return Git.of({
      topLevel,
      originUrls: Effect.fnUntraced(function* (dir) {
        const configured = yield* query(dir, ["config", "--get", "remote.origin.url"]);
        return configured === undefined
          ? []
          : [configured, yield* run(dir, ["remote", "get-url", "origin"])];
      }),
      currentBranch: (dir) => symbolicRef(dir, "HEAD", "refs/heads/"),
      originHead: (dir) => symbolicRef(dir, "refs/remotes/origin/HEAD", "refs/remotes/origin/"),
      changes: Effect.fnUntraced(function* (dir) {
        const output = yield* run(dir, ["status", "--porcelain", "--untracked-files=normal"]);
        const lines = output === "" ? [] : output.split("\n");
        const untracked = lines.filter((line) => line.startsWith("?? ")).length;
        return { dirty: lines.length > untracked, untracked };
      }),
      status: Effect.fnUntraced(function* (dir) {
        const output = yield* run(dir, [
          "status",
          "--porcelain=v2",
          "--branch",
          // Counting the commits between HEAD and its upstream can be slow, and isn't used.
          "--no-ahead-behind",
          "--untracked-files=normal",
        ]);
        const lines = output.split("\n");
        const valueOf = (key: string) =>
          lines.find((line) => line.startsWith(`# ${key} `))?.slice(key.length + 3);
        const shown = valueOf("branch.head");
        return {
          // "(detached)" could also be a branch, and git shows "(null)" for refs that aren't one.
          branch:
            shown?.startsWith("(") === true
              ? yield* symbolicRef(dir, "HEAD", "refs/heads/")
              : shown,
          hasCommits: valueOf("branch.oid") !== "(initial)",
          // Changed, renamed and unmerged files.
          dirty: lines.some((line) => /^[12u] /.test(line)),
          untracked: lines.filter((line) => line.startsWith("? ")).length,
        };
      }),
      divergence: Effect.fnUntraced(function* (dir, branch, hasCommits) {
        const ref = `refs/remotes/origin/${branch}`;
        const known = yield* commitOf(dir, ref);
        if (known === undefined) {
          return undefined;
        }
        if (!(hasCommits ?? (yield* commitOf(dir, "HEAD")) !== undefined)) {
          // Cloned while the remote was empty, so there is nothing to compare yet.
          const count = yield* run(dir, ["rev-list", "--count", ref]);
          return { ahead: 0, behind: Number(count) };
        }
        return yield* compare(dir, { commit: "HEAD", to: ref });
      }),
      compare,
      isUnpushed,
      unpushedBranches: Effect.fnUntraced(function* (dir) {
        // Usually everything is pushed, so ask once before checking each branch.
        if (!(yield* isUnpushed(dir, "--branches"))) {
          return [];
        }
        const refs = yield* run(dir, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
        const found = yield* Effect.filter(refs.split("\n"), (ref) => isUnpushed(dir, ref));
        return found.map((ref) => ref.slice("refs/heads/".length));
      }),
      hasUnbranchedCommits: (dir) =>
        run(dir, ["rev-list", "--max-count=1", "HEAD", "--not", "--branches", "--remotes"]).pipe(
          Effect.map((commit) => commit !== ""),
        ),
      fetch,
      fetchBranch: (dir, branch) =>
        runNetwork(dir, ["fetch", "--quiet", "origin", `refs/heads/${branch}`]),
      fetchWithHead: Effect.fnUntraced(function* (dir) {
        // Git doesn't say so if it can't record a default branch that the clone skips.
        if (!(yield* followsRemoteHead) || !(yield* fetchesAllBranches(dir))) {
          yield* fetch(dir);
          return false;
        }
        yield* runNetwork(dir, [
          "-c",
          "remote.origin.followRemoteHEAD=always",
          "fetch",
          "--quiet",
          "origin",
        ]);
        return true;
      }),
      refreshOriginHead: (dir) => runNetwork(dir, ["remote", "set-head", "origin", "--auto"]),
      clone: Effect.fnUntraced(function* ({ url, destination, branch, onProgress }) {
        // Don't look up core.sshCommand: it can depend on the destination, which only git clone
        // itself knows how to handle. Without a terminal, ssh can't prompt anyway.
        const sshCommand = yield* envVar("GIT_SSH_COMMAND");
        yield* runWithin(
          TRANSFER_TIMEOUT,
          // Run from the root, so the config of a repo twig is started in doesn't apply.
          "/",
          [
            "clone",
            onProgress === undefined ? "--quiet" : "--progress",
            // Overrides the user's clone.defaultRemoteName.
            "--origin=origin",
            ...(branch === undefined ? [] : [`--branch=${branch}`]),
            "--",
            url,
            destination,
          ],
          sshCommand === undefined ? undefined : `${sshCommand} -o BatchMode=yes`,
          onProgress,
        );
      }),
      fastForward: (dir, branch) =>
        run(dir, [
          "merge",
          "--quiet",
          "--ff-only",
          // Overrides the user's merge.autoStash, which would stash and reapply local changes.
          "--no-autostash",
          `refs/remotes/origin/${branch}`,
        ]).pipe(
          Effect.asVoid,
          // Stopping git halfway would leave some files updated and HEAD behind.
          Effect.uninterruptible,
          Effect.mapError(explainConflict("incoming commits")),
        ),
      upstreamOf: Effect.fnUntraced(function* (dir, branch) {
        // Not %(upstream), which is empty for a branch that the clone doesn't fetch.
        const [remote, ref] = yield* Effect.all(
          [
            query(dir, ["config", "--get", `branch.${branch}.remote`]),
            query(dir, ["config", "--get", `branch.${branch}.merge`]),
          ],
          { concurrency: "unbounded" },
        );
        return remote === undefined || ref === undefined ? undefined : { remote, ref };
      }),
      previewMerge: Effect.fnUntraced(function* (dir, { onto, commit, attributesFrom, offline }) {
        const args = [
          "merge-tree",
          "--write-tree",
          "--name-only",
          "--messages",
          "-z",
          onto,
          commit,
        ];
        const result = yield* exec(
          dir,
          [...(attributesFrom === undefined ? [] : [`--attr-source=${attributesFrom}`]), ...args],
          offline ? OFFLINE_ENV : {},
        );
        // Git prints its usage if it doesn't know an option.
        if (result.exitCode === 129) {
          return yield* GitError.make({
            message:
              attributesFrom === undefined
                ? "merging needs Git 2.38 or later"
                : "merging two branches that change .gitattributes needs Git 2.41 or later",
            exitCode: result.exitCode,
          });
        }
        const [tree = "", ...fields] = result.stdout.split("\0");
        // It exits 1 if there are conflicts.
        if (result.exitCode > 1 || tree === "") {
          return yield* explainOffline(exitError(args, result));
        }
        return { tree, conflicts: result.exitCode === 0 ? undefined : parseConflicts(fields) };
      }),
      temporaryCommit: (dir, { tree, parents }) =>
        run(
          dir,
          ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", "temporary"],
          TEMPORARY_COMMIT_ENV,
        ),
      merge: Effect.fnUntraced(function* (dir, { branch, commit, message }) {
        // The user's environment may set some config this way too.
        const count = Number((yield* envVar("GIT_CONFIG_COUNT")) ?? 0);
        const env = {
          // Could choose another strategy, which the options below wouldn't override. Not with -c,
          // which can't set this for a branch with an equals sign in its name.
          GIT_CONFIG_COUNT: String(count + 1),
          [`GIT_CONFIG_KEY_${count}`]: `branch.${branch}.mergeOptions`,
          [`GIT_CONFIG_VALUE_${count}`]: "",
        };
        const args = [
          "merge",
          "--quiet",
          // Overrides the user's merge.autoStash, which would stash and reapply local changes.
          "--no-autostash",
          ...(message === undefined
            ? ["--ff-only", "--no-overwrite-ignore"]
            : ["--no-ff", "--no-squash", "--commit", "--no-edit", "-s", "ort", "-m", message]),
          commit,
        ];
        yield* run(dir, args, env).pipe(
          Effect.mapError(explainConflict("incoming commits")),
          Effect.catch(
            Effect.fnUntraced(function* (error) {
              // Such as when a hook rejects the merge commit.
              if ((yield* commitOf(dir, "MERGE_HEAD")) !== undefined) {
                yield* run(dir, ["merge", "--abort"]).pipe(
                  Effect.mapError((abortError) =>
                    GitError.make({
                      message: `${error.message}\nthe merge is unfinished: ${abortError.message}`,
                      exitCode: abortError.exitCode,
                    }),
                  ),
                );
              }
              return yield* GitError.make({
                // No longer possible after aborting.
                message: error.message.replace(/\n?Not committing merge; use 'git commit'.*/, ""),
                exitCode: error.exitCode,
              });
            }),
          ),
          // Stopping git halfway would leave some files updated and HEAD behind.
          Effect.uninterruptible,
        );
      }),
      hasStaged: Effect.fnUntraced(function* (dir) {
        const args = [
          "diff-index",
          "--cached",
          "--quiet",
          "--ignore-submodules=none",
          "HEAD",
          "--",
        ];
        const result = yield* exec(dir, args);
        return result.exitCode > 1 ? yield* exitError(args, result) : result.exitCode === 1;
      }),
      incomingFiles: Effect.fnUntraced(function* (dir, { from, to, offline }) {
        const args = [
          "diff-tree",
          "-r",
          "-z",
          "--name-status",
          "--no-renames",
          // Overrides the user's diff.relative.
          "--no-relative",
          from,
          to,
        ];
        const output = yield* run(dir, args, offline ? OFFLINE_ENV : {}).pipe(
          Effect.mapError(explainOffline),
        );
        // Statuses and names alternate.
        const fields = output.split("\0");
        return fields.flatMap((file, index) =>
          index % 2 === 1 ? [{ file, isNew: fields[index - 1] === "A" }] : [],
        );
      }),
      changedFiles: Effect.fnUntraced(function* (dir) {
        const output = yield* run(dir, [
          "status",
          "--porcelain",
          "-z",
          // A rename would add an entry without a status.
          "--no-renames",
          "--untracked-files=all",
        ]);
        return output
          .split("\0")
          .filter((entry) => entry !== "")
          .map((entry) => entry.slice(3));
      }),
      hasCommits: (dir) => commitOf(dir, "HEAD").pipe(Effect.map((commit) => commit !== undefined)),
      addOrigin: (dir, url) => run(dir, ["remote", "add", "origin", url]).pipe(Effect.asVoid),
      push: Effect.fnUntraced(function* (dir, branch) {
        const sshCommand = yield* batchSshCommand(dir);
        const ref = `refs/heads/${branch}`;
        yield* runWithin(
          TRANSFER_TIMEOUT,
          dir,
          ["push", "--quiet", "--set-upstream", "origin", `${ref}:${ref}`],
          sshCommand,
        );
      }),
      isBranchName: (dir, name) =>
        run(dir, ["check-ref-format", "--branch", name]).pipe(
          // Git expands @{-1} to the previous branch.
          Effect.map((expanded) => expanded === name),
          Effect.catchIf(
            (error) => error.exitCode !== undefined,
            () => Effect.succeed(false),
          ),
        ),
      isUnfetchedBranch: Effect.fnUntraced(function* (dir, branch) {
        return !(yield* fetchesAllBranches(dir)) && (yield* originHasBranch(dir, branch));
      }),
      originHasBranch,
      ignoresCase: (dir) =>
        query(dir, ["config", "--type=bool", "--get", "core.ignoreCase"]).pipe(
          Effect.map((value) => value === "true"),
        ),
      resolveCommit: (dir, revision) =>
        query(dir, [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${revision}^{commit}`,
        ]).pipe(
          // A negated revision, ^main, resolves to a negated hash.
          Effect.map((output) => (output?.startsWith("^") === true ? undefined : output)),
        ),
      describeCommit: Effect.fnUntraced(function* (dir, commit) {
        const output = yield* run(dir, [
          "show",
          "--no-patch",
          // Overrides the user's log.showSignature, which would print before the format.
          "--no-show-signature",
          "--format=%h%x00%cr",
          commit,
        ]);
        const [hash = commit, age = ""] = output.split("\0");
        return { hash, age };
      }),
      worktrees,
      mainWorktree: (dir, { worktrees: [first], isLinked }) => {
        const listed = first?.path ?? dir;
        // In a submodule git lists its git directory, inside that of the superproject, instead.
        return topLevel(isLinked ? listed : dir).pipe(Effect.orElseSucceed(() => listed));
      },
      isLinkedWorktree,
      branches: Effect.fnUntraced(function* (dir, prefix) {
        const output = yield* run(dir, [
          "for-each-ref",
          "--format=%(refname) %(objectname) %(symref)",
          prefix,
        ]);
        return new Map(
          output.split("\n").flatMap((line) => {
            const [name = "", commit = "", symref = ""] = line.split(" ");
            return name === "" || (name === "refs/remotes/origin/HEAD" && symref !== "")
              ? []
              : [[name.slice(prefix.length), commit] as const];
          }),
        );
      }),
      refs: Effect.fnUntraced(function* (dir) {
        const output = yield* run(dir, [
          "for-each-ref",
          "--sort=-creatordate",
          "--format=%(refname)%00%(symref)%00%(worktreepath)%00%(creatordate:relative)%00%(upstream)",
          "refs/heads",
          "refs/remotes/origin",
          "refs/tags",
        ]);
        return output.split("\n").flatMap((line) => {
          const [name = "", symref, worktree, age = "", upstream = ""] = line.split("\0");
          return name === "" || (name === "refs/remotes/origin/HEAD" && symref !== "")
            ? []
            : [
                {
                  name,
                  checkedOut: worktree !== "",
                  symbolic: symref !== "",
                  age,
                  upstream: upstream === "" ? undefined : upstream,
                },
              ];
        });
      }),
      addWorktree: (dir, { destination, start }) =>
        run(dir, ["worktree", "add", ...worktreeArgs(destination, start)]).pipe(Effect.asVoid),
      removeWorktree: (dir, { path, force }) =>
        run(dir, ["worktree", "remove", ...(force ? ["--force"] : []), "--", path]).pipe(
          Effect.asVoid,
          // Stopping git halfway would leave some of the files.
          Effect.uninterruptible,
        ),
      createBranch: (dir, { branch, startPoint }) =>
        run(dir, ["branch", "--quiet", "--no-track", "--", branch, startPoint]).pipe(Effect.asVoid),
      switchBranch: (dir, start) =>
        switchBranch(dir, start).pipe(
          // Stopping git halfway would leave some files updated and HEAD behind.
          Effect.uninterruptible,
          Effect.mapError(explainConflict("switching")),
        ),
      checkSwitch: (dir, commit, { what = "switching", offline = false } = {}) =>
        // Like `git status`, notice files that were touched but not changed.
        run(dir, ["update-index", "-q", "--refresh"]).pipe(
          Effect.ignore,
          Effect.andThen(
            run(
              dir,
              ["read-tree", "--dry-run", "-m", "-u", "HEAD", commit],
              offline ? OFFLINE_ENV : {},
            ),
          ),
          Effect.asVoid,
          Effect.mapError(explainOffline),
          Effect.mapError(explainConflict(what)),
        ),
      previousBranch: (dir) =>
        run(dir, ["check-ref-format", "--branch", "@{-1}"]).pipe(
          Effect.catchIf(
            (error) => error.exitCode !== undefined,
            () => Effect.undefined,
          ),
        ),
      countUnpushed: (dir, commit) =>
        run(dir, ["rev-list", "--count", "HEAD", "--not", commit, "--remotes"]).pipe(
          Effect.map(Number),
        ),
      isMerged: Effect.fnUntraced(function* (dir, { commit, into }) {
        const base = yield* query(dir, ["merge-base", into, commit]);
        if (base === undefined || base === commit) {
          return base === commit;
        }
        const compare = Effect.gen(function* () {
          const treeOf = (revision: string) => run(dir, ["rev-parse", `${revision}^{tree}`]);
          const tree = yield* treeOf(commit);
          // Commits that cancel each other out would match any empty commit.
          if (tree === (yield* treeOf(base))) {
            return false;
          }
          const squashed = yield* run(
            dir,
            ["commit-tree", tree, "-p", base, "-m", "squash"],
            SQUASH_ENV,
          );
          const output = yield* run(
            dir,
            ["rev-list", "--cherry-mark", "--no-merges", `${into}...${squashed}`],
            SQUASH_ENV,
          );
          // An equals sign marks commits with the same changes, but that ignores whitespace.
          const similar = output
            .split("\n")
            .filter((line) => line.startsWith("=") && line !== `=${squashed}`)
            .map((line) => line.slice(1));
          for (const candidate of similar) {
            // It has exactly the same changes if merging them again adds nothing.
            const merged = yield* query(
              dir,
              ["merge-tree", "--write-tree", candidate, squashed],
              SQUASH_ENV,
            );
            if (merged === (yield* treeOf(candidate))) {
              return true;
            }
          }
          return false;
        });
        return yield* compare.pipe(
          // In a partial clone the files to compare may be missing.
          Effect.catchIf(
            (error) => error.exitCode !== undefined,
            () => Effect.succeed(false),
          ),
        );
      }),
      deleteBranch,
      hasUnreachableCommits: (dir, commit, exceptBranches = []) =>
        run(dir, [
          "rev-list",
          "--max-count=1",
          commit,
          "--not",
          // Only apply to the --branches after them.
          ...exceptBranches.map((branch) => `--exclude=${branch}`),
          "--branches",
          "--remotes",
          "--tags",
        ]).pipe(Effect.map((found) => found !== "")),
      ignoredFiles: Effect.fnUntraced(function* (dir) {
        const output = yield* run(dir, [
          "status",
          "--porcelain",
          "-z",
          // A rename would add an entry without a status.
          "--no-renames",
          "--untracked-files=normal",
          "--ignored",
        ]);
        return output
          .split("\0")
          .filter((entry) => entry.startsWith("!! "))
          .map((entry) => entry.slice(3));
      }),
      hasSubmodules: (dir) =>
        run(dir, ["ls-files", "--stage", "-z"]).pipe(
          Effect.map((output) => output.split("\0").some((entry) => entry.startsWith("160000 "))),
        ),
      unwatchedFiles: (dir) =>
        run(dir, ["ls-files", "-v", "-z"]).pipe(
          Effect.map((output) =>
            output
              .split("\0")
              // S is skip-worktree; lowercase is assume-unchanged.
              .filter((entry) => /^[Sa-z] /.test(entry))
              .map((entry) => entry.slice(2)),
          ),
        ),
      gitDir: (dir) => run(dir, ["rev-parse", "--absolute-git-dir"]),
    });
  }),
);
