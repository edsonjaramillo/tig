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
