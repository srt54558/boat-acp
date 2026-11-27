import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('./sync.py', import.meta.url));
const inlineLimit = 5 * 1024 ** 2;
const deadline = 180_000;
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

function verify(response, operation) {
  if (!response.ok) throw new Error(`Boat file ${operation} failed (HTTP ${response.status})`);
  return response;
}

export class WorkspaceSync {
  constructor(api, directory) {
    Object.assign(this, { api, directory });
  }

  paths(session) {
    return {
      host: join(this.directory, 'sync', session.id),
      vm: `/home/user/.boat-acp/${session.id}`,
    };
  }

  local(session, signal, action, ...args) {
    return exec('python3', [helper, action, session.localCwd, session.sync, String(session.includeEnv), ...args], {
      signal, timeout: deadline, maxBuffer: 32 * 1024 ** 2,
    });
  }

  async command(session, signal, command) {
    const result = await this.api.command({
      sandboxId: session.sandboxId,
      commandRequest: { command, timeoutSeconds: 150 },
    }, { signal });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`Boat workspace command failed: ${result.stderr?.trim().slice(-1000) || result.exitCode}`);
    }
    return result.stdout;
  }

  remote(session, signal, action, ...args) {
    const { vm } = this.paths(session);
    const command = ['python3', `${vm}/sync.py`, action, session.remoteWorkdir, session.sync, session.includeEnv, ...args];
    return this.command(session, signal, command.map(quote).join(' '));
  }

  async upload(session, signal, path, content) {
    signal.throwIfAborted();
    const { sandboxId } = session;
    if (content.length <= inlineLimit) {
      await this.api.writeFile({ sandboxId, path, encoding: 'base64', content: content.toString('base64') }, { signal });
      return;
    }
    const { url } = await this.api.createUploadUrl({ sandboxId, path }, { signal });
    verify(await fetch(url, { method: 'PUT', body: content, signal }), 'upload');
  }

  async download(session, signal, path) {
    const { sandboxId } = session;
    const { url } = await this.api.createDownloadUrl({ sandboxId, path }, { signal });
    const response = verify(await fetch(url, { signal }), 'download');
    return Buffer.from(await response.arrayBuffer());
  }

  async prepare(session, signal) {
    const { vm, host } = this.paths(session);
    await this.command(session, signal, `umask 077; mkdir -p -- ${quote(vm)} ${quote(session.remoteWorkdir)}`);
    if (session.sync === 'none') return null;
    await mkdir(host, { recursive: true, mode: 0o700 });
    const baseline = join(host, 'baseline.tar.gz');
    const remoteIndex = join(host, 'remote.tar.gz');
    const delta = join(host, 'delta.tar.gz');
    await this.local(session, signal, 'capture', baseline);
    const { stdout } = await this.local(session, signal, 'manifest', baseline);
    const sha = createHash('sha256').update(stdout).digest('hex');

    // Install the helper on every new session. It survives a Boat stop with the workspace.
    if (!session.syncInitialized) {
      await this.upload(session, signal, `${vm}/sync.py`, await readFile(helper));
      if (session.sync === 'git') {
        await this.command(session, signal, `git init --quiet -- ${quote(session.remoteWorkdir)}`);
      }
    }
    await this.remote(session, signal, 'index', `${vm}/remote.tar.gz`);
    const remoteSha = await this.remote(session, signal, 'hash', `${vm}/remote.tar.gz`);
    if (remoteSha.trim() === sha) {
      await this.command(session, signal, `mv -- ${quote(vm + '/remote.tar.gz')} ${quote(vm + '/baseline.tar.gz')}`);
    } else {
      await writeFile(remoteIndex, await this.download(session, signal, `${vm}/remote.tar.gz`), { mode: 0o600 });
      await this.local(session, signal, 'delta', baseline, remoteIndex, delta);
      await this.upload(session, signal, `${vm}/baseline.tar.gz`, await readFile(delta));
      await this.remote(session, signal, 'apply', `${vm}/baseline.tar.gz`, `${vm}/remote.tar.gz`);
    }
    if (session.sync === 'git') await this.remote(session, signal, 'checkpoint', `${vm}/baseline.tar.gz`);
    return sha;
  }

  async finish(session, signal) {
    if (session.sync === 'none') return null;
    const { vm, host } = this.paths(session);
    const baseline = join(host, 'baseline.tar.gz');
    const result = join(host, 'result.tar.gz');
    // Journal the result before applying it. After a restart, reuse the same delta and baseline.
    if (!await stat(result).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
      const temporary = `${result}.${randomUUID()}`;
      await this.remote(session, signal, 'capture', `${vm}/result.tar.gz`, `${vm}/baseline.tar.gz`);
      try {
        await writeFile(temporary, await this.download(session, signal, `${vm}/result.tar.gz`), { mode: 0o600 });
        await rename(temporary, result);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    const { stdout } = await this.local(session, signal, 'apply', result, baseline, session.id);
    const { conflict, synchronized } = JSON.parse(stdout);
    const final = synchronized ? await this.local(session, signal, 'hash', result) : null;
    return { conflict, sha: final?.stdout.trim() ?? null };
  }

  async clear(session) {
    await rm(this.paths(session).host, { recursive: true, force: true });
  }
}
