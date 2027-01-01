/** Lays out rows in left-aligned columns, two spaces apart. `style` may add escape codes. */
export const formatTable = ({
  rows,
  style = (cell) => cell,
}: {
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly style?: (cell: string, column: number, row: number) => string;
}): string => {
  const widths: Array<number> = [];
  for (const row of rows) {
    for (const [column, cell] of row.entries()) {
      widths[column] = Math.max(widths[column] ?? 0, cell.length);
    }
  }
  return rows
    .map((row, index) =>
      row
        // Padded by the plain length, because escape codes take no room.
        .map((cell, column) => {
          const padding = " ".repeat((widths[column] ?? 0) - cell.length);
          return style(cell, column, index) + padding;
        })
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
};

/** Joins lines, so the text fits in a table cell. */
export const oneLine = (text: string): string => text.trim().replaceAll(/\s*\n\s*/g, " ");
