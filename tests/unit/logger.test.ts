import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLogger, defaultLogFile, stateDirectory } from "../../src/util/logger.js";

function captureStderr(run: () => void): string {
  const writes: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    run();
  } finally {
    process.stderr.write = original;
  }
  return writes.join("");
}

describe("logger redaction", () => {
  it("redacts credential-looking field names", () => {
    const output = captureStderr(() => {
      const logger = createLogger({ level: "info" });
      logger.info("auth", {
        password: "hunter2",
        OPENCODE_SERVER_PASSWORD: "secret-value",
        apiKey: "sk-live-123",
        authorization: "Basic abc",
        token: "tok_123",
        private_key: "pem",
        normal: "visible",
      });
    });
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("secret-value");
    expect(output).not.toContain("sk-live-123");
    expect(output).not.toContain("tok_123");
    expect(output).toContain("[redacted]");
    expect(output).toContain("normal=visible");
  });

  it("applies to child bindings and messages", () => {
    const output = captureStderr(() => {
      const logger = createLogger({ level: "debug" }).child({ api_key: "abc123" });
      logger.debug("started");
    });
    expect(output).not.toContain("abc123");
    expect(output).toContain("[redacted]");
  });

  it("respects the silent level", () => {
    const output = captureStderr(() => {
      const logger = createLogger({ level: "silent" });
      logger.error("should not appear");
    });
    expect(output).toBe("");
  });
});

describe("logger file output", () => {
  it("rotates the log file once it exceeds the size cap", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "co-log-"));
    try {
      const file = path.join(dir, "logs", "bridge.log");
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, "x".repeat(5 * 1024 * 1024 + 1));

      const logger = createLogger({ level: "info", file });
      logger.info("after rotation");

      const rotated = await fs.promises
        .stat(`${file}.1`)
        .then(() => true)
        .catch(() => false);
      expect(rotated).toBe(true);
      expect(await fs.promises.readFile(file, "utf8")).toContain("after rotation");
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves the state directory from the environment", () => {
    const previous = process.env.CLAUDE_OPENCODE_STATE_DIR;
    process.env.CLAUDE_OPENCODE_STATE_DIR = "relative-state";
    try {
      expect(stateDirectory()).toBe(path.resolve("relative-state"));
      expect(defaultLogFile()).toBe(path.join(path.resolve("relative-state"), "bridge.log"));
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_OPENCODE_STATE_DIR;
      else process.env.CLAUDE_OPENCODE_STATE_DIR = previous;
    }
  });

  it("falls back to the home state directory without an override", () => {
    const previous = process.env.CLAUDE_OPENCODE_STATE_DIR;
    delete process.env.CLAUDE_OPENCODE_STATE_DIR;
    try {
      expect(defaultLogFile()).toBe(
        path.join(os.homedir(), ".local", "state", "claude-opencode-mcp", "bridge.log"),
      );
    } finally {
      if (previous !== undefined) process.env.CLAUDE_OPENCODE_STATE_DIR = previous;
    }
  });
});
