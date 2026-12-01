import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export type ToolHandler = (args: any, extra?: any) => Promise<any>;

/** Capture the handlers passed to `server.registerTool` so tools can be unit tested. */
export function captureToolHandlers(): { server: McpServer; handlers: Map<string, ToolHandler> } {
  const handlers = new Map<string, ToolHandler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
      return {} as never;
    },
  } as unknown as McpServer;
  return { server, handlers };
}
