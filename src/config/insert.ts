import { isCollection, isMap, isPair, isScalar, isSeq, parseAllDocuments, stringify } from "yaml";
import type { YAMLMap } from "yaml";

interface NewEntry {
  readonly repo: string;
  readonly destination: string;
}

/** What to put between existing text and a section appended to it. */
export const separatorAfter = (text: string): string =>
  text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";

const scalar = (value: string): string => stringify(value, { lineWidth: 0 }).trimEnd();

/** The lines of a list item, for showing or inserting. */
export const entryLines = ({ repo, destination }: NewEntry): ReadonlyArray<string> => [
  `- repo: ${scalar(repo)}`,
  `  destination: ${scalar(destination)}`,
];

const indent = (lines: ReadonlyArray<string>, width: number): ReadonlyArray<string> =>
  lines.map((line) => " ".repeat(width) + line);

const findPair = (map: YAMLMap, name: string) =>
  map.items.find(({ key }) => isScalar(key) && key.value === name);

const startOf = (node: unknown): number | undefined =>
  isScalar(node) || isCollection(node) ? node.range?.[0] : undefined;

/** Where a node's own text ends. The range of a block collection also covers comments after it. */
const endOf = (node: unknown): number | undefined => {
  if (isCollection(node) && node.flow !== true) {
    return endOf(node.items.at(-1));
  }
  if (isPair(node)) {
    return endOf(node.value) ?? endOf(node.key);
  }
  return isScalar(node) || isCollection(node) ? node.range?.[1] : undefined;
};

const columnOf = (text: string, offset: number): number =>
  offset - (text.lastIndexOf("\n", offset - 1) + 1);

const isEmpty = (node: unknown): boolean =>
  node === null || (isScalar(node) && node.value === null && (node.source ?? "") === "");

/**
 * Inserts lines below the one `offset` is on, and below comments that directly follow it and are
 * indented deeper than `column`, as those belong to what is there already.
 */
const insertBelow = (options: {
  readonly text: string;
  readonly offset: number;
  readonly column: number;
  readonly lines: ReadonlyArray<string>;
}): string => {
  const { text, offset, column, lines } = options;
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
      break;
    }
    position = nextLine(position);
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const before = text.slice(0, position);
  const start = before.endsWith("\n") ? "" : eol;
  return before + start + lines.map((line) => line + eol).join("") + text.slice(position);
};

/**
 * Adds an entry to the end of `keep.repos` in valid config text, leaving everything else as it is.
 * Returns `undefined` if the text is laid out in a way this doesn't support. The result still needs
 * to be parsed, to check that the entry means what it should.
 */
export const insertEntry = ({
  text,
  entry,
}: {
  readonly text: string;
  readonly entry: NewEntry;
}): string | undefined => {
  const item = entryLines(entry);
  const [document] = parseAllDocuments(text);
  const root = document?.contents;
  const keep = isMap(root) ? findPair(root, "keep") : undefined;
  if (keep === undefined) {
    const section = ["keep:", "  repos:", ...indent(item, 4)];
    return `${text}${separatorAfter(text)}${section.join("\n")}\n`;
  }

  const keepStart = startOf(keep.key);
  if (keepStart === undefined) {
    return undefined;
  }
  const keepColumn = columnOf(text, keepStart);
  const section = keep.value;
  const repos = isMap(section) ? findPair(section, "repos") : undefined;
  if (repos === undefined) {
    const offset = endOf(keep);
    const first = isMap(section) && section.flow !== true ? startOf(section) : undefined;
    if (offset === undefined || (first === undefined && !isEmpty(section))) {
      return undefined;
    }
    const width = first === undefined ? keepColumn + 2 : columnOf(text, first);
    const lines = indent(["repos:", ...indent(item, 2)], width);
    return insertBelow({ text, offset, column: keepColumn, lines });
  }

  const reposStart = startOf(repos.key);
  const offset = endOf(repos);
  if (reposStart === undefined || offset === undefined) {
    return undefined;
  }
  const column = columnOf(text, reposStart);
  const lines = indent(item, column + 2);
  const list = repos.value;
  if (isEmpty(list)) {
    return insertBelow({ text, offset, column, lines });
  }
  const listStart = startOf(list);
  if (!isSeq(list) || listStart === undefined) {
    return undefined;
  }
  if (list.flow === true) {
    // Comments between the brackets would be lost.
    if (!/^\[\s*\]$/.test(text.slice(listStart, offset))) {
      return undefined;
    }
    // Drop the [].
    const before = text.slice(0, listStart).trimEnd();
    const rest = before + text.slice(offset);
    return insertBelow({ text: rest, offset: before.length, column, lines });
  }
  const dashColumn = columnOf(text, listStart);
  const [last, secondLast] = list.items.toReversed();
  // Follow the style of a list whose entries are separated by blank lines.
  const gap = secondLast === undefined ? "" : text.slice(endOf(secondLast), startOf(last));
  const separator = /\n[ \t]*\r?\n/.test(gap) ? [""] : [];
  return insertBelow({
    text,
    offset,
    column: dashColumn,
    lines: [...separator, ...indent(item, dashColumn)],
  });
};
