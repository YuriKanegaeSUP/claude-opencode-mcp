import fs from "node:fs";
import path from "node:path";
import type { SessionMessageInfo } from "@opencode/client";
import type { LoadedConfig, ResolvedConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import { BridgeError, isBridgeError } from "../errors.js";
import type { WorkspaceClient } from "../opencode/client.js";
import type { OpenCodeManager } from "../opencode/manager.js";
import { apiModelRef, runPrompt } from "../opencode/run.js";
import type { SessionRegistry } from "../opencode/sessions.js";
import type { PreparedRun } from "../opencode/setup.js";
import { resolveTaskStatus } from "../opencode/task-status.js";
import type { AgentSession, DelegateResult, OpenCodeFileDiff, RunResult } from "../types/index.js";
import { diffSinceBaseline, type GitBaseline } from "../util/git.js";
import type { Logger } from "../util/logger.js";
import { MAX_FINDINGS, stripReportedFindings, truncate } from "../util/text.js";
import { createProgressReporter, type ToolExtra } from "./tool-utils.js";

export interface AppContext {
  logger: Logger;
  manager: OpenCodeManager;
  registry: SessionRegistry;
  globalConfig: ResolvedConfig;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  /** Override per-workspace config loading (tests/embedding). */
  loadProjectConfig?: (cwd: string) => Promise<LoadedConfig>;
}

export async function loadWorkspaceConfig(ctx: AppContext, cwd: string): Promise<ResolvedConfig> {
  if (ctx.loadProjectConfig) {
    return (await ctx.loadProjectConfig(cwd)).config;
  }
  return (await loadConfig({ cwd, env: ctx.env })).config;
}

export interface ExecuteRunInput {
  prepared: PreparedRun;
  session: AgentSession;
  text: string;
  timeoutMs: number;
  extra: ToolExtra;
  requestId: string;
  /** Include the full shell command list in the result. */
  verbose?: boolean;
}

/**
 * V2 selects the agent and model per session, not per prompt. Re-apply them
 * before every run so permission overrides and config changes from
 * send_message take effect on the existing session.
 */
async function applySessionAgentModel(prepared: PreparedRun, session: AgentSession): Promise<void> {
  const api = prepared.client.api;
  const agentName = session.promptAgent ?? session.agent;
  try {
    await api.session.switchAgent({ sessionID: session.id, agent: agentName });
    if (prepared.model) {
      await api.session.switchModel({
        sessionID: session.id,
        model: apiModelRef(prepared.model),
      });
    }
  } catch (error) {
    const record = error as { _tag?: string; name?: string } | null;
    const name = record?._tag ?? record?.name ?? "";
    if (name === "AgentNotFoundError") {
      throw new BridgeError("AGENT_NOT_FOUND", `OpenCode does not know agent: ${agentName}`, {
        cause: error,
      });
    }
    if (name === "SessionNotFoundError") {
      throw new BridgeError(
        "OPENCODE_SESSION_NOT_FOUND",
        `OpenCode no longer knows session ${session.id}.`,
        { cause: error },
      );
    }
    throw new BridgeError(
      "OPENCODE_ERROR",
      `Could not apply the session agent/model: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

function runStatus(result: RunResult): AgentSession["status"] {
  if (result.error?.code === "AGENT_ABORTED") return "aborted";
  const status = result.status;
  if (status === "completed") return "completed";
  if (status === "timeout") return "timeout";
  return "failed";
}

/** Summary without the items that already travel in `findings`. */
function summaryForFindings(result: RunResult): string {
  // With the cap reached, stripping would drop items the array does not carry.
  return result.findings.length < MAX_FINDINGS
    ? stripReportedFindings(result.summary)
    : result.summary;
}

export async function executeRun(ctx: AppContext, input: ExecuteRunInput): Promise<DelegateResult> {
  const { prepared, session } = input;
  const progress = createProgressReporter(input.extra, ctx.logger, input.requestId);
  const runLogger = ctx.logger.child({
    request_id: input.requestId,
    session_id: session.id,
    agent: session.agent,
    cwd: session.cwd,
  });

  ctx.registry.update(session.id, {
    status: "running",
    taskStatus: undefined,
    lastError: undefined,
  });
  ctx.manager.beginRun(prepared.serverKey, session.id);

  try {
    await applySessionAgentModel(prepared, session);

    const result = await runPrompt({
      client: prepared.client,
      sessionId: session.id,
      text: input.text,
      timeoutMs: input.timeoutMs,
      ...(progress ? { onProgress: progress } : {}),
      ...(input.extra.signal ? { signal: input.extra.signal } : {}),
      logger: runLogger,
    });

    const truncatedSummary = truncate(
      summaryForFindings(result),
      prepared.config.limits.summaryChars,
    );
    // get_session returns no findings, so its stored copy keeps the whole report.
    const storedSummary = truncate(result.summary, prepared.config.limits.summaryChars);
    const filesChanged = await countChangedFiles(session, prepared.client);
    const taskStatus = resolveTaskStatus(result, prepared.capabilities);

    ctx.registry.update(session.id, {
      status: runStatus(result),
      taskStatus,
      ...(storedSummary.text ? { lastSummary: storedSummary.text } : {}),
      ...(result.error
        ? { lastError: { code: result.error.code, message: result.error.message } }
        : { lastError: undefined }),
      durationMs: result.durationMs,
      ...(result.messageID ? { lastMessageID: result.messageID } : {}),
    });

    runLogger.info("delegated run finished", {
      status: result.status,
      task_status: taskStatus,
      duration_ms: result.durationMs,
      files_changed: filesChanged,
      findings: result.findings.length,
    });

    const commands = result.commands ?? [];
    return {
      status: result.status,
      task_status: taskStatus,
      session_id: session.id,
      agent: session.agent,
      cwd: session.cwd,
      model: prepared.modelString,
      summary: truncatedSummary.text,
      findings: result.findings,
      files_changed: filesChanged,
      commands_run_count: commands.length,
      ...(input.verbose ? { commands_run: commands } : {}),
      duration_ms: result.durationMs,
      truncated: truncatedSummary.truncated,
      ...(result.error
        ? {
            error: {
              code: result.error.code,
              message: result.error.message,
              ...(result.error.details ? { details: result.error.details } : {}),
            },
          }
        : {}),
    };
  } catch (error) {
    const code = isBridgeError(error) ? error.code : "INTERNAL_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    const aborted = code === "AGENT_ABORTED";
    ctx.registry.update(session.id, {
      status: aborted ? "aborted" : "failed",
      taskStatus: aborted ? "aborted" : "failed",
      lastError: { code, message },
    });
    throw error;
  } finally {
    ctx.manager.endRun(prepared.serverKey, session.id);
  }
}

/**
 * Files the session changed: a git diff against the creation baseline, or,
 * outside git, OpenCode's session diff and then the distinct paths touched by
 * completed edit tool calls (shell edits are not seen). `null` means unknown.
 */
export async function countChangedFiles(
  session: AgentSession,
  client: WorkspaceClient,
): Promise<number | null> {
  if (!session.baseline) {
    const fromOpencode = await opencodeDiff(client, session.id);
    return fromOpencode ? fromOpencode.length : countToolEditedFiles(client, session);
  }
  const baseline: GitBaseline = {
    head: session.baseline.head,
    stashRef: session.baseline.stashRef,
    untracked: session.baseline.untracked,
    unborn: session.baseline.unborn,
    dirty: session.baseline.stashRef !== null,
  };
  try {
    const diff = await diffSinceBaseline(session.cwd, baseline, {
      maxPatchChars: 20_000,
      maxNewFiles: 50,
    });
    return diff.files.length;
  } catch {
    return null;
  }
}

/** OpenCode's own session diff, or null when it is empty or unavailable. */
export async function opencodeDiff(
  client: WorkspaceClient,
  sessionId: string,
): Promise<OpenCodeFileDiff[] | null> {
  try {
    const result = await client.api.session.diff({ sessionID: sessionId });
    if (!result || result.length === 0) return null;
    return result;
  } catch {
    return null;
  }
}

const MAX_MESSAGE_PAGES = 20;

async function countToolEditedFiles(
  client: WorkspaceClient,
  session: AgentSession,
): Promise<number | null> {
  const messages: SessionMessageInfo[] = [];
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
      const result = await client.api.message.list({
        sessionID: session.id,
        type: "assistant",
        limit: 200,
        order: "asc",
        ...(cursor ? { cursor } : {}),
      });
      messages.push(...result.data);
      cursor = result.cursor?.next ?? undefined;
      if (!cursor) break;
    }
    // A history longer than the page cap would give an undercount.
    if (cursor) return null;
    return filesFromToolCalls(messages, session.cwd).size;
  } catch {
    return null;
  }
}

const PATCH_FILE_LINE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm;

/** Absolute paths written by completed `edit`, `write` and `apply_patch` tool calls. */
export function filesFromToolCalls(messages: SessionMessageInfo[], cwd: string): Set<string> {
  const files = new Set<string>();
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "completed") continue;
      for (const file of editedPaths(part.name, part.state.input)) {
        files.add(canonicalPath(path.resolve(cwd, file)));
      }
    }
  }
  return files;
}

/** Resolve symlinked parents (e.g. macOS /var -> /private/var); the file itself may be gone. */
function canonicalPath(file: string): string {
  try {
    return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
  } catch {
    return file;
  }
}

function editedPaths(tool: string, input: Record<string, unknown> | null): string[] {
  if (!input || typeof input !== "object") return [];
  if (tool === "edit" || tool === "write") {
    const file = input.path ?? input.filePath;
    return typeof file === "string" && file ? [file] : [];
  }
  if (tool !== "apply_patch" || typeof input.patchText !== "string") return [];
  return [...input.patchText.matchAll(PATCH_FILE_LINE)]
    .map((match) => (match[1] ?? match[2] ?? "").trim())
    .filter(Boolean);
}

export function assertSession(session: AgentSession | null, sessionId: string): AgentSession {
  if (!session) {
    throw new BridgeError("OPENCODE_SESSION_NOT_FOUND", `Unknown session: ${sessionId}`, {
      details: {
        session_id: sessionId,
        hint: "Create a session with create_session or delegate_task first.",
      },
    });
  }
  return session;
}
