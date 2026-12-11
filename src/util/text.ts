import { parseStatusMarker } from "../opencode/task-status.js";
import type { Finding } from "../types/index.js";

const ESCAPE = String.fromCharCode(27);
const ANSI_PATTERN = new RegExp(`${ESCAPE}\\[[0-9;]*[A-Za-z]`, "g");

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export interface TruncateResult {
  text: string;
  truncated: boolean;
}

export function truncate(text: string, maxChars: number): TruncateResult {
  if (maxChars <= 0 || text.length <= maxChars) {
    return { text, truncated: false };
  }
  const head = Math.max(0, maxChars - 200);
  const tail = Math.max(0, Math.min(120, Math.floor(maxChars / 20)));
  const omitted = text.length - head - tail;
  const marker = `\n\n… [truncated ${omitted} characters] …\n\n`;
  return {
    text: `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`,
    truncated: true,
  };
}

export function oneLine(text: string, maxChars = 300): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}…` : collapsed;
}

const FINDINGS_TITLE = /^(findings?|issues?|bugs?|risks?|problems?)\b/i;
// The coder agent reports open items under "## Follow-ups" as plain bullets.
const FOLLOW_UPS_TITLE = /^follow[\s-]?ups?\b/i;
const EMPTY_FOLLOW_UP =
  /^(none|n\/a|nothing|no (further )?(follow[\s-]?ups?|open items|work))( (left|needed|required|remaining))?( to do)?\.?$/i;
const CODE_FENCE = /^(```|~~~)[\s\S]*?^\1/gm;
const ANY_HEADING = /^#{1,6}\s+(.+?)\s*$/gm;

function sectionsFromMarkdown(text: string): Array<{ title: string; body: string }> {
  const sections: Array<{ title: string; body: string }> = [];
  const matches = [...text.matchAll(ANY_HEADING)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    if (!match) continue;
    const title = (match[1] ?? "").trim();
    const start = (match.index ?? 0) + match[0].length;
    const next = matches[index + 1];
    const end = next && next.index !== undefined ? next.index : text.length;
    sections.push({ title, body: text.slice(start, end).trim() });
  }
  return sections;
}

export const MAX_FINDINGS = 50;
/** Longer titles and details are clipped, so those lines stay in the summary. */
const MAX_FINDING_TITLE_CHARS = 500;

export function extractFindings(text: string, maxFindings = MAX_FINDINGS): Finding[] {
  // A `# comment` inside a code block is not a section heading.
  const sections = sectionsFromMarkdown(text.replace(CODE_FENCE, ""));
  const findingsSection = sections.find((section) => FINDINGS_TITLE.test(section.title));
  const followUps = sections.filter((section) => FOLLOW_UPS_TITLE.test(section.title));
  // Real findings first, so a long follow-up list cannot crowd them out of the cap.
  const findings = findingsSection ? bulletFindings(findingsSection.body, false) : [];
  for (const section of followUps) findings.push(...bulletFindings(section.body, true));
  return findings.slice(0, maxFindings);
}

/**
 * Remove the report bullets that `findings` already carries, so the
 * orchestrator does not read the same items twice. A section that also holds
 * text the findings array cannot carry (prose, sub-bullet detail, code) is
 * left intact.
 * shortcut: mirrors `extractFindings` (first findings section only), so call it
 * only when the extraction was not capped by `MAX_FINDINGS`.
 */
export function stripReportedFindings(text: string): string {
  const out: string[] = [];
  let buffer: Array<{ line: string; reported: boolean }> | null = null;
  let headingAt = -1;
  let followUps = false;
  let inFence = false;
  let findingsSectionUsed = false;

  const flush = () => {
    if (buffer === null) return;
    const kept = buffer.filter((entry) => !entry.reported).map((entry) => entry.line);
    const rest = kept.filter((line) => line.trim());
    if (rest.length === 0) {
      // Nothing is left of the section: drop its heading too.
      if (headingAt >= 0) out[headingAt] = "";
    } else if (rest.every((line) => parseStatusMarker(line) !== null)) {
      // The status marker is the bridge protocol, not section content.
      if (headingAt >= 0) out[headingAt] = "";
      out.push(...rest);
    } else if (rest.every((line) => /^\s/.test(line))) {
      // Sub-bullets explain the parent items; keep the section whole.
      out.push(...buffer.map((entry) => entry.line));
    } else {
      out.push(...kept);
    }
    buffer = null;
  };

  for (const line of text.split("\n")) {
    const fence = /^(```|~~~)/.test(line);
    if (fence) inFence = !inFence;
    const heading = fence || inFence ? null : line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (heading) {
      flush();
      const title = heading[1] ?? "";
      followUps = FOLLOW_UPS_TITLE.test(title);
      const findings = !followUps && FINDINGS_TITLE.test(title) && !findingsSectionUsed;
      if (findings) findingsSectionUsed = true;
      out.push(line);
      headingAt = out.length - 1;
      if (followUps || findings) buffer = [];
      continue;
    }
    if (buffer) {
      buffer.push({ line, reported: reportedBullet(line, followUps, inFence) });
      continue;
    }
    out.push(line);
  }
  flush();
  return out.join("\n");
}

/**
 * A line whose bullet is already in `findings`. An indented line explains its
 * parent bullet, a fenced line is not a finding, and a line long enough to be
 * clipped in `findings` must stay in the summary.
 */
function reportedBullet(line: string, followUps: boolean, inFence: boolean): boolean {
  if (inFence) return false;
  if (followUps && /^\s/.test(line)) return false;
  if (line.trim().length > MAX_FINDING_TITLE_CHARS) return false;
  return parseFindingLine(line, followUps) !== null;
}

function bulletFindings(body: string, followUps: boolean): Finding[] {
  const findings: Finding[] = [];
  for (const rawLine of body.split("\n")) {
    // Indented follow-up bullets explain their parent item; they are not items.
    if (followUps && /^\s/.test(rawLine)) continue;
    const finding = parseFindingLine(rawLine, followUps);
    if (finding) findings.push(finding);
  }
  return findings;
}

function parseSeverity(item: string): { severity?: string; rest: string } {
  const explicit = item.match(/^\[(severity:\s*)?([a-z]+)\]\s*/i);
  if (explicit) {
    return { severity: explicit[2]?.toLowerCase(), rest: item.slice(explicit[0].length) };
  }
  const prefix = item.match(/^(critical|high|medium|low|info|warning|error)\s*[:—-]\s*/i);
  if (prefix) {
    return { severity: prefix[1]?.toLowerCase(), rest: item.slice(prefix[0].length) };
  }
  return { rest: item };
}

function stripLocation(input: string): {
  file?: string;
  lineNumber?: number;
  rest: string;
} {
  const matches = [...input.matchAll(/\(([^()]+)\)/g)];
  const match = matches[matches.length - 1];
  if (!match || match.index === undefined) return { rest: input };

  const inner = match[1] ?? "";
  let file: string | undefined;
  let lineNumber: number | undefined;
  const withLine = inner.match(/^([\w@./\\-]+?):(\d+)(?::\d+)?$/);
  if (withLine) {
    file = withLine[1]?.trim();
    lineNumber = Number.parseInt(withLine[2] ?? "", 10);
  } else if (/^[\w@./\\-]+\.[A-Za-z0-9]+(?::\d+)?$/.test(inner.trim())) {
    const bare = inner.trim().match(/^([\w@./\\-]+?)(?::(\d+))?$/);
    file = bare?.[1]?.trim();
    lineNumber = bare?.[2] ? Number.parseInt(bare[2], 10) : undefined;
  }
  if (!file) return { rest: input };

  const rest = `${input.slice(0, match.index)}${input.slice(match.index + match[0].length)}`.trim();
  return { file, lineNumber, rest };
}

function splitTitleDetail(rest: string): { title: string; detail?: string } {
  const separator = rest.match(/^(.+?)\s+[—–-]\s+(.+)$/);
  if (!separator) return { title: rest };
  return { title: separator[1]?.trim() ?? rest, detail: separator[2]?.trim() };
}

function parseFindingLine(rawLine: string, acceptPlain: boolean): Finding | null {
  const line = rawLine.trim();
  if (!line) return null;
  const bullet = line.match(/^[-*+]\s+(.*)$/) ?? line.match(/^\d+[.)]\s+(.*)$/);
  if (!bullet) return null;
  const task = (bullet[1] ?? "").trim().match(/^\[([ xX])\]\s*(.*)$/);
  // A checked task-list item is done work, not an open finding.
  if (task?.[1] && task[1] !== " ") return null;
  const item = (task ? (task[2] ?? "") : (bullet[1] ?? "")).trim();
  if (!item) return null;

  const { severity, rest: afterSeverity } = parseSeverity(item);
  const location = stripLocation(afterSeverity);
  const { title, detail } = splitTitleDetail(location.rest);

  // In findings sections only bullets with a severity or a location count;
  // prose bullets such as "All good elsewhere" are left to the summary.
  if (!acceptPlain && !severity && !location.file) return null;
  if (!title) return null;
  if (acceptPlain && EMPTY_FOLLOW_UP.test(title.replace(/[*_`]/g, "").trim())) return null;

  return {
    ...(severity ? { severity } : {}),
    title: title.slice(0, MAX_FINDING_TITLE_CHARS),
    ...(detail ? { detail: detail.slice(0, 2000) } : {}),
    ...(location.file ? { file: location.file } : {}),
    ...(location.lineNumber !== undefined && !Number.isNaN(location.lineNumber)
      ? { line: location.lineNumber }
      : {}),
  };
}

export function summarizeText(text: string, maxChars: number): string {
  const cleaned = stripAnsi(text).trim();
  return truncate(cleaned, maxChars).text;
}

export function requestId(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
