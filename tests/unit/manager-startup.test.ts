import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeConfigSchema } from "../../src/config/config.js";
import { BridgeError } from "../../src/errors.js";
import { OpenCodeManager } from "../../src/opencode/manager.js";
import { createLogger } from "../../src/util/logger.js";

const tempDirs: string[] = [];
const logger = createLogger({ level: "silent" });

async function tempDir(prefix = "co-manager-"): Promise<string> {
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

/** Write an executable stub that stands in for the OpenCode binary. */
async function stubBinary(contents: string): Promise<string> {
  const dir = await tempDir("co-bin-");
  const file = path.join(dir, "opencode-stub");
  await fs.promises.writeFile(
    file,
    ["#!/bin/sh", 'if [ "$1" = "--version" ]; then echo "2.4.3"; exit 0; fi', contents, ""].join(
      "\n",
    ),
  );
  await fs.promises.chmod(file, 0o755);
  return file;
}

function config(overrides: Record<string, unknown> = {}) {
  return BridgeConfigSchema.parse({
    opencode: { autoStart: true, port: 0, ...overrides },
  });
}

function managerFor(binary: string | null): OpenCodeManager {
  return new OpenCodeManager({
    logger,
    env: {},
    ...(binary ? { binaryOptions: { configured: binary } } : {}),
  });
}

async function ensureError(
  manager: OpenCodeManager,
  cwd: string,
  overrides: Record<string, unknown> = {},
) {
  try {
    await manager.ensure({ cwd, config: config(overrides), agentConfig: {} });
    throw new Error("expected ensure() to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    return error as BridgeError;
  }
}

describe("OpenCodeManager startup failures", () => {
  it("reports a binary that cannot be launched", async () => {
    const cwd = await tempDir();
    const error = await ensureError(managerFor("/definitely/not/here/opencode"), cwd);
    expect(error.code).toBe("OPENCODE_NOT_AVAILABLE");
  }, 20_000);

  it("reports a child that exits during startup", async () => {
    const cwd = await tempDir();
    const binary = await stubBinary("echo 'boom' >&2\nexit 3");
    const error = await ensureError(managerFor(binary), cwd);
    expect(error.code).toBe("OPENCODE_UNAVAILABLE");
    expect(error.message).toContain("exited during startup");
  }, 20_000);

  it("reports an unparsable server URL", async () => {
    const cwd = await tempDir();
    const binary = await stubBinary("echo 'server listening on nonsense'\nsleep 5");
    const error = await ensureError(managerFor(binary), cwd);
    expect(error.code).toBe("OPENCODE_ERROR");
    expect(error.message).toContain("Could not parse server URL");
  }, 20_000);

  it("times out when the child never announces a server", async () => {
    const cwd = await tempDir();
    const binary = await stubBinary("sleep 5");
    const error = await ensureError(managerFor(binary), cwd, { startupTimeout: 100 });
    expect(error.code).toBe("OPENCODE_START_TIMEOUT");
  }, 20_000);

  it("refuses new work once shutting down", async () => {
    const cwd = await tempDir();
    const manager = managerFor("/definitely/not/here/opencode");
    await manager.stopAll();
    const error = await ensureError(manager, cwd);
    expect(error.code).toBe("OPENCODE_UNAVAILABLE");
  });
});

describe("OpenCodeManager introspection", () => {
  it("reports status for an empty manager", () => {
    const manager = managerFor(null);
    expect(manager.getStatus()).toEqual([]);
    expect(manager.getRunningServerKeys()).toEqual([]);
    expect(manager.isDead("local:/tmp")).toBe(true);
    expect(manager.existingClient("/tmp")).toBeNull();
    expect(() => manager.killAllSync()).not.toThrow();
    expect(manager.resolveAuth(config({ password: "secret" }))).toEqual({
      username: "opencode",
      password: "secret",
    });
    expect(manager.resolveAuth(config())).toBeNull();
  });
});
