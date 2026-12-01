import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";
import type { ResolvedConfig } from "../config/config.js";
import { BridgeError } from "../errors.js";
import type { RunProgress, RunResult } from "../types/index.js";
import type { Logger } from "../util/logger.js";
import { extractFindings, stripAnsi } from "../util/text.js";
import { locationOf, type WorkspaceClient } from "./client.js";

export interface ModelRef {
  providerID: string;
  modelID: string;
}

export function parseModelRef(model: string, defaultProvider: string): ModelRef {
  const trimmed = model.trim();
  if (!trimmed) {
    throw new BridgeError("INVALID_ARGUMENT", "model must not be empty");
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) };
  }
  return { providerID: defaultProvider, modelID: trimmed };
}

export function formatModelRef(ref: ModelRef | null): string | null {
  return ref ? `${ref.providerID}/${ref.modelID}` : null;
}

/** OpenCode 2 names the model field `id` rather than `modelID`. */
export function apiModelRef(ref: ModelRef): { providerID: string; id: string } {
  return { providerID: ref.providerID, id: ref.modelID };
}

/**
 * Resolve which model a delegated run should use.
 *
 * Priority: explicit request > bridge configuration > provider default from
 * the running OpenCode instance. V2 resolves the default through
 * `GET /api/model/default`, which can be empty until the location finishes
 * loading its configuration.
 */
export async function resolveModel(
  client: WorkspaceClient,
  config: ResolvedConfig,
  requested?: string | null,
  timeoutMs = 15_000,
): Promise<ModelRef | null> {
  const raw = requested?.trim() ? requested.trim() : config.defaults.model;
  if (raw) return parseModelRef(raw, config.defaults.provider);

  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const result = await client.api.model.default({ location: locationOf(client) });
      const info = result.data;
      if (info) {
        return { providerID: info.providerID, modelID: info.modelID || info.id };
      }
    } catch (error) {
      lastError = error;
    }
    await delay(300);
  }

  throw new BridgeError(
    "MODEL_NOT_AVAILABLE",
    [
      `No default model is available for provider "${config.defaults.provider}".`,
      'Set `defaults.model` (for example "deepseek/deepseek-v4-flash") in the bridge config,',
      "or configure a default model in OpenCode, or pass `model` to delegate_task.",
    ].join(" "),
    {
      details: {
        provider: config.defaults.provider,
        error: lastError instanceof Error ? lastError.message : undefined,
      },
      ...(lastError !== null ? { cause: lastError } : {}),
    },
  );
}

export function assistantText(content: SessionMessageAssistant["content"] | undefined): string {
  if (!content) return "";
  return content
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
}

interface RunErrorInfo {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

interface ErrorRecord {
  name?: string;
  _tag?: string;
  type?: string;
  message?: string;
  providerID?: string;
  reason?: string;
  status?: number;
  retryAfterMs?: number;
  response?: { body?: string };
}

function errorTag(error: unknown): { tag: string; data: ErrorRecord } {
  const data = (error ?? {}) as ErrorRecord;
  return { tag: data._tag ?? data.name ?? data.type ?? "UnknownError", data };
}

export function describeError(error: unknown): RunErrorInfo {
  const { tag, data } = errorTag(error);
  switch (tag) {
    case "ProviderRequestError":
      return {
        code: data.reason === "authentication" ? "OPENCODE_ERROR" : "AGENT_EXECUTION_FAILED",
        message: `Provider ${data.providerID ?? "request"} error${
          data.reason ? ` (${data.reason})` : ""
        }: ${data.message ?? "unknown error"}`,
        details: {
          providerID: data.providerID,
          reason: data.reason,
          statusCode: data.status,
          retryAfterMs: data.retryAfterMs,
        },
      };
    case "UnauthorizedError":
      return {
        code: "OPENCODE_ERROR",
        message: "OpenCode rejected the bridge credentials.",
      };
    case "SessionNotFoundError":
      return {
        code: "OPENCODE_SESSION_NOT_FOUND",
        message: data.message ?? "The OpenCode session no longer exists.",
      };
    case "SessionBusyError":
      return {
        code: "AGENT_EXECUTION_FAILED",
        message: data.message ?? "The OpenCode session is already running.",
      };
    case "UnsupportedModelError":
    case "ModelNotFoundError":
    case "ProviderNotFoundError":
      return {
        code: "MODEL_NOT_AVAILABLE",
        message: data.message ?? "The selected model is not available.",
        details: { providerID: data.providerID },
      };
    case "aborted":
    case "AbortedError":
    case "MessageAbortedError":
      return { code: "AGENT_ABORTED", message: "The delegated run was aborted." };
    case "MessageOutputLengthError":
      return {
        code: "AGENT_EXECUTION_FAILED",
        message: "The model hit its output length limit before finishing.",
      };
    case "InvalidRequestError":
      return {
        code: "AGENT_EXECUTION_FAILED",
        message: data.message ?? "OpenCode rejected the request.",
      };
    case "Transport":
    case "UnexpectedStatus":
      return {
        code: "OPENCODE_UNAVAILABLE",
        message: `OpenCode request failed: ${data.message ?? tag}`,
        details: { statusCode: data.status },
      };
    default:
      return {
        code: "AGENT_EXECUTION_FAILED",
        message: data.message ?? "The delegated run failed.",
        details: { type: tag },
      };
  }
}

interface MessageTimes {
  time?: { created?: number };
}

function createdOf(message: SessionMessageInfo): number {
  return (message as unknown as MessageTimes).time?.created ?? 0;
}

async function latestActivity(client: WorkspaceClient, sessionId: string): Promise<string | null> {
  try {
    const result = await client.api.message.list({
      sessionID: sessionId,
      limit: 5,
      order: "desc",
    });
    const last = result.data.find((message) => message.type !== "idle");
    if (last?.type !== "assistant") return null;
    for (let index = last.content.length - 1; index >= 0; index -= 1) {
      const part = last.content[index];
      if (!part) continue;
      if (part.type === "tool") return `${part.state.status} ${part.name}`;
      if (part.type === "reasoning") return "reasoning";
      if (part.type === "text") return "writing response";
    }
    return null;
  } catch {
    return null;
  }
}

export interface RunPromptInput {
  client: WorkspaceClient;
  sessionId: string;
  text: string;
  timeoutMs: number;
  onProgress?: (progress: RunProgress) => void | Promise<void>;
  signal?: AbortSignal;
  logger: Logger;
}

const POLL_INTERVAL_MS = 1000;
/** How long to wait for OpenCode to acknowledge an async prompt before giving up. */
const ACCEPTANCE_GRACE_MS = 20_000;
/** How long an idle session may stay between tool calls before we call it stalled. */
const IDLE_STALL_MS = 20_000;

function messagesAfter(
  messages: SessionMessageInfo[],
  baselineIds: ReadonlySet<string>,
  baselineCreatedAt: number,
): SessionMessageInfo[] {
  return messages.filter(
    (message) => !baselineIds.has(message.id) && createdOf(message) >= baselineCreatedAt,
  );
}

/**
 * OpenCode writes one assistant message per step: a tool-call step completes
 * with `finish: "tool-calls"` while the run continues in a new assistant
 * message. Only a message whose `finish` is anything else (or that carries an
 * error) marks the end of the whole run.
 */
function isTerminalAssistant(message: SessionMessageAssistant): boolean {
  if (message.error) return true;
  if (typeof message.time.completed !== "number") return false;
  return message.finish !== "tool-calls";
}

function newestAssistant(messages: SessionMessageInfo[]): SessionMessageAssistant | null {
  // `message.list` is newest-first (`order: "desc"`).
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    return message;
  }
  return null;
}

/**
 * Run a prompt to completion.
 *
 * V2 `session.prompt` queues the message and returns immediately; the session
 * is polled until a terminal assistant message appears. Polling keeps the
 * bridge free of Node's five-minute fetch-header timeout and keeps
 * cancellation/progress responsive.
 */
export async function runPrompt(input: RunPromptInput): Promise<RunResult> {
  const startedAt = Date.now();
  let abortedByCaller = false;
  let settled = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let timeoutTimer: NodeJS.Timeout | null = null;
  let sawActivity = false;
  let idleSince: number | null = null;
  let resolveOutcome: ((outcome: RunOutcome) => void) | null = null;

  const abortSession = async (): Promise<void> => {
    try {
      await input.client.api.session.interrupt({
        sessionID: input.sessionId,
      });
    } catch {
      // best effort
    }
  };

  const settle = (outcome: RunOutcome) => {
    if (settled) return;
    settled = true;
    resolveOutcome?.(outcome);
  };

  const onSignalAbort = () => {
    abortedByCaller = true;
    void abortSession();
    settle({ kind: "aborted" });
  };

  if (input.signal) {
    if (input.signal.aborted) {
      throw new BridgeError("AGENT_ABORTED", "Delegated run was cancelled before it started.");
    }
    input.signal.addEventListener("abort", onSignalAbort, { once: true });
  }

  const emit = async (progress: RunProgress) => {
    if (!input.onProgress) return;
    try {
      await input.onProgress(progress);
    } catch {
      // progress reporting must never break the run
    }
  };

  const cleanup = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    timeoutTimer = null;
    input.signal?.removeEventListener("abort", onSignalAbort);
  };

  // Remember which messages already existed so completion detection ignores
  // older assistant messages even if the list window covers previous runs.
  // Use the server's own timestamp as the boundary (not the client clock):
  // an external server may run on another machine with clock skew.
  let baselineIds: Set<string> = new Set();
  let baselineCreatedAt = 0;
  try {
    const before = await input.client.api.message.list({
      sessionID: input.sessionId,
      limit: 50,
      order: "desc",
    });
    baselineIds = new Set(before.data.map((message) => message.id));
    const newest = before.data[0];
    baselineCreatedAt = newest ? createdOf(newest) : 0;
  } catch {
    baselineIds = new Set();
  }

  try {
    await input.client.api.session.prompt({
      sessionID: input.sessionId,
      text: input.text,
    });
  } catch (error) {
    cleanup();
    if (input.signal?.aborted) {
      throw new BridgeError("AGENT_ABORTED", "Delegated run was cancelled by the caller.");
    }
    if (error instanceof BridgeError) throw error;
    return failedResult(describeError(error), Date.now() - startedAt);
  }

  const outcome = await new Promise<RunOutcome>((resolve) => {
    resolveOutcome = resolve;

    timeoutTimer = setTimeout(() => {
      void abortSession();
      settle({ kind: "timeout" });
    }, input.timeoutMs);
    timeoutTimer.unref?.();

    const tick = async () => {
      if (settled) return;
      const elapsed = Date.now() - startedAt;

      let busy = false;
      try {
        const statuses = await input.client.api.session.active();
        busy = statuses[input.sessionId]?.type === "running";
        if (busy) sawActivity = true;
      } catch {
        // keep polling; a transient failure should not kill the run
      }

      let message = "working…";
      try {
        const activity = await latestActivity(input.client, input.sessionId);
        if (activity) {
          sawActivity = true;
          message = activity;
        }
      } catch {
        // ignore
      }
      await emit({ progress: Math.min(90, 5 + Math.floor(elapsed / 1000)), message });
      if (settled) return;

      let messages: SessionMessageInfo[] = [];
      try {
        const result = await input.client.api.message.list({
          sessionID: input.sessionId,
          limit: 50,
          order: "desc",
        });
        messages = result.data;
      } catch {
        return;
      }

      const fresh = messagesAfter(messages, baselineIds, baselineCreatedAt);
      if (fresh.length > 0) sawActivity = true;
      const newest = newestAssistant(fresh);

      if (newest && isTerminalAssistant(newest)) {
        settle({ kind: "done", message: newest });
        return;
      }

      // A session that stays idle between tool calls has stalled: OpenCode was
      // interrupted or crashed without producing a final message.
      if (newest?.finish === "tool-calls" && !busy) {
        idleSince ??= Date.now();
        if (Date.now() - idleSince > IDLE_STALL_MS) {
          settle({ kind: "stalled" });
          return;
        }
      } else {
        idleSince = null;
      }

      if (!sawActivity && fresh.length === 0 && elapsed > ACCEPTANCE_GRACE_MS) {
        settle({ kind: "not-accepted" });
      }
    };

    pollTimer = setInterval(() => void tick(), POLL_INTERVAL_MS);
    pollTimer.unref?.();
    void tick();
  });

  cleanup();
  const durationMs = Date.now() - startedAt;

  if (outcome.kind === "aborted" || abortedByCaller) {
    throw new BridgeError("AGENT_ABORTED", "Delegated run was cancelled by the caller.");
  }

  if (outcome.kind === "timeout") {
    await emit({ progress: 95, message: "timed out; aborting session" });
    return {
      status: "timeout",
      summary: "",
      findings: [],
      error: {
        code: "AGENT_TIMEOUT",
        message: `Delegated run exceeded ${input.timeoutMs}ms and was aborted.`,
        details: { timeout_ms: input.timeoutMs },
      },
      durationMs,
      truncated: false,
    };
  }

  if (outcome.kind === "not-accepted") {
    return failedResult(
      {
        code: "AGENT_EXECUTION_FAILED",
        message: `OpenCode did not start the delegated run within ${ACCEPTANCE_GRACE_MS}ms.`,
        details: { session_id: input.sessionId },
      },
      durationMs,
    );
  }

  if (outcome.kind === "stalled") {
    return failedResult(
      {
        code: "AGENT_EXECUTION_FAILED",
        message: `The delegated run stalled for ${IDLE_STALL_MS}ms between steps and was abandoned.`,
        details: { session_id: input.sessionId },
      },
      durationMs,
    );
  }

  const message = outcome.message;
  if (message.error) {
    const mapped = describeError(message.error);
    if (mapped.code === "AGENT_ABORTED" && abortedByCaller) {
      throw new BridgeError("AGENT_ABORTED", "Delegated run was cancelled by the caller.");
    }
    return {
      ...failedResult(mapped, durationMs),
      ...(message.id ? { messageID: message.id } : {}),
    };
  }

  let summary = stripAnsi(assistantText(message.content));
  if (!summary) {
    summary = await fallbackLatestText(input.client, input.sessionId);
  }

  await emit({ progress: 100, message: "completed" });

  return {
    status: "completed",
    summary,
    findings: extractFindings(summary),
    durationMs,
    ...(message.id ? { messageID: message.id } : {}),
    truncated: false,
  };
}

type RunOutcome =
  | { kind: "done"; message: SessionMessageAssistant }
  | { kind: "timeout" }
  | { kind: "aborted" }
  | { kind: "not-accepted" }
  | { kind: "stalled" };

function failedResult(mapped: RunErrorInfo, durationMs: number): RunResult {
  return {
    status: "failed",
    summary: "",
    findings: [],
    error: {
      code: mapped.code,
      message: mapped.message,
      ...(mapped.details ? { details: mapped.details } : {}),
    },
    durationMs,
    truncated: false,
  };
}

async function fallbackLatestText(client: WorkspaceClient, sessionId: string): Promise<string> {
  try {
    const result = await client.api.message.list({
      sessionID: sessionId,
      limit: 10,
      order: "desc",
    });
    for (const message of result.data) {
      if (message.type !== "assistant") continue;
      const text = assistantText(message.content);
      if (text) return stripAnsi(text);
    }
  } catch {
    // ignored
  }
  return "";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
