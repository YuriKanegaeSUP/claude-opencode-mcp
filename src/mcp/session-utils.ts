import fs from "node:fs";
import { BridgeError } from "../errors.js";
import { apiModelRef } from "../opencode/run.js";
import { createSessionRecord } from "../opencode/sessions.js";
import type { PreparedRun } from "../opencode/setup.js";
import type { AgentSession } from "../types/index.js";
import { captureGitBaseline } from "../util/git.js";
import type { AppContext } from "./execute.js";

export function defaultSessionTitle(agent: string, task: string): string {
  const cleaned = task.replace(/\s+/g, " ").trim();
  const short = cleaned.length > 60 ? `${cleaned.slice(0, 57)}…` : cleaned;
  return `${agent}: ${short || "delegated task"}`;
}

export async function createDelegatedSession(
  ctx: AppContext,
  prepared: PreparedRun,
  title?: string | null,
): Promise<AgentSession> {
  const baseline = await captureGitBaseline(prepared.workspace.cwd);
  let opencodeId: string;
  try {
    const created = await prepared.client.api.session.create({
      title: title?.trim() ? title.trim() : undefined,
      agent: prepared.definition.name,
      ...(prepared.model ? { model: apiModelRef(prepared.model) } : {}),
      location: { directory: prepared.workspace.cwd },
    });
    opencodeId = created.id;

    const served = created.location?.directory;
    if (served) {
      const canonicalServed = await fs.promises.realpath(served).catch(() => served);
      if (canonicalServed !== prepared.workspace.cwd) {
        throw new BridgeError(
          "WORKSPACE_MISMATCH",
          `OpenCode created the session in ${canonicalServed} but the workspace is ${prepared.workspace.cwd}.`,
          { details: { requested: prepared.workspace.cwd, served: canonicalServed } },
        );
      }
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(
      "OPENCODE_UNAVAILABLE",
      `Could not create an OpenCode session: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error, retryable: true },
    );
  }

  const session = createSessionRecord({
    id: opencodeId,
    cwd: prepared.workspace.cwd,
    agent: prepared.baseAgentName,
    ...(prepared.definition.name !== prepared.baseAgentName
      ? { promptAgent: prepared.definition.name }
      : {}),
    canEdit: prepared.capabilities.canEdit,
    canRunBash: prepared.capabilities.canRunBash,
    provider: prepared.model?.providerID ?? null,
    model: prepared.modelString,
    title: title?.trim() ? title.trim() : null,
    ...(baseline
      ? {
          baseline: {
            head: baseline.head,
            stashRef: baseline.stashRef,
            untracked: baseline.untracked,
            unborn: baseline.unborn,
          },
        }
      : {}),
  });
  ctx.registry.upsert(session);
  ctx.logger.info("created delegated session", {
    session_id: session.id,
    cwd: session.cwd,
    agent: session.agent,
    model: session.model,
  });
  return session;
}
