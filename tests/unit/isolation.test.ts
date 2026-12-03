import { describe, expect, it } from "bun:test";
import { BridgeConfigSchema } from "../../src/config/config.js";
import { mergeInlineConfig } from "../../src/opencode/manager.js";
import { isolationAllow, isolationPolicies, isolationRules } from "../../src/security/policy.js";

const config = BridgeConfigSchema.parse({
  isolation: { skills: { allow: ["pdf"] } },
  agents: { "deepseek-tester": { isolation: { mcp: { allow: ["playwright"] } } } },
});
const tester = config.agents["deepseek-tester"]?.isolation;

describe("isolation", () => {
  it("denies every MCP server and skill by default", () => {
    expect(isolationPolicies(BridgeConfigSchema.parse({}))).toEqual([
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "skill.use", resource: "*", effect: "deny" },
    ]);
  });

  it("allows, server-wide, every name some agent may use, after the deny", () => {
    expect(isolationPolicies(config)).toEqual([
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "mcp.use", resource: "playwright", effect: "allow" },
      { action: "skill.use", resource: "*", effect: "deny" },
      { action: "skill.use", resource: "pdf", effect: "allow" },
    ]);
  });

  it("hides from other agents what only one agent may use", () => {
    expect(isolationRules(config)).toEqual([
      { action: "playwright_*", resource: "*", effect: "deny" },
    ]);
    expect(isolationRules(config, tester)).toEqual([]);
    expect(
      isolationRules(config, { skills: { allow: [] } }).find((rule) => rule.action === "skill"),
    ).toEqual({ action: "skill", resource: "pdf", effect: "deny" });
  });

  it("turns isolation off with enabled: true", () => {
    const open = BridgeConfigSchema.parse({ isolation: { mcp: { enabled: true } } });
    expect(isolationPolicies(open).some((policy) => policy.action === "mcp.use")).toBe(false);
    expect(isolationAllow(open, "mcp")).toBeNull();
    expect(isolationAllow(config, "mcp", tester)).toEqual(["playwright"]);
  });

  it("appends the policies after inherited inline config", () => {
    const inherited = JSON.stringify({
      model: "x/y",
      policies: [{ action: "tool.use", resource: "a", effect: "deny" }],
    });
    const merged = JSON.parse(mergeInlineConfig(inherited, {}, isolationPolicies(config)));
    expect(merged.model).toBe("x/y");
    expect(merged.policies[0]).toEqual({ action: "tool.use", resource: "a", effect: "deny" });
    expect(merged.policies).toHaveLength(5);
  });
});

describe("isolation through agent config", () => {
  it("gives every permission variant its agent's rules, and skips disabled agents", async () => {
    const {
      buildAgentDefinitions,
      expandAgentVariants,
      loadBuiltinAgentDefinitions,
      toOpenCodeAgentConfig,
    } = await import("../../src/opencode/agents.js");
    const cfg = BridgeConfigSchema.parse({
      agents: {
        "deepseek-tester": { isolation: { mcp: { allow: ["playwright"] } } },
        "deepseek-reviewer": { enabled: false, isolation: { mcp: { allow: ["notion"] } } },
      },
    });
    const defs = buildAgentDefinitions({
      builtin: await loadBuiltinAgentDefinitions(),
      project: [],
      config: cfg,
    });
    const agents = toOpenCodeAgentConfig(expandAgentVariants(defs), cfg);
    const denies = (name: string) =>
      agents[name]?.permissions
        .filter((rule) => rule.action.endsWith("_*"))
        .map((rule) => rule.action);
    expect(denies("deepseek-coder")).toEqual(["playwright_*"]);
    expect(denies("deepseek-coder__ro")).toEqual(["playwright_*"]);
    expect(denies("deepseek-tester")).toEqual([]);
    expect(denies("deepseek-tester__rw")).toEqual([]);
    expect(isolationPolicies(cfg).map((policy) => policy.resource)).not.toContain("notion");
  });

  it("rejects wildcard names", () => {
    expect(BridgeConfigSchema.safeParse({ isolation: { mcp: { allow: ["*"] } } }).success).toBe(
      false,
    );
  });
});
