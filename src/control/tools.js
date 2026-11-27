import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { filename, identifier, instruction, requestId } from './config.js';
import { terminal } from './store.js';

export function view(job) {
  return {
    jobId: job.id, machineId: job.machineId, projectId: job.projectId, status: job.status,
    sandboxId: job.boat?.sandboxId,
    revision: job.revision, lastAcceptedRevision: job.lastAccepted, pendingInstructions: job.inbox.length,
    summary: job.summary.slice(-8000), artifacts: job.artifacts, created: new Date(job.created).toISOString(),
    updated: new Date(job.updated).toISOString(),
  };
}

const data = value => ({ structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] });
const jobId = z.uuid();
const scope = 'jobs';
const sandboxId = identifier.describe('Exact Boat sandbox ID from list_sandboxes or get_job.');
const page = {
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(2048).optional().describe('Pass nextCursor from the previous call to continue the same listing.'),
};

function sandboxView(sandbox) {
  return {
    sandboxId: sandbox.id, name: sandbox.name, state: sandbox.state, size: sandbox.type,
    health: sandbox.health, environment: sandbox.environment, visibility: sandbox.visibility,
    createdAt: sandbox.createdAt, autoStopAt: sandbox.archiveAfter, snapshotAvailable: sandbox.snapshotAvailable,
  };
}

export function machineTools(jobs, inventory, oauth, account = null, start = (input, validate) => jobs.start(input, validate, account), boat = null) {
  const server = new McpServer({ name: 'boat-machines', version: '0.1.0' }, {
    instructions: [
      'Use list_machines for job targets and read the chosen project brief before delegating.',
      boat ? 'For existing Boat VMs, use list_sandboxes and pass the selected sandboxId to start_job.' : '',
      'Keep job IDs and reuse a request ID only to retry the same mutation.',
      'Read a fresh revision before steering or cancelling. Use get_artifact for published job outputs.',
    ].filter(Boolean).join(' '),
  });
  function tool(name, description, inputSchema, readOnlyHint, handler, openWorldHint = false, hints = {}) {
    server.registerTool(name, {
      description, inputSchema,
      annotations: { readOnlyHint, destructiveHint: false, idempotentHint: true, openWorldHint, ...hints },
      ...(oauth ? { _meta: { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] } } : {}),
    }, async input => {
      try {
        return await handler(input);
      } catch (error) {
        if (error.response) {
          const status = error.response.status;
          const text = ({ 401: 'Boat sign-in expired. Reconnect and try again.', 403: 'Your Boat grant does not allow this action on this sandbox.',
            404: 'Boat could not find that resource.', 409: 'Boat cannot perform this action in the current sandbox state. Check get_sandbox.' })[status];
          return { isError: true, content: [{ type: 'text', text: text ?? `Boat returned HTTP ${status}.` }] };
        }
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }

  tool('list_machines', 'List targets and projects that accept jobs.' + (boat ? ' Use list_sandboxes to discover existing Boat VMs.' : ''), {}, true, () => data({
    machines: inventory().map(machine => ({
      machineId: machine.machineId, name: machine.name, os: machine.os, online: machine.online,
      projects: machine.projects.map(({ projectId, name }) => ({ projectId, name })),
    })),
  }));

  tool('get_machine_brief', 'Read the selected machine and project brief before assigning work.', {
    machineId: identifier, projectId: identifier,
  }, true, ({ machineId, projectId }) => {
    const machine = inventory().find(item => item.machineId === machineId);
    const project = machine?.projects.find(item => item.projectId === projectId);
    if (!project) throw new Error('Machine or project is unknown. List machines first.');
    return data({ ...machine, projects: undefined, project });
  });

  tool('start_job', 'Queue a task that can edit the selected workspace or start a billable Boat VM.' +
    (boat ? ' Pass sandboxId to work in a running Boat sandbox.' : '') +
    ' Declare exact output filenames for get_artifact. Reuse requestId only to retry the same job.', {
    requestId, machineId: identifier, projectId: identifier, instruction,
    ...(boat ? { sandboxId: sandboxId.optional() } : {}),
    outputs: z.array(filename).max(8).default([]),
  }, false, input => data(view(start(input, () => {
    const machine = inventory().find(item => item.machineId === input.machineId);
    if (!machine?.online) throw new Error('The requested machine is offline or unavailable');
    if (!machine.projects.some(project => project.projectId === input.projectId)) throw new Error('Unknown project for this machine');
    if (input.sandboxId && input.machineId !== 'boat') throw new Error('sandboxId is only available for Boat jobs');
    if (new Set(input.outputs).size !== input.outputs.length) throw new Error('Use each output filename only once');
  }))), true, { destructiveHint: true });

  tool('list_jobs', 'Find recently started jobs, including in a new chat.', {
    limit: z.number().int().min(1).max(20).default(10),
  }, true, ({ limit }) => data({ jobs: jobs.list(limit, account).map(job => ({ ...view(job), summary: job.summary.slice(-250) })) }));

  tool('get_job', 'Read current job status, progress, revision, or finished results.', { jobId }, true,
    input => data(view(jobs.get(input.jobId, account))));

  const change = { requestId, jobId, revision: z.number().int().nonnegative() };
  tool('steer_job', 'Send follow-up instructions to a running job using its latest revision from get_job. Local runners apply them on the next Codex turn.', {
    ...change, instruction,
  }, false, input => data(view(jobs.change('steer', input, account))), true);

  tool('cancel_job', 'Cancel one queued or running job using its latest revision from get_job. Changes it already made remain on the machine.', change,
    false, input => data(view(jobs.change('cancel', input, account))), true, { destructiveHint: true });

  tool('get_artifact', 'Download a published output using the exact filename in get_job. Available after the job ends.', {
    jobId, name: filename,
  }, true, ({ jobId, name }) => {
    const job = jobs.get(jobId, account);
    if (!terminal.has(job.status) || !job.artifacts.some(artifact => artifact.name === name)) {
      throw new Error('Artifact is not available');
    }
    const result = jobs.artifact(jobId, name);
    const bytes = Buffer.from(result.bytes);
    const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const mimeType = png ? 'image/png' : 'application/octet-stream';
    const value = { jobId, name, bytes: bytes.length, sha256: result.hash, mimeType };
    const response = data(value);
    response.content.push(png && bytes.length <= 1024 * 1024
      ? { type: 'image', mimeType, data: bytes.toString('base64') }
      : { type: 'resource', resource: {
        uri: `boat-artifact://jobs/${jobId}/${name}`, mimeType, blob: bytes.toString('base64'),
      } });
    return response;
  });
  if (boat) {
    const options = () => ({ signal: AbortSignal.timeout(20_000) });
    const target = { sandboxId };
    tool('list_sandboxes', 'Browse existing Boat sandboxes visible to your account. Filter by state or name prefix. Follow nextCursor for more results. Use list_machines for job targets.', {
      ...page, state: z.string().min(1).max(32).optional(),
      namePrefix: z.string().min(1).max(80).optional(),
    }, true, async input => {
      const { sandboxes, pageInfo } = await boat.sandboxes(input, options());
      return data({ sandboxes: sandboxes.map(sandboxView), nextCursor: pageInfo?.nextCursor ?? null });
    }, true);
    tool('get_sandbox', 'Inspect one Boat sandbox for its current state, health, size, environment, auto-stop time, and snapshot availability.', target, true, async input => {
      const { sandbox } = await boat.get(input, options());
      return data({ sandbox: sandboxView(sandbox) });
    }, true);
    tool('create_sandbox', 'Provision one private, billable Boat sandbox. Defaults to small with a 15-minute auto-stop TTL. Returns immediately. Check get_sandbox for readiness and avoid retrying blindly after a timeout.', {
      name: identifier.optional(),
      size: z.enum(['small', 'default', 'large', 'xlarge']).default('small'),
      ttlSeconds: z.number().int().min(60).max(86_400).default(900),
    }, false, async ({ size, ...input }) => {
      const { sandbox, status } = await boat.create({ createSandboxRequest: { ...input, type: size, visibility: 'private' } }, options());
      return data({ sandbox: sandboxView(sandbox), status });
    }, true, { idempotentHint: false });
    tool('stop_sandbox', 'Stop one Boat sandbox and archive its disk. This interrupts its running agents and services. Use cancel_job to interrupt only one job. Check progress with get_sandbox.', target,
      false, async input => {
        const { status } = await boat.stop(input, options());
        return data({ ...input, status });
      }, true, { destructiveHint: true, idempotentHint: false });
    tool('resume_sandbox', 'Resume one archived Boat sandbox from its saved disk and restart compute billing. Check get_sandbox for readiness before starting a job.', target, false, async input => {
      const { status } = await boat.resume(input, options());
      return data({ ...input, status });
    }, true, { idempotentHint: false });
    tool('list_sandbox_files', 'Browse file and directory names in a Boat sandbox. Defaults to /home/user. Returns up to 100 entries and reports truncation. Use get_artifact to download published job outputs.', {
      ...target, path: z.string().min(1).max(1024).default('/home/user'),
    }, true, async input => {
      const { path, files, truncated } = await boat.listFiles(input, options());
      return data({ path, files: files.slice(0, 100).map(({ name, path, isDir, isSymlink, size }) => (
        { name, path, isDirectory: isDir, isSymlink, size }
      )), truncated: truncated || files.length > 100 });
    }, true);
    tool('list_sandbox_snapshots', 'List snapshots for one Boat sandbox with their IDs, creation times, and status. Follow nextCursor to see older snapshots.', {
      ...target, ...page,
    }, true, async input => {
      const { snapshots, pageInfo } = await boat.listSandboxSnapshots(input, options());
      return data({ snapshots: snapshots.map(({ id, status, kind, createdAt, sizeBytes }) => (
        { snapshotId: id, status, kind, createdAt, sizeBytes }
      )), nextCursor: pageInfo?.nextCursor ?? null });
    }, true);
  }
  return server;
}
