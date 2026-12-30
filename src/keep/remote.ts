import { Result } from "effect";

/** A parsed repository location. */
export interface Remote {
  /** Lowercase, without user or port. Empty for file URLs. */
  readonly host: string;
  /** Without surrounding slashes or a trailing `.git`, e.g. `owner/repo`. */
  readonly path: string;
}

interface ParsedRepo {
  readonly remote: Remote;
  readonly cloneUrl: string;
}

const SCP_LIKE = /^(?:[^@/:\s]+@)([^@/:\s]+):(\S+)$/;
const SEGMENT = /^(?!\.{1,2}$)[\w.-]+$/;

const cleanPath = (path: string): string =>
  path
    .replaceAll(/^\/+|\/+$/g, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");

/** Parses `scheme://...` or `user@host:path`. Returns `undefined` for anything else. */
const parseUrl = (input: string): Remote | undefined => {
  if (input.includes("://")) {
    const url = URL.parse(input);
    return url === null
      ? undefined
      : { host: url.hostname.toLowerCase(), path: cleanPath(url.pathname) };
  }
  const [, host, path] = SCP_LIKE.exec(input) ?? [];
  return host === undefined || path === undefined
    ? undefined
    : { host: host.toLowerCase(), path: cleanPath(path) };
};

/** The last two path segments, e.g. `owner/repo`; `undefined` if there are fewer. */
export const remoteName = ({ path }: Remote): string | undefined => {
  const [owner, repo] = path.split("/").slice(-2);
  return owner !== undefined && owner !== "" && repo !== undefined && repo !== ""
    ? `${owner}/${repo}`
    : undefined;
};

/** Identifies a repository regardless of protocol or case: `host/owner/repo`. */
export const remoteId = ({ host, path }: Remote): string => `${host}/${path}`.toLowerCase();

/** Parses a config `repo` value. `protocol` only applies to shorthand. */
export const parseRepo = ({
  repo: input,
  protocol,
}: {
  readonly repo: string;
  readonly protocol: "https" | "ssh";
}): Result.Result<ParsedRepo, string> => {
  if (input.includes("://") || SCP_LIKE.test(input)) {
    const remote = parseUrl(input);
    return remote === undefined || remoteName(remote) === undefined
      ? Result.fail(`can't find owner/repo in the URL "${input}"`)
      : Result.succeed({ remote, cloneUrl: input });
  }

  const segments = input.replace(/\.git$/, "").split("/");
  const [repo, owner, host = "github.com"] = segments.toReversed();
  if (
    repo === undefined ||
    owner === undefined ||
    segments.length > 3 ||
    !segments.every((segment) => SEGMENT.test(segment))
  ) {
    return Result.fail(`"${input}" is not owner/repo, host/owner/repo or a full URL`);
  }
  const remote = { host: host.toLowerCase(), path: `${owner}/${repo}` };
  return Result.succeed({
    remote,
    cloneUrl:
      protocol === "ssh"
        ? `git@${remote.host}:${remote.path}.git`
        : `https://${remote.host}/${remote.path}.git`,
  });
};
