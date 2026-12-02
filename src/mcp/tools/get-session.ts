import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../../errors.js";
import type { WorkspaceClient } from "../../opencode/client.js";
import type { AgentSession } from "../../types/index.js";
import { requestId } from "../../util/text.js";
import { type AppContext, assertSession, loadWorkspaceConfig } from "../execute.js";
import { errorResult, jsonResult } from "../tool-utils.js";

interface LiveState {
  status: string | null;
  serverVersion: string | null;
}

async function readLiveState(
  ctx: AppContext,
  client: WorkspaceClient,
  session: AgentSession,
): Promise<LiveState> {
  const serverVersion = ctx.manager.getExistingServerVersion(session.cwd);
  try {
    await client.api.session.get({ sessionID: session.id });
    const active = await client.api.session.active();
    return { status: active[session.id] ? "running" : "idle", serverVersion };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const record = error as { _tag?: string; name?: string } | null;
    if ((record?._tag ?? record?.name) === "SessionNotFoundError") {
      throw new BridgeError(
        "OPENCODE_SESSION_NOT_FOUND",
        `OpenCode no longer knows session ${session.id}.`,
      );
    }
    ctx.logger.debug("could not fetch live session status", {
      session_id: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: null, serverVersion };
  }
}

function sessionPayload(session: AgentSession, maxChars: number, live: LiveState | null) {
  const summary = session.lastSummary ?? "";
  const clipped = summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary;
  return {
    session_id: session.id,
    cwd: session.cwd,
    agent: session.agent,
    provider: session.provider,
    model: session.model,
    title: session.title,
    status: session.status,
    ...(session.taskStatus ? { task_status: session.taskStatus } : {}),
    ...(session.canEdit !== undefined ? { can_edit: session.canEdit } : {}),
    ...(session.canRunBash !== undefined ? { can_run_bash: session.canRunBash } : {}),
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    ...(session.lastError ? { last_error: session.lastError } : {}),
    ...(session.lastSummary ? { last_summary: clipped } : {}),
    ...(session.durationMs !== undefined ? { duration_ms: session.durationMs } : {}),
    ...(session.lastMessageID ? { last_message_id: session.lastMessageID } : {}),
    opencode: live
      ? { live: true, status: live.status, server_version: live.serverVersion }
      : { live: false, status: null, server_version: null },
  };
}

export function registerGetSession(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "get_session",
    {
      title: "Get delegated session state",
      description:
        "Return the stored state of a delegated session plus its live OpenCode status when a server is running. Use get_diff to inspect file changes.",
      inputSchema: {
        session_id: z
          .string()
          .min(1)
          .max(200)
          .describe("Session id returned by delegate_task/create_session."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args: { session_id: string }) => {
      const rid = requestId();
      try {
        const session = assertSession(ctx.registry.get(args.session_id), args.session_id);
        const config = await loadWorkspaceConfig(ctx, session.cwd);
        const client = ctx.manager.existingClient(session.cwd);
        const live = client ? await readLiveState(ctx, client, session) : null;

        return jsonResult(sessionPayload(session, config.limits.sessionChars, live));
      } catch (error) {
        ctx.logger.error("get_session failed", {
          request_id: rid,
          error: error instanceof Error ? error.message : String(error),
        });
        return errorResult(error, rid);
      }
    },
  );
}
