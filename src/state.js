import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { RpcError } from './transport.js';

export class State {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'acp-state.sqlite');
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS locks (key TEXT PRIMARY KEY, host TEXT NOT NULL, pid INTEGER NOT NULL);
    `);
  }

  get(id) {
    const row = this.db.prepare('SELECT record FROM sessions WHERE id = ?').get(id);
    if (!row) throw new RpcError(-32002, 'Unknown session', { sessionId: id });
    return JSON.parse(row.record);
  }

  save(record) {
    this.db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?)').run(record.id, JSON.stringify(record));
  }

  delete(id) {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  tryLock(key) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.db.prepare('SELECT host, pid FROM locks WHERE key = ?').get(key);
      if (owner) {
        if (owner.host !== hostname()) return false;
        try {
          process.kill(owner.pid, 0);
          return false;
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
      this.db.prepare('INSERT OR REPLACE INTO locks VALUES (?, ?, ?)').run(key, hostname(), process.pid);
      return true;
    } finally {
      this.db.exec('COMMIT');
    }
  }

  async locked(key, work, { wait = false, signal } = {}) {
    const until = Date.now() + 240_000;
    while (!this.tryLock(key)) {
      if (!wait || Date.now() >= until) throw new RpcError(-32000, 'Workspace or session is busy');
      await sleep(150, undefined, { signal });
    }
    try {
      return await work();
    } finally {
      this.db.prepare('DELETE FROM locks WHERE key = ? AND host = ? AND pid = ?').run(key, hostname(), process.pid);
    }
  }
}
