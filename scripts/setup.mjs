#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDir = path.join(repoRoot, 'web');
const pluginDir = path.join(repoRoot, 'plugin');
const helperPath = path.join(repoRoot, 'mcp-server', 'dist', 'cli-helpers.mjs');

const HELP_TEXT = `RelayDeck Setup Wizard

Usage:
  npm run setup -- [options]

Options:
  --preset <dsh|claude|codex|multi>  Choose a setup preset without prompting.
  --model <provider/model>           DSH model ID (used with the dsh preset, or --yes).
  --yes, -y                          Accept defaults without interactive prompts.
  --skip-build                       Skip building the UI and MCP server bundles.
  --skip-install                     Skip installing the plugin into Antigravity.
  --skip-validate                    Skip "agy plugin validate --strict plugin".
  --keep-docs-local                  Keep docs and pure-text edits in Antigravity (skipPureText=true).
  --keep-frontend-local              Keep frontend/UI edits in Antigravity (skipFrontend=true).
  --keep-trivial-local               Keep Q&A and 1-line tweaks in Antigravity (skipTrivial=true).
  --help, -h                         Show this help.

Presets:
  1  dsh     AGY + DeepSeek Harness (DSH) — oneshot transport, local credentials,
             discovered DSH model, external-executor mode, strict-workers routing.
  2  claude  AGY + Claude Code — enables Claude Code and sets claude-sonnet /
             claude-opus as default execution and advisor profiles.
  3  codex   AGY + Codex — enables Codex and sets codex-default as execution profile.
  4  multi   AGY + Multi-harness — preserves existing enabled harnesses, or enables
             detected installed CLIs when starting fresh.

Examples:
  npm run setup
  npm run setup -- --preset dsh --model deepseek-official/deepseek-chat --yes
  npm run setup -- --preset claude --yes
`;

const PRESET_NAMES = ['dsh', 'claude', 'codex', 'multi'];
const PRESET_MENU = {
  '1': 'dsh',
  '2': 'claude',
  '3': 'codex',
  '4': 'multi',
  dsh: 'dsh',
  claude: 'claude',
  codex: 'codex',
  multi: 'multi',
};

class SetupError extends Error {}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(argv) {
  const opts = {
    preset: null,
    model: null,
    yes: false,
    skipBuild: false,
    skipInstall: false,
    skipValidate: false,
    keepDocsLocal: false,
    keepFrontendLocal: false,
    keepTrivialLocal: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--yes' || arg === '-y') {
      opts.yes = true;
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--skip-install') {
      opts.skipInstall = true;
    } else if (arg === '--skip-validate') {
      opts.skipValidate = true;
    } else if (arg === '--keep-docs-local') {
      opts.keepDocsLocal = true;
    } else if (arg === '--keep-frontend-local') {
      opts.keepFrontendLocal = true;
    } else if (arg === '--keep-trivial-local') {
      opts.keepTrivialLocal = true;
    } else if (arg === '--preset' || arg.startsWith('--preset=')) {
      const value = arg === '--preset' ? argv[++i] : arg.slice('--preset='.length);
      if (!value) throw new SetupError('--preset requires a value: dsh, claude, codex, or multi.');
      if (!PRESET_NAMES.includes(value)) {
        throw new SetupError(`Unknown preset '${value}'. Expected: ${PRESET_NAMES.join(', ')}.`);
      }
      opts.preset = value;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      const value = arg === '--model' ? argv[++i] : arg.slice('--model='.length);
      if (!value || !value.trim()) throw new SetupError('--model requires a <provider>/<model> value.');
      opts.model = value.trim();
    } else {
      throw new SetupError(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }
  return opts;
}

function getHomeDir(env = process.env) {
  return (
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    (env.HOMEDRIVE && env.HOMEPATH ? path.join(env.HOMEDRIVE, env.HOMEPATH) : '') ||
    os.homedir()
  );
}

function findNpmCli() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function runNpm(args, cwd) {
  const npmCli = findNpmCli();
  if (npmCli) {
    execFileSync(process.execPath, [npmCli, ...args], {
      cwd,
      env: process.env,
      stdio: 'inherit',
    });
    return;
  }
  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCommand, args, {
    cwd,
    env: process.env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}

function ensureWebDependencies() {
  if (fs.existsSync(path.join(webDir, 'node_modules', 'esbuild'))) return;
  console.log('Installing web build dependencies...');
  runNpm(['install', '--no-audit', '--no-fund'], webDir);
}

function runBuild() {
  const scripts = [
    path.join(webDir, 'build.mjs'),
    path.join(repoRoot, 'mcp-server', 'build.mjs'),
  ];
  for (const script of scripts) {
    if (!fs.existsSync(script)) {
      throw new SetupError(`Missing build script: ${script}`);
    }
  }
  ensureWebDependencies();
  console.log('Building RelayDeck UI and MCP server bundles...');
  for (const script of scripts) {
    try {
      execFileSync(process.execPath, [script], {
        cwd: repoRoot,
        env: process.env,
        stdio: 'inherit',
      });
    } catch (error) {
      throw new SetupError(`Build failed while running ${script}: ${errorMessage(error)}`);
    }
  }
}

function agyAvailable() {
  const result = spawnSync('agy', ['--version'], {
    stdio: 'ignore',
    shell: process.platform === 'win32',
  });
  return !result.error && result.status === 0;
}

function runPluginValidation() {
  if (!agyAvailable()) {
    console.log(
      'Skipping plugin validation: agy CLI was not found on PATH. Run "npm run validate:plugin" later if available.',
    );
    return;
  }
  console.log('Validating plugin manifest with agy...');
  try {
    execFileSync('agy', ['plugin', 'validate', '--strict', pluginDir], {
      cwd: repoRoot,
      env: process.env,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  } catch (error) {
    throw new SetupError(
      `Plugin validation failed: ${errorMessage(error)}. Fix the reported issues or re-run with --skip-validate.`,
    );
  }
}

function runPluginInstall() {
  const installScript = path.join(repoRoot, 'scripts', 'install-plugin.mjs');
  if (!fs.existsSync(installScript)) {
    throw new SetupError(`Missing installer script: ${installScript}`);
  }
  console.log('Installing RelayDeck plugin...');
  try {
    execFileSync(process.execPath, [installScript], {
      cwd: repoRoot,
      env: process.env,
      stdio: 'inherit',
    });
  } catch (error) {
    throw new SetupError(`Plugin installation failed: ${errorMessage(error)}`);
  }
}

async function loadHelpers() {
  if (!fs.existsSync(helperPath)) {
    throw new SetupError(
      `Missing helper bundle: ${helperPath}. Run "npm run build" first, then re-run "npm run setup".`,
    );
  }
  let helpers;
  try {
    helpers = await import('../mcp-server/dist/cli-helpers.mjs');
  } catch (error) {
    throw new SetupError(
      `Failed to load ${helperPath}: ${errorMessage(error)}. Run "npm run build" first, then re-run "npm run setup".`,
    );
  }
  for (const name of [
    'resolvePluginPaths',
    'validateUserConfig',
    'atomicWriteFileSync',
    'probeHarnesses',
    'discoverModels',
  ]) {
    if (typeof helpers[name] !== 'function') {
      throw new SetupError(
        `mcp-server/dist/cli-helpers.mjs does not export ${name}(). Run "npm run build" and try again.`,
      );
    }
  }
  return helpers;
}

function getDefaultConfig(helpers, env) {
  const validateUserConfig = helpers.validateUserConfig;
  const defaultFactory =
    helpers.defaultUserConfig ?? helpers.createDefaultConfig ?? helpers.getDefaultConfig;
  if (typeof defaultFactory === 'function') {
    return validateUserConfig(defaultFactory(env));
  }
  if (typeof helpers.loadUserConfig === 'function') {
    const tempDir = path.join(
      os.tmpdir(),
      `relay-deck-setup-defaults-${process.pid}-${Date.now()}`,
    );
    const tempConfig = path.join(tempDir, 'config.json');
    return validateUserConfig(
      helpers.loadUserConfig({
        ...env,
        RELAY_DECK_DATA_DIR: tempDir,
        RELAY_DECK_CONFIG_PATH: tempConfig,
        HARNESSES_DATA_DIR: tempDir,
        HARNESSES_CONFIG_PATH: tempConfig,
      }),
    );
  }
  throw new SetupError(
    'mcp-server/dist/cli-helpers.mjs does not export defaultUserConfig() or loadUserConfig(). Run "npm run build" and try again.',
  );
}

function describeExistingConfigError(error) {
  return errorMessage(error);
}

function loadOrCreateConfig(helpers, configPath, env) {
  if (fs.existsSync(configPath)) {
    let text;
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch (error) {
      throw new SetupError(`Could not read existing config at ${configPath}: ${errorMessage(error)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new SetupError(
        `Existing config at ${configPath} is not valid JSON (${errorMessage(error)}). Fix or move it before running setup.`,
      );
    }
    try {
      return {
        config: structuredClone(helpers.validateUserConfig(parsed)),
        exists: true,
      };
    } catch (error) {
      throw new SetupError(
        `Existing config at ${configPath} failed validation: ${describeExistingConfigError(error)}`,
      );
    }
  }
  return {
    config: structuredClone(getDefaultConfig(helpers, env)),
    exists: false,
  };
}

function isValidDshModelId(value) {
  return typeof value === 'string' && /^\S+\/\S+$/.test(value.trim());
}

async function probeInstalledClis(helpers, config, env) {
  try {
    const results = await helpers.probeHarnesses(config, { env });
    return Array.isArray(results) ? results : [];
  } catch {
    console.warn('Warning: CLI probing failed; continuing without installed-CLI detection.');
    return [];
  }
}

async function discoverDshModels(helpers, config, env) {
  try {
    const result = await helpers.discoverModels(config, {
      harnessIds: ['dsh'],
      env,
    });
    const seen = new Set();
    const models = [];
    for (const entry of result?.models ?? []) {
      if (!entry || typeof entry.model !== 'string') continue;
      const model = entry.model.trim();
      const key = model.toLowerCase();
      if (!model || seen.has(key)) continue;
      seen.add(key);
      models.push({
        model,
        label: typeof entry.label === 'string' ? entry.label : undefined,
      });
    }
    return models;
  } catch {
    console.warn('Warning: DSH model discovery failed; using the default model suggestion.');
    return [];
  }
}

async function choosePreset(opts, existingConfigExists, probes) {
  if (opts.preset) return opts.preset;
  if (opts.yes) return existingConfigExists ? 'multi' : 'dsh';

  const installed = new Set(
    (probes ?? []).filter((entry) => entry?.installed).map((entry) => entry.id),
  );
  const marker = (id) => (installed.has(id) ? '  [installed]' : '');
  console.log('\nChoose a setup preset:');
  console.log(`  1) AGY + DeepSeek Harness (DSH)${marker('dsh')}`);
  console.log(`  2) AGY + Claude Code${marker('claude')}`);
  console.log(`  3) AGY + Codex${marker('codex')}`);
  console.log(`  4) AGY + Multi-harness / Keep existing${marker('pi')}`);

  for (;;) {
    const answer = (await askQuestion('Preset [1-4] (default: 1): ')) || '1';
    const preset = PRESET_MENU[answer.toLowerCase()];
    if (preset) return preset;
    console.log('Please enter 1, 2, 3, or 4 (or the preset name).');
  }
}

async function chooseDshModel(opts, discoveredModels) {
  const fallback = { model: 'deepseek-official/deepseek-chat', label: undefined };
  const first = discoveredModels[0] ?? fallback;

  if (opts.model) {
    if (!isValidDshModelId(opts.model)) {
      throw new SetupError(
        `Invalid --model '${opts.model}'. Provide an exact <provider>/<model> ID, for example deepseek-official/deepseek-chat.`,
      );
    }
    const match = discoveredModels.find((entry) => entry.model === opts.model);
    return { model: opts.model, label: match?.label };
  }

  if (opts.yes) return first;

  if (discoveredModels.length > 0) {
    console.log('\nDiscovered DSH models:');
    for (const entry of discoveredModels.slice(0, 12)) {
      console.log(`  - ${entry.model}${entry.label ? ` (${entry.label})` : ''}`);
    }
    if (discoveredModels.length > 12) {
      console.log(`  ... and ${discoveredModels.length - 12} more`);
    }
  } else {
    console.log('\nNo local DSH model catalog was discovered.');
  }

  for (;;) {
    const defaultLabel = first.model;
    const answer = await askQuestion(`DSH model ID <provider>/<model> [${defaultLabel}]: `);
    const value = answer || defaultLabel;
    if (isValidDshModelId(value)) {
      const match = discoveredModels.find((entry) => entry.model === value);
      return { model: value, label: match?.label };
    }
    console.log('Enter an exact <provider>/<model> ID, for example deepseek-official/deepseek-chat.');
  }
}

function parseYesNo(value, fallback) {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return fallback;
  if (normalized === 'y' || normalized === 'yes' || normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'n' || normalized === 'no' || normalized === 'false' || normalized === '0') {
    return false;
  }
  return null;
}

async function chooseKeepFlag(opts, prompt, existingValue, flagValue) {
  if (flagValue) return true;
  if (opts.yes) return existingValue;
  for (;;) {
    const hint = existingValue ? '[Y/n]' : '[y/N]';
    const answer = await askQuestion(`${prompt} ${hint} `);
    const parsed = parseYesNo(answer, existingValue);
    if (parsed !== null) return parsed;
    console.log('Please answer y or n.');
  }
}

function ensureHarness(config, defaults, id) {
  if (!config.harnesses[id]) {
    const fallback = defaults.harnesses[id];
    if (!fallback) throw new SetupError(`Default harness definition for '${id}' is unavailable.`);
    config.harnesses[id] = structuredClone(fallback);
  }
  return config.harnesses[id];
}

function ensureProfile(config, defaults, id) {
  let profile = config.models.find((entry) => entry.id === id);
  if (!profile) {
    const fallback = defaults.models.find((entry) => entry.id === id);
    if (!fallback) throw new SetupError(`Default model profile '${id}' is unavailable.`);
    profile = structuredClone(fallback);
    config.models.push(profile);
  }
  return profile;
}

function chooseFreshMultiDefaults(config, probes) {
  const installed = new Set(
    (probes ?? []).filter((entry) => entry?.installed).map((entry) => entry.id),
  );
  for (const harness of Object.values(config.harnesses)) {
    harness.enabled = installed.has(harness.id);
  }

  const enabledHarnessIds = new Set(
    Object.values(config.harnesses).filter((harness) => harness.enabled).map((harness) => harness.id),
  );
  if (enabledHarnessIds.size === 0) {
    console.warn(
      'Warning: no installed CLI was detected. RelayDeck is configured with no enabled harnesses; enable one in Settings after installing a CLI.',
    );
    return;
  }

  const executionProfiles = config.models.filter(
    (profile) =>
      enabledHarnessIds.has(profile.harness) &&
      (profile.role === 'execution' || profile.role === 'both'),
  );
  const preferredExecution =
    executionProfiles.find((profile) => profile.id === 'dsh-default') ??
    executionProfiles.find((profile) => profile.id === 'claude-sonnet') ??
    executionProfiles.find((profile) => profile.id === 'codex-default') ??
    executionProfiles.find((profile) => profile.id === 'pi-default') ??
    executionProfiles[0];
  if (preferredExecution) config.defaultExecutionProfile = preferredExecution.id;

  const advisorProfiles = config.models.filter(
    (profile) =>
      enabledHarnessIds.has(profile.harness) &&
      (profile.role === 'advisor' || profile.role === 'both'),
  );
  const preferredAdvisor =
    advisorProfiles.find((profile) => profile.id === 'claude-opus') ?? advisorProfiles[0];
  if (preferredAdvisor) config.defaultAdvisorProfile = preferredAdvisor.id;
}

function applyPreset(config, defaults, preset, options) {
  const next = config;
  const { hadExistingConfig, dshChoice, keep } = options;

  if (preset === 'dsh') {
    const dsh = ensureHarness(next, defaults, 'dsh');
    dsh.enabled = true;
    dsh.transport = 'oneshot';
    dsh.inheritLocalCredentials = true;
    dsh.inheritDesktopProviders = true;

    const profile = ensureProfile(next, defaults, 'dsh-default');
    profile.harness = 'dsh';
    profile.model = dshChoice.model;
    profile.label = dshChoice.label || `DSH · ${dshChoice.model}`;
    profile.supportedEfforts = ['medium', 'high', 'max'];
    profile.allowedEfforts = ['medium', 'high', 'max'];
    profile.defaultEffort = 'high';

    next.defaultExecutionProfile = 'dsh-default';
    next.policy.agyOrchestratorMode = 'external-executor';
    next.policy.delegationMode = 'strict-workers';
    next.policy.skipPureText = keep.docs;
    next.policy.skipFrontend = keep.frontend;
    next.policy.skipTrivial = keep.trivial;
  } else if (preset === 'claude') {
    const claude = ensureHarness(next, defaults, 'claude');
    claude.enabled = true;
    ensureProfile(next, defaults, 'claude-sonnet');
    ensureProfile(next, defaults, 'claude-opus');
    next.defaultExecutionProfile = 'claude-sonnet';
    next.defaultAdvisorProfile = 'claude-opus';
  } else if (preset === 'codex') {
    const codex = ensureHarness(next, defaults, 'codex');
    codex.enabled = true;
    ensureProfile(next, defaults, 'codex-default');
    next.defaultExecutionProfile = 'codex-default';
  } else if (preset === 'multi') {
    if (!hadExistingConfig) chooseFreshMultiDefaults(next, options.probes);
  }

  if (optsKeepFlag(options, 'keepDocsLocal')) next.policy.skipPureText = true;
  if (optsKeepFlag(options, 'keepFrontendLocal')) next.policy.skipFrontend = true;
  if (optsKeepFlag(options, 'keepTrivialLocal')) next.policy.skipTrivial = true;
}

function optsKeepFlag(options, key) {
  return options.flags?.[key] === true;
}

function backupConfigIfNeeded(configPath) {
  if (!fs.existsSync(configPath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backupPath = `${configPath}.bak-${stamp}`;
  let suffix = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = `${configPath}.bak-${stamp}-${suffix}`;
    suffix += 1;
  }
  fs.copyFileSync(configPath, backupPath);
  try {
    fs.chmodSync(backupPath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX permission bits.
  }
  return backupPath;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP_TEXT);
    return;
  }

  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
    throw new SetupError(
      `RelayDeck requires Node.js >=20 (found ${process.versions.node}).`,
    );
  }

  if (opts.skipBuild) {
    console.log('Skipping build (--skip-build).');
  } else {
    runBuild();
  }

  if (opts.skipValidate) {
    console.log('Skipping plugin validation (--skip-validate).');
  } else {
    runPluginValidation();
  }

  if (opts.skipInstall) {
    console.log('Skipping plugin install (--skip-install).');
  } else {
    runPluginInstall();
  }

  const helpers = await loadHelpers();
  let resolvedPaths;
  try {
    resolvedPaths = await helpers.resolvePluginPaths(process.env);
  } catch (error) {
    throw new SetupError(`Failed to resolve plugin paths: ${errorMessage(error)}`);
  }
  const dataDir = resolvedPaths?.dataDir;
  const configPath =
    resolvedPaths?.configPath ?? (dataDir ? path.join(dataDir, 'config.json') : null);
  if (!configPath) {
    throw new SetupError('resolvePluginPaths(env) did not return a configPath or dataDir.');
  }

  const defaults = structuredClone(getDefaultConfig(helpers, process.env));
  const { config, exists: hadExistingConfig } = loadOrCreateConfig(
    helpers,
    configPath,
    process.env,
  );
  const homeDir = resolvedPaths?.homeDir || getHomeDir(process.env);

  // Probe before modifying config so existing enabled harnesses are visible.
  const probes = await probeInstalledClis(helpers, config, process.env);
  const installedIds = probes.filter((entry) => entry?.installed).map((entry) => entry.id);
  console.log(
    `Detected installed CLIs: ${installedIds.length > 0 ? installedIds.join(', ') : 'none'}`,
  );

  const interactive = !opts.yes;
  const preset = await choosePreset(opts, hadExistingConfig, probes);
  if (opts.model && preset !== 'dsh') {
    throw new SetupError('--model is only supported with the dsh preset.');
  }

  let dshChoice = null;
  let keep = {
    docs: config.policy.skipPureText === true,
    frontend: config.policy.skipFrontend === true,
    trivial: config.policy.skipTrivial === true,
  };

  if (preset === 'dsh') {
    const discoveryConfig = structuredClone(config);
    const discoveryDsh = ensureHarness(discoveryConfig, defaults, 'dsh');
    discoveryDsh.enabled = true;
    discoveryDsh.transport = 'oneshot';
    discoveryDsh.inheritLocalCredentials = true;
    discoveryDsh.inheritDesktopProviders = true;
    const discoveredModels = await discoverDshModels(helpers, discoveryConfig, process.env);
    dshChoice = await chooseDshModel(opts, discoveredModels);
    if (interactive) {
      keep = {
        docs: await chooseKeepFlag(
          opts,
          'Keep docs and pure-text edits in Antigravity locally? (skipPureText)',
          keep.docs,
          opts.keepDocsLocal,
        ),
        frontend: await chooseKeepFlag(
          opts,
          'Keep frontend/UI edits in Antigravity locally? (skipFrontend)',
          keep.frontend,
          opts.keepFrontendLocal,
        ),
        trivial: await chooseKeepFlag(
          opts,
          'Keep Q&A and 1-line tweaks in Antigravity locally? (skipTrivial)',
          keep.trivial,
          opts.keepTrivialLocal,
        ),
      };
    } else {
      keep = {
        docs: opts.keepDocsLocal ? true : keep.docs,
        frontend: opts.keepFrontendLocal ? true : keep.frontend,
        trivial: opts.keepTrivialLocal ? true : keep.trivial,
      };
    }
  }

  const next = structuredClone(config);
  // All edits mutate this existing config (or a fresh default), so any existing
  // harness.env secrets are preserved untouched when the validated config is saved.
  applyPreset(next, defaults, preset, {
    hadExistingConfig,
    dshChoice,
    keep,
    probes,
    flags: {
      keepDocsLocal: opts.keepDocsLocal,
      keepFrontendLocal: opts.keepFrontendLocal,
      keepTrivialLocal: opts.keepTrivialLocal,
    },
  });

  let validated;
  try {
    validated = helpers.validateUserConfig(next);
  } catch (error) {
    throw new SetupError(`Generated config failed validation: ${describeExistingConfigError(error)}`);
  }

  const backupPath = backupConfigIfNeeded(configPath);
  if (backupPath) console.log(`Backed up existing config to: ${backupPath}`);
  helpers.atomicWriteFileSync(
    configPath,
    `${JSON.stringify(validated, null, 2)}\n`,
  );
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX permission bits.
  }

  const enabledHarnesses = Object.values(validated.harnesses)
    .filter((harness) => harness.enabled)
    .map((harness) => harness.id);
  console.log('\nRelayDeck setup complete.');
  console.log(`Preset: ${preset}`);
  console.log(`Config: ${configPath}`);
  console.log(`Execution profile: ${validated.defaultExecutionProfile}`);
  console.log(`Advisor profile: ${validated.defaultAdvisorProfile}`);
  console.log(`Enabled harnesses: ${enabledHarnesses.join(', ') || '(none)'}`);
  if (dshChoice) console.log(`DSH model: ${dshChoice.model}`);

  const legacyPluginDir = path.join(
    homeDir,
    '.gemini',
    'config',
    'plugins',
    'harnesses-orchestrator',
  );
  if (fs.existsSync(legacyPluginDir)) {
    console.warn(
      `Warning: legacy harnesses-orchestrator plugin directory still exists at ${legacyPluginDir}. ` +
        'RelayDeck left it untouched; disable or remove it in Antigravity so both plugins are not enabled at once.',
    );
  }
  console.log('Restart Antigravity, then enable RelayDeck in Plugins.');
}

let rl = null;
function getReadline() {
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stdout });
  }
  return rl;
}

async function askQuestion(question) {
  try {
    return (await getReadline().question(question)).trim();
  } catch (error) {
    if (
      error?.code === 'ERR_USE_AFTER_CLOSE' ||
      error?.name === 'AbortError' ||
      error?.code === 'ABORT_ERR'
    ) {
      throw new SetupError(
        'Interactive input ended unexpectedly. Re-run with --preset <name> --yes for non-interactive setup.',
      );
    }
    throw error;
  }
}

main()
  .catch((error) => {
    const detail = error instanceof SetupError ? error.message : errorMessage(error);
    console.error(`Setup failed: ${detail}`);
    process.exitCode = 1;
  })
  .finally(() => {
    rl?.close();
  });
