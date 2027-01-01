import type { Colors } from "./color";

/** Formats counts as `clean 3 · dirty 1`, leaving out zeros. */
export const formatSummary = ({
  counts,
  colors,
}: {
  readonly counts: Readonly<Record<string, number>>;
  readonly colors?: Colors;
}): string =>
  Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${colors?.state(label) ?? label} ${count}`)
    .join(" · ");
