import { isMap, isSeq, parseAllDocuments } from "yaml";

import { columnOf, endBelow, endOf, findPair, lineStart, startOf } from "./layout";

const isBlank = (line: string): boolean => /^\s*$/.test(line);

/** Moves `position`, the start of a line, up past the lines directly above that match. */
const skipAbove = (text: string, position: number, matches: (line: string) => boolean): number => {
  let current = position;
  while (current > 0) {
    const above = lineStart({ text, offset: current - 1 });
    if (!matches(text.slice(above, current))) {
      break;
    }
    current = above;
  }
  return current;
};

/** The entries of `keep.repos`, or `undefined` if it isn't a list with an entry on each line. */
const findEntries = (text: string) => {
  const [document] = parseAllDocuments(text);
  const root = document?.contents;
  const section = isMap(root) ? findPair({ map: root, name: "keep" })?.value : undefined;
  const list = isMap(section) ? findPair({ map: section, name: "repos" })?.value : undefined;
  const listStart = startOf(list);
  return isSeq(list) && list.flow !== true && listStart !== undefined
    ? { items: list.items, listStart, column: columnOf({ text, offset: listStart }) }
    : undefined;
};

/** Removes one entry; `undefined` if the text is laid out in a way this doesn't support. */
const removeEntry = (text: string, index: number): string | undefined => {
  const entries = findEntries(text);
  if (entries === undefined) {
    return undefined;
  }
  const { items, listStart, column } = entries;

  /** The lines of an entry, from its dash to the comments below that belong to it. */
  const linesOf = (item: unknown) => {
    const [itemStart, offset] = [startOf(item), endOf(item)];
    if (itemStart === undefined || offset === undefined) {
      return undefined;
    }
    // An anchor or a comment can put the dash on a line above.
    const isDash = (line: string) => line.search(/\S/) === column && line[column] === "-";
    let start = lineStart({ text, offset: itemStart });
    while (start > listStart && !isDash(text.slice(start, itemStart))) {
      start = lineStart({ text, offset: start - 1 });
    }
    const end = endBelow({ text, offset, column });
    // A block scalar includes the blank lines after it.
    return { start, end: skipAbove(text, end, isBlank) };
  };

  const entry = linesOf(items[index]);
  if (entry === undefined) {
    return undefined;
  }
  let { start, end } = entry;

  const isComment = (line: string) => line.search(/\S/) === column && line[column] === "#";
  const isBlankAbove = (position: number) => skipAbove(text, position, isBlank) < position;
  const comments = skipAbove(text, start, isComment);
  const isDisabledEntry =
    /^\s*#\s*(?:-\s+)?(?:repo|destination|branch|post_clone|post_pull):/m.test(
      text.slice(comments, start),
    );
  // Otherwise they could be about the whole list.
  const isSeparate =
    isBlankAbove(comments) || (index > 0 && linesOf(items[index - 1])?.end === comments);
  if (isSeparate && !isDisabledEntry) {
    start = comments;
  }

  // Leave as many blank lines between the entries around it as there were.
  const isLast = index === items.length - 1;
  const [, blankBelow = ""] = /^((?:[ \t]*\r?\n)*)/.exec(text.slice(end)) ?? [];
  if (isLast || blankBelow !== "") {
    const above = skipAbove(text, start, isBlank);
    if (above < start) {
      start = above;
    } else if (!isLast && index === 0 && start === comments && entry.start === comments) {
      end += blankBelow.length;
    }
  }
  return text.slice(0, start) + text.slice(end);
};

/**
 * Removes the entries at `indexes` from `keep.repos` in valid config text, leaving everything else
 * as it is. Returns `undefined` if the text is laid out in a way this doesn't support. The result
 * still needs to be parsed, to check that the other entries mean the same.
 */
export const removeEntries = ({
  text,
  indexes,
}: {
  readonly text: string;
  readonly indexes: ReadonlyArray<number>;
}): string | undefined => {
  let current: string | undefined = text;
  // From the last one, so that the other indexes stay valid.
  for (const index of indexes.toSorted((a, b) => b - a)) {
    current = current === undefined ? undefined : removeEntry(current, index);
  }
  return current;
};
