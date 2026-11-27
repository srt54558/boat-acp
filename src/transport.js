import { createInterface } from 'node:readline';

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    Object.assign(this, { code, data });
  }
}

export function invalid(message) {
  return new RpcError(-32602, message);
}

async function describeError(error) {
  if (error instanceof RpcError) return { code: error.code, message: error.message, data: error.data };
  const response = error.response;
  if (!response) return { code: -32603, message: error.message };
  const body = await response.json().catch(() => null);
  const category = body?.error?.code ?? body?.code;
  const detail = body?.error?.message ?? body?.message;
  const reason = typeof category === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(category) ? ` ${category}` : '';
  const description = typeof detail === 'string' ? detail.replace(/boat_[A-Za-z0-9]{20,}/g, '[REDACTED]').slice(0, 300) : '';
  const message = `Boat API returned HTTP ${response.status}${reason}` + (description ? `. ${description}` : '.');
  const code = response.status === 401 ? -32000 : -32603;
  return { code, message, data: { httpStatus: response.status, ...(reason ? { boatCode: category } : {}) } };
}

export function serve(input, output, dispatch, log) {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  const requests = new Map();
  const controller = new AbortController();
  let initialized = false;
  let initializing = false;
  function send(frame) {
    if (controller.signal.aborted) return Promise.resolve();
    return new Promise((resolve, reject) => {
      output.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n', error => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  async function handle(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const id = message?.id;
    const identified = id !== undefined;
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (identified && id !== null && typeof id !== 'string' && typeof id !== 'number')) {
      return send({ id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    if (identified && requests.has(id)) {
      return send({ id, error: { code: -32600, message: 'Request ID is already in flight' } });
    }

    const request = new AbortController();
    if (identified) requests.set(id, request);
    try {
      const params = message.params ?? {};
      if (typeof params !== 'object' || Array.isArray(params)) throw invalid('Expected named parameters');
      if (message.method === '$/cancel_request' || message.method === '$/cancelRequest') {
        requests.get(params.requestId ?? params.id)?.abort();
        return;
      }
      if (!identified && message.method !== 'session/cancel') return;
      if (message.method === 'initialize') {
        if (initialized || initializing) throw new RpcError(-32600, 'Connection is already initialized');
        initializing = true;
        try {
          const result = await dispatch(message.method, params);
          await send({ id, result });
          initialized = true;
        } finally {
          initializing = false;
        }
        return;
      }
      if (!initialized) throw new RpcError(-32600, 'Initialize the connection first');
      const result = await dispatch(message.method, params, {
        cancel: request.signal,
        signal: controller.signal,
        update: (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } }),
      });
      if (identified) await send({ id, result: result ?? {} });
    } catch (error) {
      if (controller.signal.aborted) return;
      const rpcError = await describeError(error);
      if (!(error instanceof RpcError)) log(rpcError.message);
      if (identified) await send({ id, error: rpcError });
    } finally {
      if (identified) requests.delete(id);
    }
  }

  const pending = new Set();
  lines.on('line', line => {
    const task = handle(line).catch(error => log(error.message));
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });

  return {
    done: new Promise(resolve => lines.once('close', () => resolve(Promise.all(pending)))),
    detach() {
      controller.abort();
      lines.close();
      input.pause();
    },
  };
}
