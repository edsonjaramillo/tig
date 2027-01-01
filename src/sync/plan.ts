import type { Divergence } from "../services/git";

/** Something to merge from, compared with what it would be merged into. */
export type Source =
  | { readonly kind: "none" }
  /** `shown` is how to refer to it in messages, e.g. `origin/main`. */
  | { readonly kind: "gone" | "unsupported"; readonly shown: string }
  | ({ readonly kind: "ok"; readonly shown: string; readonly commit: string } & Divergence);

export type Step =
  | {
      readonly action: "nothing";
      readonly reason: string;
      /** What the user could do instead. */
      readonly hint?: string | undefined;
    }
  | {
      readonly action: "fast-forward" | "merge";
      readonly shown: string;
      readonly commit: string;
      readonly commits: number;
    };

const MERGE_BASE = "merge the default branch with: twig branch sync --base";

/** Decides how to bring `branch` up to date with one source. */
export const planStep = ({
  branch,
  source,
  canMergeBase,
  isDefault,
}: {
  readonly branch: string;
  readonly source: Source;
  /** Whether to suggest `--base` if there is nothing to merge from. */
  readonly canMergeBase: boolean;
  /** Whether it is the default branch, which can't be deleted. */
  readonly isDefault: boolean;
}): Step => {
  const mergeBase = canMergeBase ? [MERGE_BASE] : [];
  switch (source.kind) {
    case "none":
      return { action: "nothing", reason: `${branch} has no upstream`, hint: mergeBase[0] };
    case "gone": {
      const hints = [
        ...mergeBase,
        ...(isDefault ? [] : [`delete the branch with: twig branch delete ${branch}`]),
      ];
      return {
        action: "nothing",
        reason: `${source.shown} no longer exists`,
        hint: hints.length === 0 ? undefined : hints.join(", or "),
      };
    }
    case "unsupported":
      return {
        action: "nothing",
        reason: `skipped the upstream ${source.shown}: only branches of origin are supported`,
      };
    case "ok": {
      const { shown, commit, ahead, behind } = source;
      if (behind === 0) {
        return {
          action: "nothing",
          reason: `up to date with ${shown}${ahead > 0 ? `, ${ahead} ahead` : ""}`,
        };
      }
      return { action: ahead > 0 ? "merge" : "fast-forward", shown, commit, commits: behind };
    }
  }
};

const VERBS = {
  "fast-forward": ["fast-forwarded", "would fast-forward"],
  merge: ["merged", "would merge"],
} as const;

/** Says what a step did, or would do. */
export const describeStep = ({
  step,
  dryRun,
  asOf,
}: {
  readonly step: Step;
  readonly dryRun: boolean;
  /** Added to say how recent this is, if not empty. */
  readonly asOf: string;
}): string => {
  if (step.action === "nothing") {
    return `${step.reason}${asOf}${step.hint === undefined ? "" : `; ${step.hint}`}`;
  }
  const count = `${step.commits} ${step.commits === 1 ? "commit" : "commits"}`;
  return `${VERBS[step.action][dryRun ? 1 : 0]} ${count} from ${step.shown}${asOf}`;
};
