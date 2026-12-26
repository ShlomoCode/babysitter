import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterAgentEvent,
  AgentMuxClient,
  AgentMuxRunHandle,
  AgentMuxRunOptions,
} from "../../../../adapters/adapterTypes";
import { getAgentMuxClient } from "../../../../adapters/adapterClientFactory";
import { invokeAgentHarness } from "../effectsHelpers";

vi.mock("../../../../adapters/adapterClientFactory", () => ({ getAgentMuxClient: vi.fn() }));

const directories: string[] = [];

afterEach(async () => {
  vi.mocked(getAgentMuxClient).mockReset();
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "babysitter-task-session-"));
  directories.push(directory);
  vi.stubEnv("CODEX_HOME", path.join(directory, "codex-home"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(directory, "claude-home"));
  return directory;
}

function event(type: string, fields: Record<string, unknown> = {}): AdapterAgentEvent {
  return { type, runId: "run-1", agent: "claude", timestamp: new Date().toISOString(), ...fields };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function clientWithRuns(
  runs: Array<{ events: AsyncIterable<AdapterAgentEvent>; sessionId?: string; exitCode: number }>,
): AgentMuxClient {
  return {
    run: vi.fn((_options: AgentMuxRunOptions): AgentMuxRunHandle => {
      const run = runs.shift();
      if (!run) throw new Error("unexpected agent run");
      return { ...run, interactions: { respond: vi.fn() }, abort: vi.fn() };
    }),
  };
}

async function* events(...items: AdapterAgentEvent[]): AsyncGenerator<AdapterAgentEvent> {
  yield* items;
}

function action() {
  return {
    kind: "agent",
    effectId: "effect-1",
    taskId: "task-1",
    taskDef: {
      title: "Inspect repository",
      agent: {
        name: "worker",
        prompt: { task: "Inspect repository", outputFormat: "JSON" },
        outputSchema: { type: "object", required: ["status"], properties: { status: { type: "string" } } },
      },
      execution: { model: "selected-model", effort: "high", timeoutMs: 30_000 },
    },
  } as unknown as Parameters<typeof invokeAgentHarness>[0];
}

function runOptions(client: AgentMuxClient): AgentMuxRunOptions[] {
  return vi.mocked(client.run).mock.calls.map(([options]) => options);
}

async function writeTranscript(root: string, harness: string, sessionId: string): Promise<void> {
  const file = harness === "codex"
    ? path.join(root, "codex-home", "sessions", "2026", "10", `rollout-${sessionId}.jsonl`)
    : path.join(root, "claude-home", "projects", "project-a", `${sessionId}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "{}\n");
}

describe("delegated agent task sessions", () => {
  it.each(["claude-code", "codex"])("persists %s session before completion and replays the task", async (harness) => {
    const root = await workspace();
    const streamPaused = deferred();
    const releaseStream = deferred();
    const sessionId = harness === "codex" ? "codex-123" : "claude-123";
    async function* firstRun(): AsyncGenerator<AdapterAgentEvent> {
      yield event("session_start", { sessionId });
      streamPaused.resolve();
      await releaseStream.promise;
      yield event("text_delta", { text: '{"status":"initial"}' });
    }
    const client = clientWithRuns([
      { events: firstRun(), exitCode: 0 },
      { events: events(event("session_start", { sessionId }), event("text_delta", { text: '{"status":"resumed"}' })), exitCode: 0 },
    ]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);
    const task = action();
    const first = invokeAgentHarness(task, harness, "original task prompt", { runDir: root, workspace: root, model: "run-default" });
    await streamPaused.promise;
    const sessionFile = path.join(root, "tasks", "effect-1", "session.json");
    const saved = JSON.parse(await fs.readFile(sessionFile, "utf8"));
    expect(saved).toMatchObject({ harness, sessionId });
    expect(Date.parse(saved.startedAt)).not.toBeNaN();
    releaseStream.resolve();
    expect((await first).value).toEqual({ status: "initial" });

    await writeTranscript(root, harness, sessionId);
    const resumed = await invokeAgentHarness(task, harness, "original task prompt", { runDir: root, workspace: root, model: "run-default" });
    expect(resumed).toMatchObject({ status: "ok", value: { status: "resumed" } });
    const [initialOptions, replayOptions] = runOptions(client);
    expect(initialOptions).toMatchObject({ prompt: "original task prompt", model: "selected-model", thinkingEffort: "high", timeout: 30_000, nonInteractive: true });
    expect(replayOptions).toMatchObject({ agent: harness === "codex" ? "codex" : "claude", sessionId, model: "selected-model", thinkingEffort: "high", timeout: 30_000, nonInteractive: true });
    expect(replayOptions.prompt).toContain("this conversation continues, possibly on another machine");
    expect(replayOptions.prompt).toContain("your last few minutes of edits can be missing");
    expect(replayOptions.prompt).toContain("run `git status` and `git diff` in each repository you were changing");
    expect(replayOptions.prompt).toContain("continue the task from what you find");
    expect(replayOptions.prompt).toContain("original task prompt");
    expect(JSON.parse(await fs.readFile(sessionFile, "utf8"))).toEqual(saved);
  });

  it.each(["low", "medium", "high", "xhigh", "max"])("hands the task's effort %s to the harness as named", async (effort) => {
    const root = await workspace();
    const client = clientWithRuns([{ events: events(event("session_start", { sessionId: "s1" }), event("text_delta", { text: '{"status":"ok"}' })), exitCode: 0 }]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);
    const task = action();
    (task.taskDef as unknown as { execution: { effort: string } }).execution.effort = effort;

    await invokeAgentHarness(task, "codex", "original task prompt", { runDir: root });

    expect(runOptions(client)[0]?.thinkingEffort).toBe(effort);
  });

  it("starts fresh when saved metadata has no local transcript", async () => {
    const root = await workspace();
    const taskDir = path.join(root, "tasks", "effect-1");
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, "session.json"), JSON.stringify({ harness: "codex", sessionId: "lost-session", startedAt: "2026-01-01T00:00:00.000Z" }));
    const client = clientWithRuns([{ events: events(event("session_start", { sessionId: "fresh-session" }), event("text_delta", { text: '{"status":"fresh"}' })), exitCode: 0 }]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);

    const result = await invokeAgentHarness(action(), "codex", "original task prompt", { runDir: root });

    expect(result.status).toBe("ok");
    expect(runOptions(client)).toMatchObject([{ prompt: "original task prompt", sessionId: undefined }]);
    expect(JSON.parse(await fs.readFile(path.join(taskDir, "session.json"), "utf8"))).toMatchObject({ sessionId: "fresh-session" });
  });

  it("falls back to a fresh run when the resume fails before work begins", async () => {
    const root = await workspace();
    const sessionId = "old-session";
    await writeTranscript(root, "claude-code", sessionId);
    const taskDir = path.join(root, "tasks", "effect-1");
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, "session.json"), JSON.stringify({ harness: "claude-code", sessionId, startedAt: "2026-01-01T00:00:00.000Z" }));
    const client = clientWithRuns([
      { events: events(event("error", { message: "unknown session" })), exitCode: 1 },
      { events: events(event("session_start", { sessionId: "replacement-session" }), event("text_delta", { text: '{"status":"fresh"}' })), exitCode: 0 },
    ]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);

    const result = await invokeAgentHarness(action(), "claude-code", "original task prompt", { runDir: root });

    expect(result).toMatchObject({ status: "ok", value: { status: "fresh" } });
    const [resumeOptions, fallbackOptions] = runOptions(client);
    expect(resumeOptions.sessionId).toBe(sessionId);
    expect(resumeOptions.prompt).toContain("run `git status` and `git diff`");
    expect(fallbackOptions).toMatchObject({ prompt: "original task prompt", sessionId: undefined });
    expect(JSON.parse(await fs.readFile(path.join(taskDir, "session.json"), "utf8"))).toMatchObject({ sessionId: "replacement-session" });
  });

  it("starts fresh when the resumed event stream throws before its first event", async () => {
    const root = await workspace();
    const sessionId = "unopenable-session";
    await writeTranscript(root, "codex", sessionId);
    const taskDir = path.join(root, "tasks", "effect-1");
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, "session.json"), JSON.stringify({ harness: "codex", sessionId, startedAt: "2026-01-01T00:00:00.000Z" }));
    async function* failedStartup(): AsyncGenerator<AdapterAgentEvent> {
      throw new Error("unknown session");
    }
    const client = clientWithRuns([
      { events: failedStartup(), exitCode: 1 },
      { events: events(event("text_delta", { text: '{"status":"fresh"}' })), exitCode: 0 },
    ]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);

    const result = await invokeAgentHarness(action(), "codex", "original task prompt", { runDir: root });

    expect(result).toMatchObject({ status: "ok", value: { status: "fresh" } });
    expect(runOptions(client)).toMatchObject([{ sessionId }, { prompt: "original task prompt", sessionId: undefined }]);
  });

  it("does not restart a resumed agent after it has produced work", async () => {
    const root = await workspace();
    const sessionId = "working-session";
    await writeTranscript(root, "codex", sessionId);
    const taskDir = path.join(root, "tasks", "effect-1");
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, "session.json"), JSON.stringify({ harness: "codex", sessionId, startedAt: "2026-01-01T00:00:00.000Z" }));
    const client = clientWithRuns([{ events: events(event("tool_call_start", { toolName: "Read" }), event("error", { message: "later failure" })), exitCode: 1 }]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);

    const result = await invokeAgentHarness(action(), "codex", "original task prompt", { runDir: root });

    expect(result).toMatchObject({ status: "error" });
    expect(result.stdout).toContain("later failure");
    expect(runOptions(client)).toHaveLength(1);
    expect(runOptions(client)[0].sessionId).toBe(sessionId);
  });

  it.each(["claude-code", "codex"])("continues the %s session a task names, with the task's own prompt", async (harness) => {
    const root = await workspace();
    await writeTranscript(root, harness, "author-session");
    const client = clientWithRuns([{ events: events(event("session_start", { sessionId: "author-session" }), event("text_delta", { text: '{"status":"repaired"}' })), exitCode: 0 }]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);
    const task = action();
    (task.taskDef as { execution: Record<string, unknown> }).execution.resumeSessionId = "author-session";

    const result = await invokeAgentHarness(task, harness, "repair prompt", { runDir: root });

    expect(result).toMatchObject({ status: "ok", value: { status: "repaired" } });
    expect(runOptions(client)).toMatchObject([{ sessionId: "author-session", prompt: "repair prompt" }]);
    expect(JSON.parse(await fs.readFile(path.join(root, "tasks", "effect-1", "session.json"), "utf8"))).toMatchObject({ sessionId: "author-session" });
  });

  it("continues the session a task names when the run has no folder to save it in", async () => {
    const root = await workspace();
    await writeTranscript(root, "codex", "author-session");
    const client = clientWithRuns([{ events: events(event("session_start", { sessionId: "author-session" }), event("text_delta", { text: '{"status":"repaired"}' })), exitCode: 0 }]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);
    const task = action();
    (task.taskDef as { execution: Record<string, unknown> }).execution.resumeSessionId = "author-session";

    const result = await invokeAgentHarness(task, "codex", "repair prompt", {});

    expect(result).toMatchObject({ status: "ok", value: { status: "repaired" } });
    expect(runOptions(client)).toMatchObject([{ sessionId: "author-session" }]);
  });

  it("runs a fresh agent when the named session has no transcript or does not resume", async () => {
    const root = await workspace();
    await writeTranscript(root, "claude-code", "broken-session");
    const client = clientWithRuns([
      { events: events(event("text_delta", { text: '{"status":"fresh"}' })), exitCode: 0 },
      { events: events(event("error", { message: "unknown session" })), exitCode: 1 },
      { events: events(event("text_delta", { text: '{"status":"fresh"}' })), exitCode: 0 },
    ]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);
    const task = (sessionId: string) => {
      const t = action();
      (t.taskDef as { execution: Record<string, unknown> }).execution.resumeSessionId = sessionId;
      return t;
    };

    expect(await invokeAgentHarness(task("gone-session"), "claude-code", "repair prompt", { runDir: path.join(root, "a") })).toMatchObject({ status: "ok", value: { status: "fresh" } });
    expect(await invokeAgentHarness(task("broken-session"), "claude-code", "repair prompt", { runDir: path.join(root, "b") })).toMatchObject({ status: "ok", value: { status: "fresh" } });
    expect(runOptions(client)).toMatchObject([
      { prompt: "repair prompt", sessionId: undefined },
      { prompt: "repair prompt", sessionId: "broken-session" },
      { prompt: "repair prompt", sessionId: undefined },
    ]);
  });

  it("aborts the agent and rejects when session metadata cannot be persisted", async () => {
    const root = await workspace();
    const taskDir = path.join(root, "tasks", "effect-1");
    await fs.mkdir(path.join(taskDir, "session.json.tmp"), { recursive: true });
    const abort = vi.fn();
    const client: AgentMuxClient = {
      run: vi.fn(() => ({
        events: events(event("session_start", { sessionId: "new-session" }), event("text_delta", { text: "work" })),
        interactions: { respond: vi.fn() },
        exitCode: 0,
        abort,
      })),
    };
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);

    await expect(invokeAgentHarness(action(), "codex", "original task prompt", { runDir: root })).rejects.toThrow();

    expect(abort).toHaveBeenCalledOnce();
    expect(vi.mocked(client.run)).toHaveBeenCalledOnce();
  });

  it("does not resume a saved session recorded for another effect", async () => {
    const root = await workspace();
    const taskDir = path.join(root, "tasks", "effect-1");
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, "session.json"), JSON.stringify({
      harness: "codex", sessionId: "foreign", startedAt: new Date().toISOString(),
      runId: path.basename(root), effectId: "effect-2",
    }));
    await writeTranscript(root, "codex", "foreign");
    const client = clientWithRuns([
      { events: events(event("session_start", { sessionId: "own" }), event("text_delta", { text: '{"status":"fresh"}' })), exitCode: 0 },
    ]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);

    await invokeAgentHarness(action(), "codex", "original task prompt", { runDir: root });

    expect(runOptions(client)[0]).not.toHaveProperty("sessionId", "foreign");
    expect(JSON.parse(await fs.readFile(path.join(taskDir, "session.json"), "utf8")))
      .toMatchObject({ sessionId: "own", runId: path.basename(root), effectId: "effect-1" });
  });

  it("joins the running agent when the same effect is invoked again", async () => {
    const root = await workspace();
    const started = deferred();
    const release = deferred();
    async function* slowRun(): AsyncGenerator<AdapterAgentEvent> {
      yield event("session_start", { sessionId: "live" });
      started.resolve();
      await release.promise;
      yield event("text_delta", { text: '{"status":"done"}' });
    }
    const client = clientWithRuns([{ events: slowRun(), exitCode: 0 }]);
    vi.mocked(getAgentMuxClient).mockResolvedValue(client);
    await writeTranscript(root, "codex", "live");

    const first = invokeAgentHarness(action(), "codex", "original task prompt", { runDir: root });
    await started.promise;
    const second = invokeAgentHarness(action(), "codex", "original task prompt", { runDir: root });
    release.resolve();

    expect((await second).value).toEqual({ status: "done" });
    expect((await first).value).toEqual({ status: "done" });
    expect(vi.mocked(client.run)).toHaveBeenCalledOnce();
  });
});
