import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { invokeHarness } from "../../../invoker";
import type { HarnessInvokeOptions, HarnessInvokeResult } from "../../../types";
import { buildStructuredAgentOutputInstructions } from "../planProcess/agentOutput";

type TaskSession = { harness: string; sessionId: string; startedAt: string; runId?: string; effectId?: string };

/** The task folder is `<runDir>/tasks/<effectId>`; its session is resumed only by that effect. */
function taskOwner(taskDir: string): { runId: string; effectId: string } {
  return { runId: path.basename(path.dirname(path.dirname(taskDir))), effectId: path.basename(taskDir) };
}

function ownedBy(session: TaskSession, owner: { runId: string; effectId: string }): boolean {
  // Files written before the owner was recorded carry neither field; they sit in the effect's
  // own folder, so they are accepted.
  return (session.runId === undefined || session.runId === owner.runId) &&
    (session.effectId === undefined || session.effectId === owner.effectId);
}

// Agents running in this process, by task folder. A second call for an effect whose agent is
// still running joins it: resuming its session would fail ("already has an active writer")
// or, if it got through, put two agents on one transcript.
const running = new Map<string, Promise<HarnessInvokeResult>>();

export function supportsTaskSessionResume(harness: string): boolean {
  return harness === "claude-code" || harness === "codex";
}

async function hasTranscript(harness: string, sessionId: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return false;
  const root = harness === "codex"
    ? path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "sessions")
    : path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"), "projects");
  async function search(dir: string): Promise<boolean> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && (entry.name === `${sessionId}.jsonl` ||
          (harness === "codex" && entry.name.endsWith(`-${sessionId}.jsonl`)))) return true;
      if (entry.isDirectory() && await search(path.join(dir, entry.name))) return true;
    }
    return false;
  }
  return search(root);
}

async function persistSession(file: string, session: TaskSession): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temporary = `${file}.tmp`;
  const handle = await fs.open(temporary, "w", 0o600);
  try {
    await handle.writeFile(JSON.stringify(session));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
  // Windows cannot flush a directory opened read-only (FlushFileBuffers needs write access), and
  // NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const directory = await fs.open(dir, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** Session metadata belongs to the effect, so journal replay finds the same worker. */
export async function invokeAgentTaskSession(
  harness: string,
  options: HarnessInvokeOptions,
  taskDef: Record<string, unknown>,
  taskDir?: string,
): Promise<HarnessInvokeResult> {
  if (!supportsTaskSessionResume(harness)) return invokeHarness(harness, options);
  if (!taskDir) return runAgentTaskSession(harness, options, taskDef);
  const key = path.resolve(taskDir);
  const active = running.get(key);
  if (active) return active;
  const job = runAgentTaskSession(harness, options, taskDef, taskDir);
  running.set(key, job);
  try {
    return await job;
  } finally {
    running.delete(key);
  }
}

async function runAgentTaskSession(
  harness: string,
  options: HarnessInvokeOptions,
  taskDef: Record<string, unknown>,
  taskDir?: string,
): Promise<HarnessInvokeResult> {
  // Without a task folder nothing is saved for a replay, but a named session is still continued.
  const file = taskDir ? path.join(taskDir, "session.json") : undefined;
  const owner = taskDir ? taskOwner(taskDir) : undefined;
  let saved: TaskSession | undefined;
  try {
    const candidate = file ? JSON.parse(await fs.readFile(file, "utf8")) as TaskSession : undefined;
    if (candidate && owner && ownedBy(candidate, owner) && candidate.harness === harness &&
        typeof candidate.sessionId === "string" && typeof candidate.startedAt === "string" &&
        await hasTranscript(harness, candidate.sessionId)) {
      saved = candidate;
    }
  } catch {
    // Missing/corrupt metadata or an unavailable local transcript starts a fresh task.
  }
  const onSessionStart = async (sessionId: string): Promise<void> => {
    if (file) {
      await persistSession(file, {
        harness, sessionId,
        startedAt: saved?.sessionId === sessionId ? saved.startedAt : new Date().toISOString(),
        ...owner,
      });
    }
    await options.onSessionStart?.(sessionId);
  };
  if (saved) {
    const agent = taskDef.agent as Record<string, unknown> | undefined;
    const outputFormat = (agent?.prompt as Record<string, unknown> | undefined)?.outputFormat;
    const nudge = [
      "You were interrupted (the machine running you was replaced) and this conversation continues on another machine.",
      "The files may differ slightly from where you stopped: your last few minutes of edits can be missing, and a file you were writing can be partly written.",
      "Before you continue, check the actual state: run `git status` and `git diff` in each repository you were changing, and read again any file you were in the middle of editing.",
      "Then continue the same task from what you find. Finish with the required output.",
      ...buildStructuredAgentOutputInstructions(agent ?? {}),
      ...(typeof outputFormat === "string" ? [`Output format: ${outputFormat}`] : []),
    ].join("\n");
    const resumed = await invokeHarness(harness, { ...options, prompt: nudge, sessionId: saved.sessionId, onSessionStart });
    if (!resumed.resumeStartupFailed) return resumed;
  }
  // A task may continue another task's agent (execution.resumeSessionId), so the agent keeps what
  // it learned there. It gets the task's whole prompt, so a fresh agent can do the same task
  // when that session's transcript is gone or does not resume.
  const named = (taskDef.execution as Record<string, unknown> | undefined)?.resumeSessionId;
  if (typeof named === "string" && named !== saved?.sessionId && await hasTranscript(harness, named)) {
    const resumed = await invokeHarness(harness, { ...options, sessionId: named, onSessionStart });
    if (!resumed.resumeStartupFailed) return resumed;
  }
  return invokeHarness(harness, { ...options, onSessionStart });
}
