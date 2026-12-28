import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  resolveConfigPath,
  resolveDataDir,
  resolvePluginPaths,
} from "../src/user-config.ts";
import { resolvePlanGrantsDir } from "../src/plan-grants.ts";
import { resolveCollabGrantsDir } from "../src/collab-grants.ts";

const ROOT = path.resolve(os.tmpdir(), "relay-deck-plugin-paths-fixture");
const HOME = path.join(ROOT, "home");
const PLUGIN_DATA = path.join(ROOT, "plugin-data");
const LEGACY_DATA = path.join(ROOT, "legacy-data");
const RELAY_DATA = path.join(ROOT, "relay-data");
const LEGACY_CONFIG = path.join(ROOT, "legacy-config", "custom.json");
const RELAY_CONFIG = path.join(ROOT, "relay-config", "nested.json");

function baseEnv(): NodeJS.ProcessEnv {
  return { USERPROFILE: HOME, HOME };
}

function assertConsistent(env: NodeJS.ProcessEnv, expectedDataDir: string): void {
  const paths = resolvePluginPaths(env);
  const dataDir = path.resolve(expectedDataDir);

  assert.equal(path.resolve(paths.dataDir), dataDir);
  assert.equal(path.resolve(resolveDataDir(env)), dataDir);
  assert.equal(path.resolve(path.dirname(resolvePlanGrantsDir(env))), dataDir);
  assert.equal(path.resolve(path.dirname(resolveCollabGrantsDir(env))), dataDir);

  assert.equal(path.resolve(paths.liveDir), path.join(dataDir, "live"));
  assert.equal(path.resolve(paths.planGrantsDir), path.join(dataDir, "plan-grants"));
  assert.equal(path.resolve(paths.collabGrantsDir), path.join(dataDir, "collab-grants"));
  assert.equal(path.resolve(paths.collabDir), path.join(dataDir, "collab"));
  assert.equal(path.resolve(paths.historyPath), path.join(dataDir, "history.json"));

  assert.equal(resolveConfigPath(env), paths.configPath);
  assert.equal(resolvePlanGrantsDir(env), paths.planGrantsDir);
  assert.equal(resolveCollabGrantsDir(env), paths.collabGrantsDir);
}

test("resolvePluginPaths uses ~/.gemini/relay-deck by default and derives all child paths inside it", () => {
  const env = baseEnv();
  const paths = resolvePluginPaths(env);
  const dataDir = path.join(HOME, ".gemini", "relay-deck");

  assert.equal(paths.homeDir, HOME);
  assert.equal(paths.dataDir, dataDir);
  assert.equal(paths.dataDirSource, "default");
  assert.equal(paths.configPath, path.join(dataDir, "config.json"));
  assert.equal(paths.liveDir, path.join(dataDir, "live"));
  assert.equal(paths.planGrantsDir, path.join(dataDir, "plan-grants"));
  assert.equal(paths.collabGrantsDir, path.join(dataDir, "collab-grants"));
  assert.equal(paths.collabDir, path.join(dataDir, "collab"));
  assert.equal(paths.historyPath, path.join(dataDir, "history.json"));

  assert.equal(resolveDataDir(env), paths.dataDir);
  assert.equal(resolveConfigPath(env), paths.configPath);
  assert.equal(resolvePlanGrantsDir(env), paths.planGrantsDir);
  assert.equal(resolveCollabGrantsDir(env), paths.collabGrantsDir);
  assertConsistent(env, dataDir);
});

test("resolvePluginPaths prefers PLUGIN_DATA when no explicit override is set", () => {
  const env = { ...baseEnv(), PLUGIN_DATA };
  const paths = resolvePluginPaths(env);
  const dataDir = path.resolve(PLUGIN_DATA);

  assert.equal(paths.homeDir, HOME);
  assert.equal(paths.dataDir, dataDir);
  assert.equal(paths.dataDirSource, "PLUGIN_DATA");
  assert.equal(paths.configPath, path.join(dataDir, "config.json"));

  assert.equal(resolveDataDir(env), dataDir);
  assert.equal(resolveConfigPath(env), paths.configPath);
  assertConsistent(env, dataDir);
});

test("resolvePluginPaths lets HARNESSES_CONFIG_PATH override PLUGIN_DATA", () => {
  const env = {
    ...baseEnv(),
    PLUGIN_DATA,
    HARNESSES_CONFIG_PATH: LEGACY_CONFIG,
  };
  const paths = resolvePluginPaths(env);
  const configPath = path.resolve(LEGACY_CONFIG);
  const dataDir = path.dirname(configPath);

  assert.equal(paths.dataDir, dataDir);
  assert.equal(paths.configPath, configPath);
  assert.equal(paths.dataDirSource, "HARNESSES_CONFIG_PATH");
  assert.notEqual(paths.dataDir, path.resolve(PLUGIN_DATA));
  assert.notEqual(paths.configPath, path.join(path.resolve(PLUGIN_DATA), "config.json"));

  assert.equal(resolveDataDir(env), dataDir);
  assert.equal(resolveConfigPath(env), configPath);
  assertConsistent(env, dataDir);
});

test("resolvePluginPaths lets RELAY_DECK_CONFIG_PATH override HARNESSES_CONFIG_PATH and PLUGIN_DATA", () => {
  const env = {
    ...baseEnv(),
    PLUGIN_DATA,
    HARNESSES_CONFIG_PATH: LEGACY_CONFIG,
    RELAY_DECK_CONFIG_PATH: RELAY_CONFIG,
  };
  const paths = resolvePluginPaths(env);
  const configPath = path.resolve(RELAY_CONFIG);
  const dataDir = path.dirname(configPath);

  assert.equal(paths.dataDir, dataDir);
  assert.equal(paths.configPath, configPath);
  assert.equal(paths.dataDirSource, "RELAY_DECK_CONFIG_PATH");
  assert.notEqual(paths.dataDir, path.dirname(path.resolve(LEGACY_CONFIG)));
  assert.notEqual(paths.dataDir, path.resolve(PLUGIN_DATA));

  assert.equal(resolveDataDir(env), dataDir);
  assert.equal(resolveConfigPath(env), configPath);
  assertConsistent(env, dataDir);
});

test("resolvePluginPaths lets HARNESSES_DATA_DIR override config paths and PLUGIN_DATA for dataDir", () => {
  const env = {
    ...baseEnv(),
    PLUGIN_DATA,
    HARNESSES_CONFIG_PATH: LEGACY_CONFIG,
    HARNESSES_DATA_DIR: LEGACY_DATA,
  };
  const paths = resolvePluginPaths(env);
  const dataDir = path.resolve(LEGACY_DATA);
  const configPath = path.resolve(LEGACY_CONFIG);

  // HARNESSES_DATA_DIR wins for dataDir, while the explicit config path still
  // determines configPath.
  assert.equal(paths.dataDir, dataDir);
  assert.equal(paths.configPath, configPath);
  assert.equal(paths.dataDirSource, "HARNESSES_DATA_DIR");
  assert.notEqual(paths.configPath, path.join(dataDir, "config.json"));

  assert.equal(resolveDataDir(env), dataDir);
  assert.equal(resolveConfigPath(env), configPath);
  assertConsistent(env, dataDir);

  // Without an explicit config path, config.json follows the winning dataDir.
  const withoutConfig = { ...env, HARNESSES_CONFIG_PATH: "" };
  assert.equal(
    resolveConfigPath(withoutConfig),
    path.join(dataDir, "config.json"),
  );
  assertConsistent(withoutConfig, dataDir);
});

test("resolvePluginPaths lets RELAY_DECK_DATA_DIR win over every other env var for dataDir", () => {
  const env = {
    ...baseEnv(),
    PLUGIN_DATA,
    HARNESSES_DATA_DIR: LEGACY_DATA,
    HARNESSES_CONFIG_PATH: LEGACY_CONFIG,
    RELAY_DECK_CONFIG_PATH: RELAY_CONFIG,
    RELAY_DECK_DATA_DIR: RELAY_DATA,
  };
  const paths = resolvePluginPaths(env);
  const dataDir = path.resolve(RELAY_DATA);

  assert.equal(paths.dataDir, dataDir);
  assert.equal(paths.dataDirSource, "RELAY_DECK_DATA_DIR");
  assert.notEqual(paths.dataDir, path.resolve(LEGACY_DATA));
  assert.notEqual(paths.dataDir, path.resolve(PLUGIN_DATA));
  assert.notEqual(paths.dataDir, path.dirname(path.resolve(RELAY_CONFIG)));
  // An explicit config path is still honored for configPath.
  assert.equal(paths.configPath, path.resolve(RELAY_CONFIG));

  assert.equal(resolveDataDir(env), dataDir);
  assert.equal(resolveConfigPath(env), path.resolve(RELAY_CONFIG));
  assertConsistent(env, dataDir);

  // With no explicit config path, config.json follows RELAY_DECK_DATA_DIR.
  const withoutConfig = {
    ...env,
    HARNESSES_CONFIG_PATH: "",
    RELAY_DECK_CONFIG_PATH: "",
  };
  assert.equal(resolveConfigPath(withoutConfig), path.join(dataDir, "config.json"));
  assertConsistent(withoutConfig, dataDir);
});

test("resolveDataDir, resolvePlanGrantsDir, and resolveCollabGrantsDir never split brain across conflicting overrides", () => {
  const optional: Array<[string, string]> = [
    ["PLUGIN_DATA", PLUGIN_DATA],
    ["HARNESSES_CONFIG_PATH", LEGACY_CONFIG],
    ["RELAY_DECK_CONFIG_PATH", RELAY_CONFIG],
    ["HARNESSES_DATA_DIR", LEGACY_DATA],
    ["RELAY_DECK_DATA_DIR", RELAY_DATA],
  ];

  for (let mask = 0; mask < (1 << optional.length); mask++) {
    const env = baseEnv();
    for (let bit = 0; bit < optional.length; bit++) {
      if (mask & (1 << bit)) {
        const [key, value] = optional[bit]!;
        env[key] = value;
      }
    }

    const paths = resolvePluginPaths(env);
    const dataDir = path.resolve(paths.dataDir);
    const dataDirFromResolver = path.resolve(resolveDataDir(env));
    const planParent = path.resolve(path.dirname(resolvePlanGrantsDir(env)));
    const collabParent = path.resolve(path.dirname(resolveCollabGrantsDir(env)));

    // Zero split-brain: every resolver agrees on the exact same data dir.
    assert.equal(dataDirFromResolver, dataDir, `resolveDataDir mismatch for mask ${mask}`);
    assert.equal(planParent, dataDir, `resolvePlanGrantsDir mismatch for mask ${mask}`);
    assert.equal(collabParent, dataDir, `resolveCollabGrantsDir mismatch for mask ${mask}`);
    assert.equal(dataDirFromResolver, planParent, `plan grants split-brain for mask ${mask}`);
    assert.equal(dataDirFromResolver, collabParent, `collab grants split-brain for mask ${mask}`);

    assert.equal(resolvePlanGrantsDir(env), paths.planGrantsDir);
    assert.equal(resolveCollabGrantsDir(env), paths.collabGrantsDir);
    assert.equal(path.basename(resolvePlanGrantsDir(env)), "plan-grants");
    assert.equal(path.basename(resolveCollabGrantsDir(env)), "collab-grants");

    // The combined precedence matches the individual precedence rules.
    let expectedDataDir: string;
    if (mask & (1 << 4)) {
      expectedDataDir = path.resolve(RELAY_DATA);
    } else if (mask & (1 << 3)) {
      expectedDataDir = path.resolve(LEGACY_DATA);
    } else if (mask & (1 << 2)) {
      expectedDataDir = path.dirname(path.resolve(RELAY_CONFIG));
    } else if (mask & (1 << 1)) {
      expectedDataDir = path.dirname(path.resolve(LEGACY_CONFIG));
    } else if (mask & (1 << 0)) {
      expectedDataDir = path.resolve(PLUGIN_DATA);
    } else {
      expectedDataDir = path.join(HOME, ".gemini", "relay-deck");
    }
    assert.equal(dataDir, expectedDataDir, `dataDir precedence mismatch for mask ${mask}`);
  }
});
