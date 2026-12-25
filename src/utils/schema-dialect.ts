import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

type Handler = (request: unknown, extra: unknown) => Promise<{ tools?: Array<{ inputSchema: object }> }>;

/**
 * Drop the "$schema": draft-07 line the SDK puts on every tool's input schema. Some clients turn a
 * tool down for naming an old draft, and nothing in these schemas depends on it.
 *
 * The handler map is private to the SDK. If a release renames it, this does nothing and a test fails.
 */
export function stripSchemaDialect(server: McpServer): void {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, Handler> })._requestHandlers;
  const list = handlers?.get('tools/list');
  if (!handlers || !list) return;
  handlers.set('tools/list', async (request, extra) => {
    const result = await list(request, extra);
    for (const tool of result.tools ?? []) delete (tool.inputSchema as { $schema?: string }).$schema;
    return result;
  });
}
