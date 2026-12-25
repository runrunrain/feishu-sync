/** Private JSONL pipe. Rust owns HTTP, credentials, sessions and the idle lifetime.
 * Never expose a listener or accept a root from an individual request.
 */
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { KbQueryService } from '../kb/search/kb-query-service.js';
import { RawQueryService } from '../kb/raw-query-service.js';
import { createKbDispatcher, KB_MCP_INSTRUCTIONS, RAW_MCP_INSTRUCTIONS, kbMcpError } from './kb-mcp-tools.js';

async function main() {
  const [root, catalog] = process.argv.slice(2);
  if (!root || !catalog) throw new Error('missing roots');
  const dispatcher = createKbDispatcher(
    new KbQueryService(root, { prewarm: false }),
    new RawQueryService(catalog),
  );
  const write = async (value: unknown) => {
    if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain');
  };
  const input = createInterface({ input: process.stdin });
  await write({ tools: dispatcher.tools, instructions: KB_MCP_INSTRUCTIONS + RAW_MCP_INSTRUCTIONS });
  for await (const line of input) {
    const { params, client, state } = JSON.parse(line);
    const parsed = CallToolRequestSchema.safeParse({ method: 'tools/call', params });
    const result = parsed.success
      ? await dispatcher.call(parsed.data, state, client)
      : kbMcpError(parsed.error);
    await write({ result, state });
  }
}
void main().catch(() => {
  process.exitCode = 1;
  process.stdin.destroy();
});
