import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";
import type { ResolvedConfig } from "../config/config.js";
import { BridgeError } from "../errors.js";
import type { PermissionDenial, RunProgress, RunResult } from "../types/index.js";
import type { Logger } from "../util/logger.js";
import { extractFindings, stripAnsi } from "../util/text.js";
import { locationOf, type WorkspaceClient } from "./client.js";
import { permissionDenials, SHELL_TOOLS } from "./task-status.js";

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
  const wanted = config.defaults.provider.trim().toLowerCase();
  let lastError: unknown = null;
  let mismatch: ModelRef | null = null;
  while (Date.now() < deadline) {
    try {
      const info = (await client.api.model.default({ location: locationOf(client) })).data;
      const modelID = info?.modelID || info?.id;
      if (info?.providerID && modelID) {
        const ref = { providerID: info.providerID, modelID };
        if (ref.providerID.toLowerCase() === wanted) return ref;
        // OpenCode's default can come from any provider; never run silently on another
        // one (#12). Keep polling: the location may still be loading its config.
        mismatch = ref;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(300);
  }
  if (mismatch) throw providerMismatch(mismatch, config);

  throw new BridgeError(
    "MODEL_NOT_AVAILABLE",
    [
      `No default model is available for provider "${config.defaults.provider}".`,
      'Set `defaults.model` (for example "deepseek/deepseek-v4-flash") in the bridge config,',
      "or configure a default model in OpenCode, or pass `model` to delegate_task or create_session.",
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

function providerMismatch(ref: ModelRef, config: ResolvedConfig): BridgeError {
  const resolved = formatModelRef(ref);
  return new BridgeError(
    "MODEL_NOT_AVAILABLE",
    [
      `OpenCode's default model is ${resolved}, which is not from the bridge provider "${config.defaults.provider}".`,
      'Set `defaults.model` (for example "deepseek/deepseek-v4-flash") or `defaults.provider` in the bridge config,',
      "or pass `model` to delegate_task or create_session.",
    ].join(" "),
    { details: { provider: config.defaults.provider, resolved } },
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
  // Collected on every poll: the message window holds only the last 50 steps.
  const denials = new Map<string, PermissionDenial>();
  const commands = new Map<string, ShellCommand>();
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
  const baseline = await baselineSnapshot(input.client, input.sessionId);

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
    const stall: StallState = { idleSince: null };

    timeoutTimer = setTimeout(() => {
      void abortSession();
      settle({ kind: "timeout" });
    }, input.timeoutMs);
    timeoutTimer.unref?.();

    const tick = async () => {
      if (settled) return;
      const elapsed = Date.now() - startedAt;

      const busy = await pollBusy(input.client, input.sessionId);
      if (busy) sawActivity = true;
      if (await reportActivity(input.client, input.sessionId, emit, elapsed)) sawActivity = true;
      if (settled) return;

      const messages = await listRecentMessages(input.client, input.sessionId);
      if (!messages) return;

      const evaluation = evaluatePoll(messages, {
        baseline,
        busy,
        stall,
        sawActivity,
        elapsed,
        denials,
        commands,
      });
      sawActivity = evaluation.sawActivity;
      if (evaluation.outcome) settle(evaluation.outcome);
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

  if (outcome.kind !== "done") {
    return {
      ...(await incompleteRunResult(outcome, input, durationMs, emit)),
      commands: commandsRun(commands, denials),
    };
  }

  const message = outcome.message;
  if (message.error) {
    const mapped = describeError(message.error);
    if (mapped.code === "AGENT_ABORTED" && abortedByCaller) {
      throw new BridgeError("AGENT_ABORTED", "Delegated run was cancelled by the caller.");
    }
    return {
      ...failedResult(mapped, durationMs),
      commands: commandsRun(commands, denials),
      ...(message.id ? { messageID: message.id } : {}),
    };
  }

  let summary = stripAnsi(assistantText(message.content));
  if (!summary) {
    summary = latestFreshText(outcome.fresh);
  }

  await emit({ progress: 100, message: "completed" });

  return {
    status: "completed",
    summary,
    findings: extractFindings(summary),
    denials: [...denials.values()],
    commands: commandsRun(commands, denials),
    durationMs,
    ...(message.id ? { messageID: message.id } : {}),
    truncated: false,
  };
}

type RunOutcome =
  | { kind: "done"; message: SessionMessageAssistant; fresh: SessionMessageInfo[] }
  | { kind: "timeout" }
  | { kind: "aborted" }
  | { kind: "not-accepted" }
  | { kind: "stalled" };

interface StallState {
  idleSince: number | null;
}

interface PollContext {
  baseline: PromptBaseline;
  busy: boolean;
  stall: StallState;
  sawActivity: boolean;
  elapsed: number;
  /** Accumulates denials by tool-call id across polls. */
  denials: Map<string, PermissionDenial>;
  /** Accumulates shell commands by tool-call id across polls. */
  commands: Map<string, ShellCommand>;
}

interface PollEvaluation {
  outcome: RunOutcome | null;
  sawActivity: boolean;
}

function evaluatePoll(messages: SessionMessageInfo[], ctx: PollContext): PollEvaluation {
  const fresh = messagesAfter(messages, ctx.baseline.ids, ctx.baseline.createdAt);
  for (const [id, denial] of permissionDenials(fresh)) ctx.denials.set(id, denial);
  for (const [id, command] of shellCommands(fresh)) ctx.commands.set(id, command);
  const sawActivity = ctx.sawActivity || fresh.length > 0;
  const newest = newestAssistant(fresh);

  if (newest && isTerminalAssistant(newest)) {
    return { outcome: { kind: "done", message: newest, fresh }, sawActivity };
  }
  if (detectStall(newest, ctx.busy, ctx.stall)) {
    return { outcome: { kind: "stalled" }, sawActivity };
  }
  // A session that never produces any activity never got the prompt.
  if (!sawActivity && ctx.elapsed > ACCEPTANCE_GRACE_MS) {
    return { outcome: { kind: "not-accepted" }, sawActivity };
  }
  return { outcome: null, sawActivity };
}

async function incompleteRunResult(
  outcome: { kind: "timeout" | "not-accepted" | "stalled" },
  input: RunPromptInput,
  durationMs: number,
  emit: (progress: RunProgress) => Promise<void>,
): Promise<RunResult> {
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
  const message =
    outcome.kind === "not-accepted"
      ? `OpenCode did not start the delegated run within ${ACCEPTANCE_GRACE_MS}ms.`
      : `The delegated run stalled for ${IDLE_STALL_MS}ms between steps and was abandoned.`;
  return failedResult(
    {
      code: "AGENT_EXECUTION_FAILED",
      message,
      details: { session_id: input.sessionId },
    },
    durationMs,
  );
}

interface PromptBaseline {
  ids: Set<string>;
  createdAt: number;
}

async function baselineSnapshot(
  client: WorkspaceClient,
  sessionId: string,
): Promise<PromptBaseline> {
  try {
    const before = await client.api.message.list({
      sessionID: sessionId,
      limit: 50,
      order: "desc",
    });
    const newest = before.data[0];
    return {
      ids: new Set(before.data.map((message) => message.id)),
      createdAt: newest ? createdOf(newest) : 0,
    };
  } catch {
    return { ids: new Set(), createdAt: 0 };
  }
}

async function pollBusy(client: WorkspaceClient, sessionId: string): Promise<boolean> {
  try {
    const statuses = await client.api.session.active();
    return statuses[sessionId]?.type === "running";
  } catch {
    // keep polling; a transient failure should not kill the run
    return false;
  }
}

/** Send the progress tick, returning true when the session showed activity. */
async function reportActivity(
  client: WorkspaceClient,
  sessionId: string,
  emit: (progress: RunProgress) => Promise<void>,
  elapsed: number,
): Promise<boolean> {
  let message = "working…";
  let active = false;
  try {
    const activity = await latestActivity(client, sessionId);
    if (activity) {
      active = true;
      message = activity;
    }
  } catch {
    // ignore
  }
  await emit({ progress: Math.min(90, 5 + Math.floor(elapsed / 1000)), message });
  return active;
}

async function listRecentMessages(
  client: WorkspaceClient,
  sessionId: string,
): Promise<SessionMessageInfo[] | null> {
  try {
    const result = await client.api.message.list({
      sessionID: sessionId,
      limit: 50,
      order: "desc",
    });
    return result.data;
  } catch {
    return null;
  }
}

/**
 * A session that stays idle between tool calls has stalled: OpenCode was
 * interrupted or crashed without producing a final message.
 */
function detectStall(
  newest: SessionMessageAssistant | null,
  busy: boolean,
  stall: StallState,
): boolean {
  if (newest?.finish !== "tool-calls" || busy) {
    stall.idleSince = null;
    return false;
  }
  stall.idleSince ??= Date.now();
  return Date.now() - stall.idleSince > IDLE_STALL_MS;
}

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

/** Newest assistant text of this run; earlier turns must not leak into it. */
function latestFreshText(fresh: SessionMessageInfo[]): string {
  for (const message of fresh) {
    if (message.type !== "assistant") continue;
    const text = assistantText(message.content);
    if (text) return stripAnsi(text);
  }
  return "";
}

interface ShellCommand {
  created: number;
  command: string;
}

const MAX_COMMANDS = 100;
const MAX_COMMAND_CHARS = 500;

/** Shell commands the agent started in these messages, keyed by tool-call id. */
export function shellCommands(messages: SessionMessageInfo[]): Map<string, ShellCommand> {
  const commands = new Map<string, ShellCommand>();
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "tool" || !SHELL_TOOLS.has(part.name)) continue;
      const input = part.state.input;
      const command = typeof input === "object" && input ? input.command : undefined;
      if (typeof command !== "string" || !command) continue;
      commands.set(part.id, { created: part.time?.created ?? 0, command });
    }
  }
  return commands;
}

/** Commands that actually ran (permission-denied calls dropped), oldest first, capped and clipped. */
export function commandsRun(
  commands: Map<string, ShellCommand>,
  denied: ReadonlyMap<string, unknown> = new Map(),
): string[] {
  return [...commands]
    .filter(([id]) => !denied.has(id))
    .map(([, entry]) => entry)
    .sort((a, b) => a.created - b.created)
    .slice(-MAX_COMMANDS)
    .map(({ command }) =>
      command.length > MAX_COMMAND_CHARS ? `${command.slice(0, MAX_COMMAND_CHARS - 1)}…` : command,
    );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
