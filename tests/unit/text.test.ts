import { describe, expect, it } from "bun:test";
import {
  extractFindings,
  oneLine,
  stripAnsi,
  stripReportedFindings,
  truncate,
} from "../../src/util/text.js";

describe("truncate", () => {
  it("returns text unchanged when it fits", () => {
    expect(truncate("hello", 10)).toEqual({ text: "hello", truncated: false });
  });

  it("truncates and marks", () => {
    const result = truncate("a".repeat(1000), 100);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("[truncated");
    expect(result.text.length).toBeLessThan(400);
  });
});

describe("stripAnsi", () => {
  it("removes ANSI escapes", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m")).toBe("red");
  });
});

describe("oneLine", () => {
  it("collapses whitespace", () => {
    expect(oneLine("a\n\n  b\tc")).toBe("a b c");
  });
});

describe("extractFindings", () => {
  it("parses structured review findings", () => {
    const text = [
      "## Summary",
      "Reviewed auth.",
      "",
      "## Findings",
      "- [severity: high] Token expiry not validated (src/auth/token.ts:42) — tokens live forever",
      "- [medium] Missing rate limit (src/auth/login.ts:10) - brute force possible",
      "- All good elsewhere",
      "",
      "## Verdict",
      "Request changes.",
    ].join("\n");
    const findings = extractFindings(text);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toEqual({
      severity: "high",
      title: "Token expiry not validated",
      detail: "tokens live forever",
      file: "src/auth/token.ts",
      line: 42,
    });
    expect(findings[1]?.severity).toBe("medium");
    expect(findings[1]?.file).toBe("src/auth/login.ts");
  });

  it("handles Critical prefixes without brackets", () => {
    const findings = extractFindings(
      "## Issues\n- Critical: SQL injection in query builder (db.ts:7)\n",
    );
    expect(findings[0]?.severity).toBe("critical");
    expect(findings[0]?.title).toBe("SQL injection in query builder");
  });

  it("collects plain follow-up bullets alongside findings", () => {
    const text = [
      "## Summary",
      "Built the game.",
      "",
      "## Follow-ups",
      "- Music is scheduled but I couldn't hear it in the sandbox",
      "1. Add tests for the scoring logic (logic.js:12)",
      "",
      "## Findings",
      "- [low] Magic number for speed (game.js:3)",
    ].join("\n");
    const findings = extractFindings(text);
    expect(findings.map((finding) => finding.title)).toEqual([
      "Magic number for speed",
      "Music is scheduled but I couldn't hear it in the sandbox",
      "Add tests for the scoring logic",
    ]);
    expect(findings[2]).toMatchObject({ file: "logic.js", line: 12 });
  });

  it("ignores empty follow-up placeholders, done tasks and sub-bullets", () => {
    const text = [
      "## Follow-ups",
      "- None.",
      "- **No follow-ups needed.**",
      "- Nothing left to do.",
      "- [x] Wire up music",
      "- [ ] Add tests",
      "  - for scoring",
      "",
      "```yaml",
      "# follow-ups",
      "- name: build",
      "```",
    ].join("\n");
    expect(extractFindings(text).map((finding) => finding.title)).toEqual(["Add tests"]);
  });

  it("keeps real findings that start with None or Nothing", () => {
    const findings = extractFindings(
      "## Findings\n- [high] None of the handlers check auth (api.ts:10)\n",
    );
    expect(findings[0]?.title).toBe("None of the handlers check auth");
  });

  it("reads only the first findings section and puts findings before follow-ups", () => {
    const followUps = Array.from({ length: 3 }, (_, index) => `- Follow-up ${index}`);
    const text = [
      "## Follow-ups",
      ...followUps,
      "## Findings",
      "- [critical] RCE (x.ts:1)",
      "## Bugs fixed",
      "- Fixed null deref (a.ts:3)",
    ].join("\n");
    const findings = extractFindings(text, 2);
    expect(findings.map((finding) => finding.title)).toEqual(["RCE", "Follow-up 0"]);
  });

  it("returns empty when there is no findings section", () => {
    expect(extractFindings("## Summary\nEverything is fine.\n")).toEqual([]);
  });
});

describe("stripReportedFindings", () => {
  it("drops the bullets and heading that now travel in findings", () => {
    const text = [
      "## Summary",
      "Added retries.",
      "",
      "## Follow-ups",
      "- Cover the timeout path",
      "- Add a test",
      "",
      "STATUS: completed",
    ].join("\n");
    const result = stripReportedFindings(text);
    expect(result).toContain("## Summary");
    expect(result).toContain("Added retries.");
    expect(result).toContain("STATUS: completed");
    expect(result).not.toContain("## Follow-ups");
    expect(result).not.toContain("Cover the timeout path");
    expect(result).not.toContain("Add a test");
  });

  it("keeps a bullet that findings would clip", () => {
    const long = `- ${"x".repeat(600)}`;
    const text = ["## Follow-ups", long].join("\n");
    expect(stripReportedFindings(text)).toBe(text);
  });

  it("leaves bullets the extractor rejected in place", () => {
    const text = ["## Findings", "- [high] RCE (x.ts:1)", "- All good elsewhere"].join("\n");
    expect(stripReportedFindings(text)).toBe("## Findings\n- All good elsewhere");
  });

  it("keeps a section whose sub-bullets explain its items", () => {
    const text = ["## Follow-ups", "- Add tests", "  - for scoring"].join("\n");
    expect(stripReportedFindings(text)).toBe(text);
  });

  it("keeps fenced content out of the findings and in the summary", () => {
    const text = [
      "## Follow-ups",
      "- Add tests",
      "```yaml",
      "# follow-ups",
      "- name: build",
      "```",
    ].join("\n");
    const result = stripReportedFindings(text);
    expect(result).not.toContain("- Add tests");
    expect(result).toContain("- name: build");
  });

  it("keeps a second findings section that extraction does not read", () => {
    const text = [
      "## Findings",
      "- [high] First (a.ts:1)",
      "## Findings",
      "- [low] Second (b.ts:2)",
    ].join("\n");
    const result = stripReportedFindings(text);
    expect(result).not.toContain("First");
    expect(result).toContain("- [low] Second (b.ts:2)");
  });
});
