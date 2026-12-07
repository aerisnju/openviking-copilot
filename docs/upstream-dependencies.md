# Upstream dependency tracking

## 1. What we depend on from OpenViking

Two kinds, and only two:

| Kind | Where | Update mechanism |
|---|---|---|
| Vendored source | `vendor/openviking-memory-plugin-shared/` — 24 files (23 modules + `LICENSE`) copied from `examples/agent-hook-plugin/lib/` at a pinned commit | `npm run vendor:openviking -- --from <clone> --commit <sha> --force` |
| Server HTTP API | Called at runtime, never copied | Tracked by the compatibility notes below |

There is **no npm dependency on OpenViking** and no runtime import of an
OpenViking package: `package.json` has no `dependencies` at all. The only
non-relative import in the whole project is `@github/copilot-sdk/extension`,
which the host provides.

So the update surface is exactly one directory plus the HTTP contract.

## 2. Why this matters

The vendored snapshot is a *fixed* copy. Upstream fixes — including security
fixes — do not arrive on their own. Concretely: our first pin was
`168037c8`, and by 2026-10-30 upstream was 22 commits ahead on the shared
library, one of them breaking:

- `621b1ddd9 fix(plugins)!: apply captureFilters substitutions to tool call
  inputs and outputs (#5937)` — before this, a `captureFilters` redaction rule
  reached conversation text but **not** tool arguments or tool output, which
  were stored verbatim.

That gap applied to us too, because this adapter builds tool parts itself rather
than routing them through the shared `filterCaptureParts`. It is now closed
locally (`substituteStructured` in `src/event-normalizer.mjs`) and covered by a
test.

## 3. Checking for drift

```bash
npm run vendor:status -- --from D:/Development/Project/OpenViking
```

Reports:

- the pinned commit and whether every vendored file still matches its recorded
  SHA-256 (a mismatch means a hand edit, and exits non-zero);
- how many commits the pin is behind the clone's `HEAD`;
- how many of those touch `examples/agent-hook-plugin/lib`;
- the commit list, flagging `!` breaking changes.

Point `--ref <sha>` at another commit to compare against something other than
`HEAD`. `OPENVIKING_SOURCE_DIR` supplies the clone path without `--from`.

`test/vendor-integrity.test.mjs` runs the digest check in the normal suite, so a
hand-edited vendored file fails CI rather than waiting to be discovered.

## 4. Refreshing

```bash
# 1. Read the drift first.
npm run vendor:status -- --from D:/Development/Project/OpenViking

# 2. Review the upstream diff for anything that changes behavior we rely on.
git -C D:/Development/Project/OpenViking log <pinned>..HEAD -- examples/agent-hook-plugin/lib

# 3. Refresh. --from uses `git show <commit>:<path>`, so a dirty or
#    differently-checked-out clone cannot change what is vendored.
npm run vendor:openviking -- --from D:/Development/Project/OpenViking \
  --commit $(git -C D:/Development/Project/OpenViking rev-parse HEAD) --force

# 4. Run the suite, then update NOTICE and this document if the pin moved.
npm test
```

Without `--force` the script refuses to overwrite an existing vendor tree, and
the refresh stages every file before replacing anything: a failed download
leaves the previous tree intact, because the integration imports from it.

## 5. Behaviour changes found while refreshing (2026-10-30)

Refreshing from `168037c8` to `14fa24dc` surfaced two changes worth remembering:

1. **Tool-part redaction** (`621b1ddd9`, breaking) — described above. Fixed
   locally.
2. **A longer recall envelope** — the server-rendered block now opens with an
   orientation sentence ("Relevant memory from OpenViking. It is this user's own
   saved history…") before the content. Our token-budget trimming assumed a
   short fixed prefix, so with a tight `recallMaxTokens` the fixed cost exceeded
   the budget and the whole block was dropped. `boundRecallContext` now falls
   back to a minimal envelope plus the truncation marker instead of returning
   nothing.

Neither was caught by upstream's own tests reaching us; both were caught by our
suite plus a targeted check. That is the argument for keeping the digest test and
the drift command in the loop.

## 6. What the refresh does *not* cover

- **Server API compatibility.** We call `/api/v1/sessions`, `/messages`,
  `/commit`, `/search/search`, `/fs/*`, and `/system/status`. These are not
  vendored, so a server-side change surfaces as a runtime failure, not a
  dependency bump. The integration fails open and the queue retries, but there is
  no automated check against a new server version.
- **New upstream modules.** A new shared module is only picked up if it is added
  to `upstreamFiles` in `scripts/vendor-openviking.mjs`. Adding a host capability
  that depends on one means editing that list.
- **Type declaration files** (`*.d.mts`) are not vendored; we consume plain
  `.mjs` only.

## 7. Refresh of 2026-12-07: upstream shipped its own Copilot plugin

Refreshed from `14fa24dc` to `af4be1c1` (668 commits, 12 touching the shared
library).

**The shared library moved.** It is no longer at
`examples/memory-plugin-shared/lib`; it is `examples/agent-hook-plugin/lib`, and
its `MANIFEST` file was dropped. `examples/memory-plugin-shared/` now holds only
the installer, the sync script and the test suites. In-process plugins no longer
import across directories: `sync.mjs` copies the modules each one needs into that
plugin's own `shared/` directory, so every plugin is self-contained.

Our layout was already self-contained — we copy modules into
`vendor/openviking-memory-plugin-shared/lib/` and import only from there — so the
reorganisation cost us a path change and a file-list change, not a redesign. The
vendored set shrank from 26 modules to 23: `async-writer` and `doctor-core` were
never reachable from our import graph, and `MANIFEST` no longer exists upstream.
`setup-wizard` is not reachable either, but `diagnostics setup` imports it, so it
stays.

**Upstream now supports Copilot, by a different route.** `install.sh` accepts
`--harness copilot`, and `examples/agent-hook-plugin/hosts/copilot/` holds a
verified host adapter (`DESIGN.md` records 10 probe runs against CLI 1.0.119).
It is a **hook** plugin: five events through `scripts/hook.mjs`, `preToolUse`
through `uri-guard.mjs`, and MCP merged into `$COPILOT_HOME/mcp-config.json`.

This adapter is an **SDK extension** instead. The two are not interchangeable:

| | Official (hook) | This project (extension) |
|---|---|---|
| Memory init | `sessionStart` hook | `onSessionStart` |
| Capture trigger | transcript re-read on each hook | live event stream |
| MCP registration | static entry in `mcp-config.json` | dynamic `joinSession({ mcpServers })` |
| Subagents | skipped entirely | optional isolated sessions |
| Windows | unsupported (hook runs under PowerShell; installer is bash) | the verified platform |
| Durable queue | upstream `pending-queue` | our journal + dead-letter policy |

Upstream's `DESIGN.md` §10 lists Windows/PowerShell as untested and §11 scopes
out subagent capture. Both are things this project does, which is why it is not
superseded.

**Two upstream fixes did apply to us.**

1. `c58b41d12` (#8263) — a tool result delivered as content blocks
   (`[{type:"text",…}]`, what in-process hosts return) was stringified, turning
   line breaks into literal `\n`. `stringifyToolOutput` now joins the blocks
   instead, and falls back to the old behaviour for shapes it does not recognise.
2. `retryable.mjs` gained `isRetryableWriteFailure`: a 2xx/3xx answer that is not
   the server's (gateway login page, captive portal, WAF interstitial) is retried
   rather than settled. We had this wrong — such a response classified as
   `terminal` and dead-lettered the record. `classifyOpenVikingFailure` now uses
   the same rule.

We deliberately did **not** adopt upstream's `isAuthFailure`, which treats every
403 as a credential failure. K-10 established that the 403 this deployment sees
is an edge rejection, so that rule would send operators to rotate a working key.

**Not adopted, and why.** `session-history-pointer` tells the model to look up
details in the server's `session_history` tool after a compaction. It depends on
the hook flow's notion of a post-compaction context message; this adapter injects
recall per prompt and does not track that state, so adding the note without the
lifecycle would point the model at a tool at the wrong time. Left as a follow-up
rather than half-wired.
