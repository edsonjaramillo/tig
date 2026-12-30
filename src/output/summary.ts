/** Formats counts as `clean 3 · dirty 1`, leaving out zeros. */
export const formatSummary = (counts: Readonly<Record<string, number>>): string =>
  Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${label} ${count}`)
    .join(" · ");
