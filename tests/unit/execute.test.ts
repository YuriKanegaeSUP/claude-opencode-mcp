import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { BridgeError, BridgeErrorCode } from "../../src/errors.js";
import {
  type AppContext,
  countChangedFiles,
  executeRun,
  loadWorkspaceConfig,
} from "../../src/mcp/execute.js";
import type { ToolExtra } from "../../src/mcp/tool-utils.js";
import { createSessionRecord, SessionRegistry } from "../../src/opencode/sessions.js";
import type { PreparedRun } from "../../src/opencode/setup.js";
import type { AgentSession } from "../../src/types/index.js";
import { createLogger } from "../../src/util/logger.js";

const tempDirs: string[] = [];

async function tempDir(prefix = "co-execute-"): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })),
  );
});

const logger = createLogger({ level: "silent" });

function context(overrides: Partial<AppContext> = {}): AppContext {
  return {
    logger,
    manager: {
      beginRun: () => undefined,
      endRun: () => undefined,
    },
    registry: new SessionRegistry(null, logger),
    globalConfig: DEFAULT_CONFIG,
    env: {},
    stateDir: "",
    ...overrides,
  } as unknown as AppContext;
}

function session(): AgentSession {
  return createSessionRecord({
    id: "ses_run",
    cwd: "/tmp",
    agent: "deepseek-coder",
    provider: "deepseek",
    model: null,
    title: null,
  });
}

function prepared(switchAgent: (input: { agent: string }) => Promise<unknown>): PreparedRun {
  return {
    workspace: { cwd: "/tmp", requestedPath: "/tmp", readOnly: false },
    config: DEFAULT_CONFIG,
    definitions: [],
    definition: { name: "deepseek-coder" } as PreparedRun["definition"],
    baseAgentName: "deepseek-coder",
    capabilities: { readOnly: false, canEdit: true, canRunBash: true },
    client: {
      api: {
        session: {
          switchAgent,
          switchModel: async () => ({}),
        },
      },
    } as unknown as PreparedRun["client"],
    serverKey: "server",
    model: null,
    modelString: null,
  };
}

async function runWith(
  switchAgent: () => Promise<unknown>,
): Promise<{ code?: BridgeErrorCode; message?: string }> {
  const ctx = context();
  ctx.registry.upsert(session());
  try {
    await executeRun(ctx, {
      prepared: prepared(switchAgent),
      session: session(),
      text: "go",
      timeoutMs: 1_000,
      extra: {} as ToolExtra,
      requestId: "req_1",
    });
    return {};
  } catch (error) {
    return { code: (error as BridgeError).code, message: (error as Error).message };
  }
}

describe("loadWorkspaceConfig", () => {
  it("loads the workspace config when no override is provided", async () => {
    const cwd = await tempDir();
    const config = await loadWorkspaceConfig(context(), cwd);
    expect(config.defaults.agent).toBe(DEFAULT_CONFIG.defaults.agent);
  });
});

describe("executeRun agent/model application", () => {
  it("maps AgentNotFoundError onto AGENT_NOT_FOUND", async () => {
    const result = await runWith(async () => {
      throw { _tag: "AgentNotFoundError" };
    });
    expect(result.code).toBe("AGENT_NOT_FOUND");
  });

  it("maps SessionNotFoundError onto OPENCODE_SESSION_NOT_FOUND", async () => {
    const result = await runWith(async () => {
      throw { name: "SessionNotFoundError" };
    });
    expect(result.code).toBe("OPENCODE_SESSION_NOT_FOUND");
  });

  it("wraps any other failure as OPENCODE_ERROR and marks the session failed", async () => {
    const ctx = context();
    ctx.registry.upsert(session());
    try {
      await executeRun(ctx, {
        prepared: prepared(async () => {
          throw new Error("switch blew up");
        }),
        session: session(),
        text: "go",
        timeoutMs: 1_000,
        extra: {} as ToolExtra,
        requestId: "req_1",
      });
    } catch {
      // expected
    }
    const stored = ctx.registry.get("ses_run");
    expect(stored?.status).toBe("failed");
    expect(stored?.lastError?.code).toBe("OPENCODE_ERROR");
  });

  it("applies the prepared model and records a failed prompt", async () => {
    const switches: string[] = [];
    const preparedRun = prepared(async (input: { agent: string }) => {
      switches.push(input.agent);
      return {};
    });
    preparedRun.model = { providerID: "deepseek", modelID: "deepseek-flash" };
    preparedRun.modelString = "deepseek/deepseek-flash";
    preparedRun.client = {
      api: {
        session: {
          switchAgent: async (input: { agent: string }) => {
            switches.push(input.agent);
            return {};
          },
          switchModel: async () => {
            switches.push("model");
            return {};
          },
          prompt: async () => {
            throw new Error("provider down");
          },
          active: async () => ({}),
          interrupt: async () => ({}),
        },
        message: { list: async () => ({ data: [] }) },
      },
    } as unknown as PreparedRun["client"];

    const ctx = context();
    ctx.registry.upsert(session());
    const result = await executeRun(ctx, {
      prepared: preparedRun,
      session: session(),
      text: "go",
      timeoutMs: 2_000,
      extra: {} as ToolExtra,
      requestId: "req_1",
    });

    expect(switches).toContain("deepseek-coder");
    expect(switches).toContain("model");
    expect(result.status).toBe("failed");
    expect(ctx.registry.get("ses_run")?.status).toBe("failed");
  }, 10_000);
});

function toolMessage(name: string, input: Record<string, unknown> | null) {
  return {
    type: "assistant",
    content: [{ type: "tool", name, state: { status: "completed", input } }],
  };
}

function listingClient(
  pages: Array<{ data: unknown[]; next?: string }>,
  diff: unknown[] = [],
): PreparedRun["client"] {
  return {
    api: {
      session: { diff: async () => diff },
      message: {
        list: async (input: { cursor?: string }) => {
          const page = pages[input.cursor ? Number(input.cursor) : 0] ?? { data: [] };
          return { data: page.data, cursor: { next: page.next ?? null } };
        },
      },
    },
  } as unknown as PreparedRun["client"];
}

describe("countChangedFiles outside git", () => {
  it("prefers OpenCode's session diff", async () => {
    const client = listingClient([{ data: [toolMessage("write", { path: "a.js" })] }], [{}, {}]);
    expect(await countChangedFiles(session(), client)).toBe(2);
  });

  it("follows cursors and dedupes symlinked paths", async () => {
    const cwd = await tempDir();
    const link = `${cwd}-link`;
    await fs.promises.symlink(cwd, link);
    tempDirs.push(link);
    const client = listingClient([
      { data: [toolMessage("write", { path: "a.js" }), toolMessage("edit", null)], next: "1" },
      { data: [toolMessage("edit", { path: path.join(link, "a.js") })] },
    ]);
    const record = { ...session(), cwd: fs.realpathSync(cwd) };
    expect(await countChangedFiles(record, client)).toBe(1);
  });

  it("returns null when the history exceeds the page cap", async () => {
    const pages = Array.from({ length: 30 }, (_, index) => ({
      data: [toolMessage("write", { path: `f${index}.js` })],
      next: String(index + 1),
    }));
    expect(await countChangedFiles(session(), listingClient(pages))).toBeNull();
  });
});
