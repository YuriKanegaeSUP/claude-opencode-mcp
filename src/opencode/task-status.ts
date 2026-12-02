import type { SessionMessageInfo } from "@opencode/client";
import type { ProfileCapabilities } from "../security/policy.js";
import type { PermissionDenial, RunResult, TaskStatus } from "../types/index.js";

/** Task statuses an agent may declare itself; the rest come from the bridge. */
const AGENT_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "awaiting_input",
  "in_progress",
  "failed",
]);

/** Appended to every prompt so the agent ends each turn with a status marker. */
export const STATUS_INSTRUCTION = [
  "End every response with one final line `STATUS: <value>`, where <value> is:",
  "completed (the task is done), awaiting_input (you asked a question or need a decision to continue),",
  "in_progress (you stopped with work left), or failed (you cannot finish the task).",
].join(" ");

const STATUS_MARKER = /^[\s>*_`-]*STATUS[ \t*_`]*:[ \t*_`]*([a-z_]+)/gim;

/** The last `STATUS: <value>` line the agent wrote, if it is a known value. */
export function parseStatusMarker(text: string): TaskStatus | null {
  const value = [...text.matchAll(STATUS_MARKER)].at(-1)?.[1]?.toLowerCase();
  return value && AGENT_STATUSES.has(value) ? (value as TaskStatus) : null;
}

/**
 * OpenCode fails a tool call with `Permission.BlockedError` ("Permission
 * denied: <action>") for a deny rule and `Permission.DeclinedError` when an
 * `ask` is rejected, which the headless bridge always does.
 */
export function permissionDenials(messages: SessionMessageInfo[]): Map<string, PermissionDenial> {
  const denials = new Map<string, PermissionDenial>();
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "error") continue;
      const { type = "", message: text = "" } = part.state.error ?? {};
      const declined = /DeclinedError|rejected permission/i.test(`${type} ${text}`);
      if (
        !declined &&
        !/BlockedError/.test(type) &&
        !/^Permission denied|specified a rule/i.test(text)
      ) {
        continue;
      }
      const action = text.match(/^Permission denied: (\w+)/)?.[1];
      denials.set(part.id, { tool: part.name, ...(action ? { action } : {}), declined });
    }
  }
  return denials;
}

const EDIT_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "apply_patch"]);
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["shell", "bash"]);

function actionOf(denial: PermissionDenial): string {
  return denial.action ?? (EDIT_TOOLS.has(denial.tool) ? "edit" : denial.tool);
}

/**
 * A denial the orchestrator can lift with allow_edits/allow_bash, or an edit or
 * shell `ask` from the user's OpenCode config that the bridge declined.
 * shortcut: a sensitive-file edit by an agent without edits is reported here too,
 * since the blanket `edit *` deny hides which file was hit.
 */
function grantable(denial: PermissionDenial, capabilities: ProfileCapabilities): boolean {
  const action = actionOf(denial);
  const isShell = SHELL_TOOLS.has(action);
  if (action !== "edit" && !isShell) return false;
  if (denial.declined) return true;
  return action === "edit" ? !capabilities.canEdit : !capabilities.canRunBash;
}

/**
 * Bridge-known outcomes win. An agent that declares the task completed is
 * believed even if a tool call was denied on the way. A permission the
 * orchestrator could grant explains a stop better than the agent's marker; a
 * policy block only fills in when the agent declared nothing.
 */
export function resolveTaskStatus(
  result: Pick<RunResult, "status" | "summary" | "denials" | "error">,
  capabilities: ProfileCapabilities,
): TaskStatus {
  if (result.status === "timeout") return "timed_out";
  if (result.error?.code === "AGENT_ABORTED") return "aborted";
  if (result.status === "failed") return "failed";
  const declared = parseStatusMarker(result.summary);
  if (declared === "completed") return "completed";
  const denials = result.denials ?? [];
  if (denials.some((denial) => grantable(denial, capabilities))) return "awaiting_permission";
  if (declared) return declared;
  // The bridge denies the `question` tool; an agent that tried it wants an answer.
  if (denials.some((denial) => actionOf(denial) === "question")) return "awaiting_input";
  return denials.length > 0 ? "blocked_by_policy" : "unknown";
}
