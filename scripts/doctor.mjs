#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperPath = path.join(repoRoot, 'mcp-server', 'dist', 'cli-helpers.mjs');

const HELP_TEXT = `RelayDeck Doctor (read-only diagnostics)

Usage:
  npm run doctor

Checks Node.js/zstd support, installed plugin version, dual-install conflicts,
resolved data paths, config.json validity, and enabled harness binaries.
Never prints secrets or harness.env values.
`;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(value, maxLength = 180) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function getHomeDir(env = process.env) {
  return (
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    (env.HOMEDRIVE && env.HOMEPATH ? path.join(env.HOMEDRIVE, env.HOMEPATH) : '') ||
    os.homedir()
  );
}

const errors = [];
const warnings = [];
let passed = 0;

function pass(label, detail = '') {
  passed += 1;
  console.log(`[OK]   ${label}${detail ? ` — ${detail}` : ''}`);
}

function warn(label, detail = '') {
  warnings.push({ label, detail });
  console.log(`[WARN] ${label}${detail ? ` — ${detail}` : ''}`);
}

function fail(label, detail = '') {
  errors.push({ label, detail });
  console.log(`[FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
}

function printSummary() {
  console.log('\nSummary');
  console.log(`  Passed: ${passed}`);
  console.log(`  Warnings: ${warnings.length}`);
  console.log(`  Errors: ${errors.length}`);
  if (errors.length > 0) {
    console.log('  Result: FAILED');
  } else if (warnings.length > 0) {
    console.log('  Result: OK with warnings');
  } else {
    console.log('  Result: OK');
  }
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP_TEXT);
    return;
  }

  console.log('RelayDeck Doctor — read-only diagnostics\n');

  // 1. Node.js runtime and zstd transcript support.
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split('.')[0] ?? '', 10);
  if (Number.isFinite(nodeMajor) && nodeMajor >= 20) {
    pass('Node.js version', `v${nodeVersion} (requires >=20)`);
  } else {
    fail('Node.js version', `v${nodeVersion} is unsupported; RelayDeck requires Node.js >=20`);
  }
  if (typeof zlib.zstdDecompressSync === 'function') {
    pass('zstd decompression available', 'DSH .zstd transcripts can be recovered');
  } else {
    warn(
      'zlib.zstdDecompressSync unavailable',
      'Node.js 22.15+ or 24+ is needed to read DSH v4 multi-frame .zstd transcripts',
    );
  }

  // 2. Installed plugin directory and version.
  const env = process.env;
  const homeDir = getHomeDir(env);
  const pluginsRoot = path.join(homeDir, '.gemini', 'config', 'plugins');
  const legacyPluginDir = path.join(pluginsRoot, 'harnesses-orchestrator');
  const relayPluginDir = path.join(pluginsRoot, 'relay-deck');
  const installedPluginDir = env.AGY_PLUGIN_DIR?.trim() || relayPluginDir;

  let repoVersion = null;
  const repoManifestPath = path.join(repoRoot, 'plugin', 'plugin.json');
  try {
    const manifest = JSON.parse(fs.readFileSync(repoManifestPath, 'utf8'));
    repoVersion = typeof manifest.version === 'string' ? manifest.version : null;
  } catch (error) {
    fail('Repository plugin manifest readable', `${repoManifestPath} (${oneLine(errorMessage(error))})`);
  }

  if (!fs.existsSync(installedPluginDir)) {
    fail(
      'Installed plugin directory exists',
      `${installedPluginDir} — run "npm run install:plugin" or "npm run setup"`,
    );
  } else if (!fs.statSync(installedPluginDir).isDirectory()) {
    fail('Installed plugin directory exists', `${installedPluginDir} is not a directory`);
  } else {
    pass('Installed plugin directory exists', installedPluginDir);
    const installedManifestPath = path.join(installedPluginDir, 'plugin.json');
    if (!fs.existsSync(installedManifestPath)) {
      fail('Installed plugin manifest exists', installedManifestPath);
    } else {
      try {
        const manifest = JSON.parse(fs.readFileSync(installedManifestPath, 'utf8'));
        const installedVersion =
          typeof manifest.version === 'string' ? manifest.version : '(missing version)';
        if (repoVersion && installedVersion === repoVersion) {
          pass('Installed plugin version matches repository', installedVersion);
        } else {
          warn(
            'Installed plugin version differs from repository',
            `installed ${installedVersion}, repository ${repoVersion ?? 'unknown'} — run "npm run install:plugin"`,
          );
        }
      } catch (error) {
        fail('Installed plugin manifest parses', oneLine(errorMessage(error)));
      }
    }
  }

  // 3. Dual-install warning.
  if (fs.existsSync(legacyPluginDir) && fs.existsSync(relayPluginDir)) {
    warn(
      'Both harnesses-orchestrator and relay-deck plugin directories exist',
      'disable or remove one in Antigravity so they are not enabled simultaneously',
    );
  } else if (fs.existsSync(legacyPluginDir)) {
    pass('No dual-install conflict detected', 'legacy harnesses-orchestrator directory present, relay-deck absent from default folder');
  } else {
    pass('No legacy harnesses-orchestrator directory conflict');
  }

  // 4. Load helpers and resolve paths.
  if (!fs.existsSync(helperPath)) {
    fail(
      'MCP helper bundle available',
      `missing ${helperPath} — run "npm run build" first`,
    );
    printSummary();
    process.exitCode = 1;
    return;
  }

  let helpers;
  try {
    helpers = await import('../mcp-server/dist/cli-helpers.mjs');
  } catch (error) {
    fail(
      'MCP helper bundle loads',
      `${helperPath} (${oneLine(errorMessage(error))}) — run "npm run build" first`,
    );
    printSummary();
    process.exitCode = 1;
    return;
  }

  for (const name of ['resolvePluginPaths', 'validateUserConfig', 'probeHarnesses']) {
    if (typeof helpers[name] !== 'function') {
      fail(
        'MCP helper exports complete',
        `mcp-server/dist/cli-helpers.mjs does not export ${name}() — run "npm run build"`,
      );
      printSummary();
      process.exitCode = 1;
      return;
    }
  }
  pass('MCP helper bundle loads', helperPath);

  let resolvedPaths = null;
  try {
    resolvedPaths = await helpers.resolvePluginPaths(process.env);
    pass('Resolved plugin paths');
    console.log(`        dataDir:        ${resolvedPaths?.dataDir ?? '(missing)'}`);
    console.log(`        dataDirSource:  ${resolvedPaths?.dataDirSource ?? '(missing)'}`);
    console.log(`        configPath:     ${resolvedPaths?.configPath ?? '(missing)'}`);
    console.log(`        liveDir:        ${resolvedPaths?.liveDir ?? '(missing)'}`);
    console.log(`        planGrantsDir:  ${resolvedPaths?.planGrantsDir ?? '(missing)'}`);
    console.log(`        collabGrantsDir: ${resolvedPaths?.collabGrantsDir ?? '(missing)'}`);
  } catch (error) {
    fail('Resolved plugin paths', oneLine(errorMessage(error)));
  }

  // 5. config.json parse and validation.
  let config = null;
  const configPath = resolvedPaths?.configPath;
  if (configPath) {
    if (!fs.existsSync(configPath)) {
      warn('config.json not found', `${configPath} — defaults will apply; run "npm run setup" to create one`);
    } else {
      try {
        const text = fs.readFileSync(configPath, 'utf8');
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          throw new Error(`invalid JSON: ${oneLine(errorMessage(error))}`);
        }
        let validated;
        try {
          validated = helpers.validateUserConfig(parsed);
        } catch (error) {
          throw new Error(`validation failed: ${oneLine(errorMessage(error))}`);
        }
        config = validated;
        const enabledCount = Object.values(validated.harnesses).filter(
          (harness) => harness.enabled,
        ).length;
        pass(
          'config.json parses and validates',
          `${validated.models.length} model profiles, ${enabledCount} enabled harness(es)`,
        );
      } catch (error) {
        fail('config.json parses and validates', `${configPath} — ${oneLine(errorMessage(error))}`);
      }
    }
  } else {
    warn('config.json check skipped', 'configPath was not resolved');
  }

  // 6. Enabled harness probe and DSH transport check.
  if (config) {
    const enabledHarnesses = Object.values(config.harnesses).filter((harness) => harness.enabled);
    if (enabledHarnesses.length === 0) {
      warn('No enabled harnesses', 'enable at least one CLI in Settings or re-run "npm run setup"');
    } else {
      let probes = [];
      try {
        probes = await helpers.probeHarnesses(config, {
          harnessIds: enabledHarnesses.map((harness) => harness.id),
          env,
        });
      } catch (error) {
        fail('Enabled harness probe', oneLine(errorMessage(error)));
      }

      if (Array.isArray(probes)) {
        for (const probe of probes) {
          if (probe?.installed) {
            const version = probe.version ? oneLine(probe.version, 100) : 'version unknown';
            const location = probe.resolvedPath ? ` — ${probe.resolvedPath}` : '';
            pass(`Harness '${probe.id}' installed`, `${version}${location}`);
          } else {
            const detail = probe?.error ? oneLine(probe.error, 160) : 'binary not found on PATH';
            warn(`Harness '${probe?.id ?? 'unknown'}' enabled but unavailable`, detail);
          }
        }
      }

      const dshHarness = enabledHarnesses.find((harness) => harness.id === 'dsh');
      if (dshHarness && dshHarness.transport !== 'oneshot') {
        warn(
          'DSH transport is not "oneshot"',
          `configured transport: ${dshHarness.transport ?? 'auto (default)'} — set transport: "oneshot" for headless DSH runs`,
        );
      }
    }
  }

  printSummary();
  process.exitCode = errors.length > 0 ? 1 : 0;
}

main().catch((error) => {
  fail('Doctor crashed', oneLine(errorMessage(error)));
  printSummary();
  process.exitCode = 1;
});
