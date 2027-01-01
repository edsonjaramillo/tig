/** The basic ANSI colors, so that the user's theme applies. */
const CODES = { dim: 2, red: 31, green: 32, yellow: 33 } as const;

type Style = keyof typeof CODES;

/** The words in tables and summaries that get a color. Others stay plain. */
const STYLES: ReadonlyMap<string, Style> = new Map<string, Style>([
  ["failed", "red"],
  ["diverged", "red"],
  ["missing", "red"],
  ["invalid", "red"],
  ["dirty", "yellow"],
  ["ahead", "yellow"],
  ["behind", "yellow"],
  ["interrupted", "yellow"],
  ["off-branch", "yellow"],
  ["no-upstream", "yellow"],
  ["unpushed", "yellow"],
  ["unknown", "yellow"],
  ["gone", "yellow"],
  ["cloned", "green"],
  ["pulled", "green"],
  ["clean", "green"],
  ["hooks ran", "green"],
  ["ran", "green"],
  ["merged", "green"],
  ["valid", "green"],
  ["-", "dim"],
  ["up-to-date", "dim"],
  ["skipped", "dim"],
  ["present", "dim"],
  ["no hooks", "dim"],
]);

export interface Colors {
  /** Colors a state such as `behind 2`, or each one in a list such as `main, dirty`. */
  readonly state: (text: string) => string;
  readonly header: (text: string) => string;
}

/** Colors nothing unless the stream is a terminal that wants color. */
export const makeColors = ({
  stream,
  env,
}: {
  readonly stream: { readonly isTTY?: boolean };
  readonly env: Readonly<Record<string, string | undefined>>;
}): Colors => {
  const enabled = stream.isTTY === true && (env["NO_COLOR"] ?? "") === "" && env["TERM"] !== "dumb";
  // An empty cell stays empty, so that the end of its line can be trimmed.
  const paint = (text: string, style: Style | undefined): string =>
    enabled && style !== undefined && text !== ""
      ? `\u001B[${CODES[style]}m${text}\u001B[0m`
      : text;
  return {
    state: (text) =>
      text
        .split(", ")
        .map((part) => paint(part, STYLES.get(part.replace(/ \d+$/, ""))))
        .join(", "),
    header: (text) => paint(text, "dim"),
  };
};

/** For `formatTable`: dims the header row and colors the state columns. */
export const styleTable =
  ({
    colors,
    stateColumns,
  }: {
    readonly colors: Colors;
    readonly stateColumns: ReadonlyArray<number>;
  }) =>
  (cell: string, column: number, row: number): string => {
    if (row === 0) {
      return colors.header(cell);
    }
    return stateColumns.includes(column) ? colors.state(cell) : cell;
  };
