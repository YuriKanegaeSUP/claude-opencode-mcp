import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { BUILTIN_AGENT_NAMES, VARIANT_SEPARATOR } from "../../src/opencode/agents.js";

export interface FakeAgent {
  name: string;
  description?: string;
  mode: "primary" | "subagent" | "all";
  builtIn?: boolean;
}

export interface FakePromptRequest {
  sessionId: string;
  directory: string;
  agent?: string;
  model?: { providerID: string; id: string };
  text: string;
}

export interface FakePromptResponse {
  text: string;
  delayMs?: number;
  error?: Record<string, unknown>;
  finish?: string;
  /** Emit a completed tool-call step before the final message (real OpenCode behavior). */
  toolStep?: boolean;
  /** Completed tool calls for that step (default: one `read`). Implies `toolStep`. */
  toolCalls?: Array<{ name: string; input: Record<string, unknown> }>;
  onBeforeRespond?: () => Promise<void> | void;
}

export interface FakeOpenCodeOptions {
  version?: string;
  agents?: FakeAgent[];
  /** When set, requests must send matching HTTP basic auth. */
  password?: string | null;
  /** When set, /api/agent reports this directory instead of the requested one. */
  reportedDirectory?: string;
  onPrompt?: (request: FakePromptRequest) => FakePromptResponse | Promise<FakePromptResponse>;
}

interface FakeMessage {
  id: string;
  time: { created: number; completed?: number };
  type: string;
  [key: string]: unknown;
}

interface FakeSession {
  id: string;
  directory: string;
  title: string;
  agent: string;
  model: { providerID: string; id: string } | null;
  messages: FakeMessage[];
  busy: boolean;
  aborted: boolean;
}

const VARIANT_SUFFIXES = ["ro", "edit", "bash", "rw"] as const;

const DEFAULT_MODEL = { providerID: "deepseek", id: "deepseek-v4-pro" };

// Bases plus every permission variant the bridge can generate, so external-mode
// agent validation passes for override calls.
const DEFAULT_AGENTS: FakeAgent[] = BUILTIN_AGENT_NAMES.flatMap((base) => [
  { name: base, description: `fake ${base}`, mode: "all" as const },
  ...VARIANT_SUFFIXES.map((suffix) => ({
    name: `${base}${VARIANT_SEPARATOR}${suffix}`,
    description: `fake ${base} ${suffix}`,
    mode: "all" as const,
  })),
]);

export class FakeOpenCode {
  readonly server: http.Server;
  readonly prompts: FakePromptRequest[] = [];
  readonly permissionReplies: Array<{
    sessionID: string;
    requestID: string;
    decision: string;
  }> = [];
  /** Kept for regression assertions: V2 has no synchronous prompt route. */
  syncPromptCalls = 0;
  readonly sessions = new Map<string, FakeSession>();
  readonly agents: FakeAgent[];
  readonly version: string;
  private readonly onPrompt: FakeOpenCodeOptions["onPrompt"];
  private readonly reportedDirectory: string | undefined;
  private readonly password: string | null;
  private readonly streams = new Set<http.ServerResponse>();

  constructor(options: FakeOpenCodeOptions = {}) {
    this.version = options.version ?? "fake-2.0.0";
    this.agents = options.agents ?? DEFAULT_AGENTS;
    this.onPrompt = options.onPrompt;
    this.reportedDirectory = options.reportedDirectory;
    this.password = options.password ?? null;
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        res.statusCode = 500;
        res.end(JSON.stringify({ _tag: "UnknownError", message: String(error) }));
      });
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    for (const stream of this.streams) stream.end();
    this.streams.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Push a permission request to every open event stream. */
  emitPermission(sessionID: string, id: string, action = "shell", resources = ["rm -rf /"]): void {
    this.broadcast({
      id: `evt_${randomUUID().slice(0, 8)}`,
      created: Date.now(),
      type: "permission.asked",
      data: { id, sessionID, action, resources },
    });
  }

  private broadcast(event: Record<string, unknown>): void {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of this.streams) stream.write(payload);
  }

  private directoryFor(req: http.IncomingMessage, url: URL): string {
    const header = req.headers["x-opencode-directory"];
    const value =
      (Array.isArray(header) ? header[0] : header) ??
      url.searchParams.get("location[directory]") ??
      url.searchParams.get("directory");
    return value ? decodeURIComponent(value) : process.cwd();
  }

  private authorized(req: http.IncomingMessage): boolean {
    if (!this.password) return true;
    const header = req.headers.authorization ?? "";
    const expected = `Basic ${Buffer.from(`opencode:${this.password}`, "utf8").toString("base64")}`;
    return header === expected;
  }

  private async readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  private json(res: http.ServerResponse, value: unknown, status = 200): void {
    const body = JSON.stringify(value);
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(body);
  }

  private sessionInfo(session: FakeSession): Record<string, unknown> {
    return {
      id: session.id,
      projectID: "fake-project",
      agent: session.agent,
      ...(session.model ? { model: session.model } : {}),
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      title: session.title,
      time: { created: Date.now(), updated: Date.now() },
      location: { directory: session.directory },
    };
  }

  private assistantMessage(
    session: FakeSession,
    content: Array<Record<string, unknown>>,
    finish: string,
    error?: Record<string, unknown>,
  ): FakeMessage {
    return {
      id: `msg_asst_${randomUUID().slice(0, 8)}`,
      time: { created: Date.now(), completed: Date.now() },
      type: "assistant",
      agent: session.agent,
      model: session.model ?? DEFAULT_MODEL,
      content,
      finish,
      ...(error ? { error } : {}),
    };
  }

  private async interruptibleDelay(session: FakeSession, ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (session.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, deadline - Date.now())));
    }
  }

  private async processPrompt(session: FakeSession, body: Record<string, unknown>): Promise<void> {
    const text = typeof body.text === "string" ? body.text : "";
    const request: FakePromptRequest = {
      sessionId: session.id,
      directory: session.directory,
      agent: session.agent,
      ...(session.model ? { model: session.model } : {}),
      text,
    };
    this.prompts.push(request);

    session.messages.push({
      id: `msg_user_${randomUUID().slice(0, 8)}`,
      time: { created: Date.now() },
      type: "user",
      agent: session.agent,
      payload: { text },
    });

    const response = (await this.onPrompt?.(request)) ?? {
      text: `FAKE DONE: ${text.slice(0, 80)}`,
    };

    if ((response.toolStep || response.toolCalls?.length) && !session.aborted) {
      const calls = response.toolCalls ?? [{ name: "read", input: { filePath: "README.md" } }];
      session.messages.push(
        this.assistantMessage(
          session,
          calls.map((call) => ({
            type: "tool",
            id: `tool_${randomUUID().slice(0, 8)}`,
            name: call.name,
            state: { status: "completed", input: call.input, content: [] },
            time: { created: Date.now(), completed: Date.now() },
          })),
          "tool-calls",
        ),
      );
      await this.interruptibleDelay(session, 100);
    }

    if (response.delayMs) {
      await this.interruptibleDelay(session, response.delayMs);
    }
    if (response.onBeforeRespond) await response.onBeforeRespond();

    const aborted = session.aborted;
    const content: Array<Record<string, unknown>> = [];
    if (response.text && !aborted) content.push({ type: "text", text: response.text });

    session.messages.push(
      this.assistantMessage(
        session,
        content,
        aborted ? "error" : (response.finish ?? "stop"),
        aborted
          ? { type: "aborted", message: "Aborted" }
          : (response.error as Record<string, unknown> | undefined),
      ),
    );
    // Real V2 appends an idle marker after the run.
    session.messages.push({
      id: `msg_idle_${randomUUID().slice(0, 8)}`,
      time: { created: Date.now() },
      type: "idle",
    });
    session.busy = false;
  }

  private sessionFromPath(pathname: string): { id: string; rest: string } | null {
    const match = pathname.match(/^\/api\/session\/([^/]+)(\/.*)?$/);
    if (!match?.[1] || match[1] === "active") return null;
    return { id: match[1], rest: match[2] ?? "" };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    const method = req.method ?? "GET";
    const directory = this.directoryFor(req, url);

    if (!this.authorized(req)) {
      this.json(res, { _tag: "UnauthorizedError", message: "Authentication required" }, 401);
      return;
    }

    if (pathname === "/api/info" && method === "GET") {
      this.json(res, {
        version: this.version,
        pid: process.pid,
        hostname: "fake",
        urls: [],
        paths: { tmp: "/tmp" },
      });
      return;
    }

    if (pathname === "/api/agent" && method === "GET") {
      this.json(res, {
        location: { directory: this.reportedDirectory ?? directory },
        data: this.agents.map((agent) => ({
          id: agent.name,
          name: agent.name,
          description: agent.description ?? "",
          mode: agent.mode,
          hidden: false,
          permissions: [],
        })),
      });
      return;
    }

    if (pathname === "/api/model/default" && method === "GET") {
      this.json(res, {
        location: { directory },
        data: {
          id: DEFAULT_MODEL.id,
          modelID: DEFAULT_MODEL.id,
          providerID: DEFAULT_MODEL.providerID,
          name: DEFAULT_MODEL.id,
          capabilities: { tools: true, input: [], output: [] },
          variants: [],
          cost: [],
          status: "active",
          enabled: true,
          limit: { context: 128_000, output: 8_000 },
          time: { released: Date.now() },
        },
      });
      return;
    }

    if (pathname === "/api/event" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
      this.streams.add(res);
      req.on("close", () => this.streams.delete(res));
      return;
    }

    if (pathname === "/api/session" && method === "POST") {
      const body = await this.readBody(req);
      const location = body.location as { directory?: string } | undefined;
      const model = (body.model as { providerID?: string; id?: string } | null) ?? null;
      const id = `ses_fake_${randomUUID().slice(0, 8)}`;
      const agent = typeof body.agent === "string" ? body.agent : "build";
      if (!this.agents.some((entry) => entry.name === agent)) {
        this.json(
          res,
          { _tag: "AgentNotFoundError", agentID: agent, message: `agent ${agent} not found` },
          404,
        );
        return;
      }
      const session: FakeSession = {
        id,
        directory: location?.directory ?? directory,
        title: typeof body.title === "string" ? body.title : "fake session",
        agent,
        model:
          model?.providerID && model.id ? { providerID: model.providerID, id: model.id } : null,
        messages: [],
        busy: false,
        aborted: false,
      };
      this.sessions.set(id, session);
      this.json(res, { data: this.sessionInfo(session) });
      return;
    }

    if (pathname === "/api/session/active" && method === "GET") {
      const active: Record<string, unknown> = {};
      for (const session of this.sessions.values()) {
        if (session.busy) active[session.id] = { type: "running" };
      }
      this.json(res, { data: active });
      return;
    }

    const match = this.sessionFromPath(pathname);
    if (match) {
      const session = this.sessions.get(match.id);
      if (!session) {
        this.json(
          res,
          { _tag: "SessionNotFoundError", sessionID: match.id, message: "session not found" },
          404,
        );
        return;
      }

      if (match.rest === "" && method === "GET") {
        this.json(res, { data: this.sessionInfo(session) });
        return;
      }

      if (match.rest === "/agent" && method === "POST") {
        const body = await this.readBody(req);
        const agent = typeof body.agent === "string" ? body.agent : "";
        if (!this.agents.some((entry) => entry.name === agent)) {
          this.json(
            res,
            { _tag: "AgentNotFoundError", agentID: agent, message: `agent ${agent} not found` },
            404,
          );
          return;
        }
        session.agent = agent;
        res.statusCode = 204;
        res.end();
        return;
      }

      if (match.rest === "/model" && method === "POST") {
        const body = await this.readBody(req);
        const model = body.model as { providerID?: string; id?: string } | undefined;
        if (model?.providerID && model.id) {
          session.model = { providerID: model.providerID, id: model.id };
        }
        res.statusCode = 204;
        res.end();
        return;
      }

      if (match.rest === "/prompt" && method === "POST") {
        const body = await this.readBody(req);
        session.busy = true;
        session.aborted = false;
        void this.processPrompt(session, body).catch(() => {
          session.busy = false;
        });
        this.json(res, {
          data: {
            id: `msg_inbox_${randomUUID().slice(0, 8)}`,
            sessionID: session.id,
            time: { created: Date.now() },
            type: "user",
            payload: { text: typeof body.text === "string" ? body.text : "" },
            delivery: "queue",
          },
        });
        return;
      }

      if (match.rest === "/message" && method === "GET") {
        const limitRaw = url.searchParams.get("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : Number.NaN;
        const order = url.searchParams.get("order") ?? "desc";
        let messages = session.messages;
        if (Number.isFinite(limit) && limit > 0) {
          messages = order === "asc" ? messages.slice(0, limit) : messages.slice(-limit);
        }
        if (order === "desc") messages = [...messages].reverse();
        this.json(res, { data: messages, cursor: {} });
        return;
      }

      if (match.rest === "/diff" && method === "GET") {
        this.json(res, { data: [] });
        return;
      }

      if (match.rest === "/interrupt" && method === "POST") {
        session.aborted = true;
        session.busy = false;
        this.json(res, { interrupted: true });
        return;
      }

      const permissionMatch = match.rest.match(/^\/permission\/([^/]+)\/reply$/);
      if (permissionMatch && method === "POST") {
        const body = await this.readBody(req);
        this.permissionReplies.push({
          sessionID: session.id,
          requestID: permissionMatch[1]!,
          decision: typeof body.decision === "string" ? body.decision : "",
        });
        res.statusCode = 204;
        res.end();
        return;
      }
    }

    this.json(res, { _tag: "NotFoundError", message: `${method} ${pathname}` }, 404);
  }
}
