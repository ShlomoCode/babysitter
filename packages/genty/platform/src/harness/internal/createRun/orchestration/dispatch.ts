import { getEffectiveConcurrency } from "../../../../utils/concurrency";
import type { EffectAction } from "../../../../types";
import type { HarnessDiscoveryResult, ResolveEffectResult } from "../utils";
import { HarnessCapability } from "../../../types";

export type EffectDispatchCommit = {
  action: EffectAction;
  result: ResolveEffectResult;
  startedAt: string;
  finishedAt: string;
};

export type EffectDispatchSummary = {
  resolved: number;
  ok: number;
  error: number;
  background: number;
};

export type EffectDispatchOptions = {
  actions: EffectAction[];
  concurrentEffects?: boolean;
  resolveAction(action: EffectAction): Promise<ResolveEffectResult>;
  commitAction(commit: EffectDispatchCommit): Promise<void>;
};

type IndexedAction = {
  action: EffectAction;
  index: number;
};

type IndexedDispatchResult = {
  index: number;
  commit: EffectDispatchCommit;
};

const UNGROUPED_KEY = "__ungrouped__";
export function harnessSupportsConcurrentEffects(
  harnessName: string,
  discovered: readonly HarnessDiscoveryResult[] = [],
): boolean {
  const harness = discovered.find((candidate) => candidate.name === harnessName);
  return harness?.capabilities?.includes(HarnessCapability.ConcurrentEffects) ?? false;
}

export async function dispatchEffectActions(
  options: EffectDispatchOptions,
): Promise<EffectDispatchSummary> {
  const indexed = options.actions.map((action, index) => ({ action, index }));
  const groups = buildDispatchGroups(indexed, options.concurrentEffects === true);
  const resolved = new Map<number, EffectDispatchCommit>();

  for (const group of groups) {
    const groupResults = await resolveDispatchGroup(group, options.resolveAction);
    for (const result of groupResults) {
      resolved.set(result.index, result.commit);
    }
  }

  let ok = 0;
  let error = 0;
  let background = 0;
  for (let index = 0; index < options.actions.length; index += 1) {
    const commit = resolved.get(index);
    if (!commit) {
      continue;
    }
    // #949: a "pending" result means resolveEffect EMITTED the effect rather than
    // executing it (auto-exec/dispatch gated OFF). Do NOT commit a resolved
    // result for it — leave the effect pending so the host (or a later iteration
    // with the flags enabled) performs it.
    if (commit.result.status === "pending") {
      continue;
    }
    await options.commitAction(commit);
    if (commit.result.status === "ok") {
      ok += 1;
    } else {
      error += 1;
    }
    if (commit.action.schedulerHints?.background === true) {
      background += 1;
    }
  }

  return {
    resolved: ok + error,
    ok,
    error,
    background,
  };
}

function buildDispatchGroups(
  actions: IndexedAction[],
  concurrentEffects: boolean,
): IndexedAction[][] {
  const groups: IndexedAction[][] = [];
  const grouped = new Map<string, IndexedAction[]>();

  for (const item of actions) {
    const groupId = normalizedGroupId(item.action);
    const strategy = item.action.schedulerHints?.executionStrategy;
    if (
      !concurrentEffects ||
      !groupId ||
      groupId === UNGROUPED_KEY ||
      strategy === "sequential"
    ) {
      groups.push([item]);
      continue;
    }
    const existing = grouped.get(groupId);
    if (existing) {
      existing.push(item);
    } else {
      const group: IndexedAction[] = [item];
      grouped.set(groupId, group);
      groups.push(group);
    }
  }

  return groups;
}

function normalizedGroupId(action: EffectAction): string | undefined {
  const groupId = action.schedulerHints?.parallelGroupId;
  if (!groupId) {
    return undefined;
  }
  return action.schedulerHints?.background === true
    ? `${groupId}:background`
    : groupId;
}

async function resolveDispatchGroup(
  group: IndexedAction[],
  resolveAction: (action: EffectAction) => Promise<ResolveEffectResult>,
): Promise<IndexedDispatchResult[]> {
  const maxConcurrency = getDispatchConcurrency(group);
  const results: IndexedDispatchResult[] = [];
  let nextIndex = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const current = group[nextIndex];
      nextIndex += 1;
      if (!current) {
        return;
      }
      const startedAt = new Date().toISOString();
      let result: ResolveEffectResult;
      try {
        result = await resolveAction(current.action);
      } catch (error) {
        result = {
          status: "error",
          error: error instanceof Error ? error : new Error(String(error)),
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
      results.push({
        index: current.index,
        commit: {
          action: current.action,
          result,
          startedAt,
          finishedAt: new Date().toISOString(),
        },
      });
    }
  }

  const workerCount = Math.min(maxConcurrency, group.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results.sort((a, b) => a.index - b.index);
}

function getDispatchConcurrency(group: IndexedAction[]): number {
  const strategy = group.find((item) => item.action.schedulerHints?.executionStrategy)?.action
    .schedulerHints?.executionStrategy;
  if (strategy === "sequential") {
    return 1;
  }

  const maxConcurrencyHints = group
    .map((item) => item.action.schedulerHints?.maxConcurrency)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const explicitMaxConcurrency = maxConcurrencyHints.length > 0
    ? Math.min(...maxConcurrencyHints)
    : undefined;

  return getEffectiveConcurrency(
    group.map((item) => item.action),
    explicitMaxConcurrency === undefined
      ? undefined
      : { maxConcurrency: explicitMaxConcurrency },
  );
}

export type StreamingDispatcher = {
  /** Effects started and not yet returned by next(). */
  readonly size: number;
  /** Whether the effect was started and not yet returned by next(). */
  has(effectId: string): boolean;
  /** Starts every action that is not already running. */
  start(actions: EffectAction[]): void;
  /**
   * Waits until at least one running effect finishes, then returns every
   * effect that has finished by then. Returns at once when nothing runs.
   */
  next(): Promise<EffectDispatchCommit[]>;
  /** Returns the effects that have finished, without waiting. */
  settled(): EffectDispatchCommit[];
  /** Waits for every running effect, discarding the results. */
  drain(): Promise<void>;
};

/**
 * Dispatches concurrent effects as a stream instead of in waves: the caller records each
 * effect as soon as it finishes and replays the process, while the others keep
 * running. A wave would hold every finished effect until the slowest one ends.
 */
export function createStreamingDispatcher(
  resolveAction: (action: EffectAction) => Promise<ResolveEffectResult>,
): StreamingDispatcher {
  const running = new Map<string, Promise<EffectDispatchCommit>>();
  const finished: EffectDispatchCommit[] = [];

  function settled(): EffectDispatchCommit[] {
    const done = finished.splice(0);
    for (const commit of done) running.delete(commit.action.effectId);
    return done;
  }

  function launch(action: EffectAction): void {
    const startedAt = new Date().toISOString();
    const job = resolveAction(action)
      .catch((error: unknown): ResolveEffectResult => ({
        status: "error",
        error: error instanceof Error ? error : new Error(String(error)),
        stderr: error instanceof Error ? error.message : String(error),
      }))
      .then((result) => {
        const commit = { action, result, startedAt, finishedAt: new Date().toISOString() };
        finished.push(commit);
        return commit;
      });
    running.set(action.effectId, job);
  }

  return {
    get size() {
      return running.size;
    },
    has(effectId) {
      return running.has(effectId);
    },
    start(actions) {
      actions.filter((action) => !running.has(action.effectId)).forEach(launch);
    },
    async next() {
      if (finished.length === 0 && running.size > 0) {
        await Promise.race(running.values());
        // Effects that finish in the same tick are recorded together, saving a replay.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return settled();
    },
    settled,
    async drain() {
      await Promise.allSettled(running.values());
      running.clear();
      finished.length = 0;
    },
  };
}

export type IterationDispatchOptions = {
  dispatcher: StreamingDispatcher;
  actions: EffectAction[];
  /** Whether these actions may run beside each other (each in its own process). */
  concurrent: boolean;
  resolveAction(action: EffectAction): Promise<ResolveEffectResult>;
  commitAction(commit: EffectDispatchCommit): Promise<void>;
};

/**
 * Runs one orchestration iteration's pending effects and returns the ones recorded.
 *
 * The replayed process asks again for every effect without a result, including those the
 * streaming dispatcher still runs from an earlier iteration. An iteration that runs inline
 * (a shell or internal effect is pending) must skip those: starting one again launches a
 * second agent for the same effect, which resumes the first agent's live session.
 */
export async function dispatchIterationEffects(
  options: IterationDispatchOptions,
): Promise<EffectDispatchCommit[]> {
  const { dispatcher } = options;
  const finished: EffectDispatchCommit[] = [];
  const record = async (commits: EffectDispatchCommit[]): Promise<void> => {
    for (const commit of commits) {
      // A "pending" result means the effect was emitted for the host, not run.
      if (commit.result.status === "pending") continue;
      finished.push(commit);
      await options.commitAction(commit);
    }
  };
  const idle = options.actions.filter((action) => !dispatcher.has(action.effectId));
  if (options.concurrent || idle.length === 0) {
    // Start what is not running yet, then record the first effects to finish and replay the
    // process, so a slow effect never holds back the next step of another branch.
    dispatcher.start(idle);
    await record(await dispatcher.next());
    return finished;
  }
  await dispatchEffectActions({
    actions: idle,
    concurrentEffects: false,
    resolveAction: options.resolveAction,
    commitAction: async (commit) => {
      finished.push(commit);
      await options.commitAction(commit);
    },
  });
  await record(dispatcher.settled());
  return finished;
}
