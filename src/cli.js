#!/usr/bin/env node
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BoatApi, Configuration } from '@boatdev/sdk';
import { Sessions, providers } from './sessions.js';
import { State } from './state.js';
import { WorkspaceSync } from './sync.js';
import { serve } from './transport.js';

const log = message => process.stderr.write(`boat-acp: ${message}\n`);
const basePath = process.env.BOAT_BASE_URL ?? 'https://boat.dev/api/v1';

function argumentsFrom(argv) {
  const { values } = parseArgs({
    args: argv[0] === 'acp' ? argv.slice(1) : argv,
    options: {
      isolation: { type: 'string', default: 'workspace' },
      provider: { type: 'string', default: 'claude' },
      model: { type: 'string' },
      size: { type: 'string', default: 'default' },
      ttl: { type: 'string', default: '3600' },
      sync: { type: 'string', default: 'git' },
      'include-env': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return values;
  for (const [key, allowed] of Object.entries({
    isolation: ['workspace', 'session'], provider: Object.keys(providers),
    size: ['small', 'default', 'large'], sync: ['git', 'tar', 'none'],
  })) {
    if (!allowed.includes(values[key])) throw new Error(`--${key} must be one of ${allowed.join(', ')}`);
  }
  const ttl = Number(values.ttl);
  if (!/^\d+$/.test(values.ttl) || !Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('--ttl must be a positive integer in seconds');
  return { ...values, ttl, includeEnv: Boolean(values['include-env']) };
}

async function catalog() {
  try {
    const url = process.env.BOAT_MODEL_CATALOG_URL ?? new URL('/api/provider-models', basePath);
    const response = await fetch(url, { signal: AbortSignal.timeout(3500) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    log(`Could not load the Boat model catalog (${error.message}); harness defaults remain available.`);
    return {};
  }
}

async function main() {
  const options = argumentsFrom(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(
      'Usage: boat-acp [--isolation workspace|session] [--provider NAME] [--model ID]\n' +
      '                [--size small|default|large] [--ttl SECONDS] [--sync git|tar|none]\n' +
      '                [--include-env]\n' +
      'Set BOAT_API_KEY in the process environment.\n',
    );
    return;
  }
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) console[method] = (...args) => log(args.join(' '));
  const directory = resolve(process.env.BOAT_ACP_STATE_DIR ?? resolve(homedir(), '.boat'));
  const state = new State(directory);
  const api = new BoatApi(new Configuration({
    basePath: basePath.replace(/\/$/, ''),
    accessToken: () => {
      if (!process.env.BOAT_API_KEY) throw new Error('Set BOAT_API_KEY to use Boat sandbox sessions.');
      return process.env.BOAT_API_KEY;
    },
    // Use the ordinary fetch implementation for HTTP/1.1 localhost fixtures.
    ...(new URL(basePath).protocol === 'http:' ? { fetchApi: fetch } : {}),
  }));
  const sessions = new Sessions(api, state, new WorkspaceSync(api, directory), { ...options, catalog }, log);
  const transport = serve(process.stdin, process.stdout, sessions.dispatch.bind(sessions), log);
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      transport.detach();
      setTimeout(() => process.exit(0), 750).unref();
    });
  }
  try {
    await transport.done;
  } finally {
    state.db.close();
  }
}

main().catch(error => {
  log(error.message);
  process.exitCode = 1;
});
