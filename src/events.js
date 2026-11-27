import { setTimeout as sleep } from 'node:timers/promises';

export function textUpdate(sessionUpdate, text) {
  return { sessionUpdate, content: { type: 'text', text } };
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(messageText).filter(Boolean).join('\n');
  return content?.text ?? '';
}

export function translator({ replay = false, state = {} } = {}) {
  const prompts = new Set();
  state.tools ??= {};
  state.partials ??= {};
  function* text(event, content, variant) {
    const value = messageText(content);
    if (!value) return;
    const key = `${event.taskId ?? ''}:${variant}`;
    const prior = state.partials[key] ?? '';
    const suffix = value.startsWith(prior) ? value.slice(prior.length) : value;
    if (event.data?.is_streaming ?? event.data?.isStreaming) state.partials[key] = prior + suffix;
    else delete state.partials[key];
    if (suffix) yield textUpdate(variant, suffix);
  }
  return function* translate(event) {
    const data = event.data ?? {};
    if (data.is_reverted ?? data.isReverted) return;
    if (event.type === 'prompt' || event.type === 'steer') {
      if (event.type === 'prompt') {
        if (!replay) return;
        const key = event.taskId ?? event.id;
        if (prompts.has(key)) return;
        prompts.add(key);
      }
      const content = messageText(data.prompt ?? data.content ?? data.message ?? data.text);
      if (content) yield textUpdate('user_message_chunk', content.replace(/^\[Boat ACP workspace: [^\n]+\]\n\n/, ''));
      return;
    }
    if (event.type === 'thinking' || event.type === 'reasoning' || event.type === 'thought') {
      if (!replay) yield* text(event, data.content ?? data.text, 'agent_thought_chunk');
      return;
    }
    if (event.type !== 'response') return;
    if (!replay) yield* text(event, data.thinking ?? data.reasoning, 'agent_thought_chunk');
    yield* text(event, data.content, 'agent_message_chunk');
    for (const { use, result } of data.tools ?? []) {
      const id = use?.id ?? result?.tool_use_id ?? result?.toolUseId;
      if (typeof id !== 'string') continue;
      const toolCallId = `${event.taskId ?? ''}:${id}`;
      if (!Object.hasOwn(state.tools, toolCallId)) {
        state.tools[toolCallId] = 'in_progress';
        yield { sessionUpdate: 'tool_call', toolCallId, title: use?.name ?? 'Tool', status: 'in_progress', rawInput: use?.input };
      }
      if (result && state.tools[toolCallId] === 'in_progress') {
        const status = (result.is_error ?? result.isError) ? 'failed' : 'completed';
        state.tools[toolCallId] = status;
        const value = messageText(result.content) || (result.content == null ? '' : JSON.stringify(result.content));
        yield {
          sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput: result.content,
          content: value ? [{ type: 'content', content: { type: 'text', text: value } }] : [],
        };
      }
    }
  };
}

function cursorFor(event) {
  if (event.id == null || event.timestamp == null) throw new Error('Boat event is missing its cursor fields');
  return Buffer.from(`${event.timestamp}:${event.id}`).toString('base64url');
}

export async function drain(api, session, context, { replay = false, save = () => {}, untilEmpty = false } = {}) {
  const { signal, update } = context;
  const translate = translator({ replay, state: replay ? {} : session.pending?.translation });
  let cursor = replay ? undefined : session.lastEventCursor;
  let count = 0;
  while (true) {
    signal.throwIfAborted();
    const page = await api.events({
      sandboxId: session.sandboxId, conversation: session.conversationId, sort: 'asc', cursor, limit: 100,
    }, { signal });
    if (!page.events.length) return count;
    const nextCursor = page.pageInfo?.nextCursor ?? cursorFor(page.events.at(-1));
    if (nextCursor === cursor) throw new Error('Boat events cursor did not advance');
    for (const event of page.events) {
      if (event.conversationId === session.conversationId) {
        for (const notification of translate(event)) await update(session.id, notification);
      }
      cursor = cursorFor(event);
      if (!replay) {
        session.lastEventCursor = cursor;
        save(session);
      }
      count++;
    }
    cursor = nextCursor;
    if (!replay && session.lastEventCursor !== cursor) {
      session.lastEventCursor = cursor;
      save(session);
    }
    if (!untilEmpty && page.events.length < 100 && !page.pageInfo?.hasMore) return count;
  }
}

export async function retryPoll(operation, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const status = error.response?.status;
      if (signal.aborted || attempt >= 3 ||
          !(status === 429 || status >= 500 || ['FetchError', 'TimeoutError'].includes(error.name))) throw error;
      await sleep(500 * 2 ** attempt, undefined, { signal });
    }
  }
}

export async function pollTurn(api, session, context, save) {
  const { signal } = context;
  const args = { sandboxId: session.sandboxId, promptId: session.pending.promptId };
  while (true) {
    const count = await retryPoll(() => drain(api, session, context, { save }), signal);
    const { promptRun } = await retryPoll(() => api.promptRunStatus(args, { signal }), signal);
    if (promptRun.done) {
      await retryPoll(() => drain(api, session, context, { save, untilEmpty: true }), signal);
      await sleep(200, undefined, { signal });
      await retryPoll(() => drain(api, session, context, { save, untilEmpty: true }), signal);
      return promptRun;
    }
    await sleep(count || promptRun.status === 'running' ? 450 : 1000, undefined, { signal });
  }
}
