/**
 * Drives the built server against the real game, exactly as an MCP client would.
 * Usage: node scripts/live-check.ts <tool> ['{"json":"args"}'] [<tool> ['{...}'] ...]
 * "wait 5" pauses for 5 seconds between tools.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const client = new Client({ name: 'live-check', version: '1.0.0' });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: ['dist/index.js'], env: process.env as Record<string, string>, stderr: 'inherit' }),
);
const argv = process.argv.slice(2);
while (argv.length > 0) {
  const name = argv.shift()!;
  if (name === 'wait') {
    await new Promise((r) => setTimeout(r, Number(argv.shift()) * 1000));
    continue;
  }
  const args = argv[0]?.startsWith('{') ? JSON.parse(argv.shift()!) : {};
  const started = Date.now();
  const result = await client.callTool(
    { name, arguments: args },
    { onprogress: (p) => console.log(`   … ${p.progress}/${p.total ?? '?'} ${p.message ?? ''}`) },
  );
  const text = (result.content as { text?: string }[]).map((c) => c.text ?? '').join('\n');
  console.log(`\n=== ${name} ${JSON.stringify(args)} (${Date.now() - started} ms)${result.isError ? ' ERROR' : ''}\n${text}`);
}
await client.close();
