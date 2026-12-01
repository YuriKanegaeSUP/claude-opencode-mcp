import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSessionRecord, SessionRegistry } from "../../src/opencode/sessions.js";
import type { AgentSession } from "../../src/types/index.js";
import { createLogger } from "../../src/util/logger.js";

const tempDirs: string[] = [];

async function tempDir(prefix = "co-registry-"): Promise<string> {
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

function session(id: string, overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    ...createSessionRecord({
      id,
      cwd: "/tmp",
      agent: "a",
      provider: null,
      model: null,
      title: null,
    }),
    ...overrides,
  };
}

function writeRegistry(file: string, payload: unknown): Promise<void> {
  return fs.promises.writeFile(file, JSON.stringify(payload));
}

describe("SessionRegistry loading", () => {
  it("starts empty and warns when the file is not valid JSON", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "sessions.json");
    await fs.promises.writeFile(file, "{not json");
    const warnings: string[] = [];
    const registry = new SessionRegistry(file, {
      ...logger,
      warn: (message: string) => warnings.push(message),
      child: () => logger,
    } as never);
    expect(registry.list()).toEqual([]);
    expect(warnings[0]).toContain("failed to read session registry");
  });

  it("ignores files with an unknown version or malformed payload", async () => {
    const dir = await tempDir();
    const v2 = path.join(dir, "v2.json");
    await writeRegistry(v2, { version: 2, sessions: [session("a")] });
    expect(new SessionRegistry(v2, logger).list()).toEqual([]);

    const malformed = path.join(dir, "malformed.json");
    await writeRegistry(malformed, { version: 1, sessions: "nope" });
    expect(new SessionRegistry(malformed, logger).list()).toEqual([]);
  });

  it("drops expired sessions and fails stale running ones", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "sessions.json");
    const now = Date.now();
    await writeRegistry(file, {
      version: 1,
      sessions: [
        session("fresh", { updatedAt: new Date(now).toISOString() }),
        session("expired", { updatedAt: new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString() }),
        session("stale-running", {
          status: "running",
          updatedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
        }),
        { id: "", status: "running" },
      ],
    });

    const registry = new SessionRegistry(file, logger);
    expect(registry.list().map((entry) => entry.id)).toEqual(["fresh", "stale-running"]);
    const stale = registry.get("stale-running");
    expect(stale?.status).toBe("failed");
    expect(stale?.lastError?.code).toBe("BRIDGE_RESTARTED");
  });

  it("works without a backing file", () => {
    const registry = new SessionRegistry(null, logger);
    registry.upsert(session("a"));
    expect(registry.get("a")?.id).toBe("a");
    expect(registry.delete("a")).toBe(true);
  });
});

describe("SessionRegistry mutations", () => {
  it("persists, updates and deletes sessions", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "sessions.json");
    const registry = new SessionRegistry(file, logger);

    registry.upsert(session("a"));
    const updated = registry.setStatus("a", "running");
    expect(updated?.status).toBe("running");
    expect(registry.update("missing", { status: "failed" })).toBeNull();

    const reloaded = new SessionRegistry(file, logger);
    expect(reloaded.get("a")?.status).toBe("running");

    expect(registry.delete("missing")).toBe(false);
    expect(registry.delete("a")).toBe(true);
    expect(new SessionRegistry(file, logger).get("a")).toBeNull();
  });

  it("keeps the newest copy of a session when merging with disk", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "sessions.json");
    const older = session("shared", { updatedAt: "2020-01-01T00:00:00.000Z" });
    await writeRegistry(file, { version: 1, sessions: [older] });

    const registry = new SessionRegistry(file, logger);
    registry.upsert(
      session("shared", { updatedAt: "2030-01-01T00:00:00.000Z", status: "completed" }),
    );
    registry.upsert(session("local"));

    const onDisk = JSON.parse(await fs.promises.readFile(file, "utf8"));
    const shared = onDisk.sessions.find((entry: AgentSession) => entry.id === "shared");
    expect(shared.status).toBe("completed");
    expect(onDisk.sessions).toHaveLength(2);
  });

  it("sorts by recent activity and filters by directory", async () => {
    const registry = new SessionRegistry(null, logger);
    registry.upsert(session("old", { cwd: "/tmp/a", updatedAt: "2020-01-01T00:00:00.000Z" }));
    registry.upsert(session("new", { cwd: "/tmp/a", updatedAt: "2030-01-01T00:00:00.000Z" }));
    registry.upsert(session("other", { cwd: "/tmp/b", updatedAt: "2025-01-01T00:00:00.000Z" }));

    expect(registry.list().map((entry) => entry.id)).toEqual(["new", "other", "old"]);
    expect(registry.findByDirectory("/tmp/a").map((entry) => entry.id)).toEqual(["new", "old"]);
  });

  it("caps the persisted registry at 500 sessions", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "sessions.json");
    const registry = new SessionRegistry(file, logger);
    const now = Date.now();
    for (let index = 0; index < 505; index += 1) {
      registry.upsert(
        session(`ses_${index}`, {
          updatedAt: new Date(now + index * 1000).toISOString(),
        }),
      );
    }
    const onDisk = JSON.parse(await fs.promises.readFile(file, "utf8"));
    expect(onDisk.sessions).toHaveLength(500);
    expect(onDisk.sessions[0].id).toBe("ses_504");
  });
});
