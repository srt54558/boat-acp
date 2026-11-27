# boat-acp

ACP v1 over newline-delimited JSON-RPC 2.0 on stdio. The bridge runs locally and uses `@boatdev/sdk` to drive Boat sandboxes and their built-in coding agents. Diagnostics go to stderr.

## Run

Install Node.js 22.13 or later, Git, and Python 3. The sync helper also uses Git and Python 3 on the Boat Ubuntu VM.

```sh
npm ci
npm test
./src/cli.js --help
```

Set `BOAT_API_KEY` in the provider process environment. Connect a key or subscription for the selected harness in Boat's dashboard before sending a prompt.

In **T3 Code → Settings → Providers → Add provider → Show more → Local ACP command**, use the absolute path to Node (for example, `/opt/homebrew/bin/node` on an Apple Silicon Mac). Add each argument on its own row.

```text
/absolute/path/to/boat-acp/src/cli.js
--isolation
workspace
--provider
claude
--size
default
--ttl
3600
--sync
git
```

The package also provides a standalone `boat-acp` binary. Register that binary directly if installed on your PATH. This project does not extend Boat's upstream `boat` executable.

| Flag | Default | Behavior |
| --- | --- | --- |
| `--provider` | `claude` | Select `claude`, `codex`, `pi`, `opencode`, `prime`, `kimi`, or `mistral`. |
| `--model` | Harness default | Select a model ID. ACP config options expose the live Boat catalog and apply changes on the next turn. |
| `--isolation` | `workspace` | Share one VM per canonical workspace, or use `session` for one VM per session. |
| `--size` | `default` | Choose `small`, `default`, or `large`. |
| `--ttl` | `3600` | Auto-stop a newly provisioned VM after Boat's idle interval. |
| `--sync` | `git` | Use filtered Git-aware sync, `tar` for a filesystem workspace, or `none` for cloud-only work. `git` falls back to filesystem discovery when the host directory has no Git repository. |
| `--include-env` | Off | Include eligible `.env*` files. Git ignore rules still apply. |

## Session and sync behavior

- Each ACP session gets a UUID, a Boat conversation on its first prompt, and a directory under `/home/user/worktrees/`. Boat's prompt request has no working-directory parameter, so the bridge includes the directory in the prompt. Separate directories on a shared VM are a convention for cooperating agents. Use session isolation for a separate VM. [Boat prompt API](https://docs.boat.dev/api/reference/agent/prompt-sandbox-agent)
- SQLite under `~/.boat/acp-state.sqlite` stores session mappings, pending prompt IDs, and event cursors across process restarts. Set `BOAT_ACP_STATE_DIR` to use a different directory. `session/resume` reattaches without replay and `session/load` replays conversation history. An interrupted bridge can finish polling and applying a known pending prompt on the next turn. If the process loses Boat's response while submitting a prompt, the record remains marked as ambiguous and the bridge refuses to send a duplicate. Stdio delivery and the SQLite cursor have no shared acknowledgement, so a crash during delivery can replay a boundary event.
- Closing the ACP session or terminating the process leaves the VM to Boat's TTL and snapshot lifecycle. An explicit `session/delete` deletes a dedicated VM. The bridge accepts and skips injected MCP servers, including T3 Code's localhost orchestrator. Conversation-scoped cancellation drains final events and syncs changes left on disk before replying. [Boat conversations](https://docs.boat.dev/integrated-agents/conversations)
- Sync uses filtered file manifests and tar deltas. Git mode creates a synthetic checkpoint in each remote session repository. Host history and the host Git index are left out of the transfer. Files containing binary data, executable files, and deletions flow back to the host. Git ignore rules, `.git`, `.boat`, `node_modules`, `.next`, `target`, symlinks, and files over 25 MiB are excluded. An unchanged snapshot skips the workspace payload upload.
- The bridge compares remote edits against its pre-turn baseline. For overlapping host changes, it attempts a text three-way merge. A conflict leaves the workspace edits intact and saves a binary-capable patch under `.boat/conflicts/`. To check a patch from the workspace, run `git apply --check -p2 .boat/conflicts/<session>.patch`. File-to-directory replacements, symlinks, and submodules require manual reconciliation.
- ACP text and embedded resources are supported. Embedded resources and explicit file links inside the workspace are uploaded as attachments. External URLs are passed through as references.

The tests run the stdio executable and real SDK against a local Boat API fixture. Live Boat provisioning, harness working-directory behavior, and T3 Code registration require a credentialed smoke test.

## ChatGPT and Claude machine delegation

The separate [Boat Machines MCP setup](MACHINE-MCP.md) covers the standalone
service, direct machine runner, and ChatGPT and Claude connections.
