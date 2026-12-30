import { Effect, FileSystem, Path } from "effect";

import { Git } from "../services/git";
import { inspectCheckout, refreshCheckout } from "./checkout";
import { runHooks } from "./hooks";
import type { HookRun } from "./hooks";
import { planRepo } from "./plan";
import type { CheckoutState, HookKind, Operation, Plan } from "./plan";
import type { KeptRepo } from "./resolve";

type Outcome =
  | Extract<Plan, { readonly action: "nothing" }>["outcome"]
  | "cloned"
  | "pulled"
  | "hooks ran"
  | "interrupted"
  | "would clone"
  | "would pull"
  | "would run hooks";

export interface Report {
  readonly outcome: Outcome;
  readonly notes: ReadonlyArray<string>;
  /** Things found on the way that need attention, whatever the outcome. */
  readonly warnings: ReadonlyArray<string>;
  readonly hookRuns: ReadonlyArray<HookRun>;
  /** The hooks to run again, if one failed. */
  readonly retry: HookKind | undefined;
}

interface ApplyOptions {
  readonly operation: Operation;
  readonly dryRun: boolean;
  /** In seconds, for each hook. */
  readonly hookTimeout: number | undefined;
  /** Called when a slow step starts. `retry` is set if the step is a hook. */
  readonly onStep: (step: string, retry?: HookKind) => Effect.Effect<void>;
}

const report = (outcome: Outcome, details: Partial<Omit<Report, "outcome">> = {}): Report => ({
  outcome,
  notes: [],
  warnings: [],
  hookRuns: [],
  retry: undefined,
  ...details,
});

const reportError = Effect.match({
  onSuccess: (result: Report) => result,
  onFailure: (error: { readonly message: string }) => report("failed", { notes: [error.message] }),
});

const countCommits = (count: number): string => `${count} commit${count === 1 ? "" : "s"}`;

const defaultBranchOf = Effect.fnUntraced(function* (repo: KeptRepo) {
  const git = yield* Git;
  return repo.branch ?? (yield* git.originHead(repo.destination));
});

/** Reads what planning needs, fetching first if a pull depends on it. */
const readState = Effect.fnUntraced(function* (
  repo: KeptRepo,
  { operation, dryRun, onStep }: ApplyOptions,
) {
  const git = yield* Git;
  const { destination } = repo;
  if ((yield* inspectCheckout(repo)) === undefined) {
    return { state: undefined, warnings: [] };
  }
  const branch = yield* git.currentBranch(destination);
  const pulls = operation.type === "pull" || operation.type === "sync";
  // On another branch than the configured one there is nothing to pull, whatever origin has.
  const fetched = pulls && !dryRun && (repo.branch === undefined || repo.branch === branch);
  if (fetched) {
    yield* onStep("fetching");
  }
  const warnings = fetched ? yield* refreshCheckout(repo) : [];
  const defaultBranch = yield* defaultBranchOf(repo);
  const divergence =
    pulls && defaultBranch !== undefined && branch === defaultBranch
      ? yield* git.divergence(destination, defaultBranch)
      : undefined;
  return {
    state: { branch, defaultBranch, divergence, fetched } satisfies CheckoutState,
    warnings,
  };
});

/** Words a plan for a dry run. */
const describePlan = (plan: Plan): Report => {
  if (plan.action === "nothing") {
    return report(plan.outcome, { notes: plan.note === undefined ? [] : [plan.note] });
  }
  const hooks = plan.hooks.length === 0 ? [] : [`hooks: ${plan.hooks.join(", ")}`];
  switch (plan.action) {
    case "clone":
      return report("would clone", { notes: hooks });
    case "pull":
      return report("would pull", { notes: [countCommits(plan.commits), ...hooks] });
    case "run hooks":
      return report("would run hooks", { notes: hooks });
  }
};

const executePlan = Effect.fnUntraced(function* (
  repo: KeptRepo,
  plan: Plan,
  { hookTimeout, onStep }: ApplyOptions,
) {
  const git = yield* Git;

  /** Runs the hooks that follow a step that worked. */
  const finish = Effect.fnUntraced(function* (options: {
    readonly outcome: Outcome;
    readonly notes: ReadonlyArray<string>;
    readonly kind: HookKind;
    readonly hooks: ReadonlyArray<string>;
  }) {
    const { outcome, notes, kind, hooks } = options;
    if (hooks.length === 0) {
      return report(outcome, { notes });
    }
    // Only used to tell hooks about it, so not knowing it is fine.
    const defaultBranch = yield* defaultBranchOf(repo).pipe(Effect.orElseSucceed(() => undefined));
    const hookRuns = yield* runHooks({
      repo,
      defaultBranch,
      hooks,
      timeout: hookTimeout,
      onStep: (step) => onStep(step, kind),
    });
    const last = hookRuns.at(-1);
    if (last?.problem === undefined) {
      return report(outcome, { notes, hookRuns });
    }
    const problem = `hook "${last.command}" ${last.problem}`;
    return report("failed", {
      notes: [outcome === "hooks ran" ? problem : `${outcome}, but ${problem}`],
      hookRuns,
      retry: kind,
    });
  });

  switch (plan.action) {
    case "nothing":
      return describePlan(plan);
    case "clone": {
      yield* onStep("cloning");
      const { cloneUrl: url, destination, branch } = repo;
      const problem = yield* git.clone({ url, destination, branch }).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      if (problem !== undefined) {
        // Git keeps the repo if only checking out the files failed. Later runs will find it present.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        return (yield* fs.exists(path.join(destination, ".git")))
          ? report("failed", {
              notes: [`cloned, but the checkout is incomplete: ${problem}`],
              retry: plan.hooks.length > 0 ? "post-clone" : undefined,
            })
          : report("failed", { notes: [problem] });
      }
      return yield* finish({ outcome: "cloned", notes: [], kind: "post-clone", hooks: plan.hooks });
    }
    case "pull":
      yield* git.fastForward(repo.destination, plan.branch);
      return yield* finish({
        outcome: "pulled",
        notes: [countCommits(plan.commits)],
        kind: "post-pull",
        hooks: plan.hooks,
      });
    case "run hooks":
      return yield* finish({
        outcome: "hooks ran",
        notes: [],
        kind: plan.kind,
        hooks: plan.hooks,
      });
  }
});

/** Clones, pulls or runs hooks for one repo. Problems end up in the report. */
export const applyRepo = Effect.fnUntraced(function* (repo: KeptRepo, options: ApplyOptions) {
  const { state, warnings } = yield* readState(repo, options);
  const plan = planRepo({ repo, operation: options.operation, state });
  const result = options.dryRun
    ? describePlan(plan)
    : yield* executePlan(repo, plan, options).pipe(reportError);
  return { ...result, warnings } satisfies Report;
}, reportError);
