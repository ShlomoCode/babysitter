import { describe, expect, test } from "vitest";
import type { EffectAction } from "../../../../../types";
import { createStreamingDispatcher, dispatchEffectActions, dispatchIterationEffects } from "../dispatch";

function makeAction(
  effectId: string,
  schedulerHints?: EffectAction["schedulerHints"],
): EffectAction {
  return {
    effectId,
    invocationKey: `key-${effectId}`,
    kind: "agent",
    taskDef: { kind: "agent", title: effectId },
    schedulerHints,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

describe("dispatchEffectActions", () => {
  test("resolves parallel groups concurrently and commits in action order", async () => {
    const alpha = deferred<void>();
    const beta = deferred<void>();
    const resolved: string[] = [];
    const committed: string[] = [];

    const dispatch = dispatchEffectActions({
      actions: [
        makeAction("alpha", { parallelGroupId: "group-1" }),
        makeAction("beta", { parallelGroupId: "group-1" }),
      ],
      concurrentEffects: true,
      resolveAction: async (action) => {
        resolved.push(action.effectId);
        if (action.effectId === "alpha") {
          await alpha.promise;
        } else {
          await beta.promise;
        }
        return { status: "ok", value: action.effectId };
      },
      commitAction: async ({ action }) => {
        committed.push(action.effectId);
      },
    });

    await Promise.resolve();
    expect(resolved).toEqual(["alpha", "beta"]);
    beta.resolve();
    await Promise.resolve();
    alpha.resolve();

    await expect(dispatch).resolves.toEqual({
      resolved: 2,
      ok: 2,
      error: 0,
      background: 0,
    });
    expect(committed).toEqual(["alpha", "beta"]);
  });

  test("keeps parallel groups sequential unless concurrent-effects is enabled", async () => {
    const first = deferred<void>();
    const resolved: string[] = [];

    const dispatch = dispatchEffectActions({
      actions: [
        makeAction("alpha", { parallelGroupId: "group-1" }),
        makeAction("beta", { parallelGroupId: "group-1" }),
      ],
      resolveAction: async (action) => {
        resolved.push(action.effectId);
        if (action.effectId === "alpha") {
          await first.promise;
        }
        return { status: "ok", value: action.effectId };
      },
      commitAction: async () => undefined,
    });

    await Promise.resolve();
    expect(resolved).toEqual(["alpha"]);
    first.resolve();
    await dispatch;
    expect(resolved).toEqual(["alpha", "beta"]);
  });

  test("respects maxConcurrency while preserving deterministic commits", async () => {
    let active = 0;
    let maxActive = 0;
    const committed: string[] = [];

    await dispatchEffectActions({
      actions: [
        makeAction("a", { parallelGroupId: "group-1", maxConcurrency: 2 }),
        makeAction("b", { parallelGroupId: "group-1", maxConcurrency: 2 }),
        makeAction("c", { parallelGroupId: "group-1", maxConcurrency: 2 }),
      ],
      concurrentEffects: true,
      resolveAction: async (action) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { status: "ok", value: action.effectId };
      },
      commitAction: async ({ action }) => {
        committed.push(action.effectId);
      },
    });

    expect(maxActive).toBe(2);
    expect(committed).toEqual(["a", "b", "c"]);
  });

  test("isolates background effects from foreground actions that share a group id", async () => {
    const foreground = deferred<void>();
    const background = deferred<void>();
    const resolved: string[] = [];

    const dispatch = dispatchEffectActions({
      actions: [
        makeAction("foreground", { parallelGroupId: "group-1" }),
        makeAction("background", { parallelGroupId: "group-1", background: true }),
      ],
      concurrentEffects: true,
      resolveAction: async (action) => {
        resolved.push(action.effectId);
        if (action.effectId === "foreground") {
          await foreground.promise;
        } else {
          await background.promise;
        }
        return { status: "ok" };
      },
      commitAction: async () => undefined,
    });

    await Promise.resolve();
    expect(resolved).toEqual(["foreground"]);
    foreground.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolved).toEqual(["foreground", "background"]);
    background.resolve();

    await expect(dispatch).resolves.toMatchObject({ background: 1 });
  });

  test("converts resolver throws into error commits without dropping other results", async () => {
    const committed: Array<{ effectId: string; status: string; stderr?: string }> = [];

    const summary = await dispatchEffectActions({
      actions: [
        makeAction("ok", { parallelGroupId: "group-1" }),
        makeAction("bad", { parallelGroupId: "group-1" }),
      ],
      concurrentEffects: true,
      resolveAction: async (action) => {
        if (action.effectId === "bad") {
          throw new Error("boom");
        }
        return { status: "ok", value: "done" };
      },
      commitAction: async ({ action, result }) => {
        committed.push({
          effectId: action.effectId,
          status: result.status,
          stderr: result.stderr,
        });
      },
    });

    expect(summary).toEqual({
      resolved: 2,
      ok: 1,
      error: 1,
      background: 0,
    });
    expect(committed).toEqual([
      { effectId: "ok", status: "ok", stderr: undefined },
      { effectId: "bad", status: "error", stderr: "boom" },
    ]);
  });
});

describe("createStreamingDispatcher", () => {
  test("returns a fast effect while a slow one keeps running", async () => {
    const slow = deferred<{ status: "ok" }>();
    const fast = deferred<{ status: "ok" }>();
    const dispatcher = createStreamingDispatcher((action) =>
      action.effectId === "slow" ? slow.promise : fast.promise,
    );

    dispatcher.start([makeAction("slow"), makeAction("fast")]);
    fast.resolve({ status: "ok" });
    const first = await dispatcher.next();

    expect(first.map((commit) => commit.action.effectId)).toEqual(["fast"]);
    expect(dispatcher.size).toBe(1);

    // The replayed process asks for the running effect again; it must not start twice.
    let starts = 0;
    const counting = createStreamingDispatcher(async () => {
      starts += 1;
      return { status: "ok" };
    });
    counting.start([makeAction("a")]);
    counting.start([makeAction("a")]);
    await counting.next();
    expect(starts).toBe(1);

    slow.resolve({ status: "ok" });
    expect((await dispatcher.next()).map((commit) => commit.action.effectId)).toEqual(["slow"]);
    expect(dispatcher.size).toBe(0);
  });

  test("turns a thrown error into an error result", async () => {
    const dispatcher = createStreamingDispatcher(async () => {
      throw new Error("429 Too Many Requests");
    });

    dispatcher.start([makeAction("a")]);
    const [commit] = await dispatcher.next();

    expect(commit.result.status).toBe("error");
    expect(commit.result.error?.message).toBe("429 Too Many Requests");
  });
});

describe("dispatchIterationEffects", () => {
  test("an inline iteration does not start an effect the stream still runs", async () => {
    const agent = deferred<{ status: "ok" }>();
    const other = deferred<{ status: "ok" }>();
    const starts: string[] = [];
    const resolveAction = (action: EffectAction) => {
      starts.push(action.effectId);
      if (action.effectId === "agent") return agent.promise;
      if (action.effectId === "other") return other.promise;
      return Promise.resolve({ status: "ok" as const });
    };
    const dispatcher = createStreamingDispatcher(resolveAction);
    const committed: string[] = [];
    const iterate = (actions: EffectAction[], concurrent: boolean) => dispatchIterationEffects({
      dispatcher, actions, concurrent, resolveAction,
      commitAction: async (commit) => { committed.push(commit.action.effectId); },
    });

    // Two agents run concurrently; the other one finishes first.
    const first = iterate([makeAction("agent"), makeAction("other")], true);
    other.resolve({ status: "ok" });
    await first;
    // The replay asks for the still-running agent beside a shell effect, so it runs inline.
    await iterate([makeAction("agent"), { ...makeAction("shell"), kind: "shell" }], false);
    expect(starts).toEqual(["agent", "other", "shell"]);

    // With only the running agent left, the iteration waits for it instead of starting it.
    const last = iterate([makeAction("agent")], false);
    agent.resolve({ status: "ok" });
    await last;
    expect(starts).toEqual(["agent", "other", "shell"]);
    expect(committed).toEqual(["other", "shell", "agent"]);
  });

  test("an inline iteration records a streamed effect that finished while it ran", async () => {
    const agent = deferred<{ status: "ok" }>();
    const resolveAction = (action: EffectAction) => {
      if (action.effectId === "agent") return agent.promise;
      agent.resolve({ status: "ok" });
      return new Promise<{ status: "ok" }>((resolve) => setImmediate(() => resolve({ status: "ok" })));
    };
    const dispatcher = createStreamingDispatcher(resolveAction);
    const committed: string[] = [];
    const iterate = (actions: EffectAction[], concurrent: boolean) => dispatchIterationEffects({
      dispatcher, actions, concurrent, resolveAction,
      commitAction: async (commit) => { committed.push(commit.action.effectId); },
    });

    dispatcher.start([makeAction("agent")]);
    await iterate([makeAction("agent"), { ...makeAction("shell"), kind: "shell" }], false);

    expect(committed).toEqual(["shell", "agent"]);
    expect(dispatcher.has("agent")).toBe(false);
  });
});
