import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';

export const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const filename = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
export const instruction = z.string().trim().min(1).max(16_000);
export const requestId = identifier;
export const maxArtifact = 4 * 1024 * 1024;
export const leaseMs = 45_000;

export function matchesSecret(actual, expected) {
  if (!actual || !expected) return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function required(env, key) {
  if (!env[key]) throw new Error(`Set ${key}`);
  return env[key];
}

export function readConfig(file, schema) {
  return schema.parse(JSON.parse(readFileSync(resolve(file), 'utf8')));
}

const configs = z.object({
  machines: z.array(z.object({ id: identifier, name: instruction, tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }))
    .default([]),
  boat: z.object({
    name: z.string().default('Boat cloud'),
    provider: z.enum(['opencode', 'claude', 'codex', 'pi', 'prime', 'kimi', 'mistral']).default('opencode'),
    model: z.string().optional(), sandboxId: identifier.optional(), ttlSeconds: z.number().int().positive().default(900),
  }).optional(),
});

export const runnerConfig = z.object({
  machineId: identifier,
  server: z.url(),
  projects: z.array(z.object({ id: identifier, name: z.string().min(1).max(120), root: z.string().min(1) })).min(1),
  codex: z.string().default('codex'),
  turnTimeoutSeconds: z.number().int().min(15).max(3600).default(900),
});

export function serverConfig(env) {
  const config = readConfig(required(env, 'MACHINE_MCP_CONFIG'), configs);
  const host = env.MACHINE_MCP_HOST ?? '127.0.0.1';
  const port = Number(env.MACHINE_MCP_PORT ?? 4137);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid MACHINE_MCP_PORT');
  const devToken = env.MACHINE_MCP_DEV_TOKEN;
  const boatClientId = env.MACHINE_MCP_BOAT_CLIENT_ID;
  const ownerPassword = env.MACHINE_MCP_OWNER_PASSWORD;
  if (boatClientId && (!/^boatapp_[A-Za-z0-9]+$/.test(boatClientId) || !env.MACHINE_MCP_ISSUER ||
      ownerPassword || env.BOAT_API_KEY || !config.boat || config.boat.sandboxId || config.machines.length)) {
    throw new Error('Public Boat OAuth requires a new sandbox per job, no fixed Boat key, and no private runners or owner password');
  }
  if (ownerPassword && !/^[a-f0-9]{64}$/.test(ownerPassword)) throw new Error('Use a generated 64-character owner password');
  if (ownerPassword && !env.MACHINE_MCP_ISSUER) throw new Error('Set the HTTPS issuer for owner OAuth');
  const oauth = env.MACHINE_MCP_ISSUER ? {
    issuer: env.MACHINE_MCP_ISSUER,
    jwks: ownerPassword || boatClientId ? undefined : required(env, 'MACHINE_MCP_JWKS_URL'),
    resource: required(env, 'MACHINE_MCP_RESOURCE_URL'),
    subject: ownerPassword || boatClientId ? 'owner' : required(env, 'MACHINE_MCP_OWNER_SUB'),
    ownerPassword, boatClientId,
  } : null;
  if (oauth && [oauth.issuer, oauth.jwks, oauth.resource].filter(Boolean).some(url => new URL(url).protocol !== 'https:')) {
    throw new Error('OAuth URLs must use HTTPS');
  }
  if ((oauth?.ownerPassword || oauth?.boatClientId) && !['127.0.0.1', '::1'].includes(host)) {
    throw new Error('Owner OAuth must listen behind a loopback reverse proxy');
  }
  if ((oauth?.ownerPassword || oauth?.boatClientId) && (new URL(oauth.issuer).href !== new URL('/', oauth.resource).href ||
      oauth.resource !== new URL('/mcp', oauth.issuer).href)) {
    throw new Error('Owner OAuth uses the same HTTPS origin as the MCP resource');
  }
  if (!oauth && (!devToken || !['127.0.0.1', '::1'].includes(host))) {
    throw new Error('Configure OAuth for remote access, or use a dev token on loopback');
  }
  if (oauth && devToken) throw new Error('Choose either OAuth or local development authentication');
  const machines = new Map();
  for (const machine of config.machines) {
    if (machine.id === 'boat' || machines.has(machine.id)) throw new Error('Duplicate or reserved machine ID');
    const token = required(env, machine.tokenEnv);
    if (token.length < 32 || [...machines.values()].some(value => value.token === token) || token === devToken) {
      throw new Error('Give each runner a distinct token of at least 32 characters');
    }
    machines.set(machine.id, { name: machine.name, token });
  }
  return {
    host, port, oauth, devToken, machines, boat: config.boat,
    boatKey: config.boat && !boatClientId ? required(env, 'BOAT_API_KEY') : undefined,
    data: resolve(env.MACHINE_MCP_DATA ?? resolve(homedir(), '.boat', 'machine-mcp')),
  };
}
