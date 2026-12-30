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

/** Whether this is the name of a repo alone, without an owner or `.git`. */
export const isRepoName = (name: string): boolean => SEGMENT.test(name) && !name.endsWith(".git");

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

/**
 * Parses the URL of an existing remote. Unlike the config, git also allows `host:path` without a
 * user. Returns `undefined` for local paths.
 */
export const parseOrigin = (
  url: string,
): { readonly remote: Remote; readonly protocol: string } | undefined => {
  const isUrl = url.includes("://");
  const remote = parseUrl(isUrl || /^[^/:]*@/.test(url) ? url : `git@${url}`);
  return remote === undefined
    ? undefined
    : { remote, protocol: isUrl ? url.slice(0, url.indexOf("://")).toLowerCase() : "ssh" };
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

/** Whether this is unmistakably a remote URL, rather than a path or a git `insteadOf` shortcut. */
export const isRemoteUrl = (input: string): boolean =>
  input.includes("://") || SCP_LIKE.test(input);

const withoutSuffix = (url: string): string => url.replace(/\/+$/, "").replace(/\.git$/, "");

/** Removes secrets from a URL. Anything else is returned as it is. */
export const withoutCredentials = (input: string): string => {
  const url = input.includes("://") ? URL.parse(input) : null;
  if (url === null) {
    return input;
  }
  // For ssh the user is part of the address, not a secret.
  const isHttp = url.protocol === "http:" || url.protocol === "https:";
  const hasSecret = isHttp
    ? url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== ""
    : url.password !== "";
  if (!hasSecret) {
    return input;
  }
  url.password = "";
  if (isHttp) {
    url.username = "";
    url.search = "";
    url.hash = "";
  }
  return url.href;
};

/**
 * Turns a repo or remote URL into a config `repo` value: without credentials, and as shorthand if
 * that clones from the same URL. Returns `undefined` for local paths.
 */
export const toRepoValue = ({
  repo,
  protocol,
}: {
  readonly repo: string;
  readonly protocol: "https" | "ssh";
}): string | undefined => {
  if (Result.isSuccess(parseRepo({ repo, protocol })) && !isRemoteUrl(repo)) {
    return repo;
  }
  const origin = parseOrigin(repo);
  if (origin === undefined) {
    return undefined;
  }
  // The config needs a user in host:path.
  const url = isRemoteUrl(repo) ? withoutCredentials(repo) : `git@${repo}`;
  const { host, path } = origin.remote;
  const shorthand = host === "github.com" ? path : `${host}/${path}`;
  const parsed = parseRepo({ repo: shorthand, protocol });
  return Result.isSuccess(parsed) && withoutSuffix(parsed.success.cloneUrl) === withoutSuffix(url)
    ? shorthand
    : url;
};
