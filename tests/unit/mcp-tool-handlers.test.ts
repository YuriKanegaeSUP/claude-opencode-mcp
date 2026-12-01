import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { AppContext } from "../../src/mcp/execute.js";
import { registerAbortSession } from "../../src/mcp/tools/abort-session.js";
import { registerGetDiff } from "../../src/mcp/tools/get-diff.js";
import { registerGetSession } from "../../src/mcp/tools/get-session.js";
import { registerListAgents } from "../../src/mcp/tools/list-agents.js";
import type { OpenCodeManager } from "../../src/opencode/manager.js";
import { createSessionRecord, SessionRegistry } from "../../src/opencode/sessions.js";
import type { AgentSession } from "../../src/types/index.js";
import { createLogger } from "../../src/util/logger.js";
import { captureToolHandlers, type ToolHandler } from "../helpers/tool-handler.js";

const tempDirs: string[] = [];

async function tempDir(prefix = "co-tools-"): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  const real = await fs.promises.realpath(dir);
  tempDirs.push(real);
  return real;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })),
  );
});

function fakeContext(options: {
  manager?: Partial<OpenCodeManager>;
  session?: AgentSession;
  loadProjectConfig?: AppContext["loadProjectConfig"];
}): { ctx: AppContext; registry: SessionRegistry; logEntries: string[] } {
  const logger = createLogger({ level: "silent" });
  const logEntries: string[] = [];
  const spy = {
    level: "silent" as const,
    debug: (message: string) => logEntries.push(message),
    info: (message: string) => logEntries.push(message),
    warn: (message: string) => logEntries.push(message),
    error: (message: string) => logEntries.push(message),
  };
  const registry = new SessionRegistry(null, logger);
  if (options.session) registry.upsert(options.session);
  const ctx = {
    logger: { ...spy, child: () => spy },
    manager: options.manager ?? {},
    registry,
    globalConfig: DEFAULT_CONFIG,
    env: process.env,
    stateDir: "",
    loadProjectConfig:
      options.loadProjectConfig ?? (async () => ({ config: DEFAULT_CONFIG, sources: [] })),
  } as unknown as AppContext;
  return { ctx, registry, logEntries };
}

function textOf(result: any): string {
  return result.content?.[0]?.text ?? "";
}

function payloadOf(result: any): any {
  return JSON.parse(textOf(result));
}

function tool(register: (server: any, ctx: AppContext) => void, ctx: AppContext): ToolHandler {
  const { server, handlers } = captureToolHandlers();
  register(server, ctx);
  const handler = handlers.values().next().value;
  if (!handler) throw new Error("tool was not registered");
  return handler;
}

describe("abort_session", () => {
  it("marks the session aborted when no server is running", async () => {
    const session = createSessionRecord({
      id: "ses_local",
      cwd: "/tmp",
      agent: "deepseek-coder",
      provider: "deepseek",
      model: null,
      title: null,
    });
    const { ctx, registry } = fakeContext({
      manager: { existingClient: () => null } as unknown as Partial<OpenCodeManager>,
      session,
    });

    const result = payloadOf(await tool(registerAbortSession, ctx)({ session_id: "ses_local" }));
    expect(result.aborted).toBe(true);
    expect(result.note).toContain("No OpenCode server is running");
    expect(registry.get("ses_local")?.status).toBe("aborted");
  });

  it("interrupts the live session and reports the result", async () => {
    const session = createSessionRecord({
      id: "ses_live",
      cwd: "/tmp",
      agent: "deepseek-coder",
      provider: "deepseek",
      model: null,
      title: null,
    });
    const { ctx, registry } = fakeContext({
      manager: {
        existingClient: () => ({
          api: { session: { interrupt: async () => ({ interrupted: true }) } },
        }),
      } as unknown as Partial<OpenCodeManager>,
      session,
    });

    const result = payloadOf(await tool(registerAbortSession, ctx)({ session_id: "ses_live" }));
    expect(result.aborted).toBe(true);
    expect(registry.get("ses_live")?.status).toBe("aborted");
  });

  it("returns a structured error when the interrupt fails", async () => {
    const session = createSessionRecord({
      id: "ses_broken",
      cwd: "/tmp",
      agent: "deepseek-coder",
      provider: "deepseek",
      model: null,
      title: null,
    });
    const { ctx } = fakeContext({
      manager: {
        existingClient: () => ({
          api: {
            session: {
              interrupt: async () => {
                throw new Error("socket closed");
              },
            },
          },
        }),
      } as unknown as Partial<OpenCodeManager>,
      session,
    });

    const result = await tool(registerAbortSession, ctx)({ session_id: "ses_broken" });
    expect(result.isError).toBe(true);
    expect(payloadOf(result).error.message).toContain("socket closed");
  });
});

describe("get_session", () => {
  it("reports a stored session with no live server", async () => {
    const session = createSessionRecord({
      id: "ses_stored",
      cwd: "/tmp",
      agent: "deepseek-coder",
      provider: "deepseek",
      model: "deepseek/deepseek-flash",
      title: "work",
    });
    const { ctx } = fakeContext({
      manager: { existingClient: () => null } as unknown as Partial<OpenCodeManager>,
      session,
    });

    const result = payloadOf(await tool(registerGetSession, ctx)({ session_id: "ses_stored" }));
    expect(result.status).toBe("pending");
    expect(result.opencode).toEqual({ live: false, status: null, server_version: null });
  });

  it("reports the live status and version when a server is running", async () => {
    const session = createSessionRecord({
      id: "ses_live",
      cwd: "/tmp",
      agent: "deepseek-coder",
      provider: "deepseek",
      model: null,
      title: null,
    });
    const { ctx } = fakeContext({
      manager: {
        existingClient: () => ({
          api: {
            session: {
              get: async () => ({}),
              active: async () => ({ ses_live: { type: "idle" } }),
            },
          },
        }),
        getExistingServerVersion: () => "2.4.3",
      } as unknown as Partial<OpenCodeManager>,
      session,
    });

    const result = payloadOf(await tool(registerGetSession, ctx)({ session_id: "ses_live" }));
    expect(result.opencode).toEqual({
      live: true,
      status: "running",
      server_version: "2.4.3",
    });
  });

  it("maps a vanished OpenCode session to OPENCODE_SESSION_NOT_FOUND", async () => {
    const session = createSessionRecord({
      id: "ses_gone",
      cwd: "/tmp",
      agent: "deepseek-coder",
      provider: "deepseek",
      model: null,
      title: null,
    });
    const { ctx } = fakeContext({
      manager: {
        existingClient: () => ({
          api: {
            session: {
              get: async () => {
                throw { _tag: "SessionNotFoundError" };
              },
              active: async () => ({}),
            },
          },
        }),
        getExistingServerVersion: () => "2.4.3",
      } as unknown as Partial<OpenCodeManager>,
      session,
    });

    const result = await tool(registerGetSession, ctx)({ session_id: "ses_gone" });
    expect(result.isError).toBe(true);
    expect(payloadOf(result).error.code).toBe("OPENCODE_SESSION_NOT_FOUND");
  });

  it("degrades to a null live status when the probe fails", async () => {
    const session = createSessionRecord({
      id: "ses_flaky",
      cwd: "/tmp",
      agent: "deepseek-coder",
      provider: "deepseek",
      model: null,
      title: null,
    });
    const { ctx, logEntries } = fakeContext({
      manager: {
        existingClient: () => ({
          api: {
            session: {
              get: async () => {
                throw new Error("connection reset");
              },
              active: async () => ({}),
            },
          },
        }),
        getExistingServerVersion: () => "2.4.3",
      } as unknown as Partial<OpenCodeManager>,
      session,
    });

    const result = payloadOf(await tool(registerGetSession, ctx)({ session_id: "ses_flaky" }));
    expect(result.opencode).toEqual({ live: true, status: null, server_version: "2.4.3" });
    expect(logEntries).toContain("could not fetch live session status");
  });
});

describe("get_diff", () => {
  function sessionWithBaseline(cwd: string, withBaseline: boolean): AgentSession {
    const session = createSessionRecord({
      id: "ses_diff",
      cwd,
      agent: "deepseek-coder",
      provider: "deepseek",
      model: null,
      title: null,
      ...(withBaseline
        ? {
            baseline: {
              head: "abc123",
              stashRef: null,
              untracked: [],
              unborn: false,
            },
          }
        : {}),
    });
    return session;
  }

  it("prefers OpenCode's session diff, including patches and synthesized headers", async () => {
    const cwd = await tempDir();
    const { ctx } = fakeContext({
      manager: {
        existingClient: () => ({
          api: {
            session: {
              diff: async () => [
                {
                  file: "src/a.ts",
                  additions: 3,
                  deletions: 1,
                  status: "modified",
                  patch: "@@ patch a",
                },
                { file: "src/b.ts", additions: 2, deletions: 0, status: "added" },
              ],
            },
          },
        }),
      } as unknown as Partial<OpenCodeManager>,
      session: sessionWithBaseline(cwd, false),
    });

    const result = payloadOf(await tool(registerGetDiff, ctx)({ session_id: "ses_diff" }));
    expect(result.source).toBe("opencode");
    expect(result.files).toHaveLength(2);
    expect(result.diff).toContain("@@ patch a");
    expect(result.diff).toContain("diff --git a/src/b.ts b/src/b.ts");
    expect(result.truncated).toBe(false);
  });

  it("falls back to the git baseline when OpenCode reports nothing", async () => {
    const cwd = await tempDir();
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd });
    execFileSync("git", ["config", "user.name", "T"], { cwd });
    await fs.promises.writeFile(path.join(cwd, "file.txt"), "one\n");
    execFileSync("git", ["add", "."], { cwd });
    execFileSync("git", ["commit", "-qm", "init"], { cwd });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd }).toString().trim();
    await fs.promises.writeFile(path.join(cwd, "file.txt"), "two\n");

    const { ctx } = fakeContext({
      manager: {
        existingClient: () => ({ api: { session: { diff: async () => [] } } }),
      } as unknown as Partial<OpenCodeManager>,
      session: sessionWithBaseline(cwd, true),
    });
    const { registry } = { registry: ctx.registry };
    registry.update("ses_diff", {
      baseline: { head, stashRef: null, untracked: [], unborn: false },
    });

    const result = payloadOf(await tool(registerGetDiff, ctx)({ session_id: "ses_diff" }));
    expect(result.source).toBe("git");
    expect(result.files[0].file).toBe("file.txt");
  });

  it("reports DIFF_UNAVAILABLE when neither source knows the session", async () => {
    const cwd = await tempDir();
    const { ctx } = fakeContext({
      manager: {
        existingClient: () => ({
          api: {
            session: {
              diff: async () => {
                throw new Error("boom");
              },
            },
          },
        }),
      } as unknown as Partial<OpenCodeManager>,
      session: sessionWithBaseline(cwd, false),
    });

    const result = await tool(registerGetDiff, ctx)({ session_id: "ses_diff" });
    expect(result.isError).toBe(true);
    expect(payloadOf(result).error.code).toBe("DIFF_UNAVAILABLE");
  });
});

describe("list_agents", () => {
  it("falls back to the global config when the workspace cannot be resolved", async () => {
    const { ctx } = fakeContext({});
    const result = payloadOf(
      await tool(
        registerListAgents,
        ctx,
      )({
        cwd: path.join(os.tmpdir(), `missing-${Date.now()}`),
      }),
    );
    expect(result.default_agent).toBe(DEFAULT_CONFIG.defaults.agent);
    expect(Array.isArray(result.agents)).toBe(true);
  });

  it("returns a structured error for unreadable project agents", async () => {
    const cwd = await tempDir();
    const agentsDir = path.join(cwd, ".claude-opencode", "agents");
    await fs.promises.mkdir(agentsDir, { recursive: true });
    await fs.promises.writeFile(path.join(agentsDir, "broken.md"), "---\n: : :\n---\nbody");
    const { ctx } = fakeContext({});

    const result = await tool(registerListAgents, ctx)({ cwd });
    expect(result.isError).toBe(true);
    expect(payloadOf(result).error.code).toBe("CONFIG_INVALID");
  });

  it("falls back to the global config when project config loading also fails", async () => {
    const { ctx } = fakeContext({
      loadProjectConfig: async () => {
        throw new Error("config unreadable");
      },
    });
    const result = payloadOf(
      await tool(
        registerListAgents,
        ctx,
      )({
        cwd: path.join(os.tmpdir(), `missing-${Date.now()}`),
      }),
    );
    expect(result.default_provider).toBe(DEFAULT_CONFIG.defaults.provider);
  });
});
