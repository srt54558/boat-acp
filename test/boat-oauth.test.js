import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../src/control/server.js';
import { boatIdentity } from '../src/control/boat-identity.js';

const issuer = 'https://example.test/';
const resource = new URL('mcp', issuer).href;
const chatgptCallback = 'https://chatgpt.com/connector_platform_oauth_redirect';
const claudeCallback = 'https://claude.ai/api/mcp/auth_callback';
const hash = value => createHash('sha256').update(value).digest('base64url');
const sandboxFor = credential => 'sandbox-' + hash(credential);

test('public Boat OAuth isolates jobs and retains no credentials on disk', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'boat-public-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let requestedScopes;
  const seen = [];
  const identity = boatIdentity('boatapp_example', issuer, {
    request: async (url, { body }) => {
      assert.equal(url.href, 'https://boat.dev/api/boat/oauth2/token');
      assert.equal(body.has('client_secret'), false);
      seen.push(body);
      return Response.json({
        access_token: 'upstream-secret-' + body.get('code'), refresh_token: 'refresh-discarded',
        expires_in: 3600, scope: requestedScopes,
      });
    },
    apiFor: credential => ({
      me: async () => ({ user: { id: await credential() } }),
      sandboxes: async ({ limit, cursor, state, namePrefix }) => {
        assert.deepEqual({ limit, cursor, state, namePrefix }, { limit: 2, cursor: 'page1', state: 'ready', namePrefix: 'demo' });
        return { sandboxes: [{ id: sandboxFor(await credential()), name: 'demo', state: 'ready', ip: 'private-address' }], pageInfo: { nextCursor: 'page2' } };
      },
      get: async ({ sandboxId }) => {
        assert.equal(sandboxFor(await credential()), sandboxId);
        return { sandbox: { id: sandboxId, name: 'demo', state: 'ready' } };
      },
      create: async ({ createSandboxRequest }) => {
        if (createSandboxRequest.visibility !== 'private') throw new Error('Test job does not provision compute');
        assert.equal(createSandboxRequest.ttlSeconds, 900);
        return { sandbox: { id: 'new-vm', state: 'provisioning' }, status: 'provisioning' };
      },
      stop: async ({ sandboxId }) => ({ status: sandboxId === sandboxFor(await credential()) ? 'archiving' : 'wrong account' }),
      resume: async ({ sandboxId }) => ({ status: sandboxId === sandboxFor(await credential()) ? 'provisioning' : 'wrong account' }),
      listFiles: async () => ({ path: '/home/user', files: Array.from({ length: 101 }, (_, i) => ({ name: String(i) })) }),
      listSandboxSnapshots: async () => ({ snapshots: [{ id: 'snapshot1', status: 'completed' }], pageInfo: { nextCursor: 'older' } }),
    }),
  });
  const config = {
    data: dir, host: '127.0.0.1', port: 0, machines: new Map(),
    oauth: { issuer, resource, boatClientId: 'boatapp_example' },
    boat: { name: 'Boat', provider: 'opencode', ttlSeconds: 900 },
  };
  let active = startServer(config, { identity });
  t.after(() => active.stop());
  await once(active.server, 'listening');
  const send = (path, options = {}) => fetch(`http://127.0.0.1:${active.server.address().port}` + path, { redirect: 'manual', ...options });
  const register = (redirectUri, method = 'none') => send('/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: method }),
  });
  assert.equal((await register('https://claude.ai/api/mcp/auth_callback/extra')).status, 400);
  assert.equal((await register('https://claude.ai/api/mcp/auth_callback?redirect=https://example.test')).status, 400);

  async function registerClient(callback, method) {
    const registration = await register(callback, method);
    assert.equal(registration.status, 201);
    const client = await registration.json();
    assert.equal(client.token_endpoint_auth_method, 'none');
    assert.equal(Object.hasOwn(client, 'client_secret'), false);
    return client;
  }
  const chatgpt = await registerClient(chatgptCallback, 'client_secret_post');
  const claude = await registerClient(claudeCallback, 'none');
  await active.stop();
  active = startServer(config, { identity });
  await once(active.server, 'listening');
  const metadata = await (await send('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);

  async function login(name, client) {
    const [callback] = client.redirect_uris;
    const verifier = 'v'.repeat(43);
    const params = new URLSearchParams({
      response_type: 'code', client_id: client.client_id, redirect_uri: callback, scope: 'jobs',
      resource, state: 'original-state', code_challenge: hash(verifier), code_challenge_method: 'S256',
    });
    const authorize = await send('/authorize?' + params);
    assert.equal(authorize.status, 302);
    const toBoat = new URL(authorize.headers.get('location'));
    requestedScopes = toBoat.searchParams.get('scope');
    for (const scope of ['sandbox.stop', 'sandbox.resume', 'snapshot.read']) assert.ok(requestedScopes.split(' ').includes(scope));
    const back = new URLSearchParams({ code: name, state: toBoat.searchParams.get('state'), iss: 'https://boat.dev' });
    assert.equal((await send('/boat/callback?' + back)).status, 403);
    const signedIn = await send('/boat/callback?' + back, {
      headers: { Cookie: authorize.headers.get('set-cookie').split(';')[0] },
    });
    assert.equal(signedIn.status, 303);
    assert.equal(hash(seen.at(-1).get('code_verifier')), toBoat.searchParams.get('code_challenge'));
    const destination = new URL(signedIn.headers.get('location'));
    assert.equal(destination.origin + destination.pathname, callback);
    assert.equal(destination.searchParams.get('state'), 'original-state');
    const code = destination.searchParams.get('code');
    const body = new URLSearchParams({
      grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: callback,
      resource, code, code_verifier: verifier,
    });
    const exchanged = await send('/token', { method: 'POST', body });
    assert.equal(exchanged.status, 200);
    const result = await exchanged.json();
    assert.equal(Object.hasOwn(result, 'refresh_token'), false);
    assert.equal((await send('/token', { method: 'POST', body })).status, 400);
    return result.access_token;
  }
  async function rpc(token, method, params) {
    const response = await send('/mcp', {
      method: 'POST', headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  const call = (token, name, args = {}) => rpc(token, 'tools/call', { name, arguments: args });

  const first = await login('one', chatgpt);
  const second = await login('two', claude);
  const { tools } = await rpc(first, 'tools/list', {});
  assert.equal(tools.length, 15);
  assert.ok(tools.every(tool => tool.description && tool.inputSchema.type === 'object'));
  assert.equal(tools.find(tool => tool.name === 'stop_sandbox').annotations.destructiveHint, true);
  const query = { cursor: 'page1', limit: 2, state: 'ready', namePrefix: 'demo' };
  const alpha = (await call(first, 'list_sandboxes', query)).structuredContent;
  const beta = (await call(second, 'list_sandboxes', query)).structuredContent;
  assert.notEqual(alpha.sandboxes[0].sandboxId, beta.sandboxes[0].sandboxId);
  assert.equal(alpha.nextCursor, 'page2');
  assert.equal(Object.hasOwn(alpha.sandboxes[0], 'ip'), false);
  const sandbox = { sandboxId: alpha.sandboxes[0].sandboxId };
  assert.equal((await call(first, 'get_sandbox', sandbox)).structuredContent.sandbox.state, 'ready');
  assert.equal((await call(first, 'create_sandbox')).structuredContent.status, 'provisioning');
  assert.equal((await call(first, 'stop_sandbox', sandbox)).structuredContent.status, 'archiving');
  assert.equal((await call(first, 'resume_sandbox', sandbox)).structuredContent.status, 'provisioning');
  const files = (await call(first, 'list_sandbox_files', sandbox)).structuredContent;
  assert.equal(files.files.length, 100);
  assert.equal(files.truncated, true);
  assert.equal((await call(first, 'list_sandbox_snapshots', sandbox)).structuredContent.nextCursor, 'older');
  const start = { requestId: 'same', machineId: 'boat', projectId: 'sandbox', instruction: 'test', outputs: [] };
  const selected = { ...start, ...sandbox };
  const a = (await call(first, 'start_job', selected)).structuredContent;
  assert.equal(a.sandboxId, sandbox.sandboxId);
  assert.equal((await call(first, 'start_job', selected)).structuredContent.jobId, a.jobId);
  const b = (await call(second, 'start_job', start)).structuredContent;
  assert.notEqual(a.jobId, b.jobId);
  assert.equal((await call(first, 'get_job', { jobId: b.jobId })).isError, true);
  assert.equal((await call(first, 'get_artifact', { jobId: b.jobId, name: 'test.txt' })).isError, true);
  assert.equal((await call(first, 'cancel_job', { jobId: b.jobId, revision: 0, requestId: 'cancel' })).isError, true);
  assert.deepEqual((await call(first, 'list_jobs')).structuredContent.jobs.map(job => job.jobId), [a.jobId]);

  const db = new DatabaseSync(join(dir, 'jobs.sqlite'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='oauth_tokens'").get().n, 0);
  for (const { record } of db.prepare('SELECT record FROM oauth_public_clients').all()) {
    assert.equal(Object.hasOwn(JSON.parse(record), 'client_secret'), false);
  }
  const records = JSON.stringify(db.prepare('SELECT record FROM jobs').all());
  for (const secret of [first, second, 'upstream-secret-one', 'refresh-discarded']) assert.equal(records.includes(secret), false);
  db.close();
});
