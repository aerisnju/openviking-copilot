import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Usage:
 *   node scripts/vendor-openviking.mjs [--commit <sha>] [--from <local clone>] [--force]
 *
 * `--from` points at a local OpenViking clone, which is preferred when it
 * exists because it avoids the network and can check out an arbitrary commit
 * without a second download. Without `--from`, files are fetched from
 * raw.githubusercontent.com at the pinned commit.
 *
 * `--force` allows refreshing an existing vendor directory. Without it the
 * script refuses to overwrite, so an accidental run cannot silently change the
 * dependency under a passing test suite.
 */
const DEFAULT_COMMIT = "af4be1c1e34e0b039967b77d79090f82b0a852a6";

function argument(name, fallback = null) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
  return value;
}

const upstreamCommit = argument("--commit", DEFAULT_COMMIT);
const localClone = argument("--from", process.env.OPENVIKING_SOURCE_DIR || null);
const force = process.argv.includes("--force");
const upstreamBase =
  `https://raw.githubusercontent.com/volcengine/OpenViking/${upstreamCommit}`;
const destination = resolve(
  repositoryRoot,
  "vendor",
  "openviking-memory-plugin-shared",
);
const stage = `${destination}.staging-${randomUUID()}`;
// The shared library moved from examples/memory-plugin-shared/lib to
// examples/agent-hook-plugin/lib, and its MANIFEST file was dropped. Only the
// modules the adapter actually reaches are listed, so a new upstream module is a
// deliberate addition here rather than a silent one.
const upstreamLibPrefix = "examples/agent-hook-plugin/lib/";

const upstreamFiles = [
  "examples/agent-hook-plugin/lib/agent-hook-runtime.mjs",
  "examples/agent-hook-plugin/lib/batch-send.mjs",
  "examples/agent-hook-plugin/lib/capture-utils.mjs",
  "examples/agent-hook-plugin/lib/config-schema.mjs",
  "examples/agent-hook-plugin/lib/credentials.mjs",
  "examples/agent-hook-plugin/lib/debug-log.mjs",
  "examples/agent-hook-plugin/lib/input-filters.mjs",
  "examples/agent-hook-plugin/lib/mcp-proxy-config.mjs",
  "examples/agent-hook-plugin/lib/mcp-proxy-core.mjs",
  "examples/agent-hook-plugin/lib/ov-http.mjs",
  "examples/agent-hook-plugin/lib/pending-queue.mjs",
  "examples/agent-hook-plugin/lib/plugin-config.mjs",
  "examples/agent-hook-plugin/lib/profile-inject.mjs",
  "examples/agent-hook-plugin/lib/recall-compress-core.mjs",
  "examples/agent-hook-plugin/lib/recall-core.mjs",
  "examples/agent-hook-plugin/lib/retryable.mjs",
  "examples/agent-hook-plugin/lib/session-model.mjs",
  "examples/agent-hook-plugin/lib/setup-wizard.mjs",
  "examples/agent-hook-plugin/lib/uri-guard.mjs",
  "examples/agent-hook-plugin/lib/workspace-config.mjs",
  "examples/agent-hook-plugin/lib/workspace-identity.mjs",
  "examples/agent-hook-plugin/lib/workspace-peer.mjs",
  "examples/agent-hook-plugin/lib/workspace-registry.mjs",
  "LICENSE",
];

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function readFromClone(path) {
  // `git show` reads the blob at the pinned commit, so a working tree that is
  // dirty or checked out elsewhere cannot change what gets vendored.
  return execFileSync(
    "git",
    ["-C", localClone, "show", `${upstreamCommit}:${path}`],
    { maxBuffer: 32 * 1024 * 1024 },
  );
}

async function download(path) {
  if (localClone) return readFromClone(path);
  const response = await fetch(`${upstreamBase}/${path}`);
  if (!response.ok) {
    throw new Error(`Failed to download ${path}: HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function targetPath(path) {
  if (path === "LICENSE") {
    return path;
  }
  if (!path.startsWith(upstreamLibPrefix)) {
    throw new Error(`Unexpected upstream path: ${path}`);
  }
  return `lib/${path.slice(upstreamLibPrefix.length)}`;
}

try {
  let existing = true;
  try {
    await access(destination);
  } catch (error) {
    if (error.code === "ENOENT") existing = false;
    else throw error;
  }
  if (existing && !force) {
    throw new Error(
      `Refusing to overwrite existing vendor directory: ${destination}. `
        + "Re-run with --force after reviewing the upstream diff.",
    );
  }

  const downloaded = await Promise.all(
    upstreamFiles.map(async (path) => [path, await download(path)]),
  );
  const manifest = {
    upstream: "https://github.com/volcengine/OpenViking",
    commit: upstreamCommit,
    license: "GNU AGPL v3.0 (see included upstream LICENSE)",
    files: Object.fromEntries(
      downloaded.map(([path, contents]) => [path, sha256(contents)]),
    ),
  };
  const notice = [
    "# OpenViking shared memory-plugin modules",
    "",
    `Source commit: [${upstreamCommit}](${manifest.upstream}/commit/${upstreamCommit})`,
    "",
    "The vendored source files and copied upstream LICENSE are from OpenViking",
    "and are licensed under the GNU Affero General Public License v3.0. See",
    "`LICENSE` in this directory.",
    "Local Copilot adapter files outside this directory are not identified here",
    "as OpenViking source. Review whole-program and network-use obligations before",
    "redistributing or operating a modified combined work as a network service.",
    "",
    "`UPSTREAM-MANIFEST.json` records SHA-256 digests for the exact vendored files.",
    "",
  ].join("\n");

  await mkdir(dirname(destination), { recursive: true });
  await mkdir(stage, { recursive: false });
  for (const [path, contents] of downloaded) {
    const target = resolve(stage, targetPath(path));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, { flag: "wx" });
  }
  await writeFile(
    resolve(stage, "UPSTREAM-MANIFEST.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { flag: "wx" },
  );
  await writeFile(resolve(stage, "NOTICE.md"), notice, { flag: "wx" });

  // Only after every file landed in staging: a failed download must leave the
  // existing vendor tree untouched, because the integration imports from it.
  if (existing) {
    const previous = `${destination}.previous-${randomUUID()}`;
    await rename(destination, previous);
    try {
      await rename(stage, destination);
    } catch (error) {
      await rename(previous, destination);
      throw error;
    }
    await rm(previous, { recursive: true, force: true });
  } else {
    await rename(stage, destination);
  }
  process.stdout.write(
    `${JSON.stringify({
      destination,
      commit: upstreamCommit,
      files: downloaded.length,
      license: manifest.license,
    })}\n`,
  );
} catch (error) {
  await rm(stage, { recursive: true, force: true });
  process.stderr.write(`OpenViking vendoring failed: ${error.message}\n`);
  throw error;
}
