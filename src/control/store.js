import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { leaseMs, maxArtifact } from './config.js';

export const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

export class Jobs {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'jobs.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, machine TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(machine,status,created);
      CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, digest TEXT NOT NULL, job TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (
        job TEXT NOT NULL REFERENCES jobs(id), name TEXT NOT NULL, hash TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(job,name)
      );
    `);
  }

  get(id, account) {
    const row = this.db.prepare('SELECT record FROM jobs WHERE id = ?').get(id);
    if (!row) throw new Error('Unknown job');
    const job = JSON.parse(row.record);
    if (account !== undefined && (job.account ?? null) !== account) throw new Error('Unknown job');
    return job;
  }

  save(job) {
    job.updated = Date.now();
    this.db.prepare(`
      INSERT INTO jobs VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, record=excluded.record
    `).run(job.id, job.machineId, job.status, job.created, JSON.stringify(job));
    return job;
  }

  list(limit = 20, account = null) {
    return this.db.prepare("SELECT record FROM jobs WHERE json_extract(record, '$.account') IS ? ORDER BY created DESC LIMIT ?")
      .all(account, limit).map(({ record }) => JSON.parse(record));
  }

  withRequest(kind, input, account, apply) {
    const key = account ? createHash('sha256').update(JSON.stringify([account, input.requestId])).digest('hex') : input.requestId;
    const digest = createHash('sha256').update(JSON.stringify([kind, input])).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT digest,job FROM requests WHERE id=?').get(key);
      if (row && row.digest !== digest) throw new Error('Request ID already belongs to a different action');
      const job = row ? this.get(row.job, account) : apply();
      if (!row) this.db.prepare('INSERT INTO requests VALUES (?,?,?)').run(key, digest, job.id);
      this.db.exec('COMMIT');
      return job;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  start(input, validate, account = null) {
    return this.withRequest('start', input, account, () => {
      validate();
      return this.save({
        id: randomUUID(), account, machineId: input.machineId, projectId: input.projectId, instruction: input.instruction,
        ...(input.sandboxId ? { boat: { sandboxId: input.sandboxId, selected: true } } : {}),
        outputs: input.outputs, created: Date.now(), status: 'queued', revision: 0, inbox: [],
        lastAccepted: 0, summary: '', artifacts: [],
      });
    });
  }

  change(kind, input, account = null) {
    return this.withRequest(kind, input, account, () => {
      const job = this.get(input.jobId, account);
      if (job.revision !== input.revision) throw new Error('Job changed. Read its current revision before retrying.');
      if (terminal.has(job.status)) throw new Error('Job has already finished');
      if (job.status === 'cancelling') throw new Error('Job is already cancelling');
      if (kind === 'steer' && job.inbox.length >= 20) throw new Error('Job already has 20 pending instructions');
      job.revision++;
      if (kind === 'steer') job.inbox.push({ revision: job.revision, instruction: input.instruction });
      else job.status = job.status === 'queued' ? 'cancelled' : 'cancelling';
      return this.save(job);
    });
  }

  expireLeases() {
    const active = this.db.prepare("SELECT record FROM jobs WHERE machine!='boat' AND status IN ('running','cancelling')").all();
    for (const { record } of active) {
      const job = JSON.parse(record);
      if (job.leaseUntil > Date.now()) continue;
      job.status = 'interrupted';
      job.summary = 'The machine stopped reporting. Check the workspace before starting the task again.';
      this.save(job);
    }
  }

  claim(machineId, projectIds) {
    this.expireLeases();
    const active = this.db.prepare("SELECT id FROM jobs WHERE machine=? AND status IN ('running','cancelling')").get(machineId);
    if (active) return null;
    const queued = this.db.prepare("SELECT record FROM jobs WHERE machine=? AND status='queued' ORDER BY created").all(machineId);
    const job = queued.map(row => JSON.parse(row.record)).find(job => projectIds.includes(job.projectId));
    if (!job) return null;
    job.status = 'running';
    job.lease = randomUUID();
    job.leaseUntil = Date.now() + leaseMs;
    return this.save(job);
  }

  lease(machineId, id, token) {
    const job = this.get(id);
    if (job.machineId !== machineId || job.lease !== token || terminal.has(job.status) || job.leaseUntil <= Date.now()) {
      throw new Error('Runner lease expired or is invalid');
    }
    job.leaseUntil = Date.now() + leaseMs;
    return this.save(job);
  }

  boatNext(publicBoat) {
    const row = this.db.prepare(`
      SELECT record FROM jobs WHERE machine='boat' AND status IN ('running','cancelling','queued')
      AND (json_extract(record, '$.account') IS NOT NULL) = ?
      ORDER BY CASE WHEN status='queued' THEN 1 ELSE 0 END, created LIMIT 1
    `).get(Number(publicBoat));
    return row ? JSON.parse(row.record) : null;
  }

  putArtifact(job, name, bytes) {
    if (!job.outputs.includes(name) || bytes.length > maxArtifact) throw new Error('Artifact was not declared or is too large');
    const hash = createHash('sha256').update(bytes).digest('hex');
    this.db.prepare('INSERT OR IGNORE INTO artifacts VALUES (?,?,?,?)').run(job.id, name, hash, bytes);
    const stored = this.artifact(job.id, name);
    if (stored.hash !== hash) throw new Error('Artifact already exists with different contents');
    if (!job.artifacts.some(a => a.name === name)) job.artifacts.push({ name, sha256: hash, bytes: bytes.length });
    return job;
  }

  artifact(jobId, name) {
    const value = this.db.prepare('SELECT hash,bytes FROM artifacts WHERE job=? AND name=?').get(jobId, name);
    if (!value) throw new Error('Artifact is not available');
    return value;
  }
}
