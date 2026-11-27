/**
 * adapters integration bridge for agent-platform.
 *
 * Replaces the direct child-process invocation in `invoker.ts` for
 * external harnesses by delegating to an AgentMuxClient instance. The
 * client is injected so agent-platform never imports @adapters/core
 * directly -- it only depends on the interfaces defined in agentMuxTypes.ts.
 *
 * @module harnes./adapters/adapterBridge
 */

import type { HarnessInvokeOptions, HarnessInvokeResult } from "../types";
import type {
  AdapterAgentEvent,
  AgentMuxClient,
  AgentMuxRunHandle,
} from "./adapterTypes";
import { mapHarnessToAmuxAdapter } from "./adapterHarnessMap";
import { dropIntroducedNulls, toStrictOutputSchema } from "./strictOutputSchema";
import {
  mapAmuxEvent,
  isCostEvent,
  isErrorEvent,
  type BabysitterEvent,
} from "./adapterEventMapper";

// ---------------------------------------------------------------------------
// Bridge options
// ---------------------------------------------------------------------------

/**
 * Options that extend the standard HarnessInvokeOptions with fields
 * specific to the adapters bridge.
 */
export interface AdapterBridgeOptions extends HarnessInvokeOptions {
  /** Session ID for session resumption via adapters. */
  sessionId?: string;
  /** Whether to suppress interactive prompts (yolo mode). */
  nonInteractive?: boolean;
  /** Maximum agent turns before force-stop. */
  maxTurns?: number;
  /** Hook configuration forwarded to the agent. */
  hooks?: unknown;
  /** Skills to enable for this run. */
  skills?: string[];
}

/**
 * Extended result that includes adapters-specific metadata on top of
 * the standard HarnessInvokeResult.
 */
export interface AgentMuxBridgeResult extends HarnessInvokeResult {
  /** Session ID returned by adapters (for session resumption). */
  sessionId?: string;
  /** Accumulated cost from cost events. */
  totalCost: number;
  /** All babysitter-mapped events collected during the run. */
  events: BabysitterEvent[];
  /** The last assistant text message accumulated from text_delta events. */
  lastMessage: string;
}

// ---------------------------------------------------------------------------
// Event callback
// ---------------------------------------------------------------------------

/**
 * Optional callback invoked for each mapped babysitter event during
 * stream consumption. Useful for live governance checks, cost tracking,
 * and webhook forwarding without waiting for the full run to complete.
 */
export type AdapterEventCallback = (event: BabysitterEvent) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Bridge implementation
// ---------------------------------------------------------------------------

/**
 * Invoke a harness through adapters instead of spawning the CLI directly.
 *
 * The function:
 *   1. Maps the babysitter harness name to an adapters adapter name.
 *   2. Calls `client.run()` with the translated options.
 *   3. Consumes the async event stream, mapping each AgentEvent to a
 *      BabysitterEvent.
 *   4. Accumulates text deltas, cost totals, and error state.
 *   5. Returns an AgentMuxBridgeResult compatible with HarnessInvokeResult.
 *
 * @param client      - AgentMuxClient instance (injected, no hard dep on @adapters/core).
 * @param harness     - babysitter harness name (e.g. "claude-code", "codex").
 * @param options     - Invocation options.
 * @param onEvent     - Optional per-event callback for live processing.
 * @returns Promise resolving to the bridge result.
 *
 * @throws {Error} if `harness` is "pi" / "internal" (use agent-core).
 * @throws {Error} if the harness has no adapters adapter mapping.
 */
function errorMessageOf(data: Record<string, unknown>): string | undefined {
  const error = data["error"];
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && typeof (error as Record<string, unknown>)["message"] === "string") {
    return (error as Record<string, unknown>)["message"] as string;
  }
  return typeof data["message"] === "string" ? data["message"] : undefined;
}

/**
 * Adapters whose CLI enforces an output schema, and where the validated answer appears: claude
 * reports it as the result's structured_output (carried on message_stop), while codex constrains
 * its last agent message to the schema.
 */
const NATIVE_OUTPUT_SCHEMA: Readonly<Record<string, "structured-output" | "final-message">> = {
  claude: "structured-output",
  codex: "final-message",
};

/**
 * A CLI that cannot take the schema fails before doing any work, with an error naming it: claude's
 * own validation ("--json-schema is not a valid JSON Schema"), the Anthropic API ("input_schema"),
 * OpenAI strict mode ("Invalid schema for response_format"), or an older CLI's unknown flag.
 */
const SCHEMA_REJECTION = /json[-_ ]?schema|output[-_ ]?schema|input_schema|response_format/i;

/**
 * Codex prints this on stderr before it opens a session, and it arrives as a text delta: it is not
 * the agent working, so a resume that fails after it still falls back to a fresh run.
 */
const CODEX_STDIN_NOTICE = /^\s*Reading additional input from stdin\.*\s*$/;

export async function invokeViaAgentMux(
  client: AgentMuxClient,
  harness: string,
  options: AdapterBridgeOptions,
  onEvent?: AdapterEventCallback,
): Promise<AgentMuxBridgeResult> {
  const adapterName = mapHarnessToAmuxAdapter(harness);
  const nativeSchema = options.outputSchema ? NATIVE_OUTPUT_SCHEMA[adapterName] : undefined;
  // Codex accepts only OpenAI's strict form. A schema with no strict form goes as written, and a
  // rejection takes the fallback below.
  const strictSchema = nativeSchema && adapterName === "codex" && options.outputSchema
    ? toStrictOutputSchema(options.outputSchema)
    : undefined;
  const sentSchema = strictSchema ?? options.outputSchema;
  const startTime = Date.now();
  const failedResumeStart = (error: unknown): AgentMuxBridgeResult => ({
    success: false, output: String(error), exitCode: 1,
    duration: Date.now() - startTime, harness,
    sessionId: options.sessionId, resumeStartupFailed: true,
    totalCost: 0, events: [], lastMessage: "",
  });

  let handle: AgentMuxRunHandle;
  try {
    handle = client.run({
      agent: adapterName,
      prompt: options.prompt,
      model: options.model,
      thinkingEffort: options.thinkingEffort,
      ...(nativeSchema ? { outputSchema: sentSchema } : {}),
      cwd: options.workspace,
      timeout: options.timeout,
      sessionId: options.sessionId,
      approvalMode: options.nonInteractive ? "yolo" : "prompt",
      stream: true,
      nonInteractive: options.nonInteractive,
      maxTurns: options.maxTurns,
      env: {
        ...(options.sessionId ? { AGENT_SESSION_ID: options.sessionId } : {}),
        ...options.env,
      },
      hooks: options.hooks,
      skills: options.skills,
    });
  } catch (error) {
    if (options.sessionId) return failedResumeStart(error);
    throw error;
  }

  // Wire AbortSignal to adapters handle
  if (options.signal) {
    if (options.signal.aborted) {
      handle.abort();
    } else {
      options.signal.addEventListener("abort", () => handle.abort(), {
        once: true,
      });
    }
  }

  // Consume the event stream
  const collectedEvents: BabysitterEvent[] = [];
  let lastMessage = "";
  let totalCost = 0;
  let hasError = false;
  const errorMessages: string[] = [];
  let madeProgress = false;
  let sessionId: string | undefined;
  let sessionCaptureFailed = false;
  let reportedStructuredOutput: unknown;
  let finalMessage = "";
  let crashOutput = "";
  let usedTools = false;

  const eventSource: AsyncIterable<AdapterAgentEvent> =
    typeof handle.events === "function"
      ? handle.events()
      : handle.events ?? (handle as unknown as AsyncIterable<AdapterAgentEvent>);
  try {
    for await (const rawEvent of eventSource) {
      if (rawEvent.type === "session_start" && typeof rawEvent.sessionId === "string" && rawEvent.sessionId) {
        sessionId = rawEvent.sessionId;
        try {
          await options.onSessionStart?.(sessionId);
        } catch (error) {
          sessionCaptureFailed = true;
          throw error;
        }
      }
      const text = rawEvent.delta || rawEvent.text || rawEvent.accumulated;
      if (rawEvent.type === "tool_call_start" || rawEvent.type === "tool_result" ||
          ((rawEvent.type === "text_delta" || rawEvent.type === "thinking_delta") &&
            Boolean(text) && !CODEX_STDIN_NOTICE.test(String(text)))) {
        madeProgress = true;
      }
      if (rawEvent.type === "tool_call_start" || rawEvent.type === "tool_result") usedTools = true;
      if (rawEvent.type === "message_stop" && rawEvent.structuredOutput !== undefined) {
        reportedStructuredOutput = rawEvent.structuredOutput;
      }
      if (rawEvent.type === "text_delta") {
        const text = rawEvent.accumulated ?? rawEvent.delta;
        if (typeof text === "string") finalMessage = text;
      }
      if (rawEvent.type === "crash" && typeof rawEvent.stderr === "string") {
        crashOutput += rawEvent.stderr;
      }
      const mapped = mapAmuxEvent(rawEvent);
      if (!mapped) continue;

      collectedEvents.push(mapped);

      // Accumulate text deltas
      if (mapped.kind === "text_delta") {
        // Adapters emit text_delta with `delta` (and `accumulated`), not `text`.
        const text = mapped.data["text"] ?? mapped.data["delta"];
        if (typeof text === "string") {
          lastMessage += text;
        }
      }

      // Accumulate cost
      if (isCostEvent(mapped)) {
        const eventCost = mapped.data["totalCost"];
        if (typeof eventCost === "number") {
          totalCost += eventCost;
        }
      }

      // Track errors
      if (isErrorEvent(mapped)) {
        hasError = true;
        const message = errorMessageOf(mapped.data);
        if (message) errorMessages.push(message);
      }

      // Forward to caller's live callback
      if (onEvent) {
        await onEvent(mapped);
      }
    }
  } catch (error) {
    handle.abort();
    if (options.sessionId && !madeProgress && !sessionCaptureFailed) return failedResumeStart(error);
    throw error;
  }

  const duration = Date.now() - startTime;
  // A failed run often prints no text; its error messages tell the caller why,
  // and let retry policies see transient errors such as "429 Too Many Requests".
  const failureText = hasError ? errorMessages.join("\n") : "";
  const exitCode = handle.exitCode ?? (hasError ? 1 : 0);
  const success = exitCode === 0 && !hasError;

  // The prompt still asks for the JSON, so the task can go on without the native schema. The
  // retry keeps options.sessionId, so a rejected resume continues the same session. A rejection
  // comes before any tool runs, but not before text: codex's stderr notice "Reading additional
  // input from stdin..." arrives as a text delta, so madeProgress cannot tell.
  const rejection = [...errorMessages, crashOutput].join("\n");
  if (nativeSchema && !success && !usedTools && SCHEMA_REJECTION.test(rejection)) {
    process.stderr.write(
      `[genty] ${harness} rejected the output schema; retrying with the schema in the prompt only: ${rejection.trim().split("\n")[0]}\n`,
    );
    return invokeViaAgentMux(client, harness, { ...options, outputSchema: undefined }, onEvent);
  }

  let structuredOutput: unknown;
  if (success && nativeSchema === "structured-output") {
    structuredOutput = reportedStructuredOutput;
  } else if (success && nativeSchema === "final-message") {
    try {
      const answer: unknown = JSON.parse(finalMessage);
      structuredOutput = strictSchema ? dropIntroducedNulls(answer, options.outputSchema) : answer;
    } catch {
      // Left undefined: the caller reads the JSON from the text instead.
    }
  }
  if (nativeSchema && success && structuredOutput === undefined) {
    process.stderr.write(`[genty] ${harness} returned no schema-validated answer; reading the JSON from its text\n`);
  }

  return {
    structuredOutput,
    success,
    output: [lastMessage.trim(), failureText].filter(Boolean).join("\n"),
    exitCode,
    duration,
    harness,
    sessionId: sessionId ?? handle.sessionId,
    resumeStartupFailed: Boolean(options.sessionId && !madeProgress && (exitCode !== 0 || hasError)),
    totalCost,
    events: collectedEvents,
    lastMessage: lastMessage.trim(),
  };
}
