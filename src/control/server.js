import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { boatApi, boatWorker } from './boat.js';
import { filename, identifier, leaseMs, matchesSecret, maxArtifact, serverConfig } from './config.js';
import { Jobs } from './store.js';
import { machineTools } from './tools.js';
import { ownerOAuth } from './owner-oauth.js';

const inventorySchema = z.object({
  os: z.string().max(60),
  projects: z.array(z.object({
    projectId: identifier, name: z.string().max(120), brief: z.string().max(6000),
  })).max(50),
});
const leaseSchema = z.object({ jobId: z.uuid(), lease: z.uuid() });
const progressSchema = leaseSchema.extend({
  summary: z.string().max(8000).optional(),
  accepted: z.number().int().nonnegative().optional(),
  finished: z.enum(['completed', 'failed', 'cancelled', 'interrupted']).optional(),
  artifacts: z.array(z.object({ name: filename, data: z.string().max(Math.ceil(maxArtifact / 3) * 4) })).max(8).default([]),
});

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
}

async function body(request, maxBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Request exceeds the size limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function startServer(config, { api = config.boat && !config.oauth?.boatClientId ? boatApi(config.boatKey) : null, identity } = {}) {
  const jobs = new Jobs(config.data);
  const { oauth } = config;
  const publicBoat = Boolean(oauth?.boatClientId);
  const owner = oauth?.ownerPassword || publicBoat ? ownerOAuth(oauth, jobs.db, identity) : null;
  const jobSessions = new Map();
  const jwks = oauth?.jwks ? createRemoteJWKSet(new URL(oauth.jwks)) : null;
  const observed = new Map();
  const controller = new AbortController();
  const leaseTimer = setInterval(() => {
    jobs.expireLeases();
    owner?.purge();
    for (const [id, session] of jobSessions) if (session.expires <= Date.now()) jobSessions.delete(id);
  }, 2000).unref();
  const inventory = () => [
    ...(api || publicBoat ? [{ machineId: 'boat', name: config.boat.name, online: true, os: 'Ubuntu',
      projects: [{ projectId: 'sandbox',
        name: config.boat.sandboxId ? 'Configured Boat sandbox' : 'New isolated sandbox',
        brief: 'Each job gets a fresh conversation and output directory. Declare exact output filenames at job creation.' }] }] : []),
    ...Array.from(config.machines, ([machineId, { name }]) => {
      const previous = observed.get(machineId);
      return { machineId, name, os: previous?.os, online: Boolean(previous && Date.now() - previous.time < leaseMs),
        projects: previous?.projects ?? [] };
    }),
  ];

  async function authenticate(token) {
    if (!oauth) return matchesSecret(token, config.devToken);
    if (owner) return owner.verify(token);
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: oauth.issuer, audience: oauth.resource, requiredClaims: ['exp', 'sub'],
        algorithms: ['RS256', 'ES256', 'EdDSA'],
      });
      return payload.sub === oauth.subject && typeof payload.scope === 'string' && payload.scope.split(' ').includes('jobs');
    } catch {
      return false;
    }
  }

  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
      if (request.method === 'GET' && path === '/healthz') return json(response, 200, { status: 'ok' });
      if (oauth && request.method === 'GET' && ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(path)) {
        return json(response, 200, { resource: oauth.resource, authorization_servers: [oauth.issuer], scopes_supported: ['jobs'], bearer_methods_supported: ['header'] });
      }
      if (owner && ['/authorize', '/token', '/register', '/revoke', '/owner/login', '/boat/callback', '/.well-known/oauth-authorization-server'].includes(path)) {
        return owner.handle(request, response);
      }
      if (path === '/mcp') {
        if (request.method !== 'POST') {
          response.writeHead(405, { Allow: 'POST' }).end();
          return;
        }
        const access = await authenticate(token);
        if (!access) {
          const challenge = oauth
            ? `Bearer resource_metadata="${new URL('/.well-known/oauth-protected-resource/mcp', oauth.resource)}", scope="jobs"`
            : 'Bearer';
          response.setHeader('WWW-Authenticate', challenge);
          return json(response, 401, { error: 'Authentication is required' });
        }
        const payload = await body(request, 128 * 1024);
        const account = publicBoat ? access.account : null;
        const mcp = machineTools(jobs, inventory, oauth, account, (input, validate) => {
          let created = false;
          const job = jobs.start(input, () => {
            validate();
            created = true;
          }, account);
          if (publicBoat && created) jobSessions.set(job.id, access);
          return job;
        }, publicBoat ? access.api : null);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        response.once('close', () => void mcp.close());
        await mcp.connect(transport);
        return await transport.handleRequest(request, response, payload);
      }

      const match = path.match(/^\/runner\/([A-Za-z0-9_-]+)\/(claim|progress)$/);
      if (!match || request.method !== 'POST') return json(response, 404, { error: 'Not found' });
      const [, machineId, action] = match;
      if (!matchesSecret(token, config.machines.get(machineId)?.token)) return json(response, 401, { error: 'Invalid runner token' });
      if (action === 'claim') {
        const status = inventorySchema.parse(await body(request, 512 * 1024));
        observed.set(machineId, { ...status, time: Date.now() });
        const job = jobs.claim(machineId, status.projects.map(value => value.projectId));
        return json(response, 200, { job });
      }
      const update = progressSchema.parse(await body(request, 48 * 1024 * 1024));
      const job = jobs.lease(machineId, update.jobId, update.lease);
      const previous = observed.get(machineId);
      if (previous) previous.time = Date.now();
      if (update.accepted != null) {
        if (update.accepted > job.revision) throw new Error('Unknown steering revision');
        job.lastAccepted = Math.max(job.lastAccepted, update.accepted);
        job.inbox = job.inbox.filter(value => value.revision > update.accepted);
      }
      if (update.summary != null) job.summary = update.summary;
      // A steering request may arrive between the runner's last poll and the end of its turn.
      const finished = update.finished && !(update.finished === 'completed' && job.inbox.length && job.status !== 'cancelling');
      if (finished) {
        for (const artifact of update.artifacts) {
          jobs.putArtifact(job, artifact.name, Buffer.from(artifact.data, 'base64'));
        }
        job.status = job.status === 'cancelling' ? 'cancelled' :
          update.finished === 'completed' && !job.outputs.every(name => job.artifacts.some(a => a.name === name))
            ? 'failed' : update.finished;
      }
      jobs.save(job);
      return json(response, 200, { status: job.status, revision: job.revision, inbox: job.inbox });
    } catch (error) {
      if (!response.headersSent) json(response, 400, { error: error instanceof z.ZodError ? 'Invalid request' : error.message });
      else response.end();
    }
  });
  const jobApi = publicBoat ? job => {
    const session = jobSessions.get(job.id);
    if (!session || session.expires <= Date.now() || session.account !== job.account) return null;
    return session.api;
  } : () => api;
  const worker = api || publicBoat ? boatWorker(jobApi, config.boat, jobs, controller.signal,
    id => jobSessions.delete(id), publicBoat).catch(error => {
    if (!controller.signal.aborted) console.error('Boat worker stopped:', error.message);
  }) : Promise.resolve();
  server.listen(config.port, config.host);
  return {
    server,
    async stop() {
      controller.abort();
      clearInterval(leaseTimer);
      await Promise.all([worker, new Promise(resolve => server.close(resolve))]);
      jobs.db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { server, stop } = startServer(serverConfig(process.env));
    server.once('listening', () => console.error(`Machine MCP listening on port ${server.address().port}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void stop());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
