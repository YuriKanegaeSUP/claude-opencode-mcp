import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { deepMerge, type ResolvedConfig } from "../config/config.js";
import { BridgeError } from "../errors.js";
import { isolationPolicies } from "../security/policy.js";
import type { Logger } from "../util/logger.js";
import { BinaryResolver, type ResolveBinaryOptions } from "./binary.js";
import {
  type AuthCredentials,
  createWorkspaceClient,
  locationOf,
  normalizeBaseUrl,
  probeServer,
  type ServerProbe,
  type WorkspaceClient,
} from "./client.js";
import { PermissionWatcher } from "./permission-watcher.js";

export interface ServerStatus {
  key: string;
  url: string;
  cwd: string;
  external: boolean;
  version: string | null;
  activeRuns: number;
  lastUsedAt: number;
}

interface ServerRecord {
  key: string;
  baseUrl: string;
  cwd: string;
  external: boolean;
  process: ChildProcess | null;
  version: string | null;
  auth: AuthCredentials | null;
  lastUsedAt: number;
  activeRuns: number;
  configHash: string;
  clients: Map<string, WorkspaceClient>;
  watcher: PermissionWatcher | null;
  dead: boolean;
  stderr: string[];
}

export interface EnsureServerInput {
  cwd: string;
  config: ResolvedConfig;
  agentConfig: Record<string, unknown>;
  /** Agent names that must exist (external servers only). Defaults to all agentConfig keys. */
  requiredAgents?: string[];
}

export interface OpenCodeManagerOptions {
  logger: Logger;
  env?: NodeJS.ProcessEnv;
  binaryOptions?: ResolveBinaryOptions;
}

interface SpawnOutcome {
  url: string;
  process: ChildProcess;
}

function buildConfigHash(config: ResolvedConfig, agentConfig: Record<string, unknown>): string {
  return JSON.stringify({
    agents: agentConfig,
    hostname: config.opencode.hostname,
    port: config.opencode.port,
    logLevel: config.opencode.logLevel,
    binary: config.opencode.binary,
    defaults: config.defaults,
    security: config.security,
    isolation: config.isolation,
  });
}

export function mergeInlineConfig(
  existing: string | undefined,
  agentConfig: Record<string, unknown>,
  policies: unknown[] = [],
): string {
  let base: Record<string, unknown> = {};
  if (existing?.trim()) {
    try {
      const parsed = JSON.parse(existing);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed inherited config content
    }
  }
  // Arrays replace on merge: append the isolation policies so inherited ones still apply first.
  const inherited = Array.isArray(base.policies) ? base.policies : [];
  const merged = deepMerge(base, { agents: agentConfig });
  return JSON.stringify(
    policies.length > 0 ? { ...merged, policies: [...inherited, ...policies] } : merged,
  );
}

export class OpenCodeManager {
  private readonly servers = new Map<string, ServerRecord>();
  /** Every spawned child, tracked from creation so shutdown can always kill it. */
  private readonly children = new Set<ChildProcess>();
  /** In-flight startup deduplication: concurrent ensures share one spawn. */
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly logger: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly resolver: BinaryResolver;
  private stopping = false;

  constructor(options: OpenCodeManagerOptions) {
    this.logger = options.logger;
    this.env = options.env ?? process.env;
    this.resolver = new BinaryResolver(options.binaryOptions ?? {});
  }

  resolveAuth(config: ResolvedConfig): AuthCredentials | null {
    const password =
      config.opencode.password ??
      this.env.OPENCODE_PASSWORD ??
      this.env.OPENCODE_SERVER_PASSWORD ??
      null;
    if (!password) return null;
    if (config.opencode.username) {
      this.logger.debug("opencode.username is ignored; OpenCode 2 always uses the 'opencode' user");
    }
    // OpenCode 2 removed OPENCODE_SERVER_USERNAME; the username is always opencode.
    return { username: "opencode", password };
  }

  /** Ensure an OpenCode server exists for the workspace and return its record key. */
  async ensure(input: EnsureServerInput): Promise<string> {
    if (this.stopping) {
      throw new BridgeError("OPENCODE_UNAVAILABLE", "The bridge is shutting down.");
    }
    const key = this.dedupKey(input);
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const task = (
      input.config.opencode.url ? this.ensureExternal(input) : this.ensureLocal(input)
    ).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, task);
    return task;
  }

  /** Stable key for startup deduplication (credentials excluded). */
  private dedupKey(input: EnsureServerInput): string {
    if (input.config.opencode.url) {
      try {
        const url = new URL(input.config.opencode.url);
        url.username = "";
        url.password = "";
        return `external:${normalizeBaseUrl(url.toString())}`;
      } catch {
        return `external:${input.config.opencode.url}`;
      }
    }
    return `local:${input.cwd}`;
  }

  async clientFor(input: EnsureServerInput): Promise<WorkspaceClient> {
    const key = await this.ensure(input);
    const record = this.servers.get(key);
    if (!record) {
      throw new BridgeError("OPENCODE_UNAVAILABLE", "OpenCode server disappeared unexpectedly.");
    }
    record.lastUsedAt = Date.now();
    let client = record.clients.get(input.cwd);
    if (!client) {
      client = createWorkspaceClient({
        baseUrl: record.baseUrl,
        directory: input.cwd,
        auth: record.auth,
      });
      record.clients.set(input.cwd, client);
    }
    return client;
  }

  /**
   * Return a client for a workspace only when a live server already serves it.
   * Used by read-only tools (get_session, get_diff, abort_session) that must
   * not start an OpenCode process as a side effect.
   */
  existingClient(cwd: string): WorkspaceClient | null {
    for (const record of this.servers.values()) {
      if (record.dead) continue;
      if (!record.external && record.cwd !== cwd) continue;
      let client = record.clients.get(cwd);
      if (!client) {
        client = createWorkspaceClient({
          baseUrl: record.baseUrl,
          directory: cwd,
          auth: record.auth,
        });
        record.clients.set(cwd, client);
      }
      record.lastUsedAt = Date.now();
      return client;
    }
    return null;
  }

  getExistingServerVersion(cwd: string): string | null {
    for (const record of this.servers.values()) {
      if (record.dead) continue;
      if (!record.external && record.cwd !== cwd) continue;
      return record.version;
    }
    return null;
  }

  private externalKey(url: string): string {
    return `external:${normalizeBaseUrl(url)}`;
  }

  private async ensureExternal(input: EnsureServerInput): Promise<string> {
    const rawUrl = input.config.opencode.url;
    if (!rawUrl) {
      throw new BridgeError("OPENCODE_UNAVAILABLE", "opencode.url is not configured.");
    }
    const parsed = new URL(rawUrl);
    let auth = this.resolveAuth(input.config);
    if (parsed.username || parsed.password) {
      // OpenCode 2 removed the configurable username; it is always `opencode`.
      auth = {
        username: "opencode",
        password: decodeURIComponent(parsed.password),
      };
      parsed.username = "";
      parsed.password = "";
    }
    const baseUrl = normalizeBaseUrl(parsed.toString());
    const key = this.externalKey(baseUrl);

    let record = this.servers.get(key);
    if (record && !record.dead) {
      record.lastUsedAt = Date.now();
      await this.assertAgentsAvailable(record, input, input.cwd);
      return key;
    }

    const client = createWorkspaceClient({ baseUrl, directory: input.cwd, auth });
    const health = await this.tryHealth(baseUrl, auth);
    if (!health) {
      throw new BridgeError(
        "OPENCODE_UNAVAILABLE",
        `Could not reach the configured OpenCode server at ${baseUrl}. OpenCode 2 requires HTTP basic auth; set opencode.password or OPENCODE_PASSWORD.`,
        { details: { url: baseUrl } },
      );
    }
    if (health.apiVersion !== 2) {
      throw new BridgeError(
        "OPENCODE_UNAVAILABLE",
        `The configured OpenCode server at ${baseUrl} reports version ${health.version}. This bridge requires OpenCode 2.x.`,
        { details: { url: baseUrl, version: health.version } },
      );
    }

    record = {
      key,
      baseUrl,
      cwd: input.cwd,
      external: true,
      process: null,
      version: health.version,
      auth,
      lastUsedAt: Date.now(),
      activeRuns: 0,
      configHash: "external",
      clients: new Map([[input.cwd, client]]),
      watcher: new PermissionWatcher(baseUrl, auth, this.logger),
      dead: false,
      stderr: [],
    };
    this.servers.set(key, record);
    await this.assertAgentsAvailable(record, input, input.cwd);
    this.logger.info("connected to external OpenCode server", {
      url: baseUrl,
      version: health.version,
    });
    return key;
  }

  private async assertAgentsAvailable(
    record: ServerRecord,
    input: EnsureServerInput,
    cwd: string,
  ): Promise<void> {
    const required =
      input.requiredAgents && input.requiredAgents.length > 0
        ? [...new Set(input.requiredAgents)]
        : Object.keys(input.agentConfig);
    if (required.length === 0) return;
    const client =
      record.clients.get(cwd) ??
      createWorkspaceClient({ baseUrl: record.baseUrl, directory: cwd, auth: record.auth });
    record.clients.set(cwd, client);

    // Locations initialize lazily in V2: an empty or partial agent list means
    // the server has not finished loading this workspace's configuration yet.
    // Wait for the required agents briefly in both modes; a locally spawned
    // server gets the full startup timeout because its config is injected.
    let result: Awaited<ReturnType<typeof client.api.agent.list>> | null = null;
    let available = new Set<string>();
    let lastError: unknown = null;
    const deadline =
      Date.now() +
      (record.external ? 5_000 : Math.max(15_000, input.config.opencode.startupTimeout));
    while (Date.now() < deadline) {
      try {
        result = await client.api.agent.list({ location: locationOf(client) });
        available = new Set(result.data.map((agent) => agent.name));
        if (required.every((name) => available.has(name))) break;
      } catch (error) {
        lastError = error;
      }
      await delay(300);
    }
    if (!result) {
      throw new BridgeError(
        "OPENCODE_UNAVAILABLE",
        `Could not list agents from the OpenCode server: ${
          lastError instanceof Error ? lastError.message : "the location did not become ready"
        }`,
        { cause: lastError ?? undefined },
      );
    }

    const served = result.location?.directory;
    if (served) {
      const canonicalServed = await fs.promises.realpath(served).catch(() => served);
      if (canonicalServed !== cwd) {
        throw new BridgeError(
          "WORKSPACE_MISMATCH",
          `OpenCode is serving ${canonicalServed} but the workspace is ${cwd}.`,
          { details: { requested: cwd, served: canonicalServed } },
        );
      }
    }

    const missing = required.filter((name) => !available.has(name));
    if (missing.length > 0) {
      throw new BridgeError(
        "AGENT_NOT_FOUND",
        [
          `The OpenCode server is missing required agent(s): ${missing.join(", ")}.`,
          "Add them to the server's OpenCode configuration (for example .opencode/agents/)",
          "or run `claude-opencode init` and copy .claude-opencode/agents/ to .opencode/agents/,",
          "or let the bridge start its own server by unsetting opencode.url.",
        ].join(" "),
        { details: { missing, url: record.baseUrl } },
      );
    }
  }

  private async ensureLocal(input: EnsureServerInput): Promise<string> {
    const key = `local:${input.cwd}`;
    const hash = buildConfigHash(input.config, input.agentConfig);
    let record = this.servers.get(key);

    if (record && !record.dead) {
      if (record.configHash === hash) {
        record.lastUsedAt = Date.now();
        return key;
      }
      if (record.activeRuns > 0) {
        this.logger.warn(
          "agent configuration changed while a delegated run is active; keeping the existing OpenCode server",
          { cwd: input.cwd },
        );
        record.lastUsedAt = Date.now();
        return key;
      }
      await this.stop(key);
      record = undefined;
    }

    const binary = await this.resolver.resolve(input.config.opencode.binary);
    // OpenCode 2 always requires HTTP basic auth; generate a per-server
    // password when the bridge config does not supply one.
    const auth = this.resolveAuth(input.config) ?? {
      username: "opencode",
      password: randomBytes(24).toString("hex"),
    };
    const stderr: string[] = [];
    const { url, process: child } = await this.spawnServer(input, binary.command, auth, stderr);

    if (this.stopping) {
      child.kill("SIGKILL");
      throw new BridgeError("OPENCODE_UNAVAILABLE", "The bridge is shutting down.");
    }

    const client = createWorkspaceClient({ baseUrl: url, directory: input.cwd, auth });
    const health = await this.waitForHealth(url, auth);
    if (!health) {
      child.kill("SIGKILL");
      if (this.stopping) {
        throw new BridgeError("OPENCODE_UNAVAILABLE", "The bridge is shutting down.");
      }
      throw new BridgeError(
        "OPENCODE_UNAVAILABLE",
        `OpenCode server started at ${url} but never became healthy.`,
        { details: { url, stderr: stderr.join("").slice(-2000) } },
      );
    }
    if (health.apiVersion !== 2) {
      child.kill("SIGKILL");
      throw new BridgeError(
        "OPENCODE_UNAVAILABLE",
        `OpenCode ${health.version} was started at ${url}, but this bridge requires OpenCode 2.x.`,
        { details: { url, version: health.version } },
      );
    }

    if (this.stopping) {
      child.kill("SIGKILL");
      throw new BridgeError("OPENCODE_UNAVAILABLE", "The bridge is shutting down.");
    }

    record = {
      key,
      baseUrl: url,
      cwd: input.cwd,
      external: false,
      process: child,
      version: health.version,
      auth,
      lastUsedAt: Date.now(),
      activeRuns: 0,
      configHash: hash,
      clients: new Map([[input.cwd, client]]),
      watcher: new PermissionWatcher(url, auth, this.logger),
      dead: false,
      stderr,
    };
    this.servers.set(key, record);
    try {
      await this.assertAgentsAvailable(record, input, input.cwd);
    } catch (error) {
      await this.stop(key);
      throw error;
    }

    child.on("exit", (code, signal) => {
      record!.dead = true;
      record!.clients.clear();
      void record!.watcher?.stop();
      if (!this.stopping) {
        this.logger.error("OpenCode server exited", {
          cwd: input.cwd,
          code,
          signal,
          activeRuns: record!.activeRuns,
          stderr: stderr.join("").slice(-1000),
        });
      }
    });
    child.unref?.();

    this.logger.info("started OpenCode server", {
      cwd: input.cwd,
      url,
      version: health.version,
      binary: binary.command,
      source: binary.source,
    });
    await this.evictIfNeeded(input.config.opencode.maxServers);
    return key;
  }

  private spawnServer(
    input: EnsureServerInput,
    command: string,
    auth: AuthCredentials | null,
    stderr: string[],
  ): Promise<SpawnOutcome> {
    const { config } = input;
    const args = [
      "serve",
      `--hostname=${config.opencode.hostname}`,
      `--port=${config.opencode.port}`,
    ];

    const childEnv: NodeJS.ProcessEnv = { ...this.env };
    delete childEnv.OPENCODE_CLIENT;
    delete childEnv.OPENCODE_SERVER_USERNAME;
    delete childEnv.OPENCODE_SERVER_PASSWORD;
    childEnv.OPENCODE_CONFIG_CONTENT = mergeInlineConfig(
      this.env.OPENCODE_CONFIG_CONTENT,
      input.agentConfig,
      isolationPolicies(config),
    );
    if (config.opencode.logLevel) {
      // V2 removed the `logLevel` config field and only accepts lowercase
      // values for the flag; the environment variable is the stable surface.
      childEnv.OPENCODE_LOG_LEVEL = config.opencode.logLevel.toLowerCase();
    }
    if (auth) {
      childEnv.OPENCODE_PASSWORD = auth.password;
    }

    const child = spawn(command, args, {
      cwd: input.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    // Track the child from the instant it exists: shutdown may race with
    // startup, and anything spawned must be killable even before ensureLocal
    // registers a server record.
    this.children.add(child);
    child.once("exit", () => this.children.delete(child));

    return new Promise<SpawnOutcome>((resolve, reject) => {
      let settled = false;
      let output = "";
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(
          new BridgeError(
            "OPENCODE_START_TIMEOUT",
            `OpenCode did not start within ${config.opencode.startupTimeout}ms.`,
            { details: { stderr: stderr.join("").slice(-2000) }, retryable: true },
          ),
        );
      }, config.opencode.startupTimeout);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        fn();
      };

      // Ensure a rejected startup never leaves a process behind.
      const fail = (error: BridgeError) => {
        finish(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          reject(error);
        });
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        if (this.stopping) {
          fail(new BridgeError("OPENCODE_UNAVAILABLE", "The bridge is shutting down."));
          return;
        }
        output += chunk.toString("utf8");
        const lines = output.split("\n");
        for (const line of lines) {
          if (line.includes("server listening on")) {
            const match = line.match(/server listening on\s+(https?:\/\/\S+)/);
            if (match?.[1]) {
              const url = normalizeBaseUrl(match[1]);
              finish(() => resolve({ url, process: child }));
              return;
            }
            fail(new BridgeError("OPENCODE_ERROR", `Could not parse server URL from: ${line}`));
            return;
          }
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr.push(text);
        if (stderr.length > 200) stderr.splice(0, stderr.length - 200);
      });

      child.on("error", (error) => {
        fail(
          new BridgeError("OPENCODE_NOT_AVAILABLE", `Failed to launch OpenCode: ${error.message}`, {
            cause: error,
          }),
        );
      });

      child.on("exit", (code) => {
        finish(() =>
          reject(
            new BridgeError(
              "OPENCODE_UNAVAILABLE",
              `OpenCode exited during startup with code ${code}.`,
              { details: { stderr: stderr.join("").slice(-2000) } },
            ),
          ),
        );
      });
    });
  }

  private async tryHealth(
    baseUrl: string,
    auth: AuthCredentials | null,
  ): Promise<ServerProbe | null> {
    return probeServer(baseUrl, auth);
  }

  private async waitForHealth(
    baseUrl: string,
    auth: AuthCredentials | null,
  ): Promise<ServerProbe | null> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (this.stopping) return null;
      const health = await this.tryHealth(baseUrl, auth);
      if (health) return health;
      await delay(300);
    }
    return null;
  }

  beginRun(key: string, sessionId?: string): void {
    const record = this.servers.get(key);
    if (!record) return;
    record.activeRuns += 1;
    record.lastUsedAt = Date.now();
    if (sessionId) record.watcher?.activate(sessionId);
  }

  endRun(key: string, sessionId?: string): void {
    const record = this.servers.get(key);
    if (!record) return;
    record.activeRuns = Math.max(0, record.activeRuns - 1);
    if (sessionId) record.watcher?.deactivate(sessionId);
  }

  isDead(key: string): boolean {
    const record = this.servers.get(key);
    return !record || record.dead;
  }

  getStatus(): ServerStatus[] {
    return [...this.servers.values()].map((record) => ({
      key: record.key,
      url: record.baseUrl,
      cwd: record.cwd,
      external: record.external,
      version: record.version,
      activeRuns: record.activeRuns,
      lastUsedAt: record.lastUsedAt,
    }));
  }

  getRunningServerKeys(): string[] {
    return [...this.servers.values()].filter((record) => !record.dead).map((record) => record.key);
  }

  private async evictIfNeeded(maxServers: number): Promise<void> {
    if (this.servers.size <= maxServers) return;
    const candidates = [...this.servers.values()]
      .filter((record) => !record.external && record.activeRuns === 0)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (this.servers.size > maxServers && candidates.length > 0) {
      const candidate = candidates.shift();
      if (!candidate) break;
      this.logger.info("evicting idle OpenCode server", { cwd: candidate.cwd });
      await this.stop(candidate.key);
    }
  }

  async stop(key: string): Promise<void> {
    const record = this.servers.get(key);
    if (!record) return;
    this.servers.delete(key);
    record.clients.clear();
    await record.watcher?.stop();
    const child = record.process;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finalize = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once("exit", finalize);
      try {
        child.kill("SIGTERM");
      } catch {
        finalize();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        finalize();
      }, 5000);
      killTimer.unref?.();
    });
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    const keys = [...this.servers.keys()];
    await Promise.allSettled(keys.map((key) => this.stop(key)));
  }

  /**
   * Synchronous last-resort cleanup for `process.on("exit")`: kills any child
   * that was spawned but not yet registered (shutdown races) so no OpenCode
   * process is orphaned when the bridge exits.
   */
  killAllSync(): void {
    for (const child of this.children) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    this.children.clear();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
