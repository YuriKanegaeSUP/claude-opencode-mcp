import { OpenCode, type OpenCodeClient } from "@opencode/client";

export interface AuthCredentials {
  username: string;
  password: string;
}

export function basicAuthHeader(credentials: AuthCredentials): string {
  const raw = `${credentials.username}:${credentials.password}`;
  return `Basic ${Buffer.from(raw, "utf8").toString("base64")}`;
}

export interface WorkspaceClient {
  /** OpenCode 2 HTTP client. */
  api: OpenCodeClient;
  /** Workspace directory sent as the request `location`. */
  directory: string;
}

export interface WorkspaceClientOptions {
  baseUrl: string;
  directory: string;
  auth?: AuthCredentials | null;
}

/**
 * Build an OpenCode 2 client bound to a workspace directory.
 *
 * V2 scopes requests with an explicit `location` object instead of the V1
 * `x-opencode-directory` header, so the directory is carried alongside the
 * client and passed per call.
 */
export function createWorkspaceClient(options: WorkspaceClientOptions): WorkspaceClient {
  const headers: Record<string, string> = {};
  if (options.auth) headers.Authorization = basicAuthHeader(options.auth);

  return {
    api: OpenCode.make({ baseUrl: normalizeBaseUrl(options.baseUrl), headers }),
    directory: options.directory,
  };
}

export function locationOf(client: WorkspaceClient): { directory: string } {
  return { directory: client.directory };
}

export function normalizeBaseUrl(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

export interface ServerProbe {
  apiVersion: 1 | 2;
  version: string;
}

async function fetchJson(
  url: string,
  auth?: AuthCredentials | null,
): Promise<Record<string, unknown> | null> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (auth) headers.Authorization = basicAuthHeader(auth);
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Identify a running OpenCode server and its API generation.
 *
 * V2 exposes `/api/info`; V1 exposed `/global/health`. The bridge only speaks
 * V2, but probing V1 turns a confusing connection error into an actionable
 * version message.
 */
export async function probeServer(
  baseUrl: string,
  auth?: AuthCredentials | null,
): Promise<ServerProbe | null> {
  const base = normalizeBaseUrl(baseUrl);
  const v2 = await fetchJson(`${base}/api/info`, auth);
  if (typeof v2?.version === "string") return { apiVersion: 2, version: v2.version };

  const v1 = await fetchJson(`${base}/global/health`, auth);
  if (v1?.healthy === true) {
    return { apiVersion: 1, version: typeof v1.version === "string" ? v1.version : "1.x" };
  }
  return null;
}
