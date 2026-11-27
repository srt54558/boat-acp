import { spawn } from 'node:child_process';
import { open, lstat, realpath, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createInterface } from 'node:readline';
import { arch, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { maxArtifact, readConfig, required, runnerConfig } from './config.js';
import { terminal } from './store.js';

async function boundedFile(path, maxBytes) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error('Not a regular file within the size limit');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.size > maxBytes) throw new Error('File changed');
    const buffer = Buffer.alloc(opened.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > opened.size) throw new Error('File grew during read');
    return buffer.subarray(0, total);
  } finally {
    await file.close();
  }
}

function bootAgent(config, root, prompt, resumed, onMessage) {
  const args = ['-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--json', '--skip-git-repo-check'];
  if (resumed) args.push('--sandbox', 'workspace-write', 'resume', resumed, '-');
  else args.push('--sandbox', 'workspace-write', '--cd', root, '-');
  // Do not pass the control plane credentials to the subprocess.
  const inherited = /^(PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|TMPDIR|TEMP|TMP|SHELL|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|CODEX_HOME|OPENAI_API_KEY)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.test(key)));
  const child = spawn(config.codex, args, {
    cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: platform() !== 'win32',
  });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  let thread = resumed;
  let diagnostic = '';
  child.stderr.on('data', bytes => { diagnostic = (diagnostic + bytes).slice(-600); });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === 'thread.started' && /^[a-f0-9-]{36}$/i.test(event.thread_id)) thread = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') onMessage(event.item.text);
    if (event.type === 'turn.failed') diagnostic = event.error?.message ?? diagnostic;
  });
  let settled = false;
  const finished = new Promise(resolve => {
    child.once('error', error => { settled = true; resolve({ ok: false, detail: error.code ?? 'spawn failed' }); });
    child.once('close', code => { settled = true; resolve({ ok: code === 0, thread, detail: diagnostic }); });
  });
  function stop() {
    if (settled || !child.pid) return;
    const kill = name => {
      try {
        if (platform() === 'win32') child.kill(name);
        else process.kill(-child.pid, name);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    kill('SIGTERM');
    const timer = setTimeout(() => { if (!settled) kill('SIGKILL'); }, 2500);
    timer.unref();
    void finished.finally(() => clearTimeout(timer));
  }
  return { finished, stop };
}

export async function connectRunner(config, token, signal, launch = bootAgent) {
  const endpoint = new URL(config.server);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      (endpoint.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))) {
    throw new Error('Use HTTPS for non-loopback runner connections');
  }
  if (token.length < 32) throw new Error('Runner token must have at least 32 characters');
  const projects = new Map();
  for (const project of config.projects) {
    if (projects.has(project.id)) throw new Error('Duplicate project ID');
    const root = await realpath(resolve(project.root));
    if (!(await lstat(root)).isDirectory() || dirname(root) === root) throw new Error('Configure a project directory');
    projects.set(project.id, { ...project, root });
  }

  async function call(action, data, activeSignal = signal) {
    const response = await fetch(new URL(`/runner/${config.machineId}/${action}`, endpoint), {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.any([activeSignal, AbortSignal.timeout(12_000)]),
    });
    if (!response.ok) throw new Error(`Runner ${action} returned HTTP ${response.status}`);
    return await response.json();
  }

  async function execute(job) {
    let summary = '';
    const progress = data => call('progress', { jobId: job.id, lease: job.lease, summary, ...data });
    const root = projects.get(job.projectId).root;
    const outputParent = join(root, '.machine-mcp-output');
    const outputDir = join(outputParent, job.id);
    try {
      if (await realpath(root) !== root) throw new Error('Configured project path changed');
      if (job.outputs.length) {
        await mkdir(outputParent, { recursive: true, mode: 0o700 });
        if (await realpath(outputParent) !== outputParent) throw new Error('Job artifact directory points outside its workspace');
        await mkdir(outputDir, { mode: 0o700 });
      }
      let followup = null;
      let thread;
      let control = await progress({});
      if (control.inbox.length && control.status !== 'cancelling') {
        followup = [job.instruction, ...control.inbox.map(item => item.instruction)].join('\n\n');
        control = await progress({ accepted: control.inbox.at(-1).revision });
      }
      do {
        if (control.status === 'cancelling') return await progress({ finished: 'cancelled' });
        const instructions = followup ?? job.instruction;
        const prompt = job.outputs.length
          ? `Write requested output files inside .machine-mcp-output/${job.id}/ with names ${job.outputs.join(', ')}.\n\n${instructions}`
          : instructions;
        const agent = launch(config, root, prompt, thread, message => { summary = message.slice(-8000); });
        const stop = () => agent.stop();
        signal.addEventListener('abort', stop, { once: true });
        const deadline = Date.now() + config.turnTimeoutSeconds * 1000;
        let result;
        try {
          while (!result) {
            const tick = new AbortController();
            try {
              result = await Promise.race([
                agent.finished,
                sleep(1400, undefined, { signal: AbortSignal.any([signal, tick.signal]) }),
              ]);
            } finally {
              tick.abort();
            }
            if (result) break;
            control = await progress({});
            if (control.status === 'cancelling' || Date.now() >= deadline) {
              stop();
              await agent.finished;
              return await progress({ finished: control.status === 'cancelling' ? 'cancelled' : 'interrupted' });
            }
          }
        } finally {
          signal.removeEventListener('abort', stop);
          if (!result) {
            stop();
            await agent.finished;
          }
        }
        if (!result.ok) {
          summary = result.detail?.trim().replace(/\b(?:sk-|boat_)[A-Za-z0-9_-]{15,}/g, '[REDACTED]').slice(-600) || 'Codex exited before completing the turn.';
          return await progress({ finished: 'failed' });
        }
        thread = result.thread;
        control = await progress({});
        const next = control.inbox.at(-1);
        if (next && control.status !== 'cancelling') {
          if (!thread) throw new Error('Codex did not return a resumable conversation ID');
          followup = control.inbox.map(item => item.instruction).join('\n\n');
          control = await progress({ accepted: next.revision });
          continue;
        }
        const artifacts = [];
        for (const name of job.outputs) {
          if (await realpath(outputDir) !== outputDir) throw new Error('Job output directory changed');
          try {
            artifacts.push({ name, data: (await boundedFile(join(outputDir, name), maxArtifact)).toString('base64') });
          } catch {
            summary = (summary + `\nMissing, invalid or oversized deliverable: ${name}.`).slice(-8000);
          }
        }
        control = await progress({ finished: control.status === 'cancelling' ? 'cancelled' : 'completed', artifacts });
        if (terminal.has(control.status)) break;
        if (!thread || !control.inbox.length) throw new Error('Could not resume the Codex job');
        followup = control.inbox.map(item => item.instruction).join('\n\n');
        control = await progress({ accepted: control.inbox.at(-1).revision });
      } while (followup);
    } catch (error) {
      if (signal.aborted) return;
      summary = error.message.slice(0, 600);
      await progress({ finished: 'interrupted' }).catch(() => {});
    }
  }

  while (!signal.aborted) {
    try {
      const visible = [];
      for (const project of projects.values()) {
        if (await realpath(project.root).catch(() => null) !== project.root) continue;
        const bytes = await boundedFile(join(project.root, 'AGENTS.md'), 6000).catch(() => null);
        visible.push({
          projectId: project.id, name: project.name,
          brief: bytes?.toString('utf8') ?? 'Use only this configured project workspace.',
        });
      }
      const { job } = await call('claim', { os: `${platform()} ${arch()}`, projects: visible });
      if (job) await execute(job);
    } catch (error) {
      if (signal.aborted) break;
      console.error(error.message);
      await sleep(2500, undefined, { signal });
    }
    await sleep(1000, undefined, { signal });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  try {
    const config = readConfig(required(process.env, 'MACHINE_MCP_RUNNER_CONFIG'), runnerConfig);
    await connectRunner(config, required(process.env, 'MACHINE_MCP_RUNNER_TOKEN'), controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
