import { isCollection, isPair, isScalar } from "yaml";
import type { YAMLMap } from "yaml";

// Finds where things are in config text, for changing it without printing the YAML again.

interface Place {
  readonly text: string;
  readonly offset: number;
}

export const findPair = ({ map, name }: { readonly map: YAMLMap; readonly name: string }) =>
  map.items.find(({ key }) => isScalar(key) && key.value === name);

export const startOf = (node: unknown): number | undefined =>
  isScalar(node) || isCollection(node) ? node.range?.[0] : undefined;

/** Where a node's own text ends. The range of a block collection also covers comments after it. */
export const endOf = (node: unknown): number | undefined => {
  if (isCollection(node) && node.flow !== true) {
    return endOf(node.items.at(-1));
  }
  if (isPair(node)) {
    return endOf(node.value) ?? endOf(node.key);
  }
  return isScalar(node) || isCollection(node) ? node.range?.[1] : undefined;
};

/** Where the line that `offset` is on starts. */
export const lineStart = ({ text, offset }: Place): number =>
  offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;

export const columnOf = (place: Place): number => place.offset - lineStart(place);

export const isEmpty = (node: unknown): boolean =>
  node === null || (isScalar(node) && node.value === null && (node.source ?? "") === "");

/**
 * The start of the line below the one `offset` is on, and below comments that directly follow it
 * and are indented deeper than `column`, as those belong to what ends at `offset`.
 */
export const endBelow = ({ text, offset, column }: Place & { readonly column: number }): number => {
  const nextLine = (from: number): number => {
    const end = text.indexOf("\n", from);
    return end === -1 ? text.length : end + 1;
  };
  // Block scalars end with their newline.
  let position = text[offset - 1] === "\n" ? offset : nextLine(offset);
  const comment = /([ \t]*)#/y;
  for (;;) {
    comment.lastIndex = position;
    const [, space] = comment.exec(text) ?? [];
    if (space === undefined || space.length <= column) {
      return position;
    }
    position = nextLine(position);
  }
};
