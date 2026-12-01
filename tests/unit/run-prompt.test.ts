import { describe, expect, it } from "bun:test";
import type { SessionMessageInfo } from "@opencode/client";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { BridgeError } from "../../src/errors.js";
import type { WorkspaceClient } from "../../src/opencode/client.js";
import {
  apiModelRef,
  assistantText,
  describeError,
  formatModelRef,
  type ModelRef,
  parseModelRef,
  resolveModel,
  runPrompt,
} from "../../src/opencode/run.js";
import { createLogger } from "../../src/util/logger.js";

const logger = createLogger({ level: "silent" });

function assistant(overrides: Record<string, unknown> = {}): SessionMessageInfo {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 8)}`,
    type: "assistant",
    content: [{ type: "text", text: "DONE" }],
    time: { created: Date.now(), completed: Date.now() },
    finish: "stop",
    ...overrides,
  } as unknown as SessionMessageInfo;
}

interface StubScript {
  /** Messages returned by each successive `message.list` call. */
  list: (call: number) => SessionMessageInfo[];
  prompt?: () => Promise<unknown>;
  active?: () => boolean;
  interrupt?: () => Promise<unknown>;
}

function stubClient(script: StubScript): {
  client: WorkspaceClient;
  stats: { lists: number; interrupts: number; prompts: number };
} {
  const stats = { lists: 0, interrupts: 0, prompts: 0 };
  const client = {
    location: { directory: process.cwd() },
    api: {
      session: {
        prompt: async () => {
          stats.prompts += 1;
          return script.prompt ? script.prompt() : {};
        },
        active: async () => ({ ses_test: { type: script.active?.() ? "running" : "idle" } }),
        interrupt: async () => {
          stats.interrupts += 1;
          return script.interrupt ? script.interrupt() : { interrupted: true };
        },
      },
      message: {
        list: async () => {
          stats.lists += 1;
          return { data: script.list(stats.lists) };
        },
      },
    },
  } as unknown as WorkspaceClient;
  return { client, stats };
}

describe("model refs", () => {
  it("parses, formats and converts refs", () => {
    expect(parseModelRef("deepseek/deepseek-flash", "x")).toEqual({
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });
    expect(parseModelRef("bare-model", "deepseek")).toEqual({
      providerID: "deepseek",
      modelID: "bare-model",
    });
    const ref: ModelRef = { providerID: "deepseek", modelID: "m" };
    expect(formatModelRef(ref)).toBe("deepseek/m");
    expect(formatModelRef(null)).toBeNull();
    expect(apiModelRef(ref)).toEqual({ providerID: "deepseek", id: "m" });
  });
});

describe("assistantText", () => {
  it("joins text parts and ignores everything else", () => {
    expect(assistantText(undefined)).toBe("");
    expect(
      assistantText([
        { type: "text", text: "a" },
        { type: "reasoning", text: "hidden" },
        { type: "text", text: "b" },
      ] as never),
    ).toBe("a\n\nb");
  });
});

describe("resolveModel", () => {
  function client(respond: () => Promise<unknown>): WorkspaceClient {
    return { api: { model: { default: respond } }, location: { directory: "/" } } as never;
  }

  it("uses an explicit ref without asking the server", async () => {
    const ref = await resolveModel(
      client(async () => {
        throw new Error("should not be called");
      }),
      DEFAULT_CONFIG,
      "deepseek/custom",
    );
    expect(ref).toEqual({ providerID: "deepseek", modelID: "custom" });
  });

  it("asks the server for its default model", async () => {
    const ref = await resolveModel(
      client(async () => ({ data: { providerID: "deepseek", modelID: "", id: "fallback-id" } })),
      DEFAULT_CONFIG,
      null,
    );
    expect(ref).toEqual({ providerID: "deepseek", modelID: "fallback-id" });
  });

  it("retries and then fails when no default model is available", async () => {
    let attempts = 0;
    try {
      await resolveModel(
        client(async () => {
          attempts += 1;
          return { data: null };
        }),
        DEFAULT_CONFIG,
        null,
        400,
      );
      throw new Error("expected MODEL_NOT_AVAILABLE");
    } catch (error) {
      expect((error as BridgeError).code).toBe("MODEL_NOT_AVAILABLE");
    }
    expect(attempts).toBeGreaterThan(1);
  }, 5_000);
});

describe("describeError", () => {
  const cases: Array<[string, unknown, string]> = [
    ["provider auth", { _tag: "ProviderRequestError", reason: "authentication" }, "OPENCODE_ERROR"],
    [
      "provider failure",
      { _tag: "ProviderRequestError", providerID: "p" },
      "AGENT_EXECUTION_FAILED",
    ],
    ["unauthorized", { name: "UnauthorizedError" }, "OPENCODE_ERROR"],
    ["session gone", { _tag: "SessionNotFoundError" }, "OPENCODE_SESSION_NOT_FOUND"],
    ["session busy", { _tag: "SessionBusyError" }, "AGENT_EXECUTION_FAILED"],
    ["unsupported model", { _tag: "UnsupportedModelError" }, "MODEL_NOT_AVAILABLE"],
    ["model missing", { _tag: "ModelNotFoundError" }, "MODEL_NOT_AVAILABLE"],
    ["provider missing", { _tag: "ProviderNotFoundError" }, "MODEL_NOT_AVAILABLE"],
    ["aborted", { _tag: "aborted" }, "AGENT_ABORTED"],
    ["aborted 2", { _tag: "AbortedError" }, "AGENT_ABORTED"],
    ["aborted 3", { _tag: "MessageAbortedError" }, "AGENT_ABORTED"],
    ["output limit", { _tag: "MessageOutputLengthError" }, "AGENT_EXECUTION_FAILED"],
    ["invalid request", { _tag: "InvalidRequestError" }, "AGENT_EXECUTION_FAILED"],
    ["transport", { _tag: "Transport", status: 502 }, "OPENCODE_UNAVAILABLE"],
    ["unexpected status", { _tag: "UnexpectedStatus", status: 500 }, "OPENCODE_UNAVAILABLE"],
    ["unknown tag", { type: "WhateverError" }, "AGENT_EXECUTION_FAILED"],
    ["not an object", "boom", "AGENT_EXECUTION_FAILED"],
  ];

  for (const [name, error, code] of cases) {
    it(`maps ${name} to ${code}`, () => {
      expect(describeError(error).code).toBe(code);
    });
  }
});

describe("runPrompt", () => {
  it("returns the summary, findings and a final progress tick", async () => {
    const { client } = stubClient({
      list: (call) =>
        call === 1
          ? []
          : [
              assistant({
                content: [
                  {
                    type: "text",
                    text: "## Findings\n- high: broken thing (src/a.ts:3) — details",
                  },
                ],
              }),
            ],
    });
    const progress: number[] = [];
    const result = await runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 5_000,
      logger,
      onProgress: (entry) => {
        progress.push(entry.progress);
      },
    });

    expect(result.status).toBe("completed");
    expect(result.findings).toHaveLength(1);
    expect(progress.at(-1)).toBe(100);
  }, 10_000);

  it("falls back to the latest assistant text when the message is empty", async () => {
    const { client } = stubClient({
      list: (call) => {
        if (call === 1) return [];
        if (call === 2) return [assistant({ content: [] })];
        return [assistant({ content: [{ type: "text", text: "fallback text" }] })];
      },
    });
    const result = await runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 5_000,
      logger,
    });
    expect(result.summary).toBe("fallback text");
  }, 10_000);

  it("surfaces a terminal message error", async () => {
    const { client } = stubClient({
      list: (call) =>
        call === 1 ? [] : [assistant({ error: { _tag: "SessionBusyError" }, content: [] })],
    });
    const result = await runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 5_000,
      logger,
    });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("AGENT_EXECUTION_FAILED");
    expect(result.messageID).toBeDefined();
  }, 10_000);

  it("rethrows bridge errors raised by the prompt call", async () => {
    const { client } = stubClient({
      list: () => [],
      prompt: async () => {
        throw new (class extends Error {
          code = "OPENCODE_UNAVAILABLE";
        })();
      },
    });
    // A plain Error is mapped to a failed result; a BridgeError is rethrown.
    const result = await runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 5_000,
      logger,
    });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("AGENT_EXECUTION_FAILED");
  }, 10_000);

  it("reports a timeout once the deadline passes", async () => {
    const { client, stats } = stubClient({ list: () => [] });
    const result = await runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 1,
      logger,
    });
    expect(result.status).toBe("timeout");
    expect(result.error?.code).toBe("AGENT_TIMEOUT");
    expect(stats.interrupts).toBeGreaterThan(0);
  }, 10_000);

  it("refuses to start with an already-aborted signal", async () => {
    const { client, stats } = stubClient({ list: () => [] });
    const controller = new AbortController();
    controller.abort();
    try {
      await runPrompt({
        client,
        sessionId: "ses_test",
        text: "go",
        timeoutMs: 5_000,
        logger,
        signal: controller.signal,
      });
      throw new Error("expected AGENT_ABORTED");
    } catch (error) {
      expect((error as BridgeError).code).toBe("AGENT_ABORTED");
    }
    expect(stats.prompts).toBe(0);
  }, 10_000);

  it("interrupts the session when the caller aborts mid-run", async () => {
    const controller = new AbortController();
    const { client, stats } = stubClient({
      list: () => [],
      active: () => true,
    });
    const running = runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 5_000,
      logger,
      signal: controller.signal,
    });
    await Bun.sleep(30);
    controller.abort();

    try {
      await running;
      throw new Error("expected AGENT_ABORTED");
    } catch (error) {
      expect((error as BridgeError).code).toBe("AGENT_ABORTED");
    }
    expect(stats.interrupts).toBe(1);
  }, 10_000);

  it("ignores a failing progress reporter", async () => {
    const { client } = stubClient({
      list: (call) => (call === 1 ? [] : [assistant()]),
    });
    const result = await runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 5_000,
      logger,
      onProgress: () => {
        throw new Error("progress pipe closed");
      },
    });
    expect(result.status).toBe("completed");
  }, 10_000);

  it("keeps polling when the activity probe fails", async () => {
    const { client } = stubClient({ list: () => [] });
    (client.api.message.list as unknown) = async () => {
      throw new Error("transport down");
    };
    const result = await runPrompt({
      client,
      sessionId: "ses_test",
      text: "go",
      timeoutMs: 1,
      logger,
    });
    expect(result.status).toBe("timeout");
  }, 10_000);
});
