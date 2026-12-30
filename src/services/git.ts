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

interface Divergence {
  readonly ahead: number;
  readonly behind: number;
}

const NETWORK_TIMEOUT: Duration.Input = "2 minutes";

const BASE_ENV = {
  // Fail instead of prompting for credentials.
  GIT_TERMINAL_PROMPT: "0",
  // Reading the status shouldn't take locks another git process may need.
  GIT_OPTIONAL_LOCKS: "0",
  // Set when tig runs inside a git hook; they would redirect git to that repo.
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_NAMESPACE: undefined,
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
  }
>()("tig/services/git") {}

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

    const runNetwork = Effect.fnUntraced(function* (dir: string, args: ReadonlyArray<string>) {
      const sshCommand = yield* batchSshCommand(dir);
      yield* run(dir, args, sshCommand).pipe(
        Effect.timeoutOrElse({
          duration: NETWORK_TIMEOUT,
          orElse: () =>
            GitError.make({
              message: `git ${args[0] ?? ""}: timed out after ${NETWORK_TIMEOUT}`,
              exitCode: undefined,
            }),
        }),
      );
    });

    return Git.of({
      topLevel: (dir) => run(dir, ["rev-parse", "--show-toplevel"]),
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
    });
  }),
);
