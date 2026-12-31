import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, beforeEach, vi } from "@effect/vitest";

/** Runs git and returns its trimmed output. */
export const git = (dir: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

/** Writes `file` and commits it. */
export const commitFile = ({
  dir,
  file,
}: {
  readonly dir: string;
  readonly file: string;
}): void => {
  writeFileSync(join(dir, file), file);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", `update ${file}`);
};

/** Gives each test in the file a temporary directory and a git free of the user's config. */
export const gitSandbox = (): { readonly root: string } => {
  const sandbox = { root: "" };
  beforeEach(() => {
    sandbox.root = realpathSync(mkdtempSync(join(tmpdir(), "twig-test-")));
    // Node looks up commands slowly when $PATH is long; keep only the directory git is in and the
    // system ones. In a git hook the former is git's libexec directory, which doesn't have `sh`.
    const path = process.env["PATH"] ?? "";
    const gitDir = path.split(delimiter).find((dir) => existsSync(join(dir, "git")));
    vi.stubEnv(
      "PATH",
      [gitDir, "/usr/bin", "/bin"].filter((dir) => dir !== undefined).join(delimiter),
    );
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    for (const role of ["AUTHOR", "COMMITTER"]) {
      vi.stubEnv(`GIT_${role}_NAME`, "Test");
      vi.stubEnv(`GIT_${role}_EMAIL`, "test@example.com");
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox.root, { recursive: true, force: true });
  });
  return sandbox;
};

/** Clones a new remote to `<root>/proj`, with helpers to push what the clone doesn't know yet. */
export const cloneProject = (root: string) => {
  const { url, work, bare } = createRemote({ root, name: "proj" });
  const proj = join(root, "proj");
  git(root, "clone", "-q", url, proj);
  /** Pushes a commit to a branch, created from main if needed, and returns its hash. */
  const push = (branch: string, file = branch.replaceAll("/", "-")): string => {
    const exists = git(work, "branch", "--list", branch) !== "";
    git(work, "switch", "-q", ...(exists ? [branch] : ["-c", branch, "main"]));
    commitFile({ dir: work, file });
    git(work, "push", "-q", "origin", branch);
    return git(work, "rev-parse", "HEAD");
  };
  return { proj, url, bare, push };
};

/** Creates a bare remote with one commit on `main`, and a clone to push more from. */
export const createRemote = ({ root, name }: { readonly root: string; readonly name: string }) => {
  const bare = join(root, "remotes", `${name}.git`);
  const work = join(root, "work", name);
  mkdirSync(bare, { recursive: true });
  mkdirSync(work, { recursive: true });
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", bare);
  commitFile({ dir: work, file: "README" });
  git(work, "push", "-q", "-u", "origin", "main");
  return { url: `file://${bare}`, bare, work };
};
