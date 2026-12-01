import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { BridgeError } from "../../src/errors.js";
import type { AppContext } from "../../src/mcp/execute.js";
import { createDelegatedSession, defaultSessionTitle } from "../../src/mcp/session-utils.js";
import type { OpenCodeManager } from "../../src/opencode/manager.js";
import { SessionRegistry } from "../../src/opencode/sessions.js";
import type { PreparedRun } from "../../src/opencode/setup.js";
import { createLogger } from "../../src/util/logger.js";

const tempDirs: string[] = [];

async function tempDir(prefix = "co-session-"): Promise<string> {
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

function fakeContext(): AppContext {
  const logger = createLogger({ level: "silent" });
  return {
    logger,
    manager: {} as OpenCodeManager,
    registry: new SessionRegistry(null, logger),
    globalConfig: DEFAULT_CONFIG,
    env: process.env,
    stateDir: "",
  } as AppContext;
}

function preparedRun(
  cwd: string,
  create: (...args: unknown[]) => Promise<unknown>,
  overrides: Partial<PreparedRun> = {},
): PreparedRun {
  return {
    workspace: { cwd, requestedPath: cwd, readOnly: false },
    config: DEFAULT_CONFIG,
    definitions: [],
    definition: { name: "deepseek-coder" } as PreparedRun["definition"],
    baseAgentName: "deepseek-coder",
    capabilities: { readOnly: false, canEdit: true, canRunBash: true },
    client: { api: { session: { create } } } as unknown as PreparedRun["client"],
    serverKey: "server",
    model: null,
    modelString: null,
    ...overrides,
  };
}

describe("defaultSessionTitle", () => {
  it("collapses whitespace and truncates long tasks", () => {
    expect(defaultSessionTitle("deepseek-coder", "  fix   the bug  ")).toBe(
      "deepseek-coder: fix the bug",
    );
    expect(defaultSessionTitle("deepseek-coder", "   ")).toBe("deepseek-coder: delegated task");
    const long = defaultSessionTitle("deepseek-coder", "x".repeat(80));
    expect(long).toBe(`deepseek-coder: ${"x".repeat(57)}…`);
  });
});

describe("createDelegatedSession", () => {
  it("registers the session with its git baseline", async () => {
    const cwd = await tempDir();
    execFileSync("git", ["init", "-q"], { cwd });
    const ctx = fakeContext();
    const prepared = preparedRun(cwd, async () => ({
      id: "ses_ok",
      location: { directory: cwd },
    }));

    const session = await createDelegatedSession(ctx, prepared, "  review the diff  ");

    expect(session.id).toBe("ses_ok");
    expect(session.title).toBe("review the diff");
    expect(session.canEdit).toBe(true);
    expect(session.canRunBash).toBe(true);
    expect(session.baseline?.unborn).toBe(true);
    expect(ctx.registry.get("ses_ok")).toEqual(session);
  });

  it("records the prompt agent when a permission variant is used", async () => {
    const cwd = await tempDir();
    const ctx = fakeContext();
    const prepared = preparedRun(cwd, async () => ({ id: "ses_variant" }), {
      definition: { name: "deepseek-coder+edit" } as PreparedRun["definition"],
      baseAgentName: "deepseek-coder",
    });

    const session = await createDelegatedSession(ctx, prepared, null);
    expect(session.agent).toBe("deepseek-coder");
    expect(session.promptAgent).toBe("deepseek-coder+edit");
    expect(session.title).toBeNull();
  });

  it("refuses a session created in a different directory", async () => {
    const cwd = await tempDir();
    const other = await tempDir();
    const ctx = fakeContext();
    const prepared = preparedRun(cwd, async () => ({
      id: "ses_mismatch",
      location: { directory: other },
    }));

    try {
      await createDelegatedSession(ctx, prepared, null);
      throw new Error("expected a WORKSPACE_MISMATCH error");
    } catch (error) {
      expect((error as BridgeError).code).toBe("WORKSPACE_MISMATCH");
    }
    expect(ctx.registry.get("ses_mismatch")).toBeNull();
  });

  it("compares the served directory even when it no longer exists", async () => {
    const cwd = await tempDir();
    const ctx = fakeContext();
    const gone = path.join(cwd, "deleted-workspace");
    const prepared = preparedRun(cwd, async () => ({
      id: "ses_gone",
      location: { directory: gone },
    }));

    try {
      await createDelegatedSession(ctx, prepared, null);
      throw new Error("expected a WORKSPACE_MISMATCH error");
    } catch (error) {
      expect((error as BridgeError).code).toBe("WORKSPACE_MISMATCH");
      expect((error as BridgeError).message).toContain(gone);
    }
  });

  it("maps transport failures onto OPENCODE_UNAVAILABLE", async () => {
    const cwd = await tempDir();
    const ctx = fakeContext();
    const prepared = preparedRun(cwd, async () => {
      throw new Error("connection refused");
    });

    try {
      await createDelegatedSession(ctx, prepared, null);
      throw new Error("expected an OPENCODE_UNAVAILABLE error");
    } catch (error) {
      expect((error as BridgeError).code).toBe("OPENCODE_UNAVAILABLE");
      expect((error as BridgeError).retryable).toBe(true);
    }
  });
});
