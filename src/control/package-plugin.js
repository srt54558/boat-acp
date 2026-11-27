import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [endpoint, archive = 'boat-machines.zip'] = process.argv.slice(2);
if (!endpoint) throw new Error('Usage: npm run plugin:package -- https://your-host/mcp [archive.zip]');
const url = new URL(endpoint);
if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/mcp') {
  throw new Error('Provide the deployed HTTPS /mcp URL without credentials or query parameters');
}
const scratch = await mkdtemp(join(tmpdir(), 'boat-machines-plugin-'));
const output = resolve(archive);
try {
  const target = join(scratch, 'boat-machines');
  await cp(new URL('../../plugin/boat-machines/', import.meta.url), target, { recursive: true });
  await writeFile(join(target, 'mcp.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { 'boat-machines': {
      type: 'streamable-http', url: url.href,
      extensions: { 'com.openai': { auth: { type: 'oauth', client: { mode: 'dcr' }, baseScopes: ['jobs'] } } },
    } },
  }, null, 2) + '\n');
  execFileSync('zip', ['-q', '-r', join(scratch, 'plugin.zip'), 'boat-machines'], { cwd: scratch });
  await cp(join(scratch, 'plugin.zip'), output, { force: false, errorOnExist: true });
  console.log(output);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
