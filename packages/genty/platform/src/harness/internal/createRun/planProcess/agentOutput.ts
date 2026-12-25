import {
  BabysitterRuntimeError,
  ErrorCategory,
} from "../utils";

export function buildAgentPrompt(taskDef: Record<string, unknown>): string {
  const agent = taskDef.agent as Record<string, unknown> | undefined;
  if (!agent) {
    return (taskDef.title as string) ?? "Execute task";
  }
  const structuredOutputInstructions = buildStructuredAgentOutputInstructions(agent);
  const rawPrompt = agent.prompt;
  if (typeof rawPrompt === "string" && rawPrompt.trim()) {
    return [
      "You are an autonomous agent. PERFORM the task below using your available tools.",
      "Do not just describe what you would do. Execute the work and then summarize what you changed.",
      ...structuredOutputInstructions,
      "",
      "Task:",
      rawPrompt.trim(),
    ].join("\n");
  }
  if (Array.isArray(rawPrompt) && rawPrompt.length > 0) {
    const lines = rawPrompt
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
    if (lines.length > 0) {
      return [
        "You are an autonomous agent. PERFORM the task below using your available tools.",
        "Do not just describe what you would do. Execute the work and then summarize what you changed.",
        ...structuredOutputInstructions,
        "",
        "Task:",
        ...lines,
      ].join("\n");
    }
  }

  const prompt = rawPrompt as Record<string, unknown> | undefined;
  if (!prompt || typeof prompt !== "object") {
    return (taskDef.title as string) ?? "Execute task";
  }

  const parts: string[] = [];
  parts.push(
    "You are an autonomous agent. PERFORM the task below using your available tools.",
    "Do not just describe what you would do. Execute the work and then summarize what you changed.",
    "",
  );
  if (typeof prompt.role === "string") {
    parts.push(`Role: ${prompt.role}`);
  }
  if (typeof prompt.task === "string") {
    parts.push(`\nTask:\n${prompt.task}`);
  }
  if (prompt.context) {
    parts.push(`\nContext:\n${JSON.stringify(prompt.context, null, 2)}`);
  }
  if (Array.isArray(prompt.instructions)) {
    parts.push(`\nInstructions:\n${(prompt.instructions as string[]).map((item, index) => `${index + 1}. ${item}`).join("\n")}`);
  }
  if (typeof prompt.outputFormat === "string") {
    parts.push(`\nOutput format: ${prompt.outputFormat}`);
  }
  if (structuredOutputInstructions.length > 0) {
    parts.push(`\n${structuredOutputInstructions.join("\n")}`);
  }
  return parts.join("\n");
}

export function buildStructuredAgentOutputInstructions(agent: Record<string, unknown>): string[] {
  const outputSchema = agent.outputSchema;
  if (!outputSchema || typeof outputSchema !== "object") {
    return [];
  }
  return [
    "Return ONLY a JSON object that matches the declared output schema.",
    "Do not wrap the JSON in markdown fences, and do not prepend or append prose.",
    `Output schema: ${JSON.stringify(outputSchema, null, 2)}`,
  ];
}

/**
 * Scan from the first `{` (or `[`) and return the first BALANCED JSON value,
 * respecting string literals and escapes. This tolerates trailing content after
 * the JSON (e.g. a worker that emits `{...}` then prose/markdown that itself
 * contains braces) which the naive first-brace/last-brace slice mishandles —
 * the prior cause of "invalid JSON" coercion loops.
 */
function extractFirstBalancedJson(text: string, from = 0): string | null {
  const rel = text.slice(from).search(/[{[]/);
  const open = rel < 0 ? -1 : from + rel;
  if (open < 0) {
    return null;
  }
  const openChar = text[open];
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(open, i + 1);
      }
    }
  }
  return null;
}

export function extractJsonObjectFromText(text: string, wantObject = false): string | null {
  const fits = (value: unknown) => !wantObject || (value !== null && typeof value === "object" && !Array.isArray(value));
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  // Prefer a fenced ```json block when present; otherwise scan the raw text.
  // Always extract the FIRST balanced JSON value (respecting strings/escapes)
  // rather than naively slicing first-brace..last-brace, so trailing prose or
  // markdown after a complete JSON object does not corrupt the parse.
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const source = fenced?.[1]?.trim() ?? trimmed;
  // Log noise before the answer can hold braces that are not JSON (a tool's
  // "AuthRequiredError { www_authenticate_header: ... }" line, or a stray "["): skip a
  // balanced value that does not parse, or a bracket that never closes, and try the next
  // one. At most 50 tries, so a huge output cannot stall the run.
  let balanced: string | null = null;
  let from = 0;
  for (let tries = 0; tries < 50; tries += 1) {
    const offset = source.slice(from).search(/[{[]/);
    if (offset < 0) break;
    const at = from + offset;
    const candidate = extractFirstBalancedJson(source, at);
    if (!candidate) {
      from = at + 1;
      continue;
    }
    balanced ??= candidate;
    let parsed: unknown;
    let valid = true;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      valid = false;
    }
    if (valid && fits(parsed)) return candidate;
    // Braces that are not JSON may open a real value inside them; a value of the wrong kind
    // (an array in a log line) is skipped whole, so an object nested in it is not taken.
    from = valid ? at + candidate.length : at + 1;
  }
  // The answer usually comes last: try the values that start nearest the end.
  for (let tries = 0, pos = source.lastIndexOf("{"); pos >= 0 && tries < 50; tries += 1, pos = pos > 0 ? source.lastIndexOf("{", pos - 1) : -1) {
    const candidate = extractFirstBalancedJson(source, pos);
    if (!candidate || pos + candidate.length !== source.lastIndexOf("}") + 1) continue;
    try {
      if (fits(JSON.parse(candidate))) return candidate;
      throw new Error("not the expected kind");
    } catch {}
  }
  if (balanced) {
    return balanced;
  }
  // Fall back to a clean, already-bare JSON value.
  if ((source.startsWith("{") && source.endsWith("}")) || (source.startsWith("[") && source.endsWith("]"))) {
    return source;
  }
  return null;
}

/**
 * @param structuredOutput - the answer the harness CLI already validated against the schema;
 *   when absent, the JSON is read from `output`.
 */
export function coerceAgentResultValue(
  taskDef: Record<string, unknown>,
  output: string,
  structuredOutput?: unknown,
): unknown {
  const agent = taskDef.agent as Record<string, unknown> | undefined;
  if (!agent?.outputSchema || typeof agent.outputSchema !== "object") {
    return output;
  }
  if (structuredOutput !== undefined) {
    return structuredOutput;
  }
  const candidate = extractJsonObjectFromText(output, (agent.outputSchema as Record<string, unknown>).type === "object");
  if (!candidate) {
    throw new BabysitterRuntimeError(
      "AgentOutputSchemaMismatch",
      "Agent task declared outputSchema but did not return JSON output",
      { category: ErrorCategory.External },
    );
  }
  try {
    const value = JSON.parse(candidate) as unknown;
    // An object schema never takes an array or a scalar: that is noise, not the answer.
    if ((agent.outputSchema as Record<string, unknown>).type === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) {
      throw new Error("the output holds no JSON object");
    }
    return value;
  } catch (error: unknown) {
    throw new BabysitterRuntimeError(
      "AgentOutputSchemaMismatch",
      error instanceof Error
        ? `Agent task declared outputSchema but returned invalid JSON: ${error.message}`
        : "Agent task declared outputSchema but returned invalid JSON",
      { category: ErrorCategory.External },
    );
  }
}
