'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALLER_PATH = path.join(ROOT, 'scripts', 'install-all.js');
const installer = require('../scripts/install-all');

function makeTmpDir(prefix = 'ph-targets-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeStubBinary(binDir, name, exitCode = 0) {
  const isWin = process.platform === 'win32';
  const filePath = path.join(binDir, isWin ? `${name}.cmd` : name);
  const body = isWin ? `@echo off\r\nexit /b ${exitCode}\r\n` : `#!/bin/sh\nexit ${exitCode}\n`;
  fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o755 });
  if (!isWin) fs.chmodSync(filePath, 0o755);
  return filePath;
}

function makeIsoEnv(tmpHome, crewDir, pathDir = '') {
  return {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CREW_CONFIG_DIR: crewDir,
    PATH: pathDir,
  };
}

function seedAllHarnessDirs(homeDir) {
  const paths = {
    claudeRoot: path.join(homeDir, '.claude'),
    claudePlugins: path.join(homeDir, '.claude', 'plugins'),
    claudeSettings: path.join(homeDir, '.claude', 'settings.json'),
    codexRoot: path.join(homeDir, '.codex'),
    codexConfig: path.join(homeDir, '.codex', 'config.toml'),
    copilotRoot: path.join(homeDir, '.copilot'),
    grokRoot: path.join(homeDir, '.grok'),
    grokInstalled: path.join(homeDir, '.grok', 'installed-plugins'),
    grokConfig: path.join(homeDir, '.grok', 'config.toml'),
    geminiDir: path.join(homeDir, '.gemini'),
    agyPlugins: path.join(homeDir, '.gemini', 'config', 'plugins'),
    geminiExt: path.join(homeDir, '.gemini', 'extensions'),
    piExt: path.join(homeDir, '.pi', 'agent', 'extensions'),
    openCodeDir: path.join(homeDir, '.config', 'opencode'),
    cursorRoot: path.join(homeDir, '.cursor'),
    cursorHooks: path.join(homeDir, '.cursor', 'hooks.json'),
  };

  for (const dir of [
    paths.claudePlugins,
    paths.codexRoot,
    paths.copilotRoot,
    paths.grokInstalled,
    paths.agyPlugins,
    paths.geminiExt,
    paths.piExt,
    paths.openCodeDir,
    paths.cursorRoot,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(paths.claudeSettings, JSON.stringify({ enabledPlugins: {} }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(paths.codexConfig, '# sentinel codex config\nmodel = "gpt-5"\n', 'utf8');
  fs.writeFileSync(paths.grokConfig, '# sentinel grok config\n[plugins]\nenabled = ["neckbeard"]\n', 'utf8');
  fs.writeFileSync(
    paths.cursorHooks,
    JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'node "/sentinel/hook.js"' }] } }, null, 2) + '\n',
    'utf8'
  );

  return paths;
}

test('crew-persona.json declares installerTargets with all 9 supported harnesses including cursor', () => {
  const persona = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
  assert.deepStrictEqual(persona.installerTargets, {
    schemaVersion: 1,
    flag: '--harness',
    format: 'csv',
    harnesses: ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor'],
  });
  assert.ok(installer.SYNC_ITEMS.includes('engine'), 'SYNC_ITEMS must include engine');
});

test('CLI flag parsing accepts --harness/--harnesses variants, rejects invalid/empty values, and documents --harness in --help', () => {
  assert.strictEqual(installer.parseCliArgs([]).harnesses, null);
  assert.deepStrictEqual(installer.parseCliArgs(['--harness', 'claude']).harnesses, ['claude']);
  assert.deepStrictEqual(installer.parseCliArgs(['--harness=claude']).harnesses, ['claude']);
  assert.deepStrictEqual(installer.parseCliArgs(['--harnesses', 'claude,codex']).harnesses, ['claude', 'codex']);
  assert.deepStrictEqual(installer.parseCliArgs(['--harnesses=pi,opencode']).harnesses, ['pi', 'opencode']);
  assert.deepStrictEqual(
    installer.parseCliArgs(['--harness', 'claude', '--harness', 'cursor', '--harnesses=claude,copilot']).harnesses,
    ['claude', 'cursor', 'copilot']
  );

  for (const badArgs of [
    ['--harness', 'bogus'],
    ['--harness=bogus'],
    ['--harnesses', 'claude,bogus'],
    ['--harnesses=claude,bogus'],
    ['--harness'],
    ['--harnesses'],
    ['--harness='],
    ['--harnesses='],
    ['--harness', ''],
    ['--harness', 'claude,'],
    ['--harness', ',claude'],
    ['--harness', 'claude,,codex'],
    ['--harness', '--dry-run'],
  ]) {
    assert.throws(() => installer.parseCliArgs(badArgs), /Invalid --harness/);
  }

  assert.throws(() => installer.normalizeSelectedHarnesses([]), /Invalid --harness/);
  assert.throws(() => installer.normalizeSelectedHarnesses(''), /Invalid --harness/);

  const helpRes = spawnSync(process.execPath, [INSTALLER_PATH, '--help'], { encoding: 'utf8', timeout: 5000 });
  assert.strictEqual(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /--harness <id\[,id\.\.\.\]>/);
});

test('all 8 canonical harnesses plus cursor have non-empty display labels and formatSyncReport never prints undefined', () => {
  const expectedIds = ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor'];
  for (const id of expectedIds) {
    assert.strictEqual(typeof installer.HARNESS_DISPLAY_LABELS[id], 'string');
    assert.ok(installer.HARNESS_DISPLAY_LABELS[id].trim().length > 0, `empty label for ${id}`);
  }

  const tmpHome = makeTmpDir('ph-labels-home-');
  const crewDir = path.join(tmpHome, 'crew-cfg');
  try {
    const report = installer.syncAllHarnesses({
      dryRun: true,
      autoPull: false,
      env: makeIsoEnv(tmpHome, crewDir, ''),
    });
    assert.strictEqual(report.results.length, expectedIds.length);
    for (const row of report.results) {
      assert.ok(expectedIds.includes(row.id), `missing/unknown row.id: ${row.id}`);
      assert.strictEqual(row.harness, installer.HARNESS_DISPLAY_LABELS[row.id]);
    }
    const formatted = installer.formatSyncReport(report);
    assert.strictEqual(formatted.includes('undefined'), false, `formatSyncReport leaked undefined:\n${formatted}`);
    for (const label of Object.values(installer.HARNESS_DISPLAY_LABELS)) {
      assert.ok(formatted.includes(label), `formatSyncReport missing label: ${label}`);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('CLI --harness claude targets ONLY claude, strips installerTargets from drop-in descriptor, and rejects --harness bogus', () => {
  const tmpHome = makeTmpDir('ph-cli-claude-home-');
  const tmpBin = makeTmpDir('ph-cli-claude-bin-');
  const crewDir = makeTmpDir('ph-cli-claude-crew-');
  const bogusHome = makeTmpDir('ph-cli-bogus-home-');
  const bogusCrew = path.join(bogusHome, 'crew-cfg');

  try {
    for (const binName of ['claude', 'codex', 'copilot', 'grok', 'agy', 'gemini', 'pi', 'omp', 'opencode', 'kilo', 'cursor']) {
      writeStubBinary(tmpBin, binName, 0);
    }

    const seeded = seedAllHarnessDirs(tmpHome);
    const codexBefore = fs.readFileSync(seeded.codexConfig, 'utf8');
    const grokBefore = fs.readFileSync(seeded.grokConfig, 'utf8');
    const cursorBefore = fs.readFileSync(seeded.cursorHooks, 'utf8');
    const env = makeIsoEnv(tmpHome, crewDir, tmpBin);

    const res = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--no-pull', '--harness', 'claude'],
      { encoding: 'utf8', env, timeout: 15000 }
    );
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.includes('undefined'), false, res.stdout);
    assert.match(res.stdout, /Claude Code/);
    assert.match(res.stdout, /Target Harnesses\s+:\s+claude/);
    assert.strictEqual(res.stdout.includes('OpenAI Codex'), false);
    assert.strictEqual(res.stdout.includes('Cursor'), false);

    // Claude was updated
    const claudeSettings = JSON.parse(fs.readFileSync(seeded.claudeSettings, 'utf8'));
    assert.strictEqual(claudeSettings.enabledPlugins['propellerhead@propellerhead'], true);
    assert.strictEqual(
      fs.existsSync(path.join(seeded.claudePlugins, 'marketplaces', 'propellerhead', 'crew-persona.json')),
      true
    );
    assert.strictEqual(
      fs.existsSync(path.join(seeded.claudePlugins, 'marketplaces', 'propellerhead', 'engine', 'arch-audit.js')),
      true
    );

    // Every unselected harness directory was left untouched
    assert.strictEqual(fs.readFileSync(seeded.codexConfig, 'utf8'), codexBefore);
    assert.strictEqual(fs.existsSync(path.join(seeded.codexRoot, 'plugins')), false);
    assert.strictEqual(fs.existsSync(path.join(seeded.copilotRoot, 'plugins')), false);
    assert.strictEqual(fs.readFileSync(seeded.grokConfig, 'utf8'), grokBefore);
    assert.strictEqual(fs.existsSync(path.join(seeded.grokInstalled, 'propellerhead-local')), false);
    assert.strictEqual(fs.existsSync(path.join(seeded.agyPlugins, 'propellerhead')), false);
    assert.strictEqual(fs.existsSync(path.join(seeded.geminiDir, 'GEMINI.md')), false);
    assert.strictEqual(fs.existsSync(path.join(seeded.geminiExt, 'propellerhead')), false);
    assert.strictEqual(fs.existsSync(path.join(seeded.piExt, 'propellerhead')), false);
    assert.strictEqual(fs.existsSync(path.join(seeded.openCodeDir, 'plugins')), false);
    assert.strictEqual(fs.readFileSync(seeded.cursorHooks, 'utf8'), cursorBefore);
    assert.strictEqual(fs.existsSync(path.join(seeded.cursorRoot, 'plugins')), false);

    // Drop-in descriptor exists and strips installerTargets & tooling for Rust #[serde(deny_unknown_fields)]
    const dropInPath = path.join(crewDir, 'registry', 'personas', 'propellerhead.json');
    assert.strictEqual(fs.existsSync(dropInPath), true);
    const dropIn = JSON.parse(fs.readFileSync(dropInPath, 'utf8'));
    assert.strictEqual(dropIn.id, 'propellerhead');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(dropIn, 'installerTargets'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(dropIn, 'tooling'), false);

    // Repo crew-persona.json retains installerTargets and tooling intact
    const repoManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
    assert.ok(repoManifest.installerTargets && Array.isArray(repoManifest.installerTargets.harnesses));
    assert.deepStrictEqual(repoManifest.tooling && repoManifest.tooling.engine, [
      'engine/arch-audit.js',
      'engine/slice-verify.js',
      'engine/diagram-lint.js',
      'engine/postmortem-corpus.js',
      'engine/variant-scan.js',
      'engine/graph-query.js',
      'engine/observability-mcp.js',
    ]);
    assert.strictEqual(repoManifest.tooling && repoManifest.tooling.nativeGraph, 'native/propeller-graph');
    assert.strictEqual(repoManifest.tooling && repoManifest.tooling.toolInstaller, 'scripts/install-tools.js');

    // Invalid --harness bogus fails closed with exit 1 and writes nothing
    const bogusEnv = makeIsoEnv(bogusHome, bogusCrew, tmpBin);
    const badRes = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--no-pull', '--harness', 'bogus'],
      { encoding: 'utf8', env: bogusEnv, timeout: 10000 }
    );
    assert.strictEqual(badRes.status, 1);
    assert.match(badRes.stderr, /Invalid --harness: unsupported harness "bogus"/);
    assert.strictEqual(fs.existsSync(bogusCrew), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
    fs.rmSync(crewDir, { recursive: true, force: true });
    fs.rmSync(bogusHome, { recursive: true, force: true });
  }
});

test('selective multi-harness targeting via --harnesses=pi,opencode and --harness cursor,copilot', () => {
  const tmpHome = makeTmpDir('ph-multi-home-');
  const tmpBin = makeTmpDir('ph-multi-bin-');
  const crewDir = makeTmpDir('ph-multi-crew-');

  try {
    for (const binName of ['claude', 'codex', 'copilot', 'grok', 'agy', 'gemini', 'pi', 'omp', 'opencode', 'kilo', 'cursor']) {
      writeStubBinary(tmpBin, binName, 0);
    }

    const seeded = seedAllHarnessDirs(tmpHome);
    const codexBefore = fs.readFileSync(seeded.codexConfig, 'utf8');
    const claudeBefore = fs.readFileSync(seeded.claudeSettings, 'utf8');
    const env = makeIsoEnv(tmpHome, crewDir, tmpBin);

    // 1. Dry-run --harnesses=pi,opencode
    const dryRes = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--dry-run', '--no-pull', '--json', '--harnesses=pi,opencode'],
      { encoding: 'utf8', env, timeout: 10000 }
    );
    assert.strictEqual(dryRes.status, 0, dryRes.stderr);
    const dryReport = JSON.parse(dryRes.stdout);
    assert.deepStrictEqual(dryReport.targetHarnesses, ['pi', 'opencode']);
    assert.deepStrictEqual(
      dryReport.results.map((r) => [r.id, r.harness, r.detected]),
      [
        ['pi', 'Pi / Oh My Pi', true],
        ['opencode', 'OpenCode / Kilo', true],
      ]
    );
    assert.strictEqual(fs.existsSync(path.join(seeded.openCodeDir, 'plugins', 'propellerhead.mjs')), false);

    // 2. Live --harness cursor,copilot
    const liveRes = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--no-pull', '--json', '--harness', 'cursor,copilot'],
      { encoding: 'utf8', env, timeout: 15000 }
    );
    assert.strictEqual(liveRes.status, 0, liveRes.stderr);
    const liveReport = JSON.parse(liveRes.stdout);
    assert.deepStrictEqual(liveReport.targetHarnesses, ['cursor', 'copilot']);
    assert.deepStrictEqual(
      liveReport.results.map((r) => [r.id, r.harness, r.detected]),
      [
        ['copilot', 'GitHub Copilot CLI', true],
        ['cursor', 'Cursor', true],
      ]
    );

    assert.strictEqual(fs.existsSync(path.join(seeded.copilotRoot, 'plugins', 'propellerhead', 'crew-persona.json')), true);
    assert.strictEqual(fs.existsSync(path.join(seeded.copilotRoot, 'plugins', 'propellerhead', 'engine', 'arch-audit.js')), true);
    assert.strictEqual(fs.existsSync(path.join(seeded.cursorRoot, 'plugins', 'propellerhead', '.cursor-plugin', 'plugin.json')), true);
    assert.strictEqual(fs.existsSync(path.join(seeded.cursorRoot, 'plugins', 'propellerhead', 'engine', 'arch-audit.js')), true);

    // Unselected harnesses remain untouched
    assert.strictEqual(fs.readFileSync(seeded.codexConfig, 'utf8'), codexBefore);
    assert.strictEqual(fs.readFileSync(seeded.claudeSettings, 'utf8'), claudeBefore);
    assert.strictEqual(fs.existsSync(path.join(seeded.openCodeDir, 'plugins', 'propellerhead.mjs')), false);
    assert.strictEqual(fs.existsSync(path.join(seeded.agyPlugins, 'propellerhead')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
    fs.rmSync(crewDir, { recursive: true, force: true });
  }
});
