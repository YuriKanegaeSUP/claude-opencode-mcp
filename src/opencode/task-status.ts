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
export function permissionDenials(messages: SessionMessageInfo[]): PermissionDenial[] {
  const denials: PermissionDenial[] = [];
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "error") continue;
      const { type = "", message: text = "" } = part.state.error ?? {};
      const declined = /DeclinedError|rejected permission/i.test(`${type} ${text}`);
      if (
        !declined &&
        !/BlockedError|^Permission denied|specified a rule/i.test(`${type}\n${text}`)
      ) {
        continue;
      }
      const action = text.match(/^Permission denied: (\w+)/)?.[1];
      denials.push({ tool: part.name, ...(action ? { action } : {}), declined });
    }
  }
  return denials;
}

const EDIT_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "apply_patch"]);
const SHELL_TOOLS: ReadonlySet<string> = new Set(["shell", "bash"]);

/** A denial the orchestrator can lift with allow_edits/allow_bash (or by answering an ask). */
function grantable(denial: PermissionDenial, capabilities: ProfileCapabilities): boolean {
  if (denial.declined) return true;
  const action = denial.action ?? (EDIT_TOOLS.has(denial.tool) ? "edit" : denial.tool);
  if (action === "edit") return !capabilities.canEdit;
  if (SHELL_TOOLS.has(action)) return !capabilities.canRunBash;
  return false;
}

/**
 * Bridge-known outcomes win. An agent that declares the task completed is
 * believed even if a tool call was denied on the way. A permission the
 * orchestrator could grant explains a stop better than the agent's marker; a
 * policy block only fills in when the agent declared nothing.
 */
export function resolveTaskStatus(
  result: Pick<RunResult, "status" | "summary" | "denials">,
  capabilities: ProfileCapabilities,
): TaskStatus {
  if (result.status === "timeout") return "timed_out";
  if (result.status === "failed") return "failed";
  const declared = parseStatusMarker(result.summary);
  if (declared === "completed") return "completed";
  const denials = result.denials ?? [];
  if (denials.some((denial) => grantable(denial, capabilities))) return "awaiting_permission";
  if (declared) return declared;
  return denials.length > 0 ? "blocked_by_policy" : "unknown";
}
