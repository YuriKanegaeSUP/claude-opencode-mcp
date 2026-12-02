import { describe, expect, it } from "bun:test";
import { DEFAULT_CONFIG, SecurityConfigSchema } from "../../src/config/config.js";
import { wildcardToRegExp } from "../../src/security/paths.js";
import {
  buildPermissionRules,
  PROFILE_CAPABILITIES,
  profileForAgent,
  profileForCapabilities,
} from "../../src/security/policy.js";
import type { PermissionAction, PermissionRule } from "../../src/types/index.js";

function ruleIndex(
  rules: PermissionRule[],
  action: string,
  resource: string,
  effect: PermissionAction,
): number {
  return rules.findIndex(
    (rule) => rule.action === action && rule.resource === resource && rule.effect === effect,
  );
}

function hasRule(
  rules: PermissionRule[],
  action: string,
  resource: string,
  effect: PermissionAction,
): boolean {
  return ruleIndex(rules, action, resource, effect) >= 0;
}

describe("buildPermissionRules", () => {
  it("keeps read-only profiles from editing or running shell", () => {
    for (const profile of ["read", "review"] as const) {
      const rules = buildPermissionRules(profile, DEFAULT_CONFIG.security);
      expect(hasRule(rules, "edit", "*", "deny")).toBe(true);
      expect(hasRule(rules, "shell", "*", "deny")).toBe(true);
      expect(hasRule(rules, "subagent", "*", "deny")).toBe(true);
      expect(hasRule(rules, "question", "*", "deny")).toBe(true);
      expect(hasRule(rules, "external_directory", "*", "deny")).toBe(true);
    }
  });

  it("lets the tester run shell but not edit", () => {
    const rules = buildPermissionRules("test", DEFAULT_CONFIG.security);
    expect(hasRule(rules, "edit", "*", "deny")).toBe(true);
    expect(hasRule(rules, "shell", "*", "deny")).toBe(false);
  });

  it("gives coder edit and shell but denies git commit/push", () => {
    const rules = buildPermissionRules("code", DEFAULT_CONFIG.security);
    expect(hasRule(rules, "edit", "*", "deny")).toBe(false);
    expect(hasRule(rules, "shell", "*", "deny")).toBe(false);
    expect(hasRule(rules, "shell", "git push*", "deny")).toBe(true);
    expect(hasRule(rules, "shell", "git commit*", "deny")).toBe(true);
  });

  it("protects env and credential files by default", () => {
    for (const action of ["read", "edit"]) {
      const rules = buildPermissionRules("code", DEFAULT_CONFIG.security);
      expect(hasRule(rules, action, "*.env", "deny")).toBe(true);
      expect(hasRule(rules, action, "*.env.*", "deny")).toBe(true);
      // The allowlist exception must come after the deny (last match wins).
      expect(ruleIndex(rules, action, "*.env.example", "allow")).toBeGreaterThan(
        ruleIndex(rules, action, "*.env.*", "deny"),
      );
    }
  });

  it("respects security options", () => {
    const security = SecurityConfigSchema.parse({
      protectEnvFiles: false,
      denyGitPush: false,
      denyGitCommit: false,
      externalDirectory: "allow",
    });
    const rules = buildPermissionRules("code", security);
    expect(hasRule(rules, "read", "*.env", "deny")).toBe(false);
    expect(hasRule(rules, "edit", "*.env", "deny")).toBe(false);
    expect(hasRule(rules, "external_directory", "*", "deny")).toBe(false);
    expect(hasRule(rules, "shell", "git push*", "deny")).toBe(false);
    expect(hasRule(rules, "shell", "git commit*", "deny")).toBe(false);
  });

  it("denies killing processes by name or port, but not by pid", () => {
    const rules = buildPermissionRules("code", DEFAULT_CONFIG.security);
    // Last matching rule wins, as in OpenCode.
    const denied = (command: string) =>
      [...rules]
        .reverse()
        .find((rule) => rule.action === "shell" && wildcardToRegExp(rule.resource).test(command))
        ?.effect === "deny";
    // Subcommands as OpenCode checks them; the first is from issue #9.
    for (const command of [
      "xargs kill",
      "xargs -r kill -9",
      "pkill -f http.server",
      "killall python3",
      "fuser -k 8765/tcp",
      "kill $(lsof -ti tcp:8765)",
      "kill -9 `ps aux | grep x`",
      "kill -9 -1",
      "kill 0",
      "/usr/bin/pkill python3",
      "sudo pkill node",
      "fuser -mk 8765/tcp",
      "npx kill-port 8765",
      "lsof -ti tcp:8765 | xargs kill",
    ]) {
      expect(denied(command)).toBe(true);
    }
    for (const command of [
      "kill 4242",
      "kill -TERM 4242",
      "lsof -ti tcp:8765",
      "xargs grep -n kill",
      "kill $(cat server.pid)",
      "kill -9 $(cat /tmp/app.pid)",
    ]) {
      expect(denied(command)).toBe(false);
    }
    const allowed = buildPermissionRules(
      "code",
      SecurityConfigSchema.parse({ denyBroadKill: false }),
    );
    expect(hasRule(allowed, "shell", "pkill*", "deny")).toBe(false);
  });

  it("never emits ask rules (headless bridge)", () => {
    for (const profile of ["read", "review", "edit", "code", "test"] as const) {
      const rules = buildPermissionRules(profile, DEFAULT_CONFIG.security);
      expect(rules.some((rule) => rule.effect === "ask")).toBe(false);
    }
  });
});

describe("profile capabilities", () => {
  it("matches the PRD agent matrix", () => {
    expect(PROFILE_CAPABILITIES.read).toEqual({
      readOnly: true,
      canEdit: false,
      canRunBash: false,
    });
    expect(PROFILE_CAPABILITIES.review).toEqual({
      readOnly: true,
      canEdit: false,
      canRunBash: false,
    });
    expect(PROFILE_CAPABILITIES.code).toEqual({ readOnly: false, canEdit: true, canRunBash: true });
    expect(PROFILE_CAPABILITIES.test).toEqual({ readOnly: true, canEdit: false, canRunBash: true });
  });
});

describe("profile selection", () => {
  it("maps capability combinations onto profiles", () => {
    expect(profileForCapabilities(true, true)).toBe("code");
    expect(profileForCapabilities(true, false)).toBe("edit");
    expect(profileForCapabilities(false, true)).toBe("test");
    expect(profileForCapabilities(false, false)).toBe("read");
  });

  it("maps the built-in agent names onto profiles", () => {
    expect(profileForAgent("deepseek-researcher")).toBe("read");
    expect(profileForAgent("deepseek-reviewer")).toBe("review");
    expect(profileForAgent("deepseek-coder")).toBe("code");
    expect(profileForAgent("deepseek-tester")).toBe("test");
    expect(profileForAgent("custom-agent")).toBeNull();
  });

  it("skips sensitive-file rules when env protection is off", () => {
    const security = SecurityConfigSchema.parse({ protectEnvFiles: false });
    const rules = buildPermissionRules("code", security);
    expect(rules.some((rule) => rule.resource === ".env")).toBe(false);
  });

  it("denies external directories unless explicitly allowed", () => {
    const denied = buildPermissionRules("code", DEFAULT_CONFIG.security);
    expect(hasRule(denied, "external_directory", "*", "deny")).toBe(true);

    const allowed = buildPermissionRules(
      "code",
      SecurityConfigSchema.parse({ externalDirectory: "allow" }),
    );
    expect(allowed.some((rule) => rule.action === "external_directory")).toBe(false);
  });
});
