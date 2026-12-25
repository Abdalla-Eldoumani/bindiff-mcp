import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// Nothing here changes a file or talks to anything but binutils.
export const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

// The most text one reply carries, because all of it ends up in front of a model.
const MAX_REPLY = 100_000;

/**
 * Turn what a tool returns, or what it throws, into a reply
 */
export async function reply(doing: string, work: () => Promise<string>): Promise<CallToolResult> {
  try {
    let text = await work();
    if (text.length > MAX_REPLY) {
      text = `${text.slice(0, MAX_REPLY)}\n\n_Cut here. The whole report is ${text.length} characters._`;
    }
    return { content: [{ type: 'text', text }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: 'text', text: `Error ${doing}: ${message}` }], isError: true };
  }
}
