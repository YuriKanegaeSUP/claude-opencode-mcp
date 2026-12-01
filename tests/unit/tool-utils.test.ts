import { describe, expect, it } from "bun:test";
import { BridgeError } from "../../src/errors.js";
import {
  createProgressReporter,
  errorResult,
  jsonResult,
  type ToolExtra,
} from "../../src/mcp/tool-utils.js";
import type { Logger } from "../../src/util/logger.js";

function fakeLogger(): Logger & { debugMessages: string[] } {
  const debugMessages: string[] = [];
  const logger: Logger & { debugMessages: string[] } = {
    level: "debug",
    debugMessages,
    debug: (message: string) => {
      debugMessages.push(message);
    },
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  return logger;
}

interface FakeExtra {
  extra: ToolExtra;
  notifications: Array<{ method: string; params?: Record<string, unknown> }>;
}

function fakeExtra(options: { progressToken?: string | null; failing?: boolean } = {}): FakeExtra {
  const notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const extra = {
    _meta: options.progressToken ? { progressToken: options.progressToken } : undefined,
    sendNotification: async (notification: {
      method: string;
      params?: Record<string, unknown>;
    }) => {
      if (options.failing) throw new Error("transport closed");
      notifications.push(notification);
      return undefined;
    },
  } as unknown as ToolExtra;
  return { extra, notifications };
}

describe("jsonResult", () => {
  it("returns structured content for plain objects", () => {
    const result = jsonResult({ status: "completed" });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      status: "completed",
    });
    expect(result.structuredContent).toEqual({ status: "completed" });
    expect(result.isError).toBeUndefined();
  });

  it("skips structured content for arrays and primitives", () => {
    for (const value of [[1, 2], "text", 42, null]) {
      const result = jsonResult(value);
      expect(result.structuredContent).toBeUndefined();
    }
    expect(jsonResult(null).content).toHaveLength(1);
  });

  it("marks errors when asked", () => {
    expect(jsonResult({ bad: true }, { isError: true }).isError).toBe(true);
  });
});

describe("errorResult", () => {
  it("serializes bridge errors with the request id", () => {
    const result = errorResult(new BridgeError("INVALID_PATH", "nope"), "req_123");
    const payload = JSON.parse((result.content[0] as { text: string }).text);
    expect(payload.error.code).toBe("INVALID_PATH");
    expect(payload.error.request_id).toBe("req_123");
    expect(result.isError).toBe(true);
  });

  it("wraps unknown errors as INTERNAL_ERROR", () => {
    const payload = JSON.parse(
      ((errorResult(new Error("boom")).content[0] as { text: string }).text ?? "{}").trim(),
    );
    expect(payload.error.code).toBe("INTERNAL_ERROR");
    expect(payload.error.message).toBe("boom");
  });
});

describe("createProgressReporter", () => {
  it("is disabled without a progress token", () => {
    const { extra } = fakeExtra();
    expect(createProgressReporter(extra, fakeLogger(), "req_1")).toBeUndefined();
  });

  it("throttles progress notifications between ticks", async () => {
    const { extra, notifications } = fakeExtra({ progressToken: "tok" });
    const report = createProgressReporter(extra, fakeLogger(), "req_1");
    expect(report).toBeDefined();

    await report?.({ progress: 10, message: "working" } as never);
    await report?.({ progress: 20, message: "still working" } as never);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.method).toBe("notifications/progress");
    expect(notifications[0]?.params?.progressToken).toBe("tok");
  });

  it("always sends the final progress", async () => {
    const { extra, notifications } = fakeExtra({ progressToken: "tok" });
    const report = createProgressReporter(extra, fakeLogger(), "req_1");
    await report?.({ progress: 40 } as never);
    await report?.({ progress: 100, total: 100 } as never);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]?.params).toMatchObject({ progress: 100, total: 100 });
  });

  it("logs instead of throwing when the notification fails", async () => {
    const logger = fakeLogger();
    const { extra } = fakeExtra({ progressToken: "tok", failing: true });
    const report = createProgressReporter(extra, logger, "req_1");
    await report?.({ progress: 100 } as never);
    expect(logger.debugMessages).toContain("failed to send progress notification");
  });
});
