import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '../src/control/server.js';
import { boatApi } from '../src/control/boat.js';
import { connectRunner } from '../src/control/runner.js';

const screenshot = Buffer.from('89504e470d0a1a0a00000000', 'hex');

async function setup(t, boatApi, sandboxId) {
  const root = await mkdtemp(join(tmpdir(), 'machine-mcp-'));
  const project = join(root, 'project');
  await mkdir(project);
  await writeFile(join(project, 'AGENTS.md'), 'Keep the demo project scoped.');
  const config = {
    host: '127.0.0.1', port: 0, data: root, devToken: 'private-test-token',
    machines: new Map([['mac', { name: 'Mac', token: '01234567890123456789012345678901' }]]),
    ...(boatApi ? { boat: { name: 'Boat cloud', provider: 'opencode', ttlSeconds: 900, sandboxId } } : {}),
  };
  const runtime = startServer(config, boatApi ? { api: boatApi } : {});
  await once(runtime.server, 'listening');
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  const controller = new AbortController();
  let runner;
  const clients = await Promise.all([1, 2].map(async () => {
    const client = new Client({ name: 'test-chat', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { Authorization: `Bearer ${config.devToken}` } },
    }));
    return client;
  }));
  t.after(async () => {
    controller.abort();
    await runner;
    await Promise.all(clients.map(client => client.close()));
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  return {
    base,
    config,
    call: (name, args = {}, client = 0) => clients[client].callTool({ name, arguments: args }),
    run(launch) {
      runner = connectRunner({ server: base, machineId: 'mac', codex: 'codex', turnTimeoutSeconds: 30,
        projects: [{ id: 'demo', name: 'Demo', root: project }],
      }, config.machines.get('mac').token, controller.signal, launch).catch(error => {
        if (!controller.signal.aborted) throw error;
      });
    },
  };
}

async function until(check) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('Timed out waiting for job state');
}

test('runs a scoped machine job across two MCP clients and returns immutable output', { timeout: 20_000 }, async t => {
  const app = await setup(t);
  const { call } = app;
  assert.equal((await fetch(new URL('/mcp', app.base), { method: 'POST' })).status, 401);
  const request = { requestId: 'local-job', machineId: 'mac', projectId: 'demo', instruction: 'Create hello-world.txt', outputs: ['hello-world.txt'] };
  assert.equal((await call('start_job', request)).isError, true);
  let finishFirst;
  let count = 0;
  let resumed;
  app.run((_config, root, prompt, thread, onMessage) => {
    const id = '00000000-0000-0000-0000-000000000001';
    if (++count === 1) {
      onMessage('first turn');
      return {
        finished: new Promise(resolve => { finishFirst = () => resolve({ ok: true, thread: id }); }),
        stop: () => finishFirst(),
      };
    }
    resumed = thread;
    assert.match(prompt, /say hello/);
    const jobDir = prompt.match(/\.machine-mcp-output\/([a-f0-9-]+)/)[1];
    return {
      finished: writeFile(join(root, '.machine-mcp-output', jobDir, 'hello-world.txt'), 'hello from Mac\n').then(() => {
        onMessage('hello from Mac');
        return { ok: true, thread: id };
      }),
      stop() {},
    };
  });
  await until(async () => (await call('list_machines')).structuredContent.machines[0].online);
  const brief = (await call('get_machine_brief', { machineId: 'mac', projectId: 'demo' })).structuredContent;
  assert.match(brief.project.brief, /Keep the demo/);
  const { jobId } = (await call('start_job', request)).structuredContent;
  assert.equal((await call('start_job', request, 1)).structuredContent.jobId, jobId);
  assert.equal((await call('start_job', { ...request, instruction: 'different' })).isError, true);
  await until(() => finishFirst);
  const steer = { requestId: 'steer-1', jobId, revision: 0, instruction: 'say hello in the file' };
  assert.equal((await call('steer_job', steer, 1)).structuredContent.revision, 1);
  assert.equal((await call('steer_job', { ...steer, requestId: 'stale' })).isError, true);
  finishFirst();
  const job = await until(async () => {
    const { structuredContent: value } = await call('get_job', { jobId }, 1);
    return value.status === 'completed' && value;
  });
  assert.equal(count, 2);
  assert(resumed);
  assert.equal(job.lastAcceptedRevision, 1);
  const artifact = await call('get_artifact', { jobId, name: 'hello-world.txt' }, 1);
  assert.equal(Buffer.from(artifact.content[1].resource.blob, 'base64').toString(), 'hello from Mac\n');
});

test('Boat jobs capture results and cancellation is scoped to a conversation', { timeout: 20_000 }, async t => {
  const cancelled = [];
  let waitForCancel = false;
  let eventCalls = 0;
  const api = {
    create: async () => ({ sandbox: { id: 'boat-1' } }),
    get: async () => ({ sandbox: { state: 'ready' } }),
    command: async () => ({ exitCode: 0 }),
    prompt: async () => ({ conversationId: 'conversation-1', promptId: 'prompt-1' }),
    promptRunStatus: async () => ({ promptRun: {
      done: !waitForCancel || cancelled.length > 0, status: cancelled.length ? 'interrupted' : 'finished',
    } }),
    events: async ({ cursor }) => {
      if (++eventCalls === 1) throw Object.assign(new Error('Transport disconnected'), { name: 'FetchError' });
      return { events: cursor ? [] : [
        { id: 'event-1', timestamp: 1, conversationId: 'conversation-1', type: 'response', data: { content: 'Captured.' } },
      ] };
    },
    readFile: async () => ({ success: true, size: screenshot.length, content: screenshot.toString('base64') }),
    interrupt: async input => { cancelled.push(input); },
  };
  const { call } = await setup(t, api);
  const args = { requestId: 'boat-job', machineId: 'boat', projectId: 'sandbox', instruction: 'Capture the page', outputs: ['hello.png'] };
  const { jobId } = (await call('start_job', args)).structuredContent;
  const job = await until(async () => {
    const { structuredContent: value } = await call('get_job', { jobId });
    return value.status === 'completed' && value;
  });
  assert.equal(job.summary, 'Captured.');
  const artifact = await call('get_artifact', { jobId, name: 'hello.png' });
  assert.equal(artifact.content[1].type, 'image');
  assert.deepEqual(Buffer.from(artifact.content[1].data, 'base64'), screenshot);
  waitForCancel = true;
  const next = (await call('start_job', { ...args, requestId: 'boat-cancel', outputs: [] })).structuredContent.jobId;
  await until(async () => (await call('get_job', { jobId: next })).structuredContent.status === 'running');
  await call('cancel_job', { jobId: next, requestId: 'cancel-1', revision: 0 });
  await until(async () => (await call('get_job', { jobId: next })).structuredContent.status === 'cancelled');
  assert.deepEqual(cancelled, [{ sandboxId: 'boat-1', conversation: 'conversation-1' }]);
  assert.equal((await call('get_job', { jobId })).structuredContent.status, 'completed');
});

test('live local Codex can write an artifact through the MCP runner', {
  skip: process.env.MACHINE_MCP_LIVE_CODEX !== '1', timeout: 110_000,
}, async t => {
  const app = await setup(t);
  const { call } = app;
  app.run();
  await until(async () => (await call('list_machines')).structuredContent.machines[0].online);
  const { jobId } = (await call('start_job', {
    requestId: 'live-mac', machineId: 'mac', projectId: 'demo',
    instruction: 'Create hello.txt containing only HELLO_FROM_LOCAL_CODEX followed by one newline. Then report completion. Stay inside this demo directory.',
    outputs: ['hello.txt'],
  })).structuredContent;
  let result;
  for (let i = 0; i < 85; i++) {
    result = (await call('get_job', { jobId }, 1)).structuredContent;
    if (!['queued', 'running'].includes(result.status)) break;
    await sleep(1000);
  }
  assert.equal(result.status, 'completed', result.summary);
  const artifact = await call('get_artifact', { jobId, name: 'hello.txt' }, 1);
  assert.equal(Buffer.from(artifact.content[1].resource.blob, 'base64').toString(), 'HELLO_FROM_LOCAL_CODEX\n');
});

test('live Boat OpenCode captures a browser screenshot through MCP', {
  skip: process.env.MACHINE_MCP_LIVE_BOAT !== '1', timeout: 230_000,
}, async t => {
  const api = boatApi(process.env.BOAT_API_KEY);
  const create = api.create.bind(api);
  const sandboxes = [];
  api.create = async (...args) => {
    const result = await create(...args);
    sandboxes.push(result.sandbox.id);
    return result;
  };
  const { call } = await setup(t, api, process.env.MACHINE_MCP_TEST_SANDBOX_ID);
  t.after(async () => {
    for (const sandboxId of sandboxes) await api.stop({ sandboxId }, { signal: AbortSignal.timeout(15_000) })
      .catch(error => console.error('Test sandbox auto-stop remains active:', error.response?.status ?? error.name));
  });
  const { jobId } = (await call('start_job', {
    requestId: 'live-boat', machineId: 'boat', projectId: 'sandbox',
    instruction: 'Create an accessible standalone Hello World site in index.html. Use installed Chrome or Chromium in headless mode to capture the website into hello.png. Working directory is the absolute path in the preceding instructions. Verify both files. Do not deploy.',
    outputs: ['index.html', 'hello.png'],
  })).structuredContent;
  let result;
  for (let i = 0; i < 190; i++) {
    result = (await call('get_job', { jobId }, 1)).structuredContent;
    if (!['queued', 'running'].includes(result.status)) break;
    await sleep(1000);
  }
  assert.equal(result.status, 'completed', result.summary);
  const artifact = await call('get_artifact', { jobId, name: 'hello.png' }, 1);
  assert.equal(artifact.structuredContent.mimeType, 'image/png');
  const bytes = Buffer.from(artifact.content[1].data ?? artifact.content[1].resource.blob, 'base64');
  assert(bytes.length > 1000);
  if (process.env.MACHINE_MCP_SCREENSHOT_OUT) {
    await writeFile(process.env.MACHINE_MCP_SCREENSHOT_OUT, bytes, { flag: 'wx', mode: 0o600 });
  }
});

test('requires the configured user, MCP resource and OAuth scope', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'machine-mcp-oauth-'));
  const pair = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(pair.publicKey), kid: 'test-key', alg: 'ES256' };
  const signer = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ keys: [jwk] })));
  signer.listen(0, '127.0.0.1');
  await once(signer, 'listening');
  const issuer = 'https://issuer.example.test';
  const resource = 'https://mcp.example.test/mcp';
  const runtime = startServer({
    host: '127.0.0.1', port: 0, data: root, machines: new Map(),
    oauth: { issuer, resource, subject: 'owner', jwks: `http://127.0.0.1:${signer.address().port}/jwks` },
  });
  await once(runtime.server, 'listening');
  t.after(async () => {
    await runtime.stop();
    await new Promise(resolve => signer.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const mcp = new URL(`http://127.0.0.1:${runtime.server.address().port}/mcp`);
  const token = (subject, audience, scope) => new SignJWT({ scope })
    .setProtectedHeader({ alg: 'ES256', kid: 'test-key' })
    .setIssuer(issuer).setSubject(subject).setAudience(audience).setExpirationTime('5m').sign(pair.privateKey);
  const metadata = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', mcp));
  assert.equal((await metadata.json()).resource, resource);
  for (const claims of [['other', resource, 'jobs'], ['owner', issuer, 'jobs'], ['owner', resource, 'read']]) {
    const response = await fetch(mcp, { method: 'POST', headers: { Authorization: `Bearer ${await token(...claims)}` } });
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /resource_metadata/);
  }
  const client = new Client({ name: 'authorized-chat', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(mcp, { requestInit: {
      headers: { Authorization: `Bearer ${await token('owner', resource, 'jobs')}` },
    } }));
    const tools = await client.listTools();
    assert.equal(tools.tools.find(tool => tool.name === 'start_job').annotations.readOnlyHint, false);
    assert.deepEqual((await client.callTool({ name: 'list_machines', arguments: {} })).structuredContent, { machines: [] });
  } finally {
    await client.close();
  }
});
