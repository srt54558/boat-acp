# Boat Machines MCP

Use ChatGPT Chat or Work as the conversation and control surface. This service
dispatches jobs to Boat or a Codex CLI runner on an enrolled computer, and keeps
progress and artifacts in a private SQLite database. It does not call Codexify
or run a browser companion. The original T3 ACP CLI is a separate entrypoint.

## Run on one computer

Requires Node 22.13 or newer. A local runner also requires an authenticated
Codex CLI. For Boat, use a sandbox-scoped Boat API key and a configured Boat
harness.

1. Run `npm ci`. Copy the example JSON configurations in `config/` to `.control/`.
   Set an absolute directory for the runner's demo project. Enroll only
   workspaces the runner is allowed to read and modify.
2. Generate two distinct secrets with `openssl rand -hex 32`. Keep them in
   your shell environment or a private env file. Set `MACHINE_MCP_DEV_TOKEN`
   for the MCP client and `MACHINE_MCP_MAC_TOKEN` for the runner. Set
   `BOAT_API_KEY` if the server configuration enables Boat. To run solely on
   a local machine, remove the `boat` entry from the server configuration.
3. Start the service with
   `MACHINE_MCP_CONFIG=.control/server.json npm run mcp`.
   By default the listener is `http://127.0.0.1:4137` and the state directory
   is `~/.boat/machine-mcp`. Set `MACHINE_MCP_DATA` to use a different directory.
4. Start the runner with
   `MACHINE_MCP_RUNNER_CONFIG=.control/runner.json MACHINE_MCP_RUNNER_TOKEN="$MACHINE_MCP_MAC_TOKEN" npm run runner`.
   The runner sends project IDs and short briefs and only claims jobs for
   configured projects. Start a separate runner and token for each computer.
5. Point a local MCP client at `http://127.0.0.1:4137/mcp`, sending
   `Authorization: Bearer <dev token>`.

## Connect ChatGPT

For the hosted Boat service, add `https://boat-machines.k-plus.one/mcp` as a
custom MCP server with OAuth. Each user signs in with their own Boat account.
Start with “List my machines.”

For a separate, private deployment with enrolled runners, configure an OAuth
2.1 authorization server that issues signed JWT access tokens. Configure one
approved owner subject with these service variables:

| Variable | Value |
| --- | --- |
| `MACHINE_MCP_ISSUER` | HTTPS authorization server issuer |
| `MACHINE_MCP_JWKS_URL` | HTTPS JWKS endpoint |
| `MACHINE_MCP_RESOURCE_URL` | Canonical HTTPS MCP endpoint, used as the JWT audience |
| `MACHINE_MCP_OWNER_SUB` | Authorized user subject from that issuer |

Issue the `jobs` scope and target the exact MCP resource in the authorization
flow. Configure authorization-code with S256 PKCE and a ChatGPT-compatible
OAuth client registration method. Remove the development token. Connect the
service through a private OpenAI Secure MCP Tunnel where available, or a TLS
reverse proxy. Keep the runner routes private if all runners can reach them
over a private network. Remote runner clients require HTTPS.

In ChatGPT on the web, open Plugins → Add custom MCP server, choose Tunnel or
enter the HTTPS `/mcp` URL, and choose OAuth. Install and connect the resulting
private plugin. For a package that includes the job workflow skill, run
`npm run plugin:package -- <verified-https-mcp-url>` and install the generated
archive where private plugin uploads are available. The archive does not
contain or deploy the server.

In a new Work chat, select the plugin with `@` and ask:

> List my machines. On Boat, build a standalone Hello World page and use the
> installed headless browser to capture it. Return index.html and hello.png.

The workflow calls `list_machines`, `get_machine_brief`, `start_job`, `get_job`,
and `get_artifact`. Confirm the resulting write call in the intended account.
Use `list_jobs` to find a run in a fresh chat. ChatGPT can render a small PNG
from the MCP result where the client supports image content. Exact presentation
and private plugin availability depend on the ChatGPT client and workspace.

## Execution behavior

- Each Boat job starts one small sandbox and receives one prompt conversation.
  Boat uses its configured auto-stop TTL. Set `boat.sandboxId` to an explicitly
  approved sandbox to reuse that VM with a fresh conversation and job directory.
  The pilot uses one Boat job at a time.
  A rejected provisioning call is recorded as failed. If a response is lost
  while creating or submitting, the job is marked interrupted instead of
  automatically duplicating work.
- Each local runner handles one job at a time. The runner uses Codex
  `workspace-write` with approvals disabled, and sends queued steering
  instructions through a follow-up turn after the current one returns. A lost
  lease requires inspection before rerunning because the workspace may have
  changed. The project allowlist scopes dispatch and writes. For read
  isolation on a sensitive host, run the local worker under a dedicated OS
  account with access only to approved directories.
- A job stores only named, regular output files up to 4 MiB each. Local outputs
  go under `.machine-mcp-output/<job-id>/` within the enrolled project.
- Run one service process per state directory. A terminal job remains
  discoverable while the SQLite database is available.
- Tests use a local MCP client, a local runner, and a Boat API fixture.
  `MACHINE_MCP_LIVE_CODEX=1 npm test` also exercises the local Codex CLI.
  Set `MACHINE_MCP_LIVE_BOAT=1` with a valid `BOAT_API_KEY` for the actual
  Boat browser screenshot test. It starts and stops a test sandbox by default.
  Set `MACHINE_MCP_TEST_SANDBOX_ID` to use an approved existing sandbox instead.

## Hosted VPS pilot

- MCP endpoint is `https://boat-machines.k-plus.one/mcp`. Cloudflare proxies
  the dedicated hostname to the VPS. Caddy terminates origin TLS and forwards
  traffic to the loopback service. Runner routes stay on loopback.
- The active service is `boat-machines-mcp.service`. Application files are in
  `/opt/boat-machines`, configuration in `/etc/boat-machines`, and SQLite state
  in `/var/lib/boat-machines`. The old private VPS runner is disabled.
- Re-add the MCP connection if it was registered before the Boat OAuth cutover.

## Public Boat sign-in

The hosted pilot uses a public Boat OAuth client with PKCE. ChatGPT and Claude
connections redirect each person to Boat. Jobs and artifacts are scoped to the
Boat account returned by `/me`. Each new job creates a sandbox under that
account. Existing owner-only jobs are outside the public account namespace.

Set `MACHINE_MCP_BOAT_CLIENT_ID` to the public app's client ID. Register
`https://<mcp-host>/boat/callback` as its Boat callback. Configure the same
HTTPS origin as `MACHINE_MCP_ISSUER` and its `/mcp` URL as
`MACHINE_MCP_RESOURCE_URL`. The service listens behind a loopback proxy.
Enable Boat and use an empty `machines` list. This mode rejects fixed Boat
keys, owner passwords, pinned sandboxes, and private runners.

Boat access tokens and downstream MCP sessions are held only in process memory.
The server discards Boat refresh tokens. Public OAuth client IDs and callback
metadata survive restarts. Public registrations use PKCE without a client
secret. Sign in again when a session expires or the service restarts.
If a connection was created before persistent public registration and reports
`invalid_client`, remove and re-add it once to get a new client ID.
`scripts/verify-hosted.py` is for legacy owner-only deployments.

In Claude, add the URL under **Customize → Connectors → Add → Custom → Web**.
Select **Sign in now** and **Register automatically**, then sign in to Boat.
The public server accepts Claude's exact HTTPS OAuth callback.

## Public tool catalog

`list_machines` returns job targets. Use `list_sandboxes` to discover Boat VMs
visible to your account and `get_sandbox` to inspect one. Pass that sandbox's
ID to `start_job` to reuse a running VM. The job uses a fresh conversation and
output directory within that VM. Omitting the ID provisions a new sandbox.

- `create_sandbox` provisions a private VM with an auto-stop TTL.
- `stop_sandbox` interrupts all activity in the VM and archives its disk.
  Use `cancel_job` to interrupt a single job.
- `resume_sandbox` restores an archived VM. Use `get_sandbox` to check readiness.
- `list_sandbox_files` browses directory entries. Use `get_artifact` for
  downloadable job outputs.
- `list_sandbox_snapshots` lists snapshot metadata. This catalog does not delete
  sandboxes or snapshots.

The sandbox lifecycle and snapshot tools request Boat's stop, resume, and
snapshot read permissions. Reconnect to grant the expanded scopes.
