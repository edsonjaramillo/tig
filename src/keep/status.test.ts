import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { describe, expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneRemote, commitFile, createRemote, git, gitSandbox } from "../testing/git";
import { keptRepo } from "../testing/kept";
import type { KeptRepo } from "./resolve";
import { isDirty, isOutOfSync, needsAttention, repoStatus } from "./status";

const TestLayer = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const sandbox = gitSandbox();

const kept = (url: string, branch?: string): KeptRepo =>
  keptRepo({ root: sandbox.root, url, branch });

/** A remote and an up-to-date checkout of it. */
const setup = () => {
  const remote = createRemote({ root: sandbox.root, name: "me/proj" });
  const repo = kept(remote.url);
  cloneRemote({ bare: remote.bare, dir: repo.destination });
  return { remote, repo, dir: repo.destination };
};

const status = (repo: KeptRepo, fetch = false) =>
  repoStatus(repo, { fetch }).pipe(Effect.provide(TestLayer));

const expectStatus = (repo: KeptRepo, fetch?: boolean) => (expected: object) =>
  status(repo, fetch).pipe(Effect.map((actual) => expect(actual).toMatchObject(expected)));

const expectFailure = (repo: KeptRepo) => (message: string) =>
  Effect.flip(status(repo)).pipe(Effect.map((error) => expect(error.message).toBe(message)));

describe("repoStatus", () => {
  it.effect("reports a missing checkout", () =>
    Effect.gen(function* () {
      const result = yield* status(kept("https://github.com/me/proj"));
      expect(result).toEqual({ worktree: "missing" });
      expect(needsAttention(result)).toBe(true);
    }),
  );

  it.effect("reports a clean checkout", () =>
    Effect.gen(function* () {
      const result = yield* status(setup().repo);
      expect(result).toEqual({
        worktree: "clean",
        branch: "main",
        sync: { state: "up-to-date" },
        untracked: 0,
        unpushed: [],
        fetchError: undefined,
        warnings: [],
        remarks: [],
      });
      expect(needsAttention(result)).toBe(false);
    }),
  );

  it.effect("sees remote commits only after fetching", () =>
    Effect.gen(function* () {
      const { remote, repo } = setup();
      commitFile({ dir: remote.work, file: "new" });
      git(remote.work, "push", "-q");
      yield* expectStatus(repo)({ sync: { state: "up-to-date" } });
      const fetched = yield* status(repo, true);
      expect(fetched).toMatchObject({ sync: { state: "behind", ahead: 0, behind: 1 } });
      expect(isOutOfSync(fetched)).toBe(true);
    }),
  );

  it.effect("reports ahead, then diverged", () =>
    Effect.gen(function* () {
      const { remote, repo, dir } = setup();
      commitFile({ dir, file: "local" });
      yield* expectStatus(repo)({
        sync: { state: "ahead", ahead: 1 },
        unpushed: [],
      });
      commitFile({ dir: remote.work, file: "new" });
      git(remote.work, "push", "-q");
      yield* expectStatus(
        repo,
        true,
      )({
        sync: { state: "diverged", ahead: 1, behind: 1 },
        unpushed: [],
      });
    }),
  );

  it.effect("tells changed files from untracked ones", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      writeFileSync(join(dir, "scratch"), "");
      const untracked = yield* status(repo);
      expect(untracked).toMatchObject({ worktree: "clean", untracked: 1 });
      expect(needsAttention(untracked)).toBe(true);
      writeFileSync(join(dir, "README"), "changed");
      const changed = yield* status(repo);
      expect(changed).toMatchObject({ worktree: "dirty", untracked: 1 });
      expect(isDirty(changed)).toBe(true);
    }),
  );

  it.effect("takes a renamed file for a change, also next to untracked ones", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      git(dir, "mv", "README", "? README");
      yield* expectStatus(repo)({ worktree: "dirty", untracked: 0 });
      writeFileSync(join(dir, "1 scratch"), "");
      yield* expectStatus(repo)({ worktree: "dirty", untracked: 1 });
    }),
  );

  it.effect("reports files and the branch before the first commit", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      git(dir, "switch", "-q", "--orphan", "new");
      yield* expectStatus(repo)({
        worktree: "clean",
        branch: "new",
        sync: { state: "off-branch" },
        untracked: 0,
        warnings: [],
      });
      writeFileSync(join(dir, "scratch"), "");
      yield* expectStatus(repo)({ worktree: "clean", untracked: 1 });
      git(dir, "add", "scratch");
      yield* expectStatus(repo)({ worktree: "dirty", untracked: 0 });
    }),
  );

  it.effect("reports other branches, unpushed work and a detached HEAD", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      git(dir, "branch", "pushed");
      git(dir, "switch", "-q", "-c", "feature/x");
      commitFile({ dir, file: "local" });
      yield* expectStatus(repo)({
        branch: "feature/x",
        sync: { state: "off-branch" },
        unpushed: ["feature/x"],
      });
      git(dir, "switch", "-q", "main");
      yield* expectStatus(repo)({
        sync: { state: "up-to-date" },
        unpushed: ["feature/x"],
      });
      git(dir, "switch", "-q", "--detach");
      yield* expectStatus(repo)({
        branch: undefined,
        sync: { state: "off-branch" },
      });
    }),
  );

  it.effect("isn't confused by a tag named like the branch", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      git(dir, "tag", "main");
      yield* expectStatus(repo)({ branch: "main", sync: { state: "up-to-date" } });
    }),
  );

  it.effect("compares with the configured branch", () =>
    Effect.gen(function* () {
      const { remote } = setup();
      yield* expectStatus(kept(remote.url, "dev"))({
        sync: { state: "off-branch" },
      });
    }),
  );

  it.effect("needs origin/HEAD, which fetching restores", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      git(dir, "remote", "set-head", "origin", "--delete");
      yield* expectStatus(repo)({ sync: { state: "no-upstream" } });
      yield* expectStatus(
        repo,
        true,
      )({
        sync: { state: "up-to-date" },
        warnings: [],
      });
    }),
  );

  it.effect("notices a renamed default branch when fetching", () =>
    Effect.gen(function* () {
      const { remote, repo } = setup();
      git(remote.bare, "branch", "-m", "main", "trunk");
      yield* expectStatus(
        repo,
        true,
      )({
        sync: { state: "off-branch" },
        warnings: ["default branch renamed: main -> trunk"],
      });
    }),
  );

  it.effect("handles an empty remote", () =>
    Effect.gen(function* () {
      const bare = join(sandbox.root, "me", "empty.git");
      mkdirSync(bare, { recursive: true });
      git(bare, "init", "-q", "--bare", "-b", "main");
      const repo = kept(`file://${bare}`);
      git(sandbox.root, "clone", "-q", repo.cloneUrl, repo.destination);
      yield* expectStatus(
        repo,
        true,
      )({
        worktree: "clean",
        sync: { state: "no-upstream" },
        unpushed: [],
      });
    }),
  );

  it.effect("counts commits pushed after cloning an empty remote", () =>
    Effect.gen(function* () {
      const bare = join(sandbox.root, "me", "empty.git");
      mkdirSync(bare, { recursive: true });
      git(bare, "init", "-q", "--bare", "-b", "main");
      const repo = kept(`file://${bare}`, "main");
      git(sandbox.root, "clone", "-q", repo.cloneUrl, repo.destination);
      const { work } = createRemote({ root: sandbox.root, name: "me/other" });
      git(work, "push", "-q", bare, "main");
      yield* expectStatus(repo, true)({ sync: { state: "behind", behind: 1 } });
    }),
  );

  it.effect("notices a rename that the fetch itself records", () =>
    Effect.gen(function* () {
      const { remote, repo, dir } = setup();
      git(dir, "config", "remote.origin.followRemoteHEAD", "always");
      git(remote.bare, "branch", "-m", "main", "trunk");
      yield* expectStatus(repo, true)({ warnings: ["default branch renamed: main -> trunk"] });
    }),
  );

  it.effect("contacts origin once to refresh a normal clone", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      const log = join(sandbox.root, "contacts");
      git(dir, "config", "remote.origin.uploadpack", `echo x >>'${log}'; git-upload-pack`);
      yield* expectStatus(repo, true)({ fetchError: undefined, warnings: [] });
      expect(readFileSync(log, "utf8")).toBe("x\n");
    }),
  );

  it.effect("asks for the default branch separately if git is too old", () =>
    Effect.gen(function* () {
      const { remote, repo, dir } = setup();
      const log = join(sandbox.root, "contacts");
      git(dir, "config", "remote.origin.uploadpack", `echo x >>'${log}'; git-upload-pack`);
      git(remote.bare, "branch", "-m", "main", "trunk");
      const bin = join(sandbox.root, "bin");
      mkdirSync(bin);
      const path = process.env["PATH"] ?? "";
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh\nif [ "$3" = --version ]; then echo 'git version 2.47.0'; exit; fi\nPATH='${path}' exec git "$@"\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}:${path}`);
      yield* expectStatus(repo, true)({ warnings: ["default branch renamed: main -> trunk"] });
      expect(readFileSync(log, "utf8")).toBe("x\nx\n");
    }),
  );

  it.effect("warns if a single-branch clone skips the new default branch", () =>
    Effect.gen(function* () {
      const { remote, repo, dir } = setup();
      rmSync(dir, { recursive: true });
      git(sandbox.root, "clone", "-q", "--single-branch", remote.url, dir);
      git(remote.bare, "branch", "trunk", "main");
      git(remote.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      yield* expectStatus(
        repo,
        true,
      )({
        fetchError: undefined,
        warnings: [expect.stringContaining("can't refresh the default branch: git remote:")],
      });
    }),
  );

  it.effect("warns about commits that are only on a detached HEAD", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      git(dir, "switch", "-q", "--detach");
      yield* expectStatus(repo)({ warnings: [] });
      commitFile({ dir, file: "local" });
      const detached = {
        branch: undefined,
        warnings: ["commits on a detached HEAD, not on any branch"],
      };
      yield* expectStatus(repo)(detached);
      // Not a branch either.
      git(dir, "update-ref", "refs/custom/x", "HEAD");
      git(dir, "symbolic-ref", "HEAD", "refs/custom/x");
      yield* expectStatus(repo)(detached);
      git(dir, "switch", "-q", "-c", "(detached)");
      yield* expectStatus(repo)({ branch: "(detached)", warnings: [] });
    }),
  );

  it.effect("ignores the repo of a surrounding git hook", () =>
    Effect.gen(function* () {
      const { repo } = setup();
      vi.stubEnv("GIT_DIR", "/nope");
      vi.stubEnv("GIT_INDEX_FILE", "/nope");
      yield* expectStatus(repo)({ worktree: "clean" });
    }),
  );

  it.effect("reports the local state of a checkout that can't be fetched", () =>
    Effect.gen(function* () {
      const { dir } = setup();
      const gone = `file://${join(sandbox.root, "me", "gone")}`;
      git(dir, "remote", "set-url", "origin", gone);
      const clean = yield* status(kept(gone), true);
      expect(clean).toMatchObject({
        worktree: "clean",
        branch: "main",
        sync: { state: "up-to-date" },
        fetchError: expect.stringContaining("git fetch: fatal:"),
      });
      expect(needsAttention(clean)).toBe(true);
      writeFileSync(join(dir, "README"), "changed");
      yield* expectStatus(
        kept(gone),
        true,
      )({
        worktree: "dirty",
        fetchError: expect.stringContaining("git fetch: fatal:"),
      });
    }),
  );

  it.effect("accepts another protocol and insteadOf shorthand", () =>
    Effect.gen(function* () {
      const { dir } = setup();
      const repo = kept("https://github.com/me/proj");
      git(dir, "remote", "set-url", "origin", "git@github.com:me/proj.git");
      const result = yield* status(repo);
      expect(result).toMatchObject({ remarks: ["origin uses ssh, config says https"] });
      expect(needsAttention(result)).toBe(false);
      git(dir, "config", "url.https://github.com/.insteadOf", "gh:");
      git(dir, "remote", "set-url", "origin", "gh:me/proj");
      yield* expectStatus(repo)({ worktree: "clean", remarks: [] });
    }),
  );
});

describe("repoStatus fails for", () => {
  it.effect("a file, a plain directory, and a directory inside another repo", () =>
    Effect.gen(function* () {
      const repo = kept("https://github.com/me/proj");
      writeFileSync(repo.destination, "");
      yield* expectFailure(repo)("destination is not a directory");
      const inside = { ...repo, destination: join(sandbox.root, "outer", "proj") };
      mkdirSync(inside.destination, { recursive: true });
      yield* expectFailure(inside)("destination is not a git checkout");
      git(join(sandbox.root, "outer"), "init", "-q");
      yield* expectFailure(inside)("destination is not a git checkout");
    }),
  );

  it.effect("a different or missing origin, without leaking credentials", () =>
    Effect.gen(function* () {
      const { dir } = setup();
      const repo = kept("https://github.com/me/proj");
      git(dir, "remote", "set-url", "origin", "https://user:secret@github.com/you/other");
      yield* expectFailure(repo)("origin is github.com/you/other, expected github.com/me/proj");
      git(dir, "remote", "remove", "origin");
      yield* expectFailure(repo)("checkout has no origin remote");
    }),
  );
});

it.effect("runs ssh without prompts and stops it when the fetch times out", () =>
  Effect.gen(function* () {
    const { dir } = setup();
    vi.stubEnv("GIT_SSH_COMMAND", undefined);
    const log = join(sandbox.root, "ssh.log");
    const script = join(sandbox.root, "ssh.sh");
    writeFileSync(
      script,
      `echo "$$ $*" > '${log}.tmp'\n/bin/mv '${log}.tmp' '${log}'\n/bin/sleep 60\n`,
    );
    git(dir, "config", "core.sshCommand", `/bin/sh '${script}'`);
    git(dir, "config", "ssh.variant", "ssh");
    git(dir, "remote", "set-url", "origin", "git@github.com:me/proj.git");

    const fiber = yield* status(kept("git@github.com:me/proj.git"), true).pipe(Effect.forkChild);
    yield* Effect.promise(() => vi.waitUntil(() => existsSync(log), { timeout: 4000 }));
    yield* TestClock.adjust("2 minutes");
    const result = yield* Fiber.join(fiber);
    expect(result).toMatchObject({ fetchError: "git fetch: timed out after 2 minutes" });

    const [pid, ...args] = readFileSync(log, "utf8").trim().split(" ");
    expect(args.join(" ")).toContain("-o BatchMode=yes");
    expect(() => process.kill(Number(pid), 0)).toThrow("ESRCH");
  }),
);
