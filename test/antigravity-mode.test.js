'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALLER_PATH = path.join(ROOT, 'scripts', 'install-all.js');

const {
  RULE_START,
  RULE_END,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
} = require('../scripts/antigravity-mode');

const installer = require('../scripts/install-all');

function makeTmpDir(prefix = 'ph-agy-') {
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

function makeIsoEnv(tmpHome, pathDir = '') {
  return {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CREW_CONFIG_DIR: path.join(tmpHome, '.crew-config'),
    PATH: pathDir,
  };
}

test('CLI flag parsing, aliases, env override, and installer exports for --antigravity-mode', () => {
  assert.strictEqual(typeof installer.normalizeAntigravityMode, 'function');
  assert.strictEqual(typeof installer.resolveAntigravityMode, 'function');
  assert.strictEqual(typeof installer.applyAntigravityPluginMode, 'function');
  assert.strictEqual(typeof installer.syncAntigravityGlobalRule, 'function');

  assert.strictEqual(normalizeAntigravityMode(undefined), 'skills');
  assert.strictEqual(normalizeAntigravityMode(''), 'skills');
  assert.throws(
    () => normalizeAntigravityMode('', '--antigravity-mode', { requireValue: true }),
    /Invalid --antigravity-mode: expected skills or agents/
  );

  for (const alias of ['skills', 'skill', '1x', 'off', 'disabled', 'false', '0', 'SKILLS', ' 1X ']) {
    assert.strictEqual(normalizeAntigravityMode(alias, '--antigravity-mode', { requireValue: true }), 'skills');
    assert.strictEqual(installer.parseCliArgs([`--antigravity-mode=${alias}`]).antigravityMode, 'skills');
  }

  for (const alias of ['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1', 'AGENTS', ' 4x ']) {
    assert.strictEqual(normalizeAntigravityMode(alias, '--antigravity-mode', { requireValue: true }), 'agents');
    assert.strictEqual(installer.parseCliArgs([`--antigravity-mode=${alias}`]).antigravityMode, 'agents');
  }

  assert.strictEqual(installer.parseCliArgs([]).antigravityMode, undefined);
  assert.strictEqual(installer.parseCliArgs(['--antigravity-skills']).antigravityMode, 'skills');
  assert.strictEqual(installer.parseCliArgs(['--antigravity-agents']).antigravityMode, 'agents');
  assert.strictEqual(installer.parseCliArgs(['--antigravity-mode', 'agents']).antigravityMode, 'agents');

  for (const badArgs of [
    ['--antigravity-mode=bogus'],
    ['--antigravity-mode='],
    ['--antigravity-mode'],
  ]) {
    assert.throws(
      () => installer.parseCliArgs(badArgs),
      /Invalid --antigravity-mode: expected skills or agents/
    );
  }

  // Resolution precedence: CLI > CREW_ANTIGRAVITY_MODE > 'skills'
  assert.strictEqual(resolveAntigravityMode({}, {}), 'skills');
  assert.strictEqual(resolveAntigravityMode({}, { CREW_ANTIGRAVITY_MODE: 'agents' }), 'agents');
  assert.strictEqual(
    resolveAntigravityMode({ antigravityMode: 'skills' }, { CREW_ANTIGRAVITY_MODE: 'agents' }),
    'skills'
  );

  const helpRes = spawnSync(process.execPath, [INSTALLER_PATH, '--help'], { encoding: 'utf8', timeout: 5000 });
  assert.strictEqual(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /--antigravity-mode=<skills\|agents>/);
  assert.match(helpRes.stdout, /--antigravity-skills/);
  assert.match(helpRes.stdout, /--antigravity-agents/);
});

test('dry-run is side-effect-free and skips GEMINI.md when Antigravity plugin dir is absent', () => {
  const tmpHome = makeTmpDir('ph-agy-dry-');
  const tmpBin = makeTmpDir('ph-agy-bin-');
  try {
    for (const binName of ['claude', 'codex', 'copilot', 'grok', 'agy', 'gemini', 'pi', 'omp', 'opencode', 'kilo']) {
      writeStubBinary(tmpBin, binName, 1);
    }
    const agyPluginsRoot = path.join(tmpHome, '.gemini', 'config', 'plugins');
    fs.mkdirSync(agyPluginsRoot, { recursive: true });
    const env = makeIsoEnv(tmpHome, tmpBin);

    const dry = installer.syncAllHarnesses({ dryRun: true, autoPull: false, env });
    assert.strictEqual(dry.antigravityMode, 'skills');
    const agyRow = dry.results.find((r) => r.harness === 'Antigravity CLI');
    assert.ok(agyRow && agyRow.detected);
    assert.match(agyRow.action, /mode=skills/);
    assert.match(installer.formatSyncReport(dry), /Antigravity Mode\s+:\s+skills/);
    assert.strictEqual(fs.existsSync(path.join(agyPluginsRoot, 'propellerhead')), false);
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.gemini', 'GEMINI.md')), false);

    // When Antigravity plugin dir does not exist and agy CLI does not create it, GEMINI.md must NOT be created
    const noAgyHome = makeTmpDir('ph-no-agy-');
    try {
      const noAgyEnv = makeIsoEnv(noAgyHome, tmpBin);
      const liveNoAgy = installer.syncAllHarnesses({ dryRun: false, autoPull: false, env: noAgyEnv });
      const row = liveNoAgy.results.find((r) => r.harness === 'Antigravity CLI');
      assert.match(row.action, /plugin dir not present|skipped/);
      assert.strictEqual(fs.existsSync(path.join(noAgyHome, '.gemini', 'GEMINI.md')), false);
    } finally {
      fs.rmSync(noAgyHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test('syncAllHarnesses round-trip (skills -> agents) preserves user rules, sibling harnesses, and repo agents', () => {
  const tmpHome = makeTmpDir('ph-agy-roundtrip-');
  const tmpBin = makeTmpDir('ph-agy-rt-bin-');
  try {
    for (const binName of ['claude', 'codex', 'copilot', 'grok', 'agy', 'gemini', 'pi', 'omp', 'opencode', 'kilo']) {
      writeStubBinary(tmpBin, binName, 0);
    }
    const geminiDir = path.join(tmpHome, '.gemini');
    const agyPluginsRoot = path.join(geminiDir, 'config', 'plugins');
    const agyPluginDir = path.join(agyPluginsRoot, 'propellerhead');
    const claudePlugins = path.join(tmpHome, '.claude', 'plugins');
    const cursorDir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(agyPluginsRoot, { recursive: true });
    fs.mkdirSync(claudePlugins, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });

    const geminiMdPath = path.join(geminiDir, 'GEMINI.md');
    const userRuleHeader = '# My Global Rules\n\nAlways write concise diffs.\n';
    fs.writeFileSync(geminiMdPath, userRuleHeader, 'utf8');

    const env = makeIsoEnv(tmpHome, tmpBin);

    // 1. Default sync -> 'skills' mode
    const skillsReport = installer.syncAllHarnesses({ dryRun: false, autoPull: false, env });
    assert.strictEqual(skillsReport.antigravityMode, 'skills');
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents')), false);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents.disabled', 'propellerhead.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents.disabled', 'propellerhead-postmortem.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'skills', 'propellerhead', 'SKILL.md')), true);

    const mdAfterSkills = fs.readFileSync(geminiMdPath, 'utf8');
    assert.ok(mdAfterSkills.includes('Always write concise diffs.'));
    assert.ok(mdAfterSkills.includes(RULE_START));
    assert.ok(mdAfterSkills.includes(RULE_END));
    assert.ok(mdAfterSkills.includes('define_subagent'));
    assert.ok(mdAfterSkills.includes('agents.disabled'));
    assert.ok(mdAfterSkills.includes('--antigravity-mode=agents'));

    // Repo agents/*.md and sibling harness agents/ remain untouched
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'agents', 'propellerhead.md')), true);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'agents', 'propellerhead-postmortem.md')), true);
    assert.strictEqual(fs.existsSync(path.join(cursorDir, 'agents', 'propellerhead.md')), true);

    // 2. Round-trip back to 'agents' mode
    const agentsReport = installer.syncAllHarnesses({
      dryRun: false,
      autoPull: false,
      antigravityMode: 'agents',
      env,
    });
    assert.strictEqual(agentsReport.antigravityMode, 'agents');
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents', 'propellerhead.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents', 'propellerhead-postmortem.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents.disabled')), false);

    const mdAfterAgents = fs.readFileSync(geminiMdPath, 'utf8');
    assert.strictEqual(mdAfterAgents, userRuleHeader);
    assert.strictEqual(mdAfterAgents.includes(RULE_START), false);
    assert.strictEqual(mdAfterAgents.includes(RULE_END), false);

    // 3. Env override (CREW_ANTIGRAVITY_MODE=agents) works via CLI subprocess too
    const cliAgents = spawnSync(
      process.execPath,
      [INSTALLER_PATH, '--no-pull', '--json'],
      { encoding: 'utf8', env: { ...env, CREW_ANTIGRAVITY_MODE: 'agents' }, timeout: 10000 }
    );
    assert.strictEqual(cliAgents.status, 0, cliAgents.stderr);
    const parsedCli = JSON.parse(cliAgents.stdout);
    assert.strictEqual(parsedCli.antigravityMode, 'agents');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test('applyAntigravityPluginMode and syncAntigravityGlobalRule fail closed on symlinks', () => {
  const tmpDir = makeTmpDir('ph-agy-sym-');
  try {
    // 1. Symlinked agents/ dir (including dangling symlink) is rejected
    const pluginA = path.join(tmpDir, 'plugin-a');
    fs.mkdirSync(pluginA, { recursive: true });
    fs.symlinkSync(path.join(tmpDir, 'nonexistent-target'), path.join(pluginA, 'agents'));
    assert.throws(
      () => applyAntigravityPluginMode(pluginA, 'skills'),
      /Refusing symlinked or non-directory agents/
    );

    // 2. Symlinked agents.disabled/ dir is rejected
    const pluginB = path.join(tmpDir, 'plugin-b');
    const realTarget = path.join(tmpDir, 'real-target');
    fs.mkdirSync(pluginB, { recursive: true });
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, path.join(pluginB, 'agents.disabled'));
    assert.throws(
      () => applyAntigravityPluginMode(pluginB, 'agents'),
      /Refusing symlinked or non-directory agents\.disabled/
    );

    // 3. Symlinked pluginDir is rejected
    const pluginLink = path.join(tmpDir, 'plugin-link');
    fs.symlinkSync(realTarget, pluginLink);
    assert.throws(
      () => applyAntigravityPluginMode(pluginLink, 'skills'),
      /Refusing symlinked or non-directory pluginDir/
    );

    // 4. Symlinked GEMINI.md (real or dangling) is rejected
    const homeA = path.join(tmpDir, 'home-a');
    fs.mkdirSync(path.join(homeA, '.gemini'), { recursive: true });
    fs.symlinkSync(path.join(tmpDir, 'dangling-gemini.md'), path.join(homeA, '.gemini', 'GEMINI.md'));
    assert.throws(
      () => syncAntigravityGlobalRule(homeA, 'skills'),
      /Refusing symlinked or non-file GEMINI\.md/
    );

    // 5. Symlinked .gemini directory is rejected
    const homeB = path.join(tmpDir, 'home-b');
    fs.mkdirSync(homeB, { recursive: true });
    fs.symlinkSync(realTarget, path.join(homeB, '.gemini'));
    assert.throws(
      () => syncAntigravityGlobalRule(homeB, 'skills'),
      /Refusing symlinked or non-directory \.gemini/
    );

    // 6. Nested symlink inside agents/ or agents.disabled/ is rejected before cpSync (external target untouched)
    const extSentinel = path.join(tmpDir, 'external-secret.md');
    fs.writeFileSync(extSentinel, 'ORIGINAL_EXTERNAL_CONTENT\n', 'utf8');

    const pluginNestedAgents = path.join(tmpDir, 'plugin-nested-agents');
    fs.mkdirSync(path.join(pluginNestedAgents, 'agents', 'nested'), { recursive: true });
    fs.symlinkSync(extSentinel, path.join(pluginNestedAgents, 'agents', 'nested', 'escape.md'));
    assert.throws(
      () => applyAntigravityPluginMode(pluginNestedAgents, 'skills'),
      /Refusing symlink in agents/
    );
    assert.strictEqual(fs.existsSync(path.join(pluginNestedAgents, 'agents.disabled')), false);
    assert.strictEqual(fs.readFileSync(extSentinel, 'utf8'), 'ORIGINAL_EXTERNAL_CONTENT\n');

    const pluginNestedDisabled = path.join(tmpDir, 'plugin-nested-disabled');
    fs.mkdirSync(path.join(pluginNestedDisabled, 'agents.disabled', 'nested'), { recursive: true });
    fs.symlinkSync(extSentinel, path.join(pluginNestedDisabled, 'agents.disabled', 'nested', 'escape.md'));
    assert.throws(
      () => applyAntigravityPluginMode(pluginNestedDisabled, 'agents'),
      /Refusing symlink in agents\.disabled/
    );
    assert.strictEqual(fs.existsSync(path.join(pluginNestedDisabled, 'agents')), false);
    assert.strictEqual(fs.readFileSync(extSentinel, 'utf8'), 'ORIGINAL_EXTERNAL_CONTENT\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('applyAntigravityPluginMode strips and restores "agents" in both plugin.json and .cursor-plugin/plugin.json', () => {
  const tmpDir = makeTmpDir('ph-agy-manifest-');
  try {
    const pluginDir = path.join(tmpDir, 'plugin');
    fs.mkdirSync(path.join(pluginDir, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, '.cursor-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'agents', 'propellerhead.md'), '# agent\n', 'utf8');

    const rootManifestPath = path.join(pluginDir, 'plugin.json');
    const cursorManifestPath = path.join(pluginDir, '.cursor-plugin', 'plugin.json');
    fs.writeFileSync(
      rootManifestPath,
      JSON.stringify({ name: 'propellerhead', skills: './skills', agents: './agents' }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      cursorManifestPath,
      JSON.stringify({ name: 'propellerhead', skills: './skills', agents: './agents' }, null, 2) + '\n',
      'utf8'
    );

    // 1. Switching to skills mode moves agents/ -> agents.disabled/ and strips "agents" from BOTH manifests
    const toSkills = applyAntigravityPluginMode(pluginDir, 'skills');
    assert.strictEqual(toSkills.changed, true);
    assert.strictEqual(fs.existsSync(path.join(pluginDir, 'agents')), false);
    assert.strictEqual(fs.existsSync(path.join(pluginDir, 'agents.disabled', 'propellerhead.md')), true);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(rootManifestPath, 'utf8')), 'agents'),
      false
    );
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(cursorManifestPath, 'utf8')), 'agents'),
      false
    );

    // 2. Latent case: agents/ already removed in an earlier run, but manifest still has dangling "agents"
    fs.writeFileSync(
      rootManifestPath,
      JSON.stringify({ name: 'propellerhead', skills: './skills', agents: './agents' }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      cursorManifestPath,
      JSON.stringify({ name: 'propellerhead', skills: './skills', agents: './agents' }, null, 2) + '\n',
      'utf8'
    );
    const healDangling = applyAntigravityPluginMode(pluginDir, 'skills');
    assert.strictEqual(healDangling.changed, true);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(rootManifestPath, 'utf8')), 'agents'),
      false
    );
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(cursorManifestPath, 'utf8')), 'agents'),
      false
    );

    // 3. Switching back to agents mode restores agents/ and restores "agents": "./agents" in BOTH manifests
    const toAgents = applyAntigravityPluginMode(pluginDir, 'agents');
    assert.strictEqual(toAgents.changed, true);
    assert.strictEqual(fs.existsSync(path.join(pluginDir, 'agents', 'propellerhead.md')), true);
    assert.strictEqual(fs.existsSync(path.join(pluginDir, 'agents.disabled')), false);
    assert.strictEqual(JSON.parse(fs.readFileSync(rootManifestPath, 'utf8')).agents, './agents');
    assert.strictEqual(JSON.parse(fs.readFileSync(cursorManifestPath, 'utf8')).agents, './agents');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
