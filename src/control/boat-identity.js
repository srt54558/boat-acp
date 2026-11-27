import { createHash, randomBytes } from 'node:crypto';
import { boatApi } from './boat.js';

const boatOrigin = 'https://boat.dev';
const scopes = ['account.read', 'sandbox.read', 'sandbox.create', 'agent.prompt', 'exec', 'file.read',
  'sandbox.stop', 'sandbox.resume', 'snapshot.read'];
const nonce = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('base64url');

export function boatIdentity(clientId, issuer, { request = fetch, apiFor = boatApi } = {}) {
  const redirect = new URL('/boat/callback', issuer).href;
  const pending = new Map();
  return {
    begin(flow) {
      for (const [state, value] of pending) {
        if (value.expires <= Date.now()) pending.delete(state);
      }
      if (pending.size >= 250) throw new Error('Too many pending sign-ins');
      const state = nonce();
      const browser = nonce();
      const verifier = nonce();
      pending.set(state, { flow, browser, verifier, expires: Date.now() + 300_000 });
      const url = new URL('/api/boat/oauth2/authorize', boatOrigin);
      url.search = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirect, scope: scopes.join(' '),
        state, code_challenge: digest(verifier), code_challenge_method: 'S256',
      }).toString();
      return { url: url.href, browser };
    },

    async finish(query, browser) {
      const state = typeof query.state === 'string' ? query.state : '';
      const details = pending.get(state);
      if (!details || details.expires <= Date.now() || browser !== details.browser || query.iss !== boatOrigin) {
        throw new Error('Invalid Boat authorization state');
      }
      pending.delete(state);
      if (typeof query.code !== 'string' || query.error) throw new Error('Boat authorization was denied');
      const response = await request(new URL('/api/boat/oauth2/token', boatOrigin), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: query.code, code_verifier: details.verifier,
          redirect_uri: redirect, client_id: clientId,
        }),
      });
      if (!response.ok) throw new Error('Boat rejected the authorization code');
      const { access_token: token, expires_in: ttl, scope } = await response.json();
      if (typeof token !== 'string' || !Number.isFinite(ttl) || ttl < 1 ||
          typeof scope !== 'string' || !scopes.every(value => scope.split(/\s+/).includes(value))) {
        throw new Error('Boat did not grant the requested job permissions');
      }
      const identity = { expires: Date.now() + Math.min(ttl, 3600) * 1000 };
      identity.api = apiFor(async () => {
        if (identity.expires <= Date.now()) throw new Error('Boat sign-in expired. Reconnect and try again.');
        return token;
      });
      const me = await identity.api.me({ signal: AbortSignal.timeout(15_000) });
      if (typeof me.user?.id !== 'string' || !me.user.id) throw new Error('Boat did not return an account identity');
      identity.account = 'boat:' + digest(me.user.id);
      return { flow: details.flow, identity };
    },
  };
}
