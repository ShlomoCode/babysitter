import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEffect } from "../effects";
import { resolveAndPostEffect } from "../index";
import { getAgentMuxClient } from "../../../../adapters/adapterClientFactory";
import type { AgentMuxClient, AdapterAgentEvent } from "../../../../adapters/adapterTypes";

const taskMuxMock = vi.hoisted(() => ({
  routeTask: vi.fn(),
  submitBreakpoint: vi.fn(),
}));
const childProcessMock = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock("@a5c-ai/tasks-adapter", () => ({
  routeTask: taskMuxMock.routeTask,
  AgentMuxResponderBackend: class {
    submitBreakpoint = taskMuxMock.submitBreakpoint;
  },
}));

vi.mock("../../../../adapters/adapterClientFactory", () => ({ getAgentMuxClient: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: childProcessMock.execFileSync,
    execSync: childProcessMock.execSync,
  };
});

describe("issue #606 tasks-adapter effect routing", () => {
  // These tests exercise genty's autonomous dispatch behavior. resolveEffect's
  // agent/skill dispatch is gated behind BABYSITTER_CROSS_SUBAGENTS and shell/node
  // execution behind BABYSITTER_EXECUTE_TASKS (#949). genty's autonomous
  // entrypoint (handleHarnessCreateRun) opts these ON; mirror that here so the
  // dispatch path under test runs.
  let savedCross: string | undefined;
  let savedExec: string | undefined;

  beforeEach(() => {
    savedCross = process.env.BABYSITTER_CROSS_SUBAGENTS;
    savedExec = process.env.BABYSITTER_EXECUTE_TASKS;
    process.env.BABYSITTER_CROSS_SUBAGENTS = "1";
    process.env.BABYSITTER_EXECUTE_TASKS = "1";
    taskMuxMock.routeTask.mockReset();
    taskMuxMock.submitBreakpoint.mockReset();
    childProcessMock.execFileSync.mockReset();
    childProcessMock.execSync.mockReset();
    vi.mocked(getAgentMuxClient).mockReset();
  });

  afterEach(() => {
    if (savedCross !== undefined) process.env.BABYSITTER_CROSS_SUBAGENTS = savedCross;
    else delete process.env.BABYSITTER_CROSS_SUBAGENTS;
    if (savedExec !== undefined) process.env.BABYSITTER_EXECUTE_TASKS = savedExec;
    else delete process.env.BABYSITTER_EXECUTE_TASKS;
  });

  it("routes standalone agent effects through tasks-adapter AgentMuxResponderBackend", async () => {
    taskMuxMock.routeTask.mockReturnValue({
      responderType: "agent",
      route: "adapters",
      responder: { id: "codex", adapter: "codex", model: "gpt-5.4" },
    });
    taskMuxMock.submitBreakpoint.mockResolvedValue({
      answers: [{ text: "mock response", responderId: "codex", responderName: "Codex" }],
    });

    const result = await resolveEffect(
      {
        effectId: "effect-606",
        invocationKey: "invocation",
        kind: "agent",
        taskDef: {
          kind: "agent",
          title: "Routed agent",
          agent: {
            responderType: "agent",
            adapter: "codex",
            prompt: { instructions: ["review"] },
          },
        },
      },
      "pi",
      { workspace: "/tmp/workspace", model: "gpt-5.4" },
    );

    expect(taskMuxMock.routeTask).toHaveBeenCalledWith(expect.objectContaining({ kind: "agent" }));
    expect(taskMuxMock.submitBreakpoint).toHaveBeenCalledWith(expect.objectContaining({
      routing: expect.objectContaining({
        responderType: "agent",
        adapter: "codex",
        model: "gpt-5.4",
      }),
      text: expect.stringContaining("review"),
    }));
    expect(result).toMatchObject({
      status: "ok",
      value: "mock response",
    });
  });

  it("routes a Claude adapter task with runDir through the session-aware harness", async () => {
    taskMuxMock.routeTask.mockReturnValue({
      responderType: "agent",
      route: "adapters",
      responder: { id: "claude", adapter: "claude", model: "selected-model" },
    });
    const runDir = await mkdtemp(path.join(tmpdir(), "task-mux-session-"));
    const sessionId = "claude-task-session";
    async function* events(): AsyncGenerator<AdapterAgentEvent> {
      yield { type: "session_start", runId: "run-1", agent: "claude", timestamp: new Date().toISOString(), sessionId };
      yield { type: "text_delta", runId: "run-1", agent: "claude", timestamp: new Date().toISOString(), text: '{"status":"complete"}' };
    }
    const client: AgentMuxClient = {
      run: vi.fn(() => ({ events: events(), interactions: { respond: vi.fn() }, exitCode: 0, abort: vi.fn() })),
    };
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);

    try {
      const result = await resolveEffect(
        {
          effectId: "effect-claude-session",
          invocationKey: "invocation",
          kind: "agent",
          taskDef: {
            kind: "agent",
            title: "Routed Claude agent",
            agent: {
              responderType: "agent",
              adapter: "claude",
              prompt: { task: "Return status" },
              outputSchema: { type: "object", required: ["status"], properties: { status: { type: "string" } } },
            },
          },
        },
        "pi",
        { runDir, workspace: runDir, model: "run-model" },
      );

      expect(result).toMatchObject({ status: "ok", value: { status: "complete" } });
      expect(taskMuxMock.submitBreakpoint).not.toHaveBeenCalled();
      expect(getAgentMuxClient).toHaveBeenCalledOnce();
      expect(client.run).toHaveBeenCalledWith(expect.objectContaining({
        agent: "claude",
        model: "selected-model",
        cwd: runDir,
        nonInteractive: true,
      }));
      expect(JSON.parse(await readFile(path.join(runDir, "tasks/effect-claude-session/session.json"), "utf8")))
        .toMatchObject({ harness: "claude-code", sessionId });
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });

  it("returns explicit tasks-adapter tracker unavailability instead of internal dispatch", async () => {
    taskMuxMock.routeTask.mockReturnValue({
      responderType: "tracker",
      route: "external-tracker",
      unavailable: true,
      reason: "ExternalTrackerBackend unavailable for linear",
    });

    const result = await resolveEffect(
      {
        effectId: "effect-tracker",
        invocationKey: "invocation",
        kind: "agent",
        taskDef: {
          kind: "agent",
          metadata: {
            responderType: "tracker",
            trackerBackend: "linear",
          },
        },
      },
      "pi",
      { workspace: "/tmp/workspace" },
    );

    expect(result).toMatchObject({
      status: "ok",
      value: {
        success: false,
        routedThrough: "tasks-adapter",
        responderType: "tracker",
        error: "ExternalTrackerBackend unavailable for linear",
      },
    });
    expect(taskMuxMock.submitBreakpoint).not.toHaveBeenCalled();
  });

  it("routes legacy CLI effect posting through tasks-adapter", async () => {
    taskMuxMock.routeTask.mockReturnValue({
      responderType: "agent",
      route: "adapters",
      responder: { id: "codex", adapter: "codex", model: "gpt-5.4" },
    });
    taskMuxMock.submitBreakpoint.mockResolvedValue({
      answers: [{ text: "routed answer", responderId: "codex", responderName: "Codex" }],
    });
    childProcessMock.execFileSync.mockReturnValue("{}");

    const runDir = await mkdtemp(path.join(tmpdir(), "issue-606-cli-"));
    await resolveAndPostEffect(
      {
        effectId: "effect-cli",
        invocationKey: "invocation",
        kind: "agent",
        taskDef: {
          kind: "agent",
          title: "Routed CLI agent",
          agent: {
            responderType: "agent",
            adapter: "codex",
            prompt: { task: "return routed answer" },
          },
        },
      },
      runDir,
      "/tmp/workspace",
      "gpt-5.4",
    );

    await expect(readFile(path.join(runDir, "tasks/effect-cli/output.json"), "utf8"))
      .resolves.toBe(JSON.stringify("routed answer"));
  });
});
