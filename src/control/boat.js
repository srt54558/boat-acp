import { BoatApi, Configuration } from '@boatdev/sdk';
import { setTimeout as sleep } from 'node:timers/promises';
import { drain, retryPoll } from '../events.js';
import { maxArtifact } from './config.js';
import { terminal } from './store.js';

const pause = (ms, signal) => sleep(ms, undefined, { signal });
const timeout = signal => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) });

export function boatApi(key) {
  return new BoatApi(new Configuration({
    basePath: 'https://boat.dev/api/v1',
    accessToken: key,
  }));
}

async function command(api, sandboxId, command, signal) {
  const result = await api.command({ sandboxId, commandRequest: { command, timeoutSeconds: 15 } }, timeout(signal));
  if (result.exitCode !== 0) throw new Error('Boat could not prepare the job workspace');
}

async function prepare(api, config, jobs, job, signal) {
  if (!job.boat) {
    if (job.status === 'cancelling') {
      job.status = 'cancelled';
      jobs.save(job);
      return false;
    }
    if (config.sandboxId) {
      job.boat = { sandboxId: config.sandboxId };
      jobs.save(job);
      return true;
    }
    job.boat = { creating: true };
    jobs.save(job);
    const created = await api.create({
      createSandboxRequest: { type: 'small', ttlSeconds: config.ttlSeconds, labels: { machine_mcp_job: job.id } },
    }, timeout(signal));
    job = jobs.get(job.id);
    job.boat = { sandboxId: created.sandbox.id };
    jobs.save(job);
  }
  if (job.boat.creating) throw new Error('Boat create outcome is unknown. The job was left interrupted to avoid duplicate provisioning.');
  return true;
}

async function run(api, config, jobs, id, signal) {
  let job = jobs.get(id);
  if (!await prepare(api, config, jobs, job, signal)) return;
  job = jobs.get(id);
  const sandboxId = job.boat.sandboxId;
  const workdir = `/home/user/machine-mcp/${id}`;
  if (job.boat.dispatching) throw new Error('Boat prompt outcome is unknown. The job was left interrupted to avoid a duplicate prompt.');
  if (!job.boat.promptId) {
    const deadline = Date.now() + 120_000;
    let resumed = false;
    for (;;) {
      if (jobs.get(id).status === 'cancelling') {
        job = jobs.get(id);
        job.status = 'cancelled';
        jobs.save(job);
        return;
      }
      const { sandbox } = await api.get({ sandboxId }, timeout(signal));
      if (['ready', 'running', 'idle'].includes(sandbox.state)) break;
      if (sandbox.state === 'archived' && job.boat.selected) throw new Error('Resume this sandbox before starting a job.');
      if (sandbox.state === 'archived' && config.sandboxId && !resumed) {
        await api.resume({ sandboxId }, timeout(signal));
        resumed = true;
      } else if (!['provisioning', 'provisioned', 'cloning', 'init', 'archiving'].includes(sandbox.state) &&
                 !(sandbox.state === 'archived' && resumed)) {
        throw new Error(`Boat sandbox is unavailable (${sandbox.state})`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`Boat sandbox is unavailable (${sandbox.state})`);
      }
      await pause(750, signal);
    }
    await command(api, sandboxId, `mkdir -p '${workdir}'`, signal);
    job = jobs.get(id);
    if (job.status === 'cancelling') {
      job.status = 'cancelled';
      jobs.save(job);
      return;
    }
    job.boat.dispatching = true;
    jobs.save(job);
    const initialSteering = job.inbox;
    const prompt = [
      `Work only in ${workdir}. Use that absolute path for all project work.`,
      job.outputs.length ? `Save these deliverables directly in that directory: ${job.outputs.join(', ')}.` : '',
      job.instruction,
      ...initialSteering.map(item => item.instruction),
    ].filter(Boolean).join('\n\n');
    const result = await api.prompt({
      sandboxId,
      promptRequest: { provider: config.provider, model: config.model, _new: true, prompt },
    }, timeout(signal));
    const conversationId = result.conversationId ?? result.promptRun?.conversationId;
    if (!result.promptId || !conversationId) throw new Error('Boat returned incomplete job identifiers');
    job = jobs.get(id);
    Object.assign(job.boat, { promptId: result.promptId, conversationId, dispatching: false, translation: {}, started: Date.now() });
    if (initialSteering.length) {
      job.lastAccepted = initialSteering.at(-1).revision;
      job.inbox = job.inbox.filter(item => item.revision > job.lastAccepted);
    }
    jobs.save(job);
  }

  const { conversationId, promptId } = job.boat;
  const session = { id, sandboxId, conversationId, lastEventCursor: job.boat.cursor, pending: { translation: job.boat.translation } };
  let summary = job.summary;
  const context = {
    signal,
    update: async (_id, update) => {
      if (update.sessionUpdate === 'agent_message_chunk') {
        summary = (summary + update.content.text).slice(-8000);
      }
    },
  };
  const save = () => {
    const latest = jobs.get(id);
    latest.boat.cursor = session.lastEventCursor;
    latest.boat.translation = session.pending.translation;
    latest.summary = summary;
    jobs.save(latest);
  };
  const drainEvents = untilEmpty => retryPoll(
    () => drain(api, session, { ...context, signal: timeout(signal).signal }, { save, untilEmpty }), signal,
  );
  let status;
  for (;;) {
    job = jobs.get(id);
    const opts = timeout(signal);
    const overdue = Date.now() - (job.boat.started ?? job.created) >= 30 * 60_000;
    if ((job.status === 'cancelling' || overdue) && !job.boat.interrupted) {
      await api.interrupt({ sandboxId, conversation: conversationId }, opts).catch(error => {
        if (![404, 409].includes(error.response?.status)) throw error;
      });
      job = jobs.get(id);
      job.boat.interrupted = true;
      jobs.save(job);
    }
    if (overdue) throw new Error('Boat job exceeded 30 minutes and a scoped interrupt was sent.');
    const { promptRun } = await retryPoll(
      () => api.promptRunStatus({ sandboxId, promptId }, timeout(signal)), signal,
    );
    if (promptRun.done) {
      await drainEvents(true);
      await pause(200, signal);
      await drainEvents(true);
      status = promptRun.status;
      break;
    }
    if (job.status !== 'cancelling' && job.inbox.length) {
      const next = job.inbox[0];
      try {
        await api.steer({ sandboxId, conversation: conversationId, steerRequest: { message: next.instruction } }, opts);
        job = jobs.get(id);
        job.inbox = job.inbox.filter(value => value.revision !== next.revision);
        job.lastAccepted = next.revision;
        jobs.save(job);
      } catch (error) {
        if (error.response?.status !== 409) throw error;
      }
    }
    await drainEvents(false);
    await pause(750, signal);
  }

  job = jobs.get(id);
  const missing = [];
  for (const name of job.outputs) {
    try {
      const file = `${workdir}/${name}`;
      await command(api, sandboxId, `test -f '${file}' && test "$(realpath -- '${file}')" = '${file}'`, signal);
      const result = await retryPoll(
        () => api.readFile({ sandboxId, path: file, encoding: 'base64' }, timeout(signal)), signal,
      );
      if (!result.success || result.size > maxArtifact) throw new Error('Artifact unavailable');
      const bytes = Buffer.from(result.content, 'base64');
      job = jobs.get(id);
      jobs.save(jobs.putArtifact(job, name, bytes));
    } catch (error) {
      if (signal.aborted) throw error;
      missing.push(name);
    }
  }
  job = jobs.get(id);
  job.status = status === 'interrupted' ? 'cancelled' : status === 'finished' && !missing.length ? 'completed' : 'failed';
  if (missing.length) job.summary += `\nMissing or oversized deliverables: ${missing.join(', ')}.`;
  if (job.inbox.length) job.summary += '\nThe turn ended before all steering instructions could be accepted.';
  jobs.save(job);
}

export async function boatWorker(apiForJob, config, jobs, signal, finished, publicBoat = false) {
  while (!signal.aborted) {
    const job = jobs.boatNext(publicBoat);
    if (!job) {
      await pause(500, signal);
      continue;
    }
    if (job.status === 'queued') {
      job.status = 'running';
      jobs.save(job);
    }
    try {
      const api = apiForJob(job);
      if (!api) {
        job.status = 'interrupted';
        job.summary = 'Boat sign-in expired or the service restarted. Reconnect to start a new job.';
        jobs.save(job);
      } else {
        await run(api, config, jobs, job.id, signal);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      const latest = jobs.get(job.id);
      if (!terminal.has(latest.status)) {
        const status = error.response?.status;
        const body = await error.response?.json().catch(() => null);
        const category = body?.error?.code ?? body?.code;
        latest.status = (latest.boat?.promptId || (latest.boat?.creating || latest.boat?.dispatching) && !(status >= 400 && status < 500))
          ? 'interrupted' : 'failed';
        latest.summary = status ? `Boat returned HTTP ${status}${typeof category === 'string' && /^[a-z_]+$/.test(category) ? ' ' + category : ''}.` : error.message;
        jobs.save(latest);
      }
    } finally {
      finished?.(job.id);
    }
  }
}
