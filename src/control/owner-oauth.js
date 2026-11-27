import express from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidRequestError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { matchesSecret } from './config.js';
import { boatIdentity } from './boat-identity.js';

const opaque = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const accessSeconds = 3600;
const claudeCallback = 'https://claude.ai/api/mcp/auth_callback';

export function ownerOAuth(config, db, identity = config.boatClientId ? boatIdentity(config.boatClientId, config.issuer) : null) {
  const { issuer, resource, ownerPassword } = config;
  const pending = new Map();
  const codes = new Map();
  const sessions = new Map();
  const clientTable = identity ? 'oauth_public_clients' : 'oauth_clients';
  if (identity) db.exec(`CREATE TABLE IF NOT EXISTS oauth_public_clients (id TEXT PRIMARY KEY, record TEXT NOT NULL)`);
  else db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_tokens (hash TEXT PRIMARY KEY, client TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  const callback = new URL('/oauth-test-callback', issuer).href;
  function allowedRedirect(value) {
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.search) return false;
    if (identity && value === claudeCallback) return true;
    if (identity && url.protocol === 'http:' && url.port && ['127.0.0.1', '[::1]'].includes(url.hostname)) return true;
    return value === callback || url.origin === 'https://chatgpt.com' &&
      (url.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[\w-]+$/.test(url.pathname));
  }
  function collect(map) {
    for (const [key, item] of map) if (item.expires < Date.now()) map.delete(key);
  }
  function clearTokens() {
    db.prepare('DELETE FROM oauth_tokens WHERE expires <= ?').run(Date.now());
  }
  const provider = {
    clientsStore: {
      getClient(id) {
        const row = db.prepare(`SELECT record FROM ${clientTable} WHERE id=?`).get(id);
        return row ? JSON.parse(row.record) : undefined;
      },
      registerClient(client) {
        const methods = identity ? ['none', 'client_secret_post', 'client_secret_basic'] : ['none', 'client_secret_post'];
        if (!client.redirect_uris.length || client.redirect_uris.length > 4 || !client.redirect_uris.every(allowedRedirect) ||
            !methods.includes(client.token_endpoint_auth_method ?? 'client_secret_post')) {
          throw new InvalidClientMetadataError('Use an approved OAuth callback and client authentication method');
        }
        if (db.prepare(`SELECT count(*) AS count FROM ${clientTable}`).get().count >= (identity ? 1000 : 64)) {
          throw new InvalidClientMetadataError('This server reached its client registration limit');
        }
        const created = { ...client, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) };
        if (identity) {
          // The SDK can prepopulate a secret for a client's requested method.
          // Register it as a public client and require PKCE on the code flow.
          created.token_endpoint_auth_method = 'none';
          delete created.client_secret;
          delete created.client_secret_expires_at;
        } else if ((created.token_endpoint_auth_method ?? 'client_secret_post') !== 'none') {
          created.client_secret = opaque();
          created.client_secret_expires_at = 0;
        }
        db.prepare(`INSERT INTO ${clientTable} VALUES (?,?)`).run(created.client_id, JSON.stringify(created));
        return created;
      },
    },
    async authorize(client, params, response) {
      if (params.resource?.href !== resource || params.scopes.some(scope => scope !== 'jobs')) {
        throw new InvalidRequestError('Request the jobs scope for this MCP resource');
      }
      if (identity) {
        const { url, browser } = identity.begin({ params, clientId: client.client_id });
        response.cookie('__Host-boat_mcp', browser, cookie);
        return response.redirect(302, url);
      }
      collect(pending);
      if (pending.size >= 100) throw new InvalidRequestError('Too many pending sign-ins');
      const id = opaque();
      const browser = opaque();
      pending.set(id, { params, clientId: client.client_id, browser, attempts: 0, expires: Date.now() + 300_000 });
      response.cookie('__Host-boat_mcp', browser, { secure: true, httpOnly: true, sameSite: 'lax', path: '/', maxAge: 300_000 });
      response.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect Boat Machines</title><body><h1>Connect Boat Machines</h1><p>This grants access to your enrolled machines and Boat jobs.</p><form method="post" action="/owner/login"><input type="hidden" name="flow" value="${id}"><label>Owner password <input type="password" name="password" autocomplete="current-password" required></label> <button>Authorize</button></form></body></html>`);
    },
    async challengeForAuthorizationCode(client, code) {
      collect(codes);
      const flow = codes.get(code);
      if (!flow || flow.clientId !== client.client_id) throw new InvalidGrantError('Authorization code expired');
      return flow.params.codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, requested) {
      collect(codes);
      const flow = codes.get(code);
      if (!flow || flow.clientId !== client.client_id || flow.params.redirectUri !== redirect || requested?.href !== resource) {
        throw new InvalidGrantError('Authorization code or resource does not match');
      }
      codes.delete(code);
      const access = opaque();
      const expires = identity ? flow.identity.expires : Date.now() + accessSeconds * 1000;
      const remaining = Math.floor((expires - Date.now()) / 1000);
      if (remaining < 1) throw new InvalidGrantError('Boat authorization expired');
      if (identity) {
        collect(sessions);
        sessions.set(digest(access), Object.assign(flow.identity, { clientId: client.client_id }));
      } else {
        clearTokens();
        db.prepare('INSERT INTO oauth_tokens VALUES (?,?,?)').run(digest(access), client.client_id, expires);
      }
      return { access_token: access, token_type: 'Bearer', expires_in: remaining, scope: 'jobs' };
    },
    async exchangeRefreshToken() { throw new InvalidGrantError('Sign in again to reconnect'); },
    async verifyAccessToken(token) {
      if (identity) {
        collect(sessions);
        const session = sessions.get(digest(token));
        if (!session) throw new InvalidGrantError('Invalid or expired token');
        return { ...session, scopes: ['jobs'], resource: new URL(resource) };
      }
      const row = db.prepare('SELECT client, expires FROM oauth_tokens WHERE hash=? AND expires>?').get(digest(token), Date.now());
      if (!row) throw new InvalidGrantError('Invalid token');
      return { token, clientId: row.client, expiresAt: Math.floor(row.expires / 1000), scopes: ['jobs'], resource: new URL(resource) };
    },
    async revokeToken(client, { token }) {
      if (identity) {
        const session = sessions.get(digest(token));
        if (session?.clientId === client.client_id) {
          session.expires = 0;
          sessions.delete(digest(token));
        }
      } else {
        db.prepare('DELETE FROM oauth_tokens WHERE client=? AND hash=?').run(client.client_id, digest(token));
      }
    },
  };
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((_request, response, next) => {
    response.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  const cookie = { secure: true, httpOnly: true, sameSite: 'lax', path: '/', maxAge: 300_000 };
  const browserCookie = request => request.headers.cookie?.match(/(?:^|; )__Host-boat_mcp=([\w-]+)(?:;|$)/)?.[1];
  function returnCode(flow, response) {
    collect(codes);
    const code = opaque();
    codes.set(code, { ...flow, expires: Date.now() + 60_000 });
    const redirect = new URL(flow.params.redirectUri);
    redirect.searchParams.set('code', code);
    if (flow.params.state) redirect.searchParams.set('state', flow.params.state);
    response.clearCookie('__Host-boat_mcp', { secure: true, httpOnly: true, sameSite: 'lax', path: '/' });
    response.redirect(303, redirect.href);
  }
  if (identity) app.get('/boat/callback', async (request, response) => {
    try {
      const result = await identity.finish(request.query, browserCookie(request));
      returnCode({ ...result.flow, identity: result.identity }, response);
    } catch {
      response.status(403).send('Boat sign-in failed or expired. Start again in your MCP client and allow the requested scopes.');
    }
  });
  if (!identity) app.post('/owner/login', express.urlencoded({ extended: false, limit: '2kb' }), (request, response) => {
    collect(pending);
    const flow = pending.get(request.body?.flow);
    const browser = request.headers.cookie?.match(/(?:^|; )__Host-boat_mcp=([\w-]+)(?:;|$)/)?.[1];
    if (!flow || !matchesSecret(browser, flow.browser)) return response.status(400).send('Sign-in expired. Start again.');
    if (++flow.attempts > 5 || typeof request.body.password !== 'string' || !matchesSecret(request.body.password, ownerPassword)) {
      return response.status(403).send('Authorization denied.');
    }
    pending.delete(request.body.flow);
    returnCode(flow, response);
  });
  const authOptions = {
    provider, issuerUrl: new URL(issuer), resourceServerUrl: new URL(resource), scopesSupported: ['jobs'],
  };
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({
      ...createOAuthMetadata(authOptions), grant_types_supported: ['authorization_code'],
      ...(identity ? { token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'] } : {}),
    });
  });
  app.use(mcpAuthRouter(authOptions));
  return {
    handle: (request, response) => app(request, response),
    verify: async token => {
      if (!token) return null;
      try {
        const result = await provider.verifyAccessToken(token);
        // Keep the original object to let revocation invalidate in-flight job credentials.
        return identity ? sessions.get(digest(token)) : result;
      } catch { return null; }
    },
    purge: () => { collect(codes); collect(sessions); },
  };
}
