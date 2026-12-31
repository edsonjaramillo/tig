/** Shortens paths under the home directory to `~/...`. */
export const tildePath = ({
  path,
  home,
}: {
  readonly path: string;
  readonly home: string | undefined;
}): string =>
  home !== undefined && (path === home || path.startsWith(`${home}/`))
    ? `~${path.slice(home.length)}`
    : path;

/** Like `tildePath`, but quoted if needed, for commands the user can paste into a shell. */
export const shellPath = (options: Parameters<typeof tildePath>[0]): string => {
  const shown = tildePath(options);
  if (/^[\p{L}\p{N}~/._@%+=:,-]+$/u.test(shown)) {
    return shown;
  }
  // The shell doesn't expand a quoted ~.
  const start = shown.startsWith("~/") ? "~/" : "";
  return `${start}'${shown.slice(start.length).replaceAll("'", String.raw`'\''`)}'`;
};
