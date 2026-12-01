import { describe, expect, it } from "bun:test";
import type { SessionMessageInfo } from "@opencode/client";
import {
  parseStatusMarker,
  permissionDenials,
  resolveTaskStatus,
} from "../../src/opencode/task-status.js";
import type { PermissionDenial } from "../../src/types/index.js";

const readOnly = { readOnly: true, canEdit: false, canRunBash: false };
const coder = { readOnly: false, canEdit: true, canRunBash: true };

function failedTool(name: string, error: { type: string; message: string }) {
  return {
    type: "assistant",
    content: [
      { type: "tool", id: `tool_${name}`, name, state: { status: "error", input: {}, error } },
    ],
  } as unknown as SessionMessageInfo;
}

describe("parseStatusMarker", () => {
  it("reads the last known marker", () => {
    expect(parseStatusMarker("STATUS: in_progress\nmore\n**STATUS:** `completed`")).toBe(
      "completed",
    );
    expect(parseStatusMarker("Done.\nstatus: awaiting_input")).toBe("awaiting_input");
  });

  it("ignores missing, unknown and bridge-only values", () => {
    expect(parseStatusMarker("All done.")).toBeNull();
    expect(parseStatusMarker("STATUS: aborted")).toBeNull();
    expect(parseStatusMarker("STATUS: great")).toBeNull();
  });
});

describe("permissionDenials", () => {
  it("collects blocked and declined tool calls only", () => {
    const denials = permissionDenials([
      failedTool("write", { type: "Permission.BlockedError", message: "Permission denied: edit" }),
      failedTool("bash", { type: "Permission.DeclinedError", message: "declined" }),
      failedTool("read", { type: "FileSystem.NotFoundError", message: "missing" }),
    ]);
    expect([...denials.values()]).toEqual([
      { tool: "write", action: "edit", declined: false },
      { tool: "bash", declined: true },
    ]);
  });
});

describe("resolveTaskStatus", () => {
  const ok = (summary: string, denials = [] as PermissionDenial[]) =>
    ({ status: "completed", summary, denials }) as const;
  const editDenied = [{ tool: "edit", action: "edit", declined: false }];
  const envDenied = [{ tool: "read", action: "read", declined: false }];

  it("maps bridge outcomes", () => {
    expect(resolveTaskStatus({ status: "timeout", summary: "" }, coder)).toBe("timed_out");
    expect(resolveTaskStatus({ status: "failed", summary: "STATUS: completed" }, coder)).toBe(
      "failed",
    );
  });

  it("uses the marker, or unknown without one", () => {
    expect(resolveTaskStatus(ok("Q?\nSTATUS: awaiting_input"), coder)).toBe("awaiting_input");
    expect(resolveTaskStatus(ok("Done."), coder)).toBe("unknown");
  });

  it("reports a grantable denial as awaiting_permission", () => {
    expect(resolveTaskStatus(ok("STATUS: failed", editDenied), readOnly)).toBe(
      "awaiting_permission",
    );
    expect(resolveTaskStatus(ok("STATUS: completed", editDenied), readOnly)).toBe("completed");
  });

  it("reports a policy denial only when the agent declared nothing", () => {
    expect(resolveTaskStatus(ok("", editDenied), coder)).toBe("blocked_by_policy");
    expect(resolveTaskStatus(ok("", envDenied), coder)).toBe("blocked_by_policy");
    expect(resolveTaskStatus(ok("STATUS: in_progress", envDenied), coder)).toBe("in_progress");
  });
});

describe("resolveTaskStatus after review", () => {
  const done = (summary: string, denials: PermissionDenial[] = []) =>
    ({ status: "completed", summary, denials }) as const;

  it("reports a run interrupted by abort_session as aborted", () => {
    const result = {
      status: "failed",
      summary: "",
      error: { code: "AGENT_ABORTED", message: "aborted" },
    } as const;
    expect(resolveTaskStatus(result, coder)).toBe("aborted");
  });

  it("maps a denied question tool to awaiting_input", () => {
    const denials = [{ tool: "question", action: "question", declined: false }];
    expect(resolveTaskStatus(done("", denials), coder)).toBe("awaiting_input");
  });

  it("does not treat a declined external-directory ask as grantable", () => {
    const denials = [{ tool: "read", action: "external_directory", declined: true }];
    expect(resolveTaskStatus(done("", denials), readOnly)).toBe("blocked_by_policy");
    const shellAsk = [{ tool: "bash", declined: true }];
    expect(resolveTaskStatus(done("", shellAsk), coder)).toBe("awaiting_permission");
  });

  it("detects a permission message under another error type", () => {
    const denials = permissionDenials([
      failedTool("bash", { type: "ToolError", message: "Permission denied: shell" }),
    ]);
    expect([...denials.values()]).toEqual([{ tool: "bash", action: "shell", declined: false }]);
  });
});
