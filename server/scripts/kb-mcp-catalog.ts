/** Offline build input. A Cargo-only build must not depend on npm or the user's KB. */
import fs from 'node:fs';
import { kbMcpTools, KB_MCP_INSTRUCTIONS, RAW_MCP_INSTRUCTIONS } from '../src/mcp/kb-mcp-tools.js';

const output = new URL('../../native/kb-mcp/tools.json', import.meta.url);
const tools = kbMcpTools(true)
  .map((tool) => JSON.stringify(tool))
  .join(',\n');
const instructions = JSON.stringify(KB_MCP_INSTRUCTIONS + RAW_MCP_INSTRUCTIONS);
const contract = `{"instructions":${instructions},"tools":[\n${tools}\n]}\n`;
if (process.argv.includes('--check')) {
  if (fs.readFileSync(output, 'utf8').replace(/\r\n/g, '\n') !== contract) {
    throw new Error('Rust MCP 工具契约已变更，请运行 npm run kb:mcp:catalog');
  }
} else {
  fs.writeFileSync(output, contract);
}
