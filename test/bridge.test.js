import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'boat-acp-test-'));
  const host = join(root, 'local');
  const guest = join(root, 'guest');
  await Promise.all([mkdir(host), mkdir(guest)]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const state = { creates: 0, resumes: 0, sandboxState: 'ready', events: [], prompts: [], interrupts: [], uploads: [] };
  const pathInGuest = name => name.replace(/^\/home\/user(?=\/|$)/, guest);
  const sandbox = () => ({ id: 'test-sandbox', labels: state.labels, state: state.sandboxState });
  const publish = (turn, type, data) => state.events.push({
    id: String(state.events.length + 1), timestamp: 1000 + state.events.length,
    taskId: turn.id, conversationId: turn.conversationId, type, data,
  });
  const api = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const bytes = Buffer.concat(body);
    const url = new URL(req.url, 'http://' + req.headers.host);
    const { pathname, searchParams } = url;
    const method = req.method;
    const respond = data => res.end(JSON.stringify(data));
    try {
      if (pathname === '/transfer') {
        const path = pathInGuest(searchParams.get('path'));
        if (method === 'PUT') await writeFile(path, bytes);
        return res.end(method === 'GET' ? await readFile(path) : '');
      }
      const data = bytes.length ? JSON.parse(bytes) : {};
      if (pathname === '/api/provider-models') return respond({
        codex: { models: [{ id: 'codex-fixture', label: 'Fixture Model' }] },
      });
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      if (pathname === '/api/v1/sandboxes') {
        if (method === 'GET') return respond({ sandboxes: state.creates ? [sandbox()] : [] });
        if (state.billingRequired) {
          res.statusCode = 402;
          return respond({ error: { code: 'billing_required', message: 'An active Boat plan is required to create sandboxes.' } });
        }
        state.creates++;
        state.labels = data.labels;
        assert.equal(data.ttlSeconds, 3600);
        return respond({ sandbox: sandbox() });
      }
      const prefix = '/api/v1/sandboxes/test-sandbox';
      assert(pathname.startsWith(prefix), pathname);
      const operation = pathname.slice(prefix.length);
      if (!operation) return respond({ sandbox: sandbox() });
      if (operation === '/resume') {
        state.sandboxState = 'ready';
        state.resumes++;
        return respond({ ok: true });
      }
      if (operation === '/commands') {
        const command = data.command.replaceAll('/home/user/', guest + '/');
        const result = await exec('/bin/sh', ['-c', command]).then(
          ({ stdout, stderr }) => ({ stdout, stderr, exitCode: 0 }),
          ({ stdout, stderr, code }) => ({ stdout, stderr, exitCode: code }),
        );
        return respond({ ok: true, type: 'command.finished', success: result.exitCode === 0, timedOut: false, ...result });
      }
      if (operation === '/files' && method === 'PUT') {
        state.uploads.push(data.path);
        await writeFile(pathInGuest(data.path), Buffer.from(data.content, 'base64'));
        return respond({ ok: true, success: true });
      }
      if (operation === '/files/download-url' || operation === '/files/upload-url') {
        return respond({ url: url.origin + '/transfer?' + new URLSearchParams({ path: data.path }) });
      }
      if (operation === '/prompt') {
        const turn = {
          id: 'prompt-' + (state.prompts.length + 1),
          conversationId: data.conversationId ?? 'convo-' + (state.prompts.length + 1),
          body: data,
        };
        state.prompts.push(turn);
        publish(turn, 'prompt', { prompt: data.prompt });
        publish(turn, 'response', { content: 'Hello', is_streaming: true });
        publish(turn, 'response', { tools: [{ use: { id: 'x', name: 'Edit', input: {} } }] });
        if (state.edit) await state.edit(data, pathInGuest);
        return respond({ promptId: turn.id, conversationId: turn.conversationId });
      }
      if (operation === '/events') {
        assert.equal(searchParams.get('sort'), 'asc');
        const cursor = searchParams.get('cursor');
        const after = cursor ? Number(Buffer.from(cursor, 'base64url').toString().split(':')[1]) : 0;
        const filtered = state.events.filter(event => event.conversationId === searchParams.get('conversation') && Number(event.id) > after);
        return respond({ events: filtered, pageInfo: { nextCursor: null, hasMore: false } });
      }
      if (operation === '/interrupt') {
        state.interrupts.push(searchParams.get('conversation'));
        return respond({ ok: true });
      }
      if (operation.startsWith('/prompts/')) {
        const turn = state.prompts.find(value => operation.endsWith('/' + value.id));
        const interrupted = state.interrupts.includes(turn.conversationId);
        const done = interrupted || !state.hold;
        if (done && !turn.done) {
          turn.done = true;
          publish(turn, 'response', { content: 'Hello world', tools: [{ result: { tool_use_id: 'x', content: 'done' } }] });
        }
        return respond({ promptRun: { done, status: !done ? 'running' : interrupted ? 'interrupted' : 'finished' } });
      }
      throw new Error('Unhandled operation ' + operation);
    } catch (error) {
      state.error = error;
      res.statusCode = 500;
      respond({ error: error.message });
    }
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => api.close());
  function start(sync = 'none') {
    const child = spawn(process.execPath, ['src/cli.js', '--sync', sync], {
      env: { ...process.env, BOAT_API_KEY: 'fixture-token', BOAT_BASE_URL: `http://127.0.0.1:${api.address().port}/api/v1`,
        BOAT_ACP_STATE_DIR: join(root, 'state') }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    t.after(() => { child.kill(); return exited; });
    const frames = [];
    const pending = new Map();
    let diagnostics = '';
    child.stderr.on('data', data => { diagnostics += data; });
    createInterface({ input: child.stdout }).on('line', line => {
      const frame = JSON.parse(line);
      assert.equal(frame.jsonrpc, '2.0');
      frames.push(frame);
      pending.get(frame.id)?.(frame.result ?? frame.error);
      pending.delete(frame.id);
    });
    let id = 0;
    const send = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    const call = (method, params = {}) => new Promise(resolve => {
      const requestId = ++id;
      pending.set(requestId, resolve);
      send({ id: requestId, method, params });
    });
    return { child, exited, frames, call, notify: (method, params) => send({ method, params }),
      diagnostics: () => diagnostics, updates: () => frames.flatMap(frame => frame.params?.update ? [frame.params.update] : []) };
  }
  return { root, host, guest, state, start };
}

const setup = (client, method, cwd, sessionId) => client.call('session/' + method, {
  cwd, sessionId, mcpServers: [{ name: 't3-code', type: 'http', url: 'http://127.0.0.1:9999' }],
});
const initialize = client => client.call('initialize', { protocolVersion: 1 });
const prompt = (client, sessionId) => client.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Go' }] });
const agentText = client => client.updates().filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content.text);

test('creates distinct conversations, drains final output, and resumes after SIGTERM', { timeout: 15000 }, async t => {
  const { start, state, host } = await fixture(t);
  const first = start();
  assert.equal((await setup(first, 'new', host)).code, -32600);
  assert.equal((await initialize(first)).protocolVersion, 1);
  const { sessionId, configOptions } = await setup(first, 'new', host);
  assert.equal(configOptions[0].options.length, 7);
  assert.equal((await setup(first, 'new', host)).sessionId.startsWith('sess_'), true);
  assert.match(first.diagnostics(), /Skipping injected MCP/);
  assert.equal(state.creates, 1);
  assert.deepEqual(await prompt(first, sessionId), { stopReason: 'end_turn' });
  assert.equal(state.prompts[0].body.new, true);
  assert.deepEqual(agentText(first), ['Hello', ' world']);
  assert(first.updates().some(update => update.sessionUpdate === 'tool_call_update' && update.status === 'completed'));
  first.child.kill('SIGTERM');
  assert.equal((await first.exited)[0], 0);
  state.sandboxState = 'archived';

  const second = start();
  await initialize(second);
  assert((await setup(second, 'resume', host, sessionId)).configOptions);
  assert.equal(state.resumes, 1);
  assert.deepEqual(second.updates(), []);
  const config = await second.call('session/set_config_option', { sessionId, configId: 'harness', value: 'codex' });
  assert(config.configOptions[1].options.some(option => option.value === 'codex-fixture'));
  await second.call('session/set_config_option', { sessionId, configId: 'model', value: 'codex-fixture' });
  assert.deepEqual(await prompt(second, sessionId), { stopReason: 'end_turn' });
  assert.equal(state.prompts[1].body.conversationId, 'convo-1');
  assert.equal(state.prompts[1].body.model, 'codex-fixture');
  assert.deepEqual(agentText(second), ['Hello', ' world']);
  assert((await setup(second, 'load', host, sessionId)).configOptions);
  assert.equal(second.updates().filter(update => update.sessionUpdate === 'user_message_chunk').length, 2);
  assert.ifError(state.error);
});

test('cancels only the active conversation and drains trailing events', { timeout: 12000 }, async t => {
  const { start, state, host } = await fixture(t);
  state.hold = true;
  const client = start();
  await initialize(client);
  const { sessionId } = await setup(client, 'new', host);
  const pending = prompt(client, sessionId);
  while (!agentText(client).length) {
    const result = await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 25))]);
    assert.equal(result, undefined);
  }
  client.notify('session/cancel', { sessionId });
  assert.deepEqual(await pending, { stopReason: 'cancelled' });
  assert.deepEqual(state.interrupts, ['convo-1']);
  assert.deepEqual(agentText(client), ['Hello', ' world']);
  assert.ifError(state.error);
});

test('syncs Git changes, binary files, exclusions, rewind, and concurrent edits', { timeout: 30000 }, async t => {
  const { start, state, host } = await fixture(t);
  await exec('git', ['init', '--quiet', host]);
  await writeFile(join(host, 'tracked.txt'), 'base\n');
  await writeFile(join(host, 'delete.txt'), 'delete me');
  await writeFile(join(host, '.env.local'), 'secret');
  await writeFile(join(host, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(host, 'ignored.txt'), 'private');
  await exec('git', ['-C', host, 'add', '--all']);
  const originalIndex = await readFile(join(host, '.git/index'));
  const binary = Buffer.from([0, 255, 11]);
  state.edit = async (data, translatePath) => {
    const remote = translatePath(data.prompt.match(/workspace: ([^.]+)\./)[1]);
    assert.equal(await readFile(join(remote, 'tracked.txt'), 'utf8'), 'base\n');
    await assert.rejects(readFile(join(remote, '.env.local')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(remote, 'ignored.txt')), { code: 'ENOENT' });
    await writeFile(join(remote, 'tracked.txt'), 'updated by Boat\n');
    await writeFile(join(remote, 'file.bin'), binary);
    await rm(join(remote, 'delete.txt'));
  };

  const client = start('git');
  await initialize(client);
  const { sessionId } = await setup(client, 'new', host);
  assert.deepEqual(await prompt(client, sessionId), { stopReason: 'end_turn' });
  assert.equal(await readFile(join(host, 'tracked.txt'), 'utf8'), 'updated by Boat\n');
  assert.deepEqual(await readFile(join(host, 'file.bin')), binary);
  await assert.rejects(readFile(join(host, 'delete.txt')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(host, '.git/index')), originalIndex);

  await writeFile(join(host, 'tracked.txt'), 'base\n');
  state.edit = async (data, translatePath) => {
    const remote = translatePath(data.prompt.match(/workspace: ([^.]+)\./)[1]);
    assert.equal(await readFile(join(remote, 'tracked.txt'), 'utf8'), 'base\n');
    await writeFile(join(remote, 'tracked.txt'), 'remote edit\n');
    await writeFile(join(host, 'tracked.txt'), 'local edit\n');
  };
  assert.deepEqual(await prompt(client, sessionId), { stopReason: 'end_turn' });
  assert.equal(await readFile(join(host, 'tracked.txt'), 'utf8'), 'local edit\n');
  const patch = await readFile(join(host, '.boat/conflicts', sessionId + '.patch'), 'utf8');
  assert.match(patch, /\+remote edit/);
  assert(agentText(client).some(text => text.includes('.boat/conflicts/')));
  assert.ifError(state.error);
});

test('recovers an in-flight conversation from durable state after SIGTERM', { timeout: 15000 }, async t => {
  const { start, state, host } = await fixture(t);
  state.hold = true;
  const first = start();
  await initialize(first);
  const { sessionId } = await setup(first, 'new', host);
  void prompt(first, sessionId);
  for (let retry = 0; retry < 100 && !agentText(first).length; retry++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(agentText(first), ['Hello']);
  first.child.kill('SIGTERM');
  assert.equal((await first.exited)[0], 0);
  assert.deepEqual(state.interrupts, []);
  state.hold = false;

  const second = start();
  await initialize(second);
  await setup(second, 'resume', host, sessionId);
  assert.deepEqual(second.updates(), []);
  assert.deepEqual(await prompt(second, sessionId), { stopReason: 'end_turn' });
  assert.deepEqual(agentText(second), [' world', 'Hello', ' world']);
  assert.equal(state.prompts.length, 2);
  assert.equal(state.prompts[1].body.conversationId, 'convo-1');
  assert.ifError(state.error);
});

test('syncs a non-Git folder and uploads embedded ACP resources', { timeout: 15000 }, async t => {
  const { start, state, host } = await fixture(t);
  await writeFile(join(host, 'local.txt'), 'from host');
  await writeFile(join(host, '.gitignore'), 'ignored\n');
  await writeFile(join(host, 'ignored'), 'excluded');
  const client = start('tar');
  await initialize(client);
  const { sessionId } = await setup(client, 'new', host);

  state.edit = async (data, translatePath) => {
    const remote = translatePath(data.prompt.match(/workspace: ([^.]+)\./)[1]);
    const attachment = translatePath(data.prompt.match(/Attachment: (\S+)/)[1]);
    assert.equal(await readFile(attachment, 'utf8'), 'embedded');
    assert.equal(await readFile(join(remote, 'local.txt'), 'utf8'), 'from host');
    await assert.rejects(readFile(join(remote, 'ignored')), { code: 'ENOENT' });
    await writeFile(join(remote, 'remote.txt'), 'from Boat');
  };
  assert.deepEqual(await client.call('session/prompt', { sessionId, prompt: [
    { type: 'text', text: 'Go' },
    { type: 'resource', resource: { uri: 'memory:note.txt', text: 'embedded', mimeType: 'text/plain' } },
  ] }), { stopReason: 'end_turn' });
  assert.equal(await readFile(join(host, 'remote.txt'), 'utf8'), 'from Boat');
  assert.ifError(state.error);
});

test('reports Boat billing errors during ACP session setup', { timeout: 12000 }, async t => {
  const { start, state, host } = await fixture(t);
  state.billingRequired = true;
  const client = start();
  await initialize(client);
  const error = await setup(client, 'new', host);
  assert.equal(error.code, -32603);
  assert.deepEqual(error.data, { httpStatus: 402, boatCode: 'billing_required' });
  assert.match(error.message, /active Boat plan/);
  assert.equal(state.creates, 0);
  assert.ifError(state.error);
});
