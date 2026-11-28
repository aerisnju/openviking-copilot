# Installing on another machine

A from-scratch checklist for a machine that can clone this repository. It assumes
nothing is installed yet; every step names what it proves, so a failure points at
the step rather than at "the integration".

The integration has three parts, and they fail independently. Keeping them apart
is what makes a broken install diagnosable:

| Part | What it does | What breaks if it is missing |
|---|---|---|
| User-level extension | recall before prompts, capture of events, commit | no memory at all; no MCP tools |
| `preCompact` hook | audits and flushes the queue before compaction | capture may lose the tail at `/compact` |
| MCP proxy | registers the official stdio proxy for active tools | agent falls back to the `ov` CLI for queries |

## 1. Prerequisites

| Requirement | Why | Check |
|---|---|---|
| Node.js 20 or newer | the extension, hook and proxy all run on it | `node --version` |
| Copilot CLI 1.0.95-3 or newer | the projection check uses RPCs older hosts do not have | `copilot --version` |
| Network access to the OpenViking server | recall and capture are HTTP calls | `curl -sI <baseUrl>` |
| A valid OpenViking API key | every request is authenticated | see step 3 |

The installer runs `copilot --version` through `execSync` with a five-second
budget. On a slow or cold shell that can time out even though the command works
interactively — if you see `spawnSync ... ETIMEDOUT`, run `copilot --version`
once by hand to warm it up and retry.

This project has **no npm dependencies**. `npm install` is not required and
`node_modules` is not used; every runtime module is either first-party or
vendored with a pinned checksum.

The installer records the **absolute path** of the Node executable that ran it
into `install-config.json`, and the extension launches the MCP proxy with that
path. If Node moves later — an upgrade that changes the install directory, or a
version manager that switches roots — reinstall so the recorded path is current.
Do not install from a temporary directory, because the extension is copied out of
it and the copy is self-contained, but the commands below assume you keep the
checkout around for `npm run diagnostics:copilot`.

## 2. Clone and verify

```sh
git clone https://github.com/aerisnju/openviking-copilot.git
cd openviking-copilot
npm test
```

`npm test` should report all tests passing. It needs no network and no
credentials, so a failure here is a problem with the clone or the Node version,
not with your OpenViking setup.

## 3. Configure the connection

The extension reads `~/.openviking/ovcli.conf` (override with
`OPENVIKING_CLI_CONFIG_FILE`). The minimum useful file:

```json
{
  "url": "https://your-openviking-server",
  "api_key": "your-key"
}
```

Environment variables work too and take precedence: `OPENVIKING_URL` /
`OPENVIKING_BASE_URL` / `OPENVIKING_SERVER`, and `OPENVIKING_API_KEY`.

Then confirm the resolution without contacting the server:

```sh
npm run diagnostics:copilot -- doctor
```

Expected: `OpenViking configuration: ok`, the endpoint, `API key configured: true`,
and `Rejected-record policy: hold`. `doctor` makes no network request, so it
distinguishes "misconfigured" from "unreachable".

## 4. Install

```sh
npm run install:copilot -- --dry-run    # version + ownership check, writes nothing
npm run install:copilot
```

The installer copies only runtime source and the pinned shared modules into
`~/.copilot/extensions/openviking-memory`, and writes an ownership-tagged
`~/.copilot/hooks/openviking-memory.json`. It refuses to overwrite an extension
directory that lacks this project's ownership marker, so an unrelated extension
in the same slot is never clobbered.

`--dry-run` prints the resolved targets, the detected Copilot version, and whether
it would replace an owned extension. Use it to confirm `extensionTarget` is the
Copilot home you expect.

## 5. Approve the extension in a session

This step is required and easy to miss. Start Copilot in a directory and send any
prompt. Copilot asks whether to load a user-level extension that registers hooks.

- **Yes** approves it for that session.
- **Yes, and always allow** approves it for that directory.

If you decline, the extension does not run: no recall, no capture, and no
OpenViking MCP tools. Nothing is written and nothing errors — the session simply
behaves as if the integration were not installed.

## 6. Verify it actually works

Check in this order; each step rules out one layer.

**6a. The extension loaded and captured.** In a fresh session, ask the agent to
list its OpenViking tools. The host logs each extension lifecycle event on stderr,
so the Copilot log shows lines such as:

```
[openviking-copilot] capture-mode {"historyReplay":false,...}
[openviking-copilot] subagent-memory-mode {"enabled":false}
```

**6b. The MCP tools reached the model.** This is a separate, asynchronous step.
Look for:

```
[openviking-copilot] mcp-tools-projected {"available":true,...}
```

`mcp-server-connected` alone is **not** proof — the server can handshake while its
tools are still missing from the model's tool list. The extension detects this at
session start and asks the host to reload once. If tools are still absent, resume
or restart the session before suspecting the install; a reload resolves it.

**6c. Writes reach the server.**

```sh
npm run diagnostics:copilot -- summary
npm run diagnostics:copilot -- health
```

`summary` counts local partitions, pending records, and dead letters. `health`
gives a per-session verdict. `ok` with `pending=0` means every captured record was
accepted. A single pending record is normal while a turn is in flight.

`summary` is **machine-wide**: it reports every partition under the state
directory, including sessions from before this install. A fresh machine should
show `sessions=0`. A non-zero count on a machine you thought was clean means
`OPENVIKING_COPILOT_STATE_DIR` points at an existing state tree.

**6d. A round trip.** Have a short conversation, end the session, then ask a new
session something only the earlier one would know. Recall happens before the
prompt, so a fresh session should surface it.

## 7. Optional settings

Set these in the environment of the process that launches Copilot, or under
`plugin` / `plugin.copilot` in `ovcli.conf` where noted.

| Setting | Default | Effect |
|---|---|---|
| `OPENVIKING_DEAD_LETTER_POLICY` (or `deadLetterPolicy`) | `hold` | `discard` writes a digest-only tombstone and continues instead of stalling the session on a permanently rejected record |
| `OPENVIKING_CAPTURE_EXCLUDED_TOOLS` | none | comma-separated tool names or `prefix*` patterns whose calls are not captured |
| `OPENVIKING_COPILOT_SUBAGENT_MEMORY` | `false` | `true` archives each subagent's activity in a separate session |
| `OPENVIKING_COPILOT_DISABLE_MCP` | unset | disables MCP registration while keeping recall and capture |
| `OPENVIKING_COPILOT_STATE_DIR` | `~/.openviking/copilot/state` | where the local journal lives |

`hold` is the default because dropping memory silently is the worse surprise. If
a session ever stalls on a dead letter, `discard` unblocks it and also drains the
records already held. See `docs/configuration-security.md` §6a.

## 8. Operating it

```sh
npm run diagnostics:copilot -- status          # queue counts, --json for machines
npm run diagnostics:copilot -- health          # per-session verdict
npm run diagnostics:copilot -- gc              # list removable partitions
npm run diagnostics:copilot -- gc --apply      # remove them
npm run diagnostics:copilot -- export --session <id> --output <file>
npm run diagnostics:copilot -- retry --session <id> --sequence <n>
npm run diagnostics:copilot -- discard --session <id> --sequence <n> --confirm-data-loss
```

`retry` moves a dead letter back to the pending queue; it does **not** send
immediately, so the flush still comes from whichever process owns that session.
`discard` is irreversible and leaves only a digest tombstone.

## 9. Upgrading

```sh
git pull
npm test
npm run install:copilot
```

Then **restart the Copilot session**. A running session keeps the modules it
loaded at startup: the files on disk are new, but the in-flight process still
executes the old code. This matters most after a rule change — a session started
before the deploy stages records the new build would have handled, and they fail
until a process with the new code flushes them. See K-11 in
`docs/known-limitations.md`.

## 10. Removing

```sh
npm run uninstall:copilot
```

This removes the owned extension and hook and leaves the local state directory in
place, so `~/.openviking/copilot/state` still holds any unsent records. Remove it
manually if you do not want them.

If an install was interrupted (power loss, kill) it leaves a UUID-suffixed staging
or backup directory, and subsequent installs and uninstalls refuse to proceed:

```sh
npm run recover:copilot            # print a plan
npm run recover:copilot -- --apply # execute it
```

## Troubleshooting

| Symptom | Likely cause | Check |
|---|---|---|
| No OpenViking tools, no capture | extension not approved for this directory | step 5 |
| Server reports connected, tools absent | MCP projection is asynchronous | resume the session; look for `mcp-tools-projected` |
| `doctor` says config not ok | `ovcli.conf` missing or unreadable | step 3 |
| Capture works, recall returns nothing | nothing stored yet, or the query matches nothing | `summary` pending/dead counts |
| A session stops capturing | dead letter blocking the ordered queue | `health`, then `export` and `retry`/`discard` |
| Installer says ETIMEDOUT | `copilot --version` was slow on a cold shell | run it once, retry |
| Installer refuses to overwrite | a non-owned extension occupies the slot | `--dry-run` shows the target path |

## What this is not

- **Windows is the verified platform.** The adapter is written portably and uses
  `node:path`, but only Windows has been exercised end to end.
- **Delivery is at least once, not exactly once.** A retry after an ambiguous
  failure can duplicate a message; the server does not deduplicate by
  `source_message_ids`.
- **Capture is live-only.** Historical Copilot events are not replayed, and events
  the host had not yet written when a hook ran are invisible to it.
- **Copilot cloud agent is out of scope.** It cannot load a local user extension.
