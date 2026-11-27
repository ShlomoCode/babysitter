import { describe, it, expect, vi } from "vitest";
import { invokeViaAgentMux } from "../adapterBridge";
import type {
  AgentMuxClient,
  AgentMuxRunHandle,
  AdapterAgentEvent,
  AdapterInteractionChannel,
} from "../adapterTypes";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEvent(overrides: Partial<AdapterAgentEvent> = {}): AdapterAgentEvent {
  return {
    type: "text_delta",
    runId: "run-001",
    agent: "claude",
    timestamp: "2026-04-19T00:00:00.000Z",
    ...overrides,
  };
}

async function* asyncIterableFrom(
  events: AdapterAgentEvent[],
): AsyncGenerator<AdapterAgentEvent> {
  for (const event of events) {
    yield event;
  }
}

function createMockInteractions(): AdapterInteractionChannel {
  return {
    respond: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockClient(
  events: AdapterAgentEvent[],
  handleOverrides: Partial<AgentMuxRunHandle> = {},
): AgentMuxClient {
  return {
    run: vi.fn().mockReturnValue({
      events: asyncIterableFrom(events),
      interactions: createMockInteractions(),
      sessionId: "session-abc",
      exitCode: 0,
      abort: vi.fn(),
      ...handleOverrides,
    }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("invokeViaAgentMux", () => {
  it("maps harness name and calls client.run with correct adapter", async () => {
    const client = createMockClient([]);
    await invokeViaAgentMux(client, "claude-code", { prompt: "hello" });

    expect(client.run).toHaveBeenCalledOnce();
    const opts = (client.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(opts.agent).toBe("claude");
    expect(opts.prompt).toBe("hello");
    expect(opts.stream).toBe(true);
  });

  it("passes model, workspace, timeout, and sessionId", async () => {
    const client = createMockClient([]);
    await invokeViaAgentMux(client, "codex", {
      prompt: "fix lint",
      model: "claude-opus-4-6",
      workspace: "/project",
      timeout: 60000,
      sessionId: "s-42",
    });

    const opts = (client.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(opts.agent).toBe("codex");
    expect(opts.model).toBe("claude-opus-4-6");
    expect(opts.cwd).toBe("/project");
    expect(opts.timeout).toBe(60000);
    expect(opts.sessionId).toBe("s-42");
    expect(opts.env["AGENT_SESSION_ID"]).toBe("s-42");
  });

  it("sets approvalMode to yolo when nonInteractive is true", async () => {
    const client = createMockClient([]);
    await invokeViaAgentMux(client, "claude-code", {
      prompt: "go",
      nonInteractive: true,
    });

    const opts = (client.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(opts.approvalMode).toBe("yolo");
    expect(opts.nonInteractive).toBe(true);
  });

  it("accumulates text deltas into lastMessage", async () => {
    const events: AdapterAgentEvent[] = [
      makeEvent({ type: "text_delta", text: "Hello " }),
      makeEvent({ type: "text_delta", text: "world!" }),
    ];
    const client = createMockClient(events);
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "greet",
    });

    expect(result.lastMessage).toBe("Hello world!");
    expect(result.output).toBe("Hello world!");
  });

  it("accumulates cost from cost events", async () => {
    const events: AdapterAgentEvent[] = [
      makeEvent({ type: "cost", totalCost: 0.03 }),
      makeEvent({ type: "cost", totalCost: 0.07 }),
    ];
    const client = createMockClient(events);
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "calc",
    });

    expect(result.totalCost).toBeCloseTo(0.1);
  });

  it("marks result as failed when error events are present", async () => {
    const events: AdapterAgentEvent[] = [
      makeEvent({ type: "error", message: "boom" }),
    ];
    const client = createMockClient(events, { exitCode: 1 });
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "break",
    });

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it("marks result as failed on crash events even with exitCode 0", async () => {
    const events: AdapterAgentEvent[] = [
      makeEvent({ type: "crash", message: "segfault" }),
    ];
    const client = createMockClient(events, { exitCode: 0 });
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "go",
    });

    expect(result.success).toBe(false);
  });

  it("returns sessionId from the handle", async () => {
    const client = createMockClient([], { sessionId: "s-99" });
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "hi",
    });

    expect(result.sessionId).toBe("s-99");
  });

  it("collects all mapped events", async () => {
    const events: AdapterAgentEvent[] = [
      makeEvent({ type: "session_start" }),
      makeEvent({ type: "text_delta", text: "hi" }),
      makeEvent({ type: "session_end" }),
    ];
    const client = createMockClient(events);
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "hi",
    });

    expect(result.events).toHaveLength(3);
    expect(result.events[0].kind).toBe("session_start");
    expect(result.events[1].kind).toBe("text_delta");
    expect(result.events[2].kind).toBe("session_end");
  });

  it("invokes onEvent callback for each mapped event", async () => {
    const events: AdapterAgentEvent[] = [
      makeEvent({ type: "session_start" }),
      makeEvent({ type: "text_delta", text: "yo" }),
    ];
    const client = createMockClient(events);
    const callback = vi.fn();
    await invokeViaAgentMux(client, "claude-code", { prompt: "go" }, callback);

    expect(callback).toHaveBeenCalledTimes(2);
    expect(callback.mock.calls[0][0].kind).toBe("session_start");
    expect(callback.mock.calls[1][0].kind).toBe("text_delta");
  });

  it("throws for pi harness", async () => {
    const client = createMockClient([]);
    await expect(
      invokeViaAgentMux(client, "pi", { prompt: "nope" }),
    ).rejects.toThrow(/agent-core/);
  });

  it("throws for unknown harness", async () => {
    const client = createMockClient([]);
    await expect(
      invokeViaAgentMux(client, "nonexistent", { prompt: "nope" }),
    ).rejects.toThrow(/No adapters adapter mapping/);
  });

  it("records duration as wall-clock time", async () => {
    const client = createMockClient([]);
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "quick",
    });

    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(typeof result.duration).toBe("number");
  });

  it("preserves harness name in result", async () => {
    const client = createMockClient([]);
    const result = await invokeViaAgentMux(client, "gemini-cli", {
      prompt: "go",
    });

    expect(result.harness).toBe("gemini-cli");
  });

  it("calls handle.abort() when signal is already aborted", async () => {
    const abortFn = vi.fn();
    const client: AgentMuxClient = {
      run: vi.fn().mockReturnValue({
        events: asyncIterableFrom([]),
        interactions: createMockInteractions(),
        exitCode: 0,
        abort: abortFn,
      }),
    };
    const controller = new AbortController();
    controller.abort();

    await invokeViaAgentMux(client, "claude-code", {
      prompt: "cancel",
      signal: controller.signal,
    });

    expect(abortFn).toHaveBeenCalledOnce();
  });

  it("forwards env and skills to client.run", async () => {
    const client = createMockClient([]);
    await invokeViaAgentMux(client, "claude-code", {
      prompt: "go",
      env: { FOO: "bar" },
      skills: ["skill-a", "skill-b"],
    });

    const opts = (client.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(opts.env["FOO"]).toBe("bar");
    expect(opts.skills).toEqual(["skill-a", "skill-b"]);
  });

  it("handles empty event stream gracefully", async () => {
    const client = createMockClient([]);
    const result = await invokeViaAgentMux(client, "claude-code", {
      prompt: "silence",
    });

    expect(result.success).toBe(true);
    expect(result.lastMessage).toBe("");
    expect(result.totalCost).toBe(0);
    expect(result.events).toHaveLength(0);
  });
});

describe("invokeViaAgentMux with an output schema", () => {
  const outputSchema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };

  function handleFor(events: AdapterAgentEvent[], exitCode = 0) {
    return {
      events: asyncIterableFrom(events),
      interactions: createMockInteractions(),
      exitCode,
      abort: vi.fn(),
    };
  }

  it("counts a resume that fails after codex's stdin notice as one that never started", async () => {
    const run = vi.fn().mockReturnValueOnce(handleFor([
      makeEvent({ type: "text_delta", delta: "Reading additional input from stdin...", accumulated: "Reading additional input from stdin..." }),
      makeEvent({ type: "error", message: "no rollout found for thread id thread-1" }),
    ], 1));
    const result = await invokeViaAgentMux({ run }, "codex", { prompt: "go", sessionId: "thread-1" });

    expect(result.resumeStartupFailed).toBe(true);
  });

  it("returns the object claude validated, not the streamed prose", async () => {
    const client = createMockClient([
      makeEvent({ type: "text_delta", delta: "Sure, here it is.", accumulated: "Sure, here it is." }),
      makeEvent({ type: "message_stop", text: '{"n":7}', structuredOutput: { n: 7 } }),
    ]);
    const result = await invokeViaAgentMux(client, "claude-code", { prompt: "go", outputSchema });

    expect((client.run as ReturnType<typeof vi.fn>).mock.calls[0][0].outputSchema).toEqual(outputSchema);
    expect(result.structuredOutput).toEqual({ n: 7 });
  });

  it("sends codex the strict form and returns its last message without the stand-in nulls", async () => {
    const withOptional = { type: "object", required: ["n"], properties: { n: { type: "integer" }, note: { type: "string" } } };
    const client = createMockClient([
      makeEvent({ type: "text_delta", delta: "Working on it", accumulated: "Working on it" }),
      makeEvent({ type: "text_delta", delta: '{"n":7,"note":null}', accumulated: '{"n":7,"note":null}' }),
    ]);
    const result = await invokeViaAgentMux(client, "codex", { prompt: "go", outputSchema: withOptional });

    const sent = (client.run as ReturnType<typeof vi.fn>).mock.calls[0][0].outputSchema;
    expect(sent).toMatchObject({ required: ["n", "note"], additionalProperties: false });
    expect(result.structuredOutput).toEqual({ n: 7 });
  });

  it("leaves structuredOutput unset when claude reports no validated object", async () => {
    const client = createMockClient([
      makeEvent({ type: "text_delta", delta: "I could not comply.", accumulated: "I could not comply." }),
    ]);
    const result = await invokeViaAgentMux(client, "claude-code", { prompt: "go", outputSchema });

    expect(result.success).toBe(true);
    expect(result.structuredOutput).toBeUndefined();
  });

  it("retries the same session without the native schema when the CLI rejects it", async () => {
    const run = vi.fn()
      .mockReturnValueOnce(handleFor([
        makeEvent({ type: "session_start", sessionId: "thread-1" }),
        // Codex's stderr notice, parsed as text before the API rejects the schema.
        makeEvent({ type: "text_delta", delta: "Reading additional input from stdin...", accumulated: "Reading additional input from stdin..." }),
        makeEvent({
          type: "error",
          message: "Invalid schema for response_format 'codex_output_schema': 'schema.additionalProperties' is required",
        }),
      ], 1))
      .mockReturnValueOnce(handleFor([
        makeEvent({ type: "text_delta", delta: '{"n":7}', accumulated: '{"n":7}' }),
      ]));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await invokeViaAgentMux({ run }, "codex", { prompt: "go", outputSchema, sessionId: "thread-1" });

      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[0][0].outputSchema).toBeDefined();
      expect(run.mock.calls[1][0].outputSchema).toBeUndefined();
      expect(run.mock.calls[1][0].sessionId).toBe("thread-1");
      expect(result.success).toBe(true);
      expect(result.structuredOutput).toBeUndefined();
      expect(result.output).toBe('{"n":7}');
      expect(stderr.mock.calls.map(([line]) => String(line)).join("")).toContain("rejected the output schema");
    } finally {
      stderr.mockRestore();
    }
  });

  it("does not retry a failure that has nothing to do with the schema", async () => {
    const run = vi.fn().mockReturnValueOnce(handleFor([
      makeEvent({ type: "error", message: "429 Too Many Requests" }),
    ], 1));
    const result = await invokeViaAgentMux({ run }, "codex", { prompt: "go", outputSchema });

    expect(run).toHaveBeenCalledOnce();
    expect(result.success).toBe(false);
  });
});
