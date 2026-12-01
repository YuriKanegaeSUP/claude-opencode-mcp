import { afterEach, describe, expect, it } from "bun:test";
import { PermissionWatcher } from "../../src/opencode/permission-watcher.js";
import { createLogger } from "../../src/util/logger.js";
import { FakeOpenCode } from "../helpers/fake-opencode.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createSession(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/session`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from("opencode:pw").toString("base64")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ location: { directory: "/tmp" }, agent: "deepseek-researcher" }),
  });
  const body = (await response.json()) as { data: { id: string } };
  return body.data.id;
}

describe("PermissionWatcher", () => {
  it("rejects permission.asked events for active sessions over the V2 API", async () => {
    const fake = new FakeOpenCode({ password: "pw" });
    const baseUrl = await fake.listen();
    const watcher = new PermissionWatcher(
      baseUrl,
      { username: "opencode", password: "pw" },
      createLogger({ level: "silent" }),
    );
    cleanups.push(async () => {
      await watcher.stop();
      await fake.close();
    });

    const sessionId = await createSession(baseUrl);
    watcher.activate(sessionId);

    for (let attempt = 0; attempt < 20 && fake.permissionReplies.length === 0; attempt += 1) {
      fake.emitPermission(sessionId, "perm_1");
      await delay(100);
    }

    expect(fake.permissionReplies).toEqual([
      { sessionID: sessionId, requestID: "perm_1", decision: "reject" },
    ]);
  });

  it("ignores permission requests for sessions it is not tracking", async () => {
    const fake = new FakeOpenCode({ password: "pw" });
    const baseUrl = await fake.listen();
    const watcher = new PermissionWatcher(
      baseUrl,
      { username: "opencode", password: "pw" },
      createLogger({ level: "silent" }),
    );
    cleanups.push(async () => {
      await watcher.stop();
      await fake.close();
    });

    const sessionId = await createSession(baseUrl);
    watcher.activate(sessionId);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      fake.emitPermission("ses_other", "perm_2");
      await delay(50);
    }

    expect(fake.permissionReplies).toHaveLength(0);
  });
});
