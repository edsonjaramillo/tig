import type { Divergence } from "../services/git";
import type { KeptRepo } from "./resolve";

export type HookKind = "post-clone" | "post-pull";

/** What to do with each repo. */
export type Operation =
  | { readonly type: "clone" | "pull" | "sync"; readonly noHooks: boolean }
  | { readonly type: "hooks"; readonly kind: HookKind };

/** What planning needs to know about a checkout. */
export interface CheckoutState {
  /** `undefined` when HEAD is detached. */
  readonly branch: string | undefined;
  /** `undefined` if it isn't known locally. */
  readonly defaultBranch: string | undefined;
  /** HEAD compared with the default branch on origin; `undefined` if that isn't known locally. */
  readonly divergence: Divergence | undefined;
  /** Whether this reflects origin as of now, rather than as of an earlier fetch. */
  readonly fetched: boolean;
}

/** The one thing to do with a repo. Printed by dry runs, executed otherwise. */
export type Plan =
  | { readonly action: "clone"; readonly hooks: ReadonlyArray<string> }
  | {
      readonly action: "pull";
      readonly branch: string;
      readonly commits: number;
      readonly hooks: ReadonlyArray<string>;
    }
  | {
      readonly action: "run hooks";
      readonly kind: HookKind;
      readonly hooks: ReadonlyArray<string>;
    }
  | {
      readonly action: "nothing";
      readonly outcome:
        | "present"
        | "up-to-date"
        | "no hooks"
        | "skipped"
        | "failed"
        // Only fetching can tell whether there is something to pull.
        | "would fetch";
      readonly note?: string;
    };

const planPull = (state: CheckoutState, hooks: ReadonlyArray<string>): Plan => {
  const { branch, defaultBranch, divergence, fetched } = state;
  if (defaultBranch === undefined) {
    return fetched
      ? {
          action: "nothing",
          outcome: "failed",
          note: "can't determine the default branch; set `branch` in the config",
        }
      : { action: "nothing", outcome: "would fetch" };
  }
  if (branch !== defaultBranch) {
    return {
      action: "nothing",
      outcome: "skipped",
      note: `${branch === undefined ? "detached HEAD" : `on ${branch}`}, not ${defaultBranch}`,
    };
  }
  if (divergence === undefined) {
    return fetched
      ? { action: "nothing", outcome: "failed", note: `origin/${defaultBranch} does not exist` }
      : { action: "nothing", outcome: "would fetch" };
  }
  const { ahead, behind } = divergence;
  if (behind === 0) {
    return { action: "nothing", outcome: fetched ? "up-to-date" : "would fetch" };
  }
  return ahead > 0
    ? {
        action: "nothing",
        outcome: "failed",
        note: `diverged: ${ahead} ahead, ${behind} behind`,
      }
    : { action: "pull", branch: defaultBranch, commits: behind, hooks };
};

/** Decides what to do with a repo. `state` is `undefined` if its checkout is missing. */
export const planRepo = ({
  repo,
  operation,
  state,
}: {
  readonly repo: KeptRepo;
  readonly operation: Operation;
  readonly state: CheckoutState | undefined;
}): Plan => {
  if (operation.type === "hooks") {
    const hooks = operation.kind === "post-clone" ? repo.postClone : repo.postPull;
    if (hooks.length === 0) {
      return { action: "nothing", outcome: "no hooks" };
    }
    return state === undefined
      ? { action: "nothing", outcome: "skipped", note: "missing" }
      : { action: "run hooks", kind: operation.kind, hooks };
  }
  if (state === undefined) {
    return operation.type === "pull"
      ? { action: "nothing", outcome: "skipped", note: "missing" }
      : { action: "clone", hooks: operation.noHooks ? [] : repo.postClone };
  }
  return operation.type === "clone"
    ? { action: "nothing", outcome: "present" }
    : planPull(state, operation.noHooks ? [] : repo.postPull);
};
