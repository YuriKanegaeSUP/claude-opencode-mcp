import { describe, expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { OpenCodeManager } from "../../src/opencode/manager.js";
import {
  clearBuiltinCache,
  getBuiltinDefinitions,
  getClientForWorkspace,
  type PrepareDeps,
  prepareRun,
} from "../../src/opencode/setup.js";
import type { AgentWorkspace } from "../../src/types/index.js";
import { createLogger } from "../../src/util/logger.js";

function fakeDeps(overrides: Partial<OpenCodeManager> = {}): PrepareDeps {
  const manager = {
    ensure: async () => "server-key",
    clientFor: async () => ({
      api: {
        model: { default: async () => ({ data: { providerID: "deepseek", modelID: "m1" } }) },
      },
    }),
    ...overrides,
  } as unknown as OpenCodeManager;
  return {
    manager,
    logger: createLogger({ level: "silent" }),
    env: process.env,
    globalConfig: DEFAULT_CONFIG,
    loadProjectConfig: async () => ({ config: DEFAULT_CONFIG, sources: [] }),
  };
}

const workspace: AgentWorkspace = {
  cwd: process.cwd(),
  requestedPath: process.cwd(),
  readOnly: false,
};

describe("builtin definition cache", () => {
  it("reloads definitions after the cache is cleared", async () => {
    const first = await getBuiltinDefinitions();
    expect(first.length).toBeGreaterThan(0);
    expect(await getBuiltinDefinitions()).toBe(first);
    clearBuiltinCache();
    expect(await getBuiltinDefinitions()).not.toBe(first);
  });
});

describe("prepareRun", () => {
  it("applies capability overrides and returns the prompt variant", async () => {
    const prepared = await prepareRun(
      fakeDeps(),
      { agent: "deepseek-coder", allowEdits: false, allowBash: false },
      workspace,
    );
    expect(prepared.baseAgentName).toBe("deepseek-coder");
    expect(prepared.capabilities).toEqual({ readOnly: true, canEdit: false, canRunBash: false });
    expect(prepared.model).toEqual({ providerID: "deepseek", modelID: "m1" });
    expect(prepared.modelString).toBe("deepseek/m1");
    expect(prepared.workspace.readOnly).toBe(true);
  });

  it("rejects unknown agents", async () => {
    await expect(
      prepareRun(fakeDeps(), { agent: "no-such-agent" }, workspace),
    ).rejects.toMatchObject({ code: "AGENT_NOT_FOUND" });
  });
});

describe("getClientForWorkspace", () => {
  it("builds a client for the workspace from the manager", async () => {
    const deps = fakeDeps();
    const result = await getClientForWorkspace(deps, workspace, [], DEFAULT_CONFIG);
    expect(result.serverKey).toBe("server-key");
    expect(result.client).toBeDefined();
  });
});
