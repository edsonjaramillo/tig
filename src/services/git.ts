import { Context, Effect, Layer, Schema, Stream } from "effect";
import type { Duration } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { envVar } from "../config/path";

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
}

/** What to check out in a new worktree. */
export type WorktreeStart =
  | { readonly kind: "local"; readonly branch: string }
  /** Creates a branch that tracks the one with the same name on origin. */
  | { readonly kind: "origin"; readonly branch: string }
  /** Creates a branch without an upstream. */
  | { readonly kind: "new"; readonly branch: string; readonly startPoint: string }
  | { readonly kind: "detached"; readonly commit: string };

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
    /** Compares HEAD with `origin/<branch>`; `undefined` if that isn't known locally. */
    divergence(dir: string, branch: string): Effect.Effect<Divergence | undefined, GitError>;
    /** Local branches with commits that no remote-tracking branch contains. */
    unpushedBranches(dir: string): Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Whether HEAD has commits that no branch, local or remote-tracking, contains. */
    hasUnbranchedCommits(dir: string): Effect.Effect<boolean, GitError>;
    /** Fetches from origin. Uses the network. */
    fetch(dir: string): Effect.Effect<void, GitError>;
    /** Asks origin for its default branch and records it. Uses the network. */
    refreshOriginHead(dir: string): Effect.Effect<void, GitError>;
    /** Clones into `destination`, which must not exist. Uses the network. */
    clone(options: {
      readonly url: string;
      readonly destination: string;
      /** `undefined` means the remote's HEAD branch. */
      readonly branch: string | undefined;
    }): Effect.Effect<void, GitError>;
    /**
     * Moves the current branch to `origin/<branch>`, keeping local changes. Fails without touching
     * anything if that needs a merge or would overwrite local changes.
     */
    fastForward(dir: string, branch: string): Effect.Effect<void, GitError>;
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
    /** The hash of the commit `revision` leads to, or `undefined` if there is none. */
    resolveCommit(dir: string, revision: string): Effect.Effect<string | undefined, GitError>;
    /** The abbreviated hash of a commit, and its age, e.g. `3 days ago`. */
    describeCommit(
      dir: string,
      commit: string,
    ): Effect.Effect<{ readonly hash: string; readonly age: string }, GitError>;
    /** Every worktree of the repo, the main one first. */
    worktrees(dir: string): Effect.Effect<ReadonlyArray<Worktree>, GitError>;
    /** The root of the main worktree, or the git directory if the repo is bare. */
    mainWorktree(dir: string): Effect.Effect<string, GitError>;
    /** Whether `dir` is in a worktree made by `git worktree add`. */
    isLinkedWorktree(dir: string): Effect.Effect<boolean, GitError>;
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
    /** Deletes a local branch and its config, even if that loses commits. */
    deleteBranch(dir: string, branch: string): Effect.Effect<void, GitError>;
    /** Whether `commit` leads to commits on no tag and no branch, not counting `exceptBranch`. */
    hasUnreachableCommits(
      dir: string,
      commit: string,
      exceptBranch?: string,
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

export const layer = Layer.effect(
  Git,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const run = Effect.fnUntraced(function* (
      dir: string,
      args: ReadonlyArray<string>,
      sshCommand?: string,
    ) {
      const label = `git ${args[0] ?? ""}`;
      const [stdout, stderr, exitCode] = yield* spawner
        .spawn(
          ChildProcess.make("git", ["-C", dir, ...args], {
            env:
              sshCommand === undefined
                ? BASE_ENV
                : Object.assign({ GIT_SSH_COMMAND: sshCommand }, BASE_ENV),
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
                handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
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
      if (exitCode !== 0) {
        return yield* GitError.make({
          message: `${label}: ${stderr.trim() || `exited with code ${exitCode}`}`,
          exitCode,
        });
      }
      return stdout.trimEnd();
    });

    /** For queries where git exits 1 to say "not set". */
    const query = (dir: string, args: ReadonlyArray<string>) =>
      run(dir, args).pipe(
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
    ) {
      return yield* run(dir, args, sshCommand).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            GitError.make({
              message: `git ${args[0] ?? ""}: timed out after ${timeout}`,
              exitCode: undefined,
            }),
        }),
      );
    });

    const runNetwork = Effect.fnUntraced(function* (dir: string, args: ReadonlyArray<string>) {
      const sshCommand = yield* batchSshCommand(dir);
      yield* runWithin(NETWORK_TIMEOUT, dir, args, sshCommand);
    });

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
      divergence: Effect.fnUntraced(function* (dir, branch) {
        const ref = `refs/remotes/origin/${branch}`;
        const known = yield* commitOf(dir, ref);
        if (known === undefined) {
          return undefined;
        }
        if ((yield* commitOf(dir, "HEAD")) === undefined) {
          // Cloned while the remote was empty, so there is nothing to compare yet.
          const count = yield* run(dir, ["rev-list", "--count", ref]);
          return { ahead: 0, behind: Number(count) };
        }
        const output = yield* run(dir, ["rev-list", "--left-right", "--count", `HEAD...${ref}`]);
        const [ahead, behind] = output.split(/\s+/).map(Number);
        return { ahead: ahead ?? 0, behind: behind ?? 0 };
      }),
      unpushedBranches: Effect.fnUntraced(function* (dir) {
        const hasUnpushed = (revision: string) =>
          run(dir, ["rev-list", "--max-count=1", revision, "--not", "--remotes"]).pipe(
            Effect.map((commit) => commit !== ""),
          );
        // Usually everything is pushed, so ask once before checking each branch.
        if (!(yield* hasUnpushed("--branches"))) {
          return [];
        }
        const refs = yield* run(dir, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
        const found = yield* Effect.filter(refs.split("\n"), hasUnpushed);
        return found.map((ref) => ref.slice("refs/heads/".length));
      }),
      hasUnbranchedCommits: (dir) =>
        run(dir, ["rev-list", "--max-count=1", "HEAD", "--not", "--branches", "--remotes"]).pipe(
          Effect.map((commit) => commit !== ""),
        ),
      fetch: (dir) => runNetwork(dir, ["fetch", "--quiet", "origin"]),
      refreshOriginHead: (dir) => runNetwork(dir, ["remote", "set-head", "origin", "--auto"]),
      clone: Effect.fnUntraced(function* ({ url, destination, branch }) {
        // Don't look up core.sshCommand: it can depend on the destination, which only git clone
        // itself knows how to handle. Without a terminal, ssh can't prompt anyway.
        const sshCommand = yield* envVar("GIT_SSH_COMMAND");
        yield* runWithin(
          TRANSFER_TIMEOUT,
          // Run from the root, so the config of a repo twig is started in doesn't apply.
          "/",
          [
            "clone",
            "--quiet",
            // Overrides the user's clone.defaultRemoteName.
            "--origin=origin",
            ...(branch === undefined ? [] : [`--branch=${branch}`]),
            "--",
            url,
            destination,
          ],
          sshCommand === undefined ? undefined : `${sshCommand} -o BatchMode=yes`,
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
          Effect.mapError((error) => {
            // Git lists the files in the way on lines indented with a tab.
            const files = [...error.message.matchAll(/^\t(.+)$/gm)].map(([, file]) => file);
            return files.length === 0
              ? error
              : GitError.make({
                  message: `local changes are in the way of incoming commits: ${files.join(", ")}`,
                  exitCode: error.exitCode,
                });
          }),
        ),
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
        const refspecs = yield* query(dir, ["config", "--get-all", "remote.origin.fetch"]);
        if (refspecs?.includes("refs/heads/*:refs/remotes/origin/*") === true) {
          return false;
        }
        const sshCommand = yield* batchSshCommand(dir);
        const found = yield* runWithin(
          NETWORK_TIMEOUT,
          dir,
          ["ls-remote", "origin", `refs/heads/${branch}`],
          sshCommand,
        );
        return found !== "";
      }),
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
      mainWorktree: Effect.fnUntraced(function* (dir) {
        const [first] = yield* worktrees(dir);
        const listed = first?.path ?? dir;
        // In a submodule git lists its git directory, inside that of the superproject, instead.
        const inMain = (yield* isLinkedWorktree(dir)) ? listed : dir;
        return yield* topLevel(inMain).pipe(Effect.orElseSucceed(() => listed));
      }),
      isLinkedWorktree,
      refs: Effect.fnUntraced(function* (dir) {
        const output = yield* run(dir, [
          "for-each-ref",
          "--sort=-creatordate",
          "--format=%(refname)%00%(symref)%00%(worktreepath)%00%(creatordate:relative)",
          "refs/heads",
          "refs/remotes/origin",
          "refs/tags",
        ]);
        return output.split("\n").flatMap((line) => {
          const [name = "", symref, worktree, age = ""] = line.split("\0");
          return name === "" || (name === "refs/remotes/origin/HEAD" && symref !== "")
            ? []
            : [{ name, checkedOut: worktree !== "", age }];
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
      deleteBranch: (dir, branch) =>
        run(dir, ["branch", "--quiet", "-D", "--", branch]).pipe(
          Effect.asVoid,
          Effect.uninterruptible,
        ),
      hasUnreachableCommits: (dir, commit, exceptBranch) =>
        run(dir, [
          "rev-list",
          "--max-count=1",
          commit,
          "--not",
          // Only applies to the --branches after it.
          ...(exceptBranch === undefined ? [] : [`--exclude=${exceptBranch}`]),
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
