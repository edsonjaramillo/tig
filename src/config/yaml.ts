import { Result } from "effect";
import { isAlias, isMap, isNode, isScalar, isSeq, LineCounter, parseAllDocuments } from "yaml";
import type { Document, Scalar } from "yaml";

type YamlPath = ReadonlyArray<string | number>;

export interface Problem {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

type YamlValue =
  | string
  | undefined
  | ReadonlyArray<YamlValue>
  | { readonly [key: string]: YamlValue };

export interface YamlSource {
  /** Plain data. Scalars are strings as written; empty (null) values are `undefined`. */
  readonly value: YamlValue;
  /** Builds a problem located at `path`, or at its closest existing parent. */
  readonly problemAt: (path: YamlPath, message: string) => Problem;
}

interface RawProblem {
  readonly offset: number;
  readonly message: string;
}

const pathKey = (path: YamlPath): string => JSON.stringify(path);

const scalarText = (node: Scalar): string =>
  typeof node.value === "string" ? node.value : (node.source ?? String(node.value));

const offsetOf = (node: unknown): number => (isNode(node) ? (node.range?.[0] ?? 0) : 0);

/** Converts a document to plain data, recording where each path came from. */
const readDocument = (document: Document.Parsed) => {
  const offsets = new Map<string, number>();
  const problems: Array<RawProblem> = [];
  const openAliases = new Set<unknown>();

  const readMap = (node: unknown, path: YamlPath, usedAt?: number): YamlValue => {
    if (!isMap(node)) {
      return {};
    }
    const pairs = node.items.map((pair) => {
      const key = isAlias(pair.key) ? pair.key.resolve(document) : pair.key;
      return {
        key: isScalar(key) ? scalarText(key) : String(pair.key),
        offset: usedAt ?? offsetOf(pair.key),
        value: pair.value,
      };
    });
    const entries = new Map<string, YamlValue>();
    // `<<` merges go first, so the mapping's own keys win.
    for (const { offset, value } of pairs.filter(({ key }) => key === "<<")) {
      // Of several merged mappings, the first one wins.
      for (const source of isSeq(value) ? value.items.toReversed() : [value]) {
        const merged = read(source, path, offset);
        if (typeof merged !== "object" || Array.isArray(merged)) {
          problems.push({ offset: offsetOf(source), message: "<< must refer to a mapping" });
          continue;
        }
        for (const [key, item] of Object.entries(merged)) {
          entries.set(key, item);
        }
      }
    }
    for (const { key, offset, value } of pairs.filter((pair) => pair.key !== "<<")) {
      const childPath = [...path, key];
      entries.set(key, read(value, childPath, usedAt));
      // Point at the key, which exists even when the value is empty.
      offsets.set(pathKey(childPath), offset);
    }
    return Object.fromEntries(entries);
  };

  /**
   * Returns `undefined` for an empty node. Content reached through an alias or merge is located at
   * `usedAt`, where it is used, rather than at its anchor.
   */
  const read = (node: unknown, path: YamlPath, usedAt?: number): YamlValue => {
    if (isAlias(node)) {
      const target = node.resolve(document);
      if (target === undefined || openAliases.has(target)) {
        problems.push({
          offset: offsetOf(node),
          message: `alias *${node.source} is undefined or refers to itself`,
        });
        return undefined;
      }
      openAliases.add(target);
      const value = read(target, path, usedAt ?? offsetOf(node));
      openAliases.delete(target);
      return value;
    }
    const offset = usedAt ?? offsetOf(node);
    offsets.set(pathKey(path), offset);
    if (isMap(node)) {
      const value = readMap(node, path, usedAt);
      // Merges read other mappings at the same path.
      offsets.set(pathKey(path), offset);
      return value;
    }
    if (isSeq(node)) {
      // An empty item becomes "", so validation reports it.
      return node.items.map((item, index) => read(item, [...path, index], usedAt) ?? "");
    }
    return isScalar(node) && node.value !== null ? scalarText(node) : undefined;
  };

  return { value: read(document.contents, []), offsets, problems };
};

/** Parses a single YAML document, keeping source positions. */
export const parseYaml = (text: string): Result.Result<YamlSource, ReadonlyArray<Problem>> => {
  const lineCounter = new LineCounter();
  const toProblem = ({ offset, message }: RawProblem): Problem => {
    const { line, col } = lineCounter.linePos(offset);
    return { line: Math.max(line, 1), column: Math.max(col, 1), message };
  };

  const documents = parseAllDocuments(text, { lineCounter, prettyErrors: false });
  const syntaxErrors = [...documents].flatMap((document) =>
    document.errors.map((error) => toProblem({ offset: error.pos[0], message: error.message })),
  );
  if (syntaxErrors.length > 0) {
    return Result.fail(syntaxErrors);
  }

  const [document, extra] = documents;
  if (extra !== undefined) {
    return Result.fail([
      toProblem({
        offset: extra.range[0],
        message: 'only one YAML document is allowed (remove the extra "---")',
      }),
    ]);
  }
  if (document === undefined) {
    return Result.succeed({
      value: undefined,
      problemAt: (_path, message) => ({ line: 1, column: 1, message }),
    });
  }

  const { value, offsets, problems } = readDocument(document);
  if (problems.length > 0) {
    return Result.fail(problems.map(toProblem));
  }
  return Result.succeed({
    value,
    problemAt: (path, message) => {
      for (let length = path.length; length >= 0; length--) {
        const offset = offsets.get(pathKey(path.slice(0, length)));
        if (offset !== undefined) {
          return toProblem({ offset, message });
        }
      }
      return toProblem({ offset: 0, message });
    },
  });
};
