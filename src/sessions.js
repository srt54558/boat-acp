import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { drain, pollTurn, textUpdate } from './events.js';
import { invalid, RpcError } from './transport.js';

export const providers = {
  claude: ['Claude Code', 'claude-code'], codex: ['Codex', 'codex'], pi: ['pi', 'pi'],
  opencode: ['OpenCode', 'opencode'], prime: ['Prime Agent', 'prime-agent'],
  kimi: ['Kimi Code', 'kimi'], mistral: ['Mistral Vibe', 'mistral'],
};
const ready = new Set(['ready', 'idle', 'running']);
const dead = new Set(['error', 'cancelled', 'deleted']);
const modelDefault = 'default';

async function workspace(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw invalid('cwd must be an absolute directory');
  try {
    const path = await realpath(cwd);
    if ((await stat(path)).isDirectory()) return path;
  } catch {
    // ACP clients receive a parameter error for inaccessible workspaces.
  }
  throw invalid('cwd must be an accessible directory');
}

async function sandboxReady(api, sandboxId, signal) {
  let resumeRequested = false;
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const { sandbox } = await api.get({ sandboxId }, { signal });
    if (ready.has(sandbox.state)) return;
    if (dead.has(sandbox.state) || sandbox.dataExpiredAt) throw new Error(`Boat sandbox is unavailable (${sandbox.state})`);
    if (['archived', 'stopped'].includes(sandbox.state) && !resumeRequested) {
      try {
        await api.resume({ sandboxId }, { signal });
      } catch (error) {
        if (error.response?.status !== 409) throw error;
      }
      resumeRequested = true;
    }
    await sleep(750, undefined, { signal });
  }
  throw new Error('Timed out waiting for the Boat sandbox');
}

export class Sessions {
  constructor(api, state, sync, options, log) {
    Object.assign(this, { api, state, sync, options, log });
    this.attached = new Set();
    this.turns = new Map();
  }

  async config(session) {
    this.catalog ??= this.options.catalog();
    const catalog = await this.catalog;
    const modelOptions = [{ value: modelDefault, name: 'Harness default' }];
    const models = catalog[providers[session.provider][1]]?.models ?? [];
    for (const { id, label } of models) {
      if (typeof id === 'string' && !modelOptions.some(option => option.value === id)) {
        modelOptions.push({ value: id, name: label ?? id });
      }
    }
    if (session.model && !modelOptions.some(option => option.value === session.model)) {
      modelOptions.push({ value: session.model, name: session.model });
    }
    return [
      {
        id: 'harness', name: 'Harness', type: 'select', currentValue: session.provider,
        options: Object.entries(providers).map(([value, [name]]) => ({ value, name })),
      },
      {
        id: 'model', name: 'Model', category: 'model', type: 'select',
        currentValue: session.model ?? modelDefault, options: modelOptions,
      },
    ];
  }

  async newSession(params, { signal }) {
    const localCwd = await workspace(params.cwd);
    const id = `sess_${randomUUID()}`;
    const { isolation, provider, model, size, ttl, sync, includeEnv } = this.options;
    const workspaceId = createHash('sha256').update(localCwd).digest('hex');
    const create = labels => this.api.create({
      createSandboxRequest: { labels, type: size, ttlSeconds: ttl, visibility: 'private', snapshots: true },
    }, { signal }).then(response => response.sandbox);

    const sandbox = isolation === 'session'
      ? await create({ acp_session: id })
      : await this.state.locked(`sandbox:${workspaceId}`, async () => {
        let cursor;
        do {
          const page = await this.api.sandboxes({ label: [`acp_workspace=${workspaceId}`], cursor }, { signal });
          const existing = page.sandboxes.find(item =>
            item.labels?.acp_workspace === workspaceId && !dead.has(item.state) && !item.dataExpiredAt);
          if (existing) return existing;
          cursor = page.pageInfo?.nextCursor;
        } while (cursor);
        return create({ acp_workspace: workspaceId });
      }, { wait: true, signal });

    const session = {
      id, localCwd, isolation, provider, model, sync, includeEnv, sandboxId: sandbox.id,
      remoteWorkdir: `/home/user/worktrees/${id}`, conversationId: null, lastEventCursor: null,
      lastSyncedTreeSha: null,
    };
    this.state.save(session);
    this.attached.add(id);
    return { sessionId: id, configOptions: await this.config(session) };
  }

  async attach(params, context, replay) {
    const cwd = await workspace(params.cwd);
    return this.state.locked(`session:${params.sessionId}`, async () => {
      const session = this.state.get(params.sessionId);
      if (cwd !== session.localCwd) throw invalid('cwd differs from the saved session workspace');
      await sandboxReady(this.api, session.sandboxId, context.signal);
      const configOptions = await this.config(session);
      if (replay && session.conversationId) await drain(this.api, session, context, { replay: true, untilEmpty: true });
      this.attached.add(session.id);
      return { configOptions };
    });
  }

  async flatten(session, blocks, context) {
    if (!Array.isArray(blocks) || !blocks.length) throw invalid('prompt must contain content blocks');
    const chunks = [];
    let index = 0;
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        chunks.push(block.text);
        continue;
      }
      const uri = block?.uri ?? block?.resource?.uri;
      if (typeof uri !== 'string') throw invalid('Expected text, resource_link, or resource content');
      const { resource } = block;
      let data;
      const name = basename(block.name ?? uri).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
      if (block.type === 'resource' && typeof resource?.text === 'string') data = Buffer.from(resource.text);
      else if (block.type === 'resource' && typeof resource?.blob === 'string') data = Buffer.from(resource.blob, 'base64');
      else if (block.type === 'resource_link') {
        if (uri.startsWith('file:')) {
          const path = await realpath(fileURLToPath(uri));
          const within = relative(session.localCwd, path);
          if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
            throw invalid('File resource must be inside the session workspace');
          }
          if (!session.includeEnv && within.split(sep).some(part => part.toLowerCase().startsWith('.env'))) {
            throw invalid('File resource requires --include-env');
          }
          const info = await stat(path);
          if (!info.isFile() || info.size > 25 * 1024 ** 2) throw invalid('Invalid or oversized file resource');
          data = await readFile(path, { signal: context.signal });
        } else {
          chunks.push(`Resource: ${block.name ?? uri} (${uri})`);
          continue;
        }
      }
      if (!data || data.length > 25 * 1024 ** 2) throw invalid('Invalid or oversized embedded resource');
      const path = `${this.sync.paths(session).vm}/attachment-${randomUUID()}-${++index}-${name}`;
      await this.sync.upload(session, context.signal, path, data);
      chunks.push(`Attachment: ${path} (${uri})`);
    }
    return `[Boat ACP workspace: ${session.remoteWorkdir}. Use this directory for all file and shell operations.]\n\n${chunks.join('\n\n')}`;
  }

  async interrupt(session, turn, signal) {
    if (!session.conversationId || !session.pending?.promptId || turn.interrupting) return;
    turn.interrupting = true;
    try {
      await this.api.interrupt({ sandboxId: session.sandboxId, conversation: session.conversationId }, { signal });
    } catch (error) {
      if (error.response?.status !== 409) {
        turn.interrupting = false;
        throw error;
      }
    }
  }

  async finish(session, turn, context) {
    const { signal, update } = context;
    if (turn.cancelled) await this.interrupt(session, turn, signal);
    const terminal = await pollTurn(this.api, session, context, value => this.state.save(value));
    if (session.sync !== 'none') {
      await this.state.locked(`sync:${session.localCwd}`, async () => {
        const { conflict, sha } = await this.sync.finish(session, signal);
        session.lastSyncedTreeSha = sha;
        if (conflict) await update(session.id, textUpdate('agent_message_chunk',
          `Boat edits conflicted with local changes. Review the saved patch at ${conflict}.\n`));
      }, { wait: true, signal });
    }
    session.pending = null;
    this.state.save(session);
    await this.sync.clear(session).catch(error => this.log(error.message));
    if (terminal.status === 'failed') throw new RpcError(-32000, 'Boat prompt failed. See the conversation output and Boat dashboard.');
    if (terminal.status === 'interrupted') return { stopReason: 'cancelled' };
    if (terminal.status !== 'finished') throw new Error(`Unexpected Boat prompt status: ${terminal.status}`);
    return { stopReason: 'end_turn' };
  }

  async prompt(params, context) {
    const id = params.sessionId;
    if (this.turns.has(id)) throw new RpcError(-32000, 'This session already has an active prompt');
    const turn = { cancelled: context.cancel.aborted };
    this.turns.set(id, turn);
    const abort = () => this.cancel(id, context.signal).catch(error => this.log(error.message));
    context.cancel.addEventListener('abort', abort, { once: true });
    try {
      return await this.state.locked(`session:${id}`, async () => {
        const session = this.state.get(id);
        turn.session = session;
        const { signal } = context;
        if (session.pending?.dispatching) {
          throw new Error('Previous prompt submission has an unknown outcome. Inspect the Boat conversation before starting a new session.');
        }
        if (turn.cancelled && !session.pending) return { stopReason: 'cancelled' };
        await sandboxReady(this.api, session.sandboxId, signal);
        if (session.pending) {
          await this.finish(session, turn, context);
          if (turn.cancelled) return { stopReason: 'cancelled' };
          turn.interrupting = false;
        }
        if (turn.cancelled) return { stopReason: 'cancelled' };
        await this.sync.clear(session);
        const preTurnTreeSha = await this.state.locked(`sync:${session.localCwd}`,
          () => this.sync.prepare(session, signal), { wait: true, signal });
        session.syncInitialized = session.sync !== 'none';
        if (turn.cancelled) return { stopReason: 'cancelled' };
        const prompt = await this.flatten(session, params.prompt, context);
        if (turn.cancelled) return { stopReason: 'cancelled' };
        session.pending = { dispatching: true, preTurnTreeSha };
        this.state.save(session);
        let response;
        try {
          response = await this.api.prompt({
            sandboxId: session.sandboxId,
            promptRequest: {
              prompt, provider: session.provider, model: session.model,
              ...(session.conversationId ? { conversationId: session.conversationId } : { _new: true }),
            },
          }, { signal });
        } catch (error) {
          if (error.response?.status >= 400 && error.response.status < 500 && error.response.status !== 408) {
            session.pending = null;
            this.state.save(session);
          }
          const body = await error.response?.json().catch(() => null);
          if (body?.error?.message ?? body?.message) {
            throw new RpcError(-32000, body.error?.message ?? body.message);
          }
          throw error;
        }
        const conversationId = response.conversationId ?? response.promptRun?.conversationId ?? session.conversationId;
        if (!conversationId || !response.promptId || (session.conversationId && session.conversationId !== conversationId)) {
          throw new Error('Boat returned an unexpected prompt or conversation ID');
        }
        session.conversationId = conversationId;
        session.pending = { promptId: response.promptId, preTurnTreeSha, translation: {} };
        this.state.save(session);
        return this.finish(session, turn, context);
      });
    } finally {
      context.cancel.removeEventListener('abort', abort);
      this.turns.delete(id);
    }
  }

  async cancel(id, signal) {
    const turn = this.turns.get(id);
    if (!turn) return {};
    turn.cancelled = true;
    if (turn.session) await this.interrupt(turn.session, turn, signal);
    return {};
  }

  async dispatch(method, params, context) {
    if (method === 'initialize') {
      if (!Number.isInteger(params.protocolVersion)) throw invalid('protocolVersion is required');
      return {
        protocolVersion: 1, agentInfo: { name: 'boat-acp', version: '0.1.0' },
        agentCapabilities: {
          loadSession: true, sessionCapabilities: { resume: {} },
          promptCapabilities: { embeddedContext: true, image: false, audio: false },
        },
        authMethods: [],
      };
    }
    if (['session/new', 'session/load', 'session/resume'].includes(method)) {
      if (params.mcpServers?.length) this.log('Skipping injected MCP servers in the remote Boat sandbox.');
      if (method === 'session/new') return this.newSession(params, context);
      return this.attach(params, context, method === 'session/load');
    }
    if (!['session/prompt', 'session/cancel', 'session/close', 'session/delete',
      'session/set_config_option', 'session/set_model'].includes(method)) {
      throw new RpcError(-32601, 'Method not found');
    }
    if (!this.attached.has(params.sessionId)) {
      if (method === 'session/cancel') return {};
      throw new RpcError(-32002, 'Session is not attached', { sessionId: params.sessionId });
    }
    if (method === 'session/cancel') return this.cancel(params.sessionId, context.signal);
    if (method === 'session/prompt') return this.prompt(params, context);
    return this.state.locked(`session:${params.sessionId}`, async () => {
      const session = this.state.get(params.sessionId);
      if (method === 'session/close' || method === 'session/delete') {
        if (method === 'session/delete') {
          if (session.isolation === 'session') await this.api.deleteSandbox({
            sandboxId: session.sandboxId, xAsciiConfirmDelete: session.sandboxId,
          }, { signal: context.signal });
          this.state.delete(session.id);
          await this.sync.clear(session);
        }
        this.attached.delete(session.id);
        return {};
      }
      const option = method === 'session/set_model' ? 'model' : params.configId;
      const value = method === 'session/set_model' ? params.modelId : params.value;
      if (typeof value !== 'string' || !value) throw invalid('Expected a config value');
      if (option === 'harness' && Object.hasOwn(providers, value)) {
        if (session.provider !== value) session.model = undefined;
        session.provider = value;
      } else if (option === 'model') {
        session.model = value === modelDefault ? undefined : value;
      } else {
        throw invalid('Unknown configuration option or harness');
      }
      this.state.save(session);
      return method === 'session/set_model' ? {} : { configOptions: await this.config(session) };
    });
  }
}
