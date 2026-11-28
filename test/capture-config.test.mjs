import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXCLUDED_TOOLS_ENV,
  applyDeadLetterPolicy,
  applyExcludedTools,
  resolveExcludedTools,
} from "../src/capture-config.mjs";

test("reads a comma-separated environment list", () => {
  assert.deepEqual(
    resolveExcludedTools({}, { [EXCLUDED_TOOLS_ENV]: "jira_search, openviking_*" }),
    ["jira_search", "openviking_*"],
  );
});

test("prefers an explicit config list over the environment", () => {
  assert.deepEqual(
    resolveExcludedTools({ excludedTools: ["from_config"] }, { [EXCLUDED_TOOLS_ENV]: "from_env" }),
    ["from_config"],
  );
});

test("deduplicates and trims so the resolved list is stable", () => {
  assert.deepEqual(
    resolveExcludedTools({}, { [EXCLUDED_TOOLS_ENV]: " a , a ,b,  , c " }),
    ["a", "b", "c"],
  );
});

test("returns no patterns when nothing is configured", () => {
  assert.deepEqual(resolveExcludedTools({}, {}), []);
  assert.deepEqual(resolveExcludedTools({}, { [EXCLUDED_TOOLS_ENV]: "   " }), []);
});

test("accepts an array config value as well as a string", () => {
  assert.deepEqual(resolveExcludedTools({ excludedTools: ["a", " b "] }, {}), ["a", "b"]);
});

test("leaves the config untouched when nothing is excluded", () => {
  const config = { autoCapture: true };
  assert.equal(applyExcludedTools(config, {}), config);
});

test("adds the resolved list without mutating the input", () => {
  const config = { autoCapture: true };
  const applied = applyExcludedTools(config, { [EXCLUDED_TOOLS_ENV]: "jira_search" });
  assert.deepEqual(applied.excludedTools, ["jira_search"]);
  assert.equal(applied.autoCapture, true);
  assert.equal(config.excludedTools, undefined, "the source config must not be mutated");
});
// `buildPluginConfig` only projects knobs declared in the vendored schema, and
// deadLetterPolicy is a Copilot-adapter setting the schema does not know. These
// cases are what make the documented ovcli.conf placement real rather than a
// silent fallback to the default.
async function withOvcliConf(contents, run) {
  const dir = await mkdtemp(join(tmpdir(), "ov-deadletter-"));
  const file = join(dir, "ovcli.conf");
  await writeFile(file, JSON.stringify(contents), "utf8");
  try {
    return await run({ ...process.env, OPENVIKING_CLI_CONFIG_FILE: file });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("reads deadLetterPolicy from the shared plugin section", async () => {
  await withOvcliConf(
    { url: "https://example.invalid", api_key: "k", plugin: { deadLetterPolicy: "discard" } },
    (env) => {
      assert.equal(applyDeadLetterPolicy({ harness: "copilot" }, env).deadLetterPolicy, "discard");
    },
  );
});

test("reads deadLetterPolicy from the harness-scoped plugin section", async () => {
  await withOvcliConf(
    { url: "https://example.invalid", api_key: "k", plugin: { copilot: { deadLetterPolicy: "discard" } } },
    (env) => {
      assert.equal(applyDeadLetterPolicy({ harness: "copilot" }, env).deadLetterPolicy, "discard");
    },
  );
});

test("leaves the config alone when no file supplies a policy", async () => {
  await withOvcliConf({ url: "https://example.invalid", api_key: "k" }, (env) => {
    const config = { harness: "copilot" };
    assert.equal(applyDeadLetterPolicy(config, env).deadLetterPolicy, undefined);
  });
  // A missing file must not throw: a hook must never die over configuration.
  assert.equal(
    applyDeadLetterPolicy({ harness: "copilot" }, { ...process.env, OPENVIKING_CLI_CONFIG_FILE: join(tmpdir(), "ov-absent.conf") }).deadLetterPolicy,
    undefined,
  );
});

test("keeps an explicitly supplied policy over the file", async () => {
  await withOvcliConf(
    { url: "https://example.invalid", api_key: "k", plugin: { deadLetterPolicy: "discard" } },
    (env) => {
      assert.equal(applyDeadLetterPolicy({ deadLetterPolicy: "hold" }, env).deadLetterPolicy, "hold");
    },
  );
});

