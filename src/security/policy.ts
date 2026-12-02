import type { SecurityConfig } from "../config/config.js";
import type { PermissionAction, PermissionRule } from "../types/index.js";
import { DEFAULT_SENSITIVE_PATTERNS, SENSITIVE_ALLOWLIST } from "./paths.js";

export type AgentProfile = "read" | "review" | "edit" | "code" | "test";

export interface ProfileCapabilities {
  readOnly: boolean;
  canEdit: boolean;
  canRunBash: boolean;
}

export const PROFILE_CAPABILITIES: Record<AgentProfile, ProfileCapabilities> = {
  read: { readOnly: true, canEdit: false, canRunBash: false },
  review: { readOnly: true, canEdit: false, canRunBash: false },
  edit: { readOnly: false, canEdit: true, canRunBash: false },
  code: { readOnly: false, canEdit: true, canRunBash: true },
  test: { readOnly: true, canEdit: false, canRunBash: true },
};

/** Pick the profile that matches an edit/shell capability combination. */
export function profileForCapabilities(canEdit: boolean, canRunBash: boolean): AgentProfile {
  if (canEdit && canRunBash) return "code";
  if (canEdit) return "edit";
  if (canRunBash) return "test";
  return "read";
}

/**
 * Rules that protect sensitive files for one action.
 *
 * V2 appends agent rules after global rules and the last matching rule wins,
 * so this emits only the narrow denies/allowlist exceptions and never a broad
 * `allow`. A broad allow would silently override the user's own global denies.
 */
function sensitiveFileRules(action: string, security: SecurityConfig): PermissionRule[] {
  if (!security.protectEnvFiles) return [];
  const rules: PermissionRule[] = [];
  for (const pattern of DEFAULT_SENSITIVE_PATTERNS) {
    rules.push({ action, resource: pattern, effect: "deny" });
  }
  for (const pattern of security.extraProtectedPatterns ?? []) {
    rules.push({ action, resource: pattern, effect: "deny" });
  }
  // Allowlist exceptions must come after the deny patterns (last match wins).
  for (const pattern of SENSITIVE_ALLOWLIST) {
    rules.push({ action, resource: pattern, effect: "allow" });
  }
  return rules;
}

function gitSafetyShellRules(security: SecurityConfig): PermissionRule[] {
  const rules: PermissionRule[] = [];
  if (security.denyGitPush) {
    for (const pattern of ["git push*", "git -C * push*", "git -c * push*"]) {
      rules.push({ action: "shell", resource: pattern, effect: "deny" });
    }
  }
  if (security.denyGitCommit) {
    for (const pattern of ["git commit*", "git -C * commit*", "git -c * commit*"]) {
      rules.push({ action: "shell", resource: pattern, effect: "deny" });
    }
  }
  if (security.denyBroadKill) {
    for (const pattern of BROAD_KILL_PATTERNS) {
      rules.push({ action: "shell", resource: pattern, effect: "deny" });
    }
    // After the denies (last match wins): stopping your own server from a pidfile.
    for (const pattern of PIDFILE_KILL_PATTERNS) {
      rules.push({ action: "shell", resource: pattern, effect: "allow" });
    }
  }
  return rules;
}

/**
 * OpenCode 2.4.3 checks each subcommand of a pipeline on its own (`xargs kill`),
 * and the `*|…` forms cover a whole command line. Best effort only: `bash -c`
 * or `kill $PID` from a variable are not caught; the prompt rule is the main guard.
 */
const BROAD_KILL_PATTERNS = [
  "pkill*",
  "killall*",
  "*/pkill*",
  "*/killall*",
  "sudo *kill*",
  "env *pkill*",
  "timeout *pkill*",
  "timeout *killall*",
  "*kill-port*",
  "fuser *-*k*",
  "xargs kill*",
  "xargs -* kill*",
  "*| xargs kill*",
  "*|xargs kill*",
  "*| xargs -* kill*",
  "kill *$(*",
  "kill *`*",
  "kill -1",
  "kill *-1",
  "kill 0",
  "kill * 0",
  "kill *-- -*",
];

const PIDFILE_KILL_PATTERNS = ["kill $(cat *.pid)", "kill * $(cat *.pid)"];

/**
 * Build the OpenCode 2 permission rules for an agent profile.
 *
 * The rules are ordered and only restrict behaviour; anything not matched is
 * allowed by OpenCode's base policy. `ask` is deliberately never emitted: the
 * bridge is headless and an `ask` rule would leave a delegated agent waiting
 * for a human forever.
 */
export function buildPermissionRules(
  profile: AgentProfile,
  security: SecurityConfig,
): PermissionRule[] {
  const capabilities = PROFILE_CAPABILITIES[profile];
  const rules: PermissionRule[] = [];

  rules.push(...sensitiveFileRules("read", security));

  if (capabilities.canEdit) {
    rules.push(...sensitiveFileRules("edit", security));
  } else {
    rules.push({ action: "edit", resource: "*", effect: "deny" });
  }

  if (capabilities.canRunBash) {
    rules.push(...gitSafetyShellRules(security));
  } else {
    rules.push({ action: "shell", resource: "*", effect: "deny" });
  }

  rules.push({ action: "subagent", resource: "*", effect: "deny" });
  rules.push({ action: "question", resource: "*", effect: "deny" });

  const externalDirectory: PermissionAction = security.externalDirectory ?? "deny";
  if (externalDirectory !== "allow") {
    rules.push({ action: "external_directory", resource: "*", effect: externalDirectory });
  }

  return rules;
}

export function profileForAgent(name: string): AgentProfile | null {
  switch (name) {
    case "deepseek-researcher":
      return "read";
    case "deepseek-reviewer":
      return "review";
    case "deepseek-coder":
      return "code";
    case "deepseek-tester":
      return "test";
    default:
      return null;
  }
}
